'use strict';

const crypto = require('node:crypto');
const { CommandError } = require('./errors');
const { encodeClientMessage, root } = require('./proto');
const { wallClock } = require('./vehicle-state');

/**
 * Befehle an das Fahrzeug: Ladegrenze, Ladeprogramm und Vorklimatisierung.
 *
 * Ein Befehl geht als `commandRequest` über den WebSocket. Der Server meldet den
 * Fortschritt mit Statusnachrichten (INITIATION, ENQUEUED, PROCESSING, ...), bis
 * der Befehl mit FINISHED oder FAILED endet. Die Auswahl der Befehlsvariante je
 * Fahrzeug folgt mbapi2020.
 */

// Namen der Ladeprogramme und ihr Wert im Befehl
const CHARGE_PROGRAMS = { DEFAULT: 0, INSTANT: 1, HOME: 2, WORK: 3 };
// Start- und Stoppart der Vorklimatisierung
const PRECOND_TYPE = { UNKNOWN: 0, IMMEDIATE: 1, DEPARTURE: 2, NOW: 3 };
// Fahrzeuge mit diesen Head-Units starten und stoppen die Vorklimatisierung immer als "jetzt".
const ALWAYS_NOW_HEAD_UNITS = new Set(['NTG7', 'GEN20XI2', 'GEN20XI3', 'GEN20XMAXI2']);
// Die übrigen bekommen wie in der App eine Abfahrtszeit eine Viertelstunde voraus.
const DEPARTURE_LEAD_MINUTES = 15;

const FINAL_STATES = new Set(['FINISHED', 'FAILED']);
const CAPABILITY_CACHE_MS = 10 * 60_000;
const DEFAULT_MAX_SOC_RANGE = { min: 50, max: 100, step: 10 };

const SelectedChargeProgram = root.lookupEnum('proto.SelectedChargeProgram');
const ChargeProgram = root.lookupEnum('proto.ChargeProgram');

const COMMAND_NAMES = ['maxSoc', 'chargeProgram', 'preconditioningStart', 'preconditioningStop'];

/** 'HOME_CHARGEPROGRAM' und 'home' werden zu 'HOME'. */
function normalizeProgram(program) {
  return String(program ?? '')
    .trim()
    .toUpperCase()
    .replace(/_?CHARGE_?PROGRAM$/, '');
}

/** Liest einen Parameter eines Befehls aus den Fähigkeiten des Fahrzeugs. */
function findParameter(command, name) {
  return (command?.parameters ?? []).find((parameter) => parameter.parameterName === name) ?? null;
}

function isActive(attribute) {
  if (!attribute || attribute.status !== 'VALID') return false;
  const { value } = attribute;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  return typeof value === 'string' && /(^|_)ACTIVE$/.test(value) && !/INACTIVE$/.test(value);
}

class Commands {
  /**
   * @param {object} options
   * @param {import('./rest').RestClient} options.rest
   * @param {import('./socket').MercedesSocket} options.socket
   * @param {Map<string, import('./vehicle-state').VehicleState>} options.vehicles
   * @param {(event: object) => void} [options.onStatus] wird bei jeder Statusmeldung aufgerufen
   * @param {string} [options.timeZone] Zeitzone des Fahrzeugs (für die Abfahrtszeit)
   * @param {number} [options.timeoutMs] Wartezeit auf die Bestätigung eines Befehls
   * @param {number} [options.stateWaitMs] Wartezeit auf den Fahrzeugzustand, wenn ein Befehl ihn braucht
   */
  constructor({
    rest,
    socket,
    vehicles,
    onStatus = () => {},
    timeZone,
    timeoutMs = 120_000,
    holdMs = 180_000,
    stateWaitMs = 15_000,
    connectTimeoutMs = 20_000,
  }) {
    this._rest = rest;
    this._socket = socket;
    this._vehicles = vehicles;
    this._onStatus = onStatus;
    this._timeZone = timeZone;
    this._timeoutMs = timeoutMs;
    this._holdMs = holdMs;
    this._stateWaitMs = stateWaitMs;
    this._connectTimeoutMs = connectTimeoutMs;

    this._capabilities = new Map();
    this._pending = new Map();
    this._busy = new Set();
  }

  /**
   * Was das Fahrzeug an Befehlen annimmt. Das Ergebnis wird zehn Minuten vorgehalten.
   * @returns {Promise<{commands: Map<string, object>, precondNow: boolean, headUnitType: string|null}>}
   */
  async capabilities(vin) {
    const cached = this._capabilities.get(vin);
    if (cached && Date.now() - cached.time < CAPABILITY_CACHE_MS) return cached.value;

    const [commandCapabilities, vehicleCapabilities] = await Promise.all([
      this._rest.getCommandCapabilities(vin),
      // Manche Fahrzeuge beantworten diese Abfrage mit einem Fehler; dann fehlen nur die Zusatzangaben.
      this._rest.getCapabilities(vin).catch(() => null),
    ]);
    const commands = new Map();
    for (const command of commandCapabilities?.commands ?? []) commands.set(command.commandName, command);
    const value = {
      commands,
      precondNow: vehicleCapabilities?.features?.precondNow === true,
      headUnitType: vehicleCapabilities?.vehicle?.headUnitType ?? null,
    };
    this._capabilities.set(vin, { time: Date.now(), value });
    return value;
  }

  /** Verwirft die vorgehaltenen Fähigkeiten, etwa nachdem der Server eine Änderung gemeldet hat. */
  invalidate(vin) {
    this._capabilities.delete(vin);
  }

  /** Namen der hier umgesetzten Befehle, die das Fahrzeug annimmt. */
  async available(vin) {
    const { commands } = await this.capabilities(vin);
    const has = (name) => commands.get(name)?.isAvailable === true;
    const result = [];
    if (has('CHARGING_CONFIGURE') || has('CHARGE_PROGRAM_CONFIGURE') || has('BATTERY_MAX_SOC_CONFIGURE')) {
      result.push('maxSoc');
    }
    if (has('CHARGE_PROGRAM_CONFIGURE')) result.push('chargeProgram');
    if (has('ZEV_PRECONDITIONING_START')) result.push('preconditioningStart');
    if (has('ZEV_PRECONDITIONING_STOP')) result.push('preconditioningStop');
    return result;
  }

  /**
   * Führt einen Befehl anhand seines Namens aus.
   * @param {string} vin
   * @param {'maxSoc'|'chargeProgram'|'preconditioningStart'|'preconditioningStop'} name
   * @param {object} [params] `maxSoc`: {value, program}; `chargeProgram`: {program, maxSoc}
   */
  execute(vin, name, params = {}) {
    switch (name) {
      case 'maxSoc':
        return this.setMaxSoc(vin, params.value, { program: params.program });
      case 'chargeProgram':
        return this.selectChargeProgram(vin, params.program, { maxSoc: params.maxSoc });
      case 'preconditioningStart':
        return this.startPreconditioning(vin);
      case 'preconditioningStop':
        return this.stopPreconditioning(vin);
      default:
        return Promise.reject(
          new CommandError(`Unbekannter Befehl "${name}". Möglich: ${COMMAND_NAMES.join(', ')}`, { code: 'INVALID' }),
        );
    }
  }

  /**
   * Setzt die Ladegrenze. Ohne `program` gilt das gerade gewählte Ladeprogramm,
   * damit der Befehl das Fahrzeug nicht auf ein anderes Programm umstellt.
   */
  setMaxSoc(vin, maxSoc, { program } = {}) {
    return this._run(vin, 'maxSoc', async () => {
      const { commands } = await this.capabilities(vin);
      const has = (name) => commands.get(name)?.isAvailable === true;
      if (!has('CHARGING_CONFIGURE') && !has('CHARGE_PROGRAM_CONFIGURE') && !has('BATTERY_MAX_SOC_CONFIGURE')) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl für die Ladegrenze an.', { code: 'UNSUPPORTED' });
      }
      const value = this._checkMaxSoc(maxSoc, commands);

      if (has('CHARGING_CONFIGURE')) {
        return { field: 'charging_configure', payload: { max_soc: { value } } };
      }
      const index = program === undefined ? await this._selectedProgram(vin) : this._programIndex(program, commands);
      return { field: 'charge_program_configure', payload: { charge_program: index, max_soc: { value } } };
    });
  }

  /**
   * Wählt ein Ladeprogramm ('DEFAULT', 'HOME', 'WORK', je nach Fahrzeug). Ohne
   * `maxSoc` bleibt die Ladegrenze dieses Programms unverändert.
   */
  selectChargeProgram(vin, program, { maxSoc } = {}) {
    return this._run(vin, 'chargeProgram', async () => {
      const { commands } = await this.capabilities(vin);
      if (commands.get('CHARGE_PROGRAM_CONFIGURE')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl für das Ladeprogramm an.', { code: 'UNSUPPORTED' });
      }
      const index = this._programIndex(program, commands);
      const payload = { charge_program: index };

      if (maxSoc !== undefined && maxSoc !== null && maxSoc !== '') {
        payload.max_soc = { value: this._checkMaxSoc(maxSoc, commands) };
      } else {
        // Die bisherige Grenze des Programms mitsenden, damit sie erhalten bleibt.
        const state = await this._waitForState(vin, false);
        const current = this._programMaxSoc(state, index);
        if (current !== null) payload.max_soc = { value: current };
      }
      return { field: 'charge_program_configure', payload };
    });
  }

  /** Startet die Vorklimatisierung. */
  startPreconditioning(vin) {
    return this._run(vin, 'preconditioningStart', async () => {
      const capabilities = await this.capabilities(vin);
      if (capabilities.commands.get('ZEV_PRECONDITIONING_START')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl zum Start der Vorklimatisierung an.', {
          code: 'UNSUPPORTED',
        });
      }
      if (this._alwaysNow(capabilities)) {
        return { field: 'zev_preconditioning_start', payload: { departure_time: 0, type: PRECOND_TYPE.NOW } };
      }
      // Fahrzeuge, die einen "jetzt"-Zustand melden, nehmen auch den "jetzt"-Start an.
      const state = await this._waitForState(vin, false);
      if (state?.get('precondNow')?.status === 'VALID') {
        return { field: 'zev_preconditioning_start', payload: { departure_time: 0, type: PRECOND_TYPE.NOW } };
      }
      const departure = (wallClock(new Date(), this._timeZone).minutes + DEPARTURE_LEAD_MINUTES) % 1440;
      return {
        field: 'zev_preconditioning_start',
        payload: { departure_time: departure, type: PRECOND_TYPE.DEPARTURE },
      };
    });
  }

  /** Stoppt die Vorklimatisierung. */
  stopPreconditioning(vin) {
    return this._run(vin, 'preconditioningStop', async () => {
      const capabilities = await this.capabilities(vin);
      if (capabilities.commands.get('ZEV_PRECONDITIONING_STOP')?.isAvailable !== true) {
        throw new CommandError('Das Fahrzeug nimmt keinen Befehl zum Stopp der Vorklimatisierung an.', {
          code: 'UNSUPPORTED',
        });
      }
      let type = PRECOND_TYPE.NOW;
      if (!this._alwaysNow(capabilities)) {
        // Auf älteren Head-Units muss eine laufende Abfahrts-Vorklimatisierung als solche gestoppt werden.
        const state = await this._waitForState(vin, false);
        if (isActive(state?.get('precondActive'))) type = PRECOND_TYPE.DEPARTURE;
        else if (isActive(state?.get('precondNow'))) type = PRECOND_TYPE.NOW;
        else type = PRECOND_TYPE.UNKNOWN;
      }
      return { field: 'zev_preconditioning_stop', payload: { type } };
    });
  }

  /**
   * Verarbeitet die Statusmeldungen des Servers zu gesendeten Befehlen
   * (Inhalt von `apptwin_command_status_updates_by_vin`).
   */
  handleStatusUpdates(data) {
    for (const [vin, byVin] of Object.entries(data?.updates_by_vin ?? {})) {
      for (const status of Object.values(byVin?.updates_by_pid ?? {})) {
        const state = status.state ?? 'UNKNOWN_COMMAND_STATE';
        const errors = (status.errors ?? []).map(({ code, message }) => ({ code: code ?? '', message: message ?? '' }));
        const pending = this._findPending(vin, status.request_id);
        const event = {
          vin,
          command: pending?.name ?? null,
          requestId: status.request_id || pending?.requestId || null,
          state,
          type: status.type ?? null,
          processId: status.process_id ?? null,
          timestamp: status.timestamp_in_ms ?? null,
          errors,
        };
        this._onStatus(event);

        if (!pending || !FINAL_STATES.has(state)) continue;
        if (state === 'FINISHED') {
          pending.resolve(event);
        } else {
          const detail = errors.map((error) => [error.code, error.message].filter(Boolean).join(': ')).join('; ');
          pending.reject(
            new CommandError(`Das Fahrzeug hat den Befehl abgelehnt${detail ? `: ${detail}` : '.'}`, {
              code: 'FAILED',
              errors,
              requestId: event.requestId,
            }),
          );
        }
      }
    }
  }

  _findPending(vin, requestId) {
    if (requestId && this._pending.has(requestId)) return this._pending.get(requestId);
    // Meldungen ohne Anfrage-ID gehören zum einzigen offenen Befehl dieses Fahrzeugs.
    if (!requestId) {
      const candidates = [...this._pending.values()].filter((pending) => pending.vin === vin);
      if (candidates.length === 1) return candidates[0];
    }
    return null;
  }

  /**
   * Gemeinsamer Ablauf aller Befehle: Verbindung sicherstellen, Befehl bauen,
   * senden und auf das Ergebnis warten. Je Fahrzeug läuft höchstens ein Befehl.
   */
  async _run(vin, name, build) {
    if (!vin) throw new CommandError('Für einen Befehl wird die VIN des Fahrzeugs benötigt.', { code: 'INVALID' });
    if (this._busy.has(vin)) {
      throw new CommandError('Für dieses Fahrzeug läuft bereits ein Befehl.', { code: 'BUSY' });
    }
    this._busy.add(vin);
    const requestId = crypto.randomUUID();
    try {
      // Die Verbindung bleibt offen, bis die Bestätigung da ist.
      this._socket.hold(this._holdMs);
      try {
        await this._socket.ensureConnected(this._connectTimeoutMs);
      } catch (error) {
        throw new CommandError(error.message, { code: 'NOT_CONNECTED' });
      }
      const { field, payload } = await build();

      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const seconds = Math.round(this._timeoutMs / 1000);
          reject(
            new CommandError(
              `Keine Bestätigung innerhalb von ${seconds} s. Der Befehl kann trotzdem noch ausgeführt werden.`,
              { code: 'TIMEOUT', requestId },
            ),
          );
        }, this._timeoutMs);
        const settle = (callback) => (value) => {
          clearTimeout(timer);
          callback(value);
        };
        this._pending.set(requestId, { vin, name, requestId, resolve: settle(resolve), reject: settle(reject) });
      });

      try {
        this._socket.send(encodeClientMessage({ commandRequest: { vin, request_id: requestId, [field]: payload } }));
      } catch (error) {
        this._pending.get(requestId)?.reject(new CommandError(error.message, { code: 'NOT_CONNECTED' }));
      }
      const event = await result;
      return { command: name, vin, requestId, state: event.state, type: event.type, timestamp: event.timestamp };
    } finally {
      this._pending.delete(requestId);
      this._busy.delete(vin);
      if (this._pending.size === 0) this._socket.release();
    }
  }

  _alwaysNow({ precondNow, headUnitType }) {
    return precondNow || ALWAYS_NOW_HEAD_UNITS.has(headUnitType);
  }

  /** Prüft die Ladegrenze gegen den Bereich, den das Fahrzeug nennt (sonst 50–100 % in Zehnerschritten). */
  _checkMaxSoc(maxSoc, commands) {
    const parameter =
      findParameter(commands.get('CHARGE_PROGRAM_CONFIGURE'), 'MAX_SOC') ??
      findParameter(commands.get('BATTERY_MAX_SOC_CONFIGURE'), 'MAX_SOC');
    const range = {
      min: Number(parameter?.minValue ?? DEFAULT_MAX_SOC_RANGE.min),
      max: Number(parameter?.maxValue ?? DEFAULT_MAX_SOC_RANGE.max),
      step: Number(parameter?.steps ?? DEFAULT_MAX_SOC_RANGE.step) || 1,
    };
    const value = typeof maxSoc === 'string' && maxSoc.trim() !== '' ? Number(maxSoc) : maxSoc;
    const valid =
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= range.min &&
      value <= range.max &&
      (value - range.min) % range.step === 0;
    if (!valid) {
      const steps = range.step > 1 ? ` in Schritten von ${range.step}` : '';
      throw new CommandError(
        `Ungültige Ladegrenze "${maxSoc}". Erlaubt sind ${range.min} bis ${range.max} %${steps}.`,
        { code: 'INVALID' },
      );
    }
    return value;
  }

  /** Wandelt den Namen eines Ladeprogramms in seinen Wert und prüft ihn gegen die erlaubten Programme. */
  _programIndex(program, commands) {
    const name = normalizeProgram(program);
    const allowed = (findParameter(commands.get('CHARGE_PROGRAM_CONFIGURE'), 'CHARGE_PROGRAM')?.allowedEnums ?? []).map(
      normalizeProgram,
    );
    const known = Object.hasOwn(CHARGE_PROGRAMS, name);
    if (!known || (allowed.length > 0 && !allowed.includes(name))) {
      const choices = allowed.length > 0 ? allowed : Object.keys(CHARGE_PROGRAMS);
      throw new CommandError(`Unbekanntes Ladeprogramm "${program}". Möglich: ${choices.join(', ')}`, {
        code: 'INVALID',
      });
    }
    return CHARGE_PROGRAMS[name];
  }

  /** Wert des gerade gewählten Ladeprogramms; wartet dafür auf den Fahrzeugzustand. */
  async _selectedProgram(vin) {
    const state = await this._waitForState(vin, true);
    const selected = state.value('selectedChargeProgram');
    const index = typeof selected === 'number' ? selected : SelectedChargeProgram.values[selected];
    if (index === undefined) {
      throw new CommandError(
        'Das gewählte Ladeprogramm ist nicht bekannt. Bitte das Programm ausdrücklich angeben.',
        { code: 'NO_STATE' },
      );
    }
    return index;
  }

  _programMaxSoc(state, index) {
    const programs = state?.value('chargePrograms');
    if (!Array.isArray(programs)) return null;
    const entry =
      programs.find(
        (program) => (program.charge_program === undefined ? 0 : ChargeProgram.values[program.charge_program]) === index,
      ) ?? programs[index];
    return typeof entry?.max_soc === 'number' ? entry.max_soc : null;
  }

  /**
   * Liefert den Zustand des Fahrzeugs. Nach einem frischen Verbindungsaufbau
   * trifft er erst kurz darauf ein, deshalb wird einen Moment gewartet.
   */
  async _waitForState(vin, required) {
    const deadline = Date.now() + this._stateWaitMs;
    for (;;) {
      const state = this._vehicles.get(vin);
      if (state) return state;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (required) {
      throw new CommandError('Der Zustand des Fahrzeugs ist noch nicht bekannt; der Befehl wurde nicht gesendet.', {
        code: 'NO_STATE',
      });
    }
    return null;
  }
}

module.exports = { Commands, COMMAND_NAMES, CHARGE_PROGRAMS, normalizeProgram };
