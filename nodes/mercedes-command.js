'use strict';

const { COMMAND_NAMES } = require('../lib');
const { setDefaultTopic, withReason } = require('./common');

const FROM_MESSAGE = 'msg';
const SEAT_FIELDS = { frontLeft: 'seatFrontLeft', frontRight: 'seatFrontRight', rearLeft: 'seatRearLeft', rearRight: 'seatRearRight' };

const isEmpty = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
/** Eingetragener Wert des Nodes oder undefined, wenn das Feld leer ist. */
const configured = (value) => (isEmpty(value) ? undefined : String(value).trim());
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

module.exports = function (RED) {
  /**
   * Sendet einen Befehl an ein Fahrzeug, sobald eine Nachricht eintrifft, und
   * gibt das Ergebnis aus. Scheitert der Befehl, endet die Nachricht mit einem
   * Fehler, den ein Catch-Node abfangen kann.
   */
  function CommandNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const account = RED.nodes.getNode(config.account);
    const configuredVin = (config.vin || '').trim().toUpperCase();
    const configuredCommand = config.command === FROM_MESSAGE || COMMAND_NAMES.includes(config.command) ? config.command : 'maxSoc';
    // Im Node eingetragene Werte haben Vorrang vor denen der Nachricht. Kommt der Befehl aus der
    // Nachricht, zeigt der Dialog keine Werte an; was von einem früheren Befehl noch gespeichert
    // ist, gilt dann nicht.
    const values = configuredCommand === FROM_MESSAGE ? {} : config;
    const settings = {
      maxSoc: isEmpty(values.maxSoc) ? undefined : Number(values.maxSoc),
      program: configured(values.program),
      autoUnlock: configured(values.autoUnlock),
      temperature: configured(values.temperature),
      zone: configured(values.zone),
      time: configured(values.time),
      duration: configured(values.duration),
      enabled: configured(values.enabled),
      seats: Object.fromEntries(
        Object.entries(SEAT_FIELDS)
          .map(([seat, field]) => [seat, configured(values[field])])
          .filter(([, value]) => value !== undefined),
      ),
    };

    if (!account || typeof account.subscribe !== 'function') {
      node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.no-account') });
      return;
    }

    // Angenommene Nachrichten, deren Befehl noch nicht beendet ist, und wie viele davon warten
    let running = 0;
    let waiting = 0;
    let closed = false;
    // Verwirft beim Schließen des Nodes die Befehle, die noch nicht gesendet sind.
    const cancel = new AbortController();
    // true, solange der Status eine Störung der Verbindung zeigt und nicht einen Befehl
    let showsConnection = false;
    // Befehle brauchen die Live-Verbindung; das Abonnement startet sie.
    const unsubscribe = account.subscribe({
      connection(info) {
        if (running > 0) return;
        if (info.state === 'auth-required') {
          showsConnection = true;
          node.status({ fill: 'red', shape: 'ring', text: withReason(RED._('mercedes-command.status.auth-required'), info.error) });
        } else if (info.state === 'blocked') {
          showsConnection = true;
          node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-command.status.blocked') });
        } else if (info.state === 'connected' && showsConnection) {
          // Das Ergebnis eines Befehls bleibt stehen, nur die Störung verschwindet.
          showsConnection = false;
          node.status({});
        }
      },
    });

    /** Ohne eingetragene VIN gilt das Fahrzeug des Kontos, sofern es nur eines gibt. */
    async function resolveVin() {
      if (configuredVin) return configuredVin;
      let vehicles;
      try {
        vehicles = await account.getVehicles();
      } catch (error) {
        throw new Error(RED._('mercedes-command.errors.vehicles-failed', { error: error.message }));
      }
      if (vehicles.length === 1) return vehicles[0].vin;
      throw new Error(RED._(vehicles.length === 0 ? 'mercedes-command.errors.no-vehicle' : 'mercedes-command.errors.vin-required'));
    }

    /** Stellt die Parameter aus der Konfiguration des Nodes und der Nachricht zusammen. */
    function buildParams(name, msg) {
      const payload = msg.payload;
      const fromObject = isObject(payload) ? payload : {};
      // Einfacher Wert der Nachricht: Zahl, Text oder Ja/Nein
      const scalar = ['number', 'string', 'boolean'].includes(typeof payload) ? payload : undefined;

      switch (name) {
        case 'maxSoc':
          return { value: settings.maxSoc ?? fromObject.value ?? scalar, program: settings.program ?? fromObject.program };
        case 'chargeProgram':
          return {
            program: settings.program ?? fromObject.program ?? scalar,
            maxSoc: settings.maxSoc ?? fromObject.maxSoc,
            autoUnlock: settings.autoUnlock ?? fromObject.autoUnlock,
          };
        case 'temperature': {
          // Aus der Nachricht: eine Zahl, {temperature: 21} oder Zonen wie {frontLeft: 21, rearCenter: 20}
          const fromMessage = fromObject.temperature ?? (isObject(payload) ? payload : scalar);
          const value = settings.temperature ?? fromMessage;
          // Eine im Node gewählte Zone gilt für einen einzelnen Wert, nicht für eine Zonenliste.
          return { temperature: settings.zone && !isObject(value) && !isEmpty(value) ? { [settings.zone]: value } : value };
        }
        case 'preconditioningSeats':
          return { seats: { ...(isObject(fromObject.seats) ? fromObject.seats : fromObject), ...settings.seats } };
        case 'departureTime':
          return { time: settings.time ?? fromObject.time ?? scalar };
        case 'flashLights':
        case 'alarmStart':
          // Die Dauer ist freiwillig und kommt nur aus einem Objekt, damit der Zeitstempel
          // eines Inject-Nodes nicht als Dauer gilt.
          return { duration: settings.duration ?? fromObject.duration };
        case 'interiorProtection':
        case 'towProtection':
          return { enabled: settings.enabled ?? fromObject.enabled ?? scalar };
        default:
          return {};
      }
    }

    function showProgress() {
      const sending = running > waiting;
      const key = sending ? (waiting > 0 ? 'sending-more' : 'sending') : 'waiting';
      node.status({ fill: 'blue', shape: sending ? 'dot' : 'ring', text: RED._(`mercedes-command.status.${key}`, { waiting }) });
    }

    node.on('input', async (msg, send, done) => {
      const name = configuredCommand === FROM_MESSAGE ? msg.command : configuredCommand;
      let queued = false;
      const setQueued = (value) => {
        waiting += Number(value) - Number(queued);
        queued = value;
      };
      const progress = {
        signal: cancel.signal,
        onWaiting() {
          setQueued(true);
          showProgress();
        },
        onStart() {
          if (!queued) return;
          setQueued(false);
          showProgress();
        },
      };
      /** Zeigt das Ergebnis, sofern keine weiteren Befehle dieses Nodes offen sind. */
      const finish = (status) => {
        running -= 1;
        setQueued(false);
        if (running > 0) showProgress();
        else node.status(status);
      };

      running += 1;
      showsConnection = false;
      showProgress();
      try {
        if (!COMMAND_NAMES.includes(name)) {
          throw new Error(RED._('mercedes-command.errors.unknown-command', { command: String(name), commands: COMMAND_NAMES.join(', ') }));
        }
        const vin = await resolveVin();
        const result = await account.client.executeCommand(vin, name, buildParams(name, msg), progress);
        // Die Verbindung übersteht einen Deploy, dieser Node nicht. Status und Ausgänge
        // gehören dann schon seinem Nachfolger.
        if (closed) return;
        msg.payload = result;
        setDefaultTopic(msg, vin);
        finish({
          fill: 'green',
          shape: 'dot',
          text: RED._('mercedes-command.status.done', { time: new Date().toLocaleTimeString() }),
        });
        send(msg);
        done();
      } catch (error) {
        if (closed) {
          if (error.code === 'CANCELLED') node.warn(RED._('mercedes-command.errors.cancelled', { command: name }));
          return;
        }
        finish({ fill: 'red', shape: 'ring', text: withReason(RED._('mercedes-command.status.failed'), error.message) });
        done(error);
      }
    });

    node.on('close', () => {
      closed = true;
      cancel.abort();
      unsubscribe();
      node.status({});
    });
  }

  RED.nodes.registerType('mercedes-command', CommandNode);
};
