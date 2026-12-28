'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { REGION_EUROPE } = require('./constants');
const { AppProfile } = require('./app-profile');
const { Auth } = require('./auth');
const { RestClient } = require('./rest');
const { MercedesSocket } = require('./socket');
const { toPlainObject } = require('./proto');
const { VehicleState, summarizeEv } = require('./vehicle-state');
const { Commands } = require('./commands');
const { LastKnown } = require('./last-known');

/**
 * Einstiegspunkt der Bibliothek: Anmeldung, Fahrzeugliste und Live-Daten.
 *
 * Ereignisse:
 *  - `vehicle` ({vin, ev, state, changedKeys, fullUpdate}): neuer Stand eines Fahrzeugs;
 *    `ev` enthält die wichtigsten Werte (siehe summarizeEv), `state` alle Attribute
 *  - `command` ({vin, command, requestId, state, errors}): Fortschritt eines Befehls
 *  - `message` ({type, data}): jede Nachricht des Servers als einfaches Objekt
 *  - je Nachrichtentyp ein eigenes Ereignis mit den Nutzdaten, z. B. `vepUpdates`,
 *    `vehicle_status_updates`, `assigned_vehicles`
 *  - `state` (state, info), `connected`, `disconnected`, `blocked`, `error`
 */
class MercedesClient extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {string} [options.region='Europe'] 'Europe', 'North America' oder 'Asia-Pacific'
   * @param {{load: Function, save: Function}} [options.tokenStore] Ablage für das Token
   * @param {() => Promise<{email: string, password: string}>} [options.credentials]
   *        Zugangsdaten für die automatische Neuanmeldung (abgelaufenes Token, Sperre)
   * @param {boolean} [options.acceptLegalTerms] siehe Auth
   * @param {string} [options.timeZone] Zeitzone des Fahrzeugs für das Ladeende, siehe summarizeEv
   * @param {object} [options.socket] Zeiteinstellungen der WebSocket-Verbindung, siehe socket.js
   * @param {object} [options.commands] Zeiteinstellungen für Befehle, siehe commands.js
   * @param {import('./last-known').LastKnown} [options.lastKnown] hält die Fähigkeiten der
   *        Fahrzeuge vor; mit einer Ablage bleiben sie über einen Neustart erhalten
   */
  constructor({
    region = REGION_EUROPE,
    tokenStore = null,
    credentials = null,
    acceptLegalTerms = false,
    timeZone,
    logger = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl,
    socket = {},
    commands = {},
    lastKnown = new LastKnown({ logger }),
  } = {}) {
    super();
    const sessionId = crypto.randomUUID().toUpperCase();
    this.region = region;
    this.profile = new AppProfile(region, { fetchImpl, logger });
    this.auth = new Auth({
      profile: this.profile,
      tokenStore,
      credentials,
      acceptLegalTerms,
      sessionId,
      fetchImpl,
      logger,
    });
    this.rest = new RestClient({ profile: this.profile, auth: this.auth, sessionId, fetchImpl });
    this.socket = new MercedesSocket({
      profile: this.profile,
      auth: this.auth,
      sessionId,
      logger,
      keepAlive: () => this.isAnyIgnitionOn(),
      ...(WebSocketImpl ? { WebSocketImpl } : {}),
      ...socket,
    });

    this._timeZone = timeZone;
    /** @type {Map<string, VehicleState>} Stand je Fahrzeug, Schlüssel ist die VIN */
    this.vehicles = new Map();
    this.commands = new Commands({
      rest: this.rest,
      socket: this.socket,
      vehicles: this.vehicles,
      timeZone,
      lastKnown,
      onStatus: (event) => this.emit('command', event),
      ...commands,
    });
    this._forwardSocketEvents();
  }

  /** Lädt ein gespeichertes Token. @returns {Promise<boolean>} true, wenn eines vorhanden ist */
  async init() {
    await this.auth.load();
    return this.auth.hasToken;
  }

  /** Meldet am Mercedes-Benz-Konto an und speichert das Token. */
  async login(email, password) {
    await this.auth.login(email, password);
  }

  /** Fahrzeuge des Kontos, siehe RestClient#getVehicles. */
  getVehicles() {
    return this.rest.getVehicles();
  }

  /** Startet die Live-Verbindung. Daten kommen über die Ereignisse. */
  connect() {
    this.socket.start();
  }

  /** Beendet die Live-Verbindung. */
  disconnect() {
    return this.socket.stop();
  }

  get state() {
    return this.socket.state;
  }

  /**
   * Sendet einen Befehl an das Fahrzeug und wartet auf die Bestätigung. Die
   * Live-Verbindung muss gestartet sein (`connect()`). Läuft an dieses Fahrzeug schon
   * ein Befehl, wartet der neue, bis er an der Reihe ist.
   *
   * @param {string} vin
   * @param {'maxSoc'|'chargeProgram'|'preconditioningStart'|'preconditioningStop'} name
   * @param {object} [params] `maxSoc`: {value, program}; `chargeProgram`: {program, maxSoc}
   * @param {{signal?: AbortSignal, onWaiting?: () => void, onStart?: () => void}} [options]
   *        siehe Commands#execute
   * @returns {Promise<{command: string, vin: string, requestId: string, state: string}>}
   * @throws {import('./errors').CommandError} wenn der Befehl nicht gesendet, abgelehnt oder nicht bestätigt wurde
   */
  executeCommand(vin, name, params, options) {
    return this.commands.execute(vin, name, params, options);
  }

  /** Namen der Befehle, die das Fahrzeug annimmt. */
  getAvailableCommands(vin) {
    return this.commands.available(vin);
  }

  /**
   * Die Befehle, die das Fahrzeug annimmt, samt den Werten, die es dafür nennt
   * (Bereich der Ladegrenze, Ladeprogramme, Temperaturzonen, ...).
   * @returns {Promise<{commands: string[], options: object}>}
   */
  describeCommands(vin) {
    return this.commands.describe(vin);
  }

  /**
   * Der Zustand eines Fahrzeugs oder null, solange noch keine Daten da sind.
   * @param {string} vin
   * @param {{position?: boolean}} [options] `position: true` nimmt den Standort auf
   */
  getEvState(vin, { position = false } = {}) {
    const state = this.vehicles.get(vin);
    return state ? summarizeEv(state, { timeZone: this._timeZone, position }) : null;
  }

  /**
   * true, wenn bei mindestens einem Fahrzeug die Zündung eingeschaltet ist. Ein Fahrzeug,
   * das seine Datenverbindung verloren hat, etwa in einer Tiefgarage, kann das Ausschalten
   * nicht mehr melden; es zählt deshalb als ausgeschaltet.
   */
  isAnyIgnitionOn() {
    for (const state of this.vehicles.values()) {
      if (state.label('vehicleDataConnectionState') === 'DISCONNECTED') continue;
      if (state.value('ignitionstate') === 'IGNITIONSTATE_ON') return true;
    }
    return false;
  }

  _forwardSocketEvents() {
    this.socket.on('state', (state, info) => this.emit('state', state, info));
    this.socket.on('open', () => this.emit('connected'));
    this.socket.on('close', (info) => this.emit('disconnected', info));
    this.socket.on('blocked', (info) => this.emit('blocked', info));
    this.socket.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    this.socket.on('message', ({ type, message }) => this._onMessage(type, message));
  }

  _onMessage(type, message) {
    if (!type) {
      // Der Server hat einen Nachrichtentyp gesendet, den das Schema noch nicht kennt.
      this.emit('message', { type: null, data: null });
      return;
    }
    const data = toPlainObject(message)[type];
    this.emit('message', { type, data });
    this.emit(type, data);

    if (type === 'vepUpdates') {
      for (const [vin, update] of Object.entries(data?.updates ?? {})) {
        this._updateVehicle(vin, update, (state) => state.applyVep(update));
      }
    } else if (type === 'vehicle_status_updates') {
      for (const [vin, update] of Object.entries(data?.vehicle_status_updates ?? {})) {
        this._updateVehicle(vin, update, (state) => state.applyStatus(update));
      }
    } else if (type === 'apptwin_command_status_updates_by_vin') {
      this.commands.handleStatusUpdates(data);
    } else if (type === 'command_capabilities_update') {
      // Die Fähigkeiten des Fahrzeugs haben sich geändert; beim nächsten Befehl neu abfragen.
      this.commands.invalidate(data?.fin_or_vin);
    }
  }

  _updateVehicle(vin, update, apply) {
    let state = this.vehicles.get(vin);
    if (!state) {
      state = new VehicleState(vin);
      this.vehicles.set(vin, state);
    }
    const changedKeys = apply(state);
    this.emit('vehicle', {
      vin,
      ev: summarizeEv(state, { timeZone: this._timeZone }),
      state,
      changedKeys,
      fullUpdate: Boolean(update.full_update),
    });
  }
}

module.exports = { MercedesClient };
