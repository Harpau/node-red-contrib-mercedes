'use strict';

// Felder des Fahrzeugzustands, deren Änderung eine neue Nachricht auslöst.
// Zeitstempel und die verbleibenden Minuten zählen nicht dazu.
const COMPARED_FIELDS = [
  'soc',
  'maxSoc',
  'rangeKm',
  'chargingActive',
  'chargingStatus',
  'chargingPowerKw',
  'endOfCharge',
  'rangeAtEndOfChargeKm',
  'pluggedIn',
  'cableLocked',
  'chargingPowerLimitKw',
  'chargingRestrictions',
  'chargingError',
  'batteryConditioningActive',
  'selectedChargeProgram',
  'odometerKm',
  'ignition',
  'locked',
  'lockStatus',
  'locks',
  'doorsClosed',
  'doors',
  'windowsClosed',
  'windows',
  'sunroofClosed',
  'sunroof',
  'trunkClosed',
  'hoodClosed',
  'parkingBrakeEngaged',
  'chargeFlapClosed',
  'secured',
  'preconditioningActive',
  'preconditioningError',
  'targetTemperature',
  'preconditioningSeats',
  'departureTime',
  'departureTimeMode',
  'alarmArmed',
  'alarmActive',
  'lastAlarm',
  'lastAlarmReason',
  'interiorProtectionSelected',
  'interiorProtectionActive',
  'towProtectionSelected',
  'towProtectionActive',
  'tirePressure',
  'tireWarning',
  'warnings',
  'starterBattery',
  'awake',
  'trip',
  'serviceDays',
  'serviceKm',
  'position',
];

// Einige Felder sind Objekte (Türen, Reifendruck, ...); sie werden nach Inhalt verglichen.
const sameField = (a, b) => a === b || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));

const OUTPUT_MODES = ['change', 'update', 'request'];
// Im normalen Betrieb wechselt die Verbindung ständig zwischen diesen Zuständen.
const HEALTHY_STATES = new Set(['connected', 'waiting', 'connecting']);

module.exports = function (RED) {
  // Ein gemeinsamer Listener für alle Nodes, die auf das Ende eines Deploys warten
  const waitingForStart = new Set();
  let listening = false;
  function afterStart(callback) {
    if (!listening) {
      listening = true;
      RED.events.once('flows:started', () => {
        listening = false;
        const callbacks = [...waitingForStart];
        waitingForStart.clear();
        for (const run of callbacks) run();
      });
    }
    waitingForStart.add(callback);
    return () => waitingForStart.delete(callback);
  }

  /**
   * Gibt den Zustand eines Fahrzeugs aus: bei Änderungen, bei jedem Update
   * oder auf Anfrage durch eine eingehende Nachricht.
   */
  function VehicleNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const account = RED.nodes.getNode(config.account);
    const vin = (config.vin || '').trim().toUpperCase();
    const mode = OUTPUT_MODES.includes(config.output) ? config.output : 'change';
    const withAttributes = Boolean(config.attributes);
    // Der Standort wird nur ausgegeben, wenn er im Node eingeschaltet ist.
    const withPosition = Boolean(config.position);

    if (!account || typeof account.subscribe !== 'function') {
      node.status({ fill: 'red', shape: 'ring', text: RED._('mercedes-vehicle.status.no-account') });
      return;
    }

    const matches = (candidate) => !vin || candidate === vin;
    const getEv = (eventVin) => account.client.getEvState(eventVin, { position: withPosition });

    /**
     * Fahrzeuge, von denen das Konto schon Daten hat, das zuletzt gemeldete zuerst. Die
     * Verbindung übersteht einen Deploy, deshalb beginnt dieser Node nicht bei null.
     */
    const knownStates = () =>
      [...account.client.vehicles.values()]
        .filter((state) => matches(state.vin) && state.lastUpdate !== null)
        .sort((a, b) => b.lastUpdate - a.lastUpdate);

    const lastSent = new Map();
    let connection = account.connection;
    const [newest] = knownStates();
    let latest = newest ? getEv(newest.vin) : null;
    let shownStatus = '';

    function describe(ev) {
      const show = (value) => (value === null || value === undefined ? '–' : value);
      let text = `${show(ev.soc)} % · ${show(ev.rangeKm)} km`;
      if (ev.chargingActive) text += ` · ${show(ev.chargingPowerKw)} kW`;
      return text;
    }

    function updateStatus() {
      let status;
      if (connection.state === 'auth-required') {
        status = { fill: 'red', shape: 'ring', text: RED._('mercedes-vehicle.status.auth-required') };
      } else if (connection.state === 'blocked') {
        status = { fill: 'red', shape: 'ring', text: RED._('mercedes-vehicle.status.blocked') };
      } else if (connection.error && connection.state !== 'connected') {
        // Der letzte Verbindungsversuch ist gescheitert; die Werte wären veraltet.
        status = { fill: 'yellow', shape: 'ring', text: RED._('mercedes-vehicle.status.error') };
      } else if (latest && HEALTHY_STATES.has(connection.state)) {
        status = { fill: 'green', shape: 'dot', text: describe(latest) };
      } else if (connection.state === 'stopped') {
        status = { fill: 'grey', shape: 'ring', text: RED._('mercedes-vehicle.status.stopped') };
      } else {
        status = { fill: 'yellow', shape: 'ring', text: RED._('mercedes-vehicle.status.waiting') };
      }
      // Nur echte Änderungen melden, damit Status-Nodes nicht bei jedem Verbindungswechsel auslösen.
      const key = JSON.stringify(status);
      if (key !== shownStatus) {
        shownStatus = key;
        node.status(status);
      }
    }

    /**
     * Jede Nachricht bekommt eigene Kopien. Was ein Flow daran ändert, wirkt sich weder auf
     * den Vergleich mit dem nächsten Update noch auf andere Nodes desselben Kontos aus.
     */
    function fill(msg, ev, state) {
      msg.payload = structuredClone(ev);
      if (msg.topic === undefined) msg.topic = ev.vin;
      if (withAttributes) msg.attributes = state.toObject({ position: withPosition });
      return msg;
    }

    /** Gibt den Stand eines Fahrzeugs aus, im Modus "bei Änderung" nur, wenn sich ein Wert geändert hat. */
    function publish(eventVin, ev, state) {
      if (mode === 'request') return;
      const previous = lastSent.get(eventVin);
      const changed = COMPARED_FIELDS.filter((field) =>
        previous ? !sameField(previous[field], ev[field]) : ev[field] !== undefined,
      );
      if (mode === 'change' && changed.length === 0) return;
      lastSent.set(eventVin, ev);
      node.send(fill({ changed }, ev, state));
    }

    const unsubscribe = account.subscribe({
      connection(info) {
        connection = info;
        updateStatus();
      },
      vehicle({ vin: eventVin, ev: summary, state }) {
        if (!matches(eventVin)) return;
        const ev = withPosition ? getEv(eventVin) : summary;
        latest = ev;
        updateStatus();
        publish(eventVin, ev, state);
      },
    });

    // Auf einer weitergeführten Verbindung sendet Mercedes keinen vollständigen Stand mehr. Der
    // Flow bekommt ihn deshalb nach dem Deploy von hier, sobald alle Nodes gestartet sind.
    const cancelStart = afterStart(() => {
      if (connection.error || !HEALTHY_STATES.has(connection.state)) return;
      for (const state of knownStates()) {
        if (!lastSent.has(state.vin)) publish(state.vin, getEv(state.vin), state);
      }
    });

    node.on('input', (msg, send, done) => {
      const states = [...account.client.vehicles.values()].filter((state) => matches(state.vin));
      if (states.length === 0) {
        done(new Error(RED._('mercedes-vehicle.errors.no-data')));
        return;
      }
      // Bei mehreren Fahrzeugen bekommt jedes eine eigene Kopie der Nachricht. Die
      // Kopien entstehen vor dem Befüllen, damit keine das Topic einer anderen erbt.
      const outputs = states.map((state, index) => (index === 0 ? msg : RED.util.cloneMessage(msg)));
      states.forEach((state, index) => {
        send(fill(outputs[index], getEv(state.vin), state));
      });
      done();
    });

    node.on('close', () => {
      cancelStart();
      unsubscribe();
      node.status({});
    });
  }

  RED.nodes.registerType('mercedes-vehicle', VehicleNode);
};

module.exports.COMPARED_FIELDS = COMPARED_FIELDS;
