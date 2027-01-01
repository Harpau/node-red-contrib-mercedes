'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VehicleState, summarizeEv, canonicalKey } = require('../lib/vehicle-state');
const { PushMessage, decodePushMessage, toPlainObject } = require('../lib/proto');

const VIN = 'TESTVIN0000000001';
const TZ = 'Europe/Berlin';
// Dienstag, 15.12.2026, 22:00 Uhr in Berlin
const NOW = new Date('2026-12-15T21:00:00Z');

// Zeitstempel der Testattribute (1797350000,5 s nach 1970)
const DATA_TIMESTAMP = '2026-12-15T15:53:20.500Z';

const meta = (status) => ({
  timestamp: { seconds: 1797350000, nanos: 500000000 },
  ...(status ? { status } : {}),
});

/**
 * Vollständiges Update im neuen Format, in der Form eines echten Mitschnitts
 * (geparkt, kein Kabel). Standardwerte wie `false` oder der erste
 * Enum-Wert fehlen, weil proto3 sie nicht überträgt.
 */
function idleStatusUpdate() {
  return {
    fin_or_vin: VIN,
    full_update: true,
    soc: { value: 78, metadata: meta(), unit: 'PERCENT', display_value: '78' },
    max_soc: { metadata: meta('VALUE_NOT_AVAILABLE'), unit: 'PERCENT' },
    rangeelectric: { value: 267, metadata: meta(), unit: 'KILOMETERS', display_value: '267' },
    chargingstatus: { value: 'CHARGINGSTATUS_CHARGE_CABLE_UNPLUGGED', metadata: meta() },
    chargingactive: { metadata: meta() },
    charging_power: { metadata: meta('VALUE_INVALID') },
    endofchargetime: { metadata: meta('VALUE_INVALID'), unit: 'T24H' },
    endof_charge_time_weekday: { metadata: meta('VALUE_INVALID') },
    selected_charge_program: { metadata: meta() },
    charge_programs: {
      value: [
        { max_soc: 80 },
        { charge_program: 'INSTANT_CHARGE_PROGRAM', max_soc: 100 },
        { charge_program: 'HOME_CHARGE_PROGRAM', max_soc: 90 },
        { charge_program: 'WORK_CHARGE_PROGRAM', max_soc: 70 },
      ],
      metadata: meta(),
    },
    ignitionstate: { metadata: meta() },
    charge_coupler_a_c_status: { value: 'CHARGE_COUPLER_STATUS_NOT_PLUGGED_VEHICLE_SIDE', metadata: meta() },
    charge_coupler_d_c_status: { value: 'CHARGE_COUPLER_STATUS_NOT_PLUGGED_VEHICLE_SIDE', metadata: meta() },
    odo: { value: 12345, metadata: meta(), unit: 'KILOMETERS', display_value: '12345' },
  };
}

/** Teilupdate: Kabel gesteckt, lädt mit 10,8 kW. */
function chargingStatusUpdate(extra = {}) {
  return {
    fin_or_vin: VIN,
    chargingactive: { value: true, metadata: meta() },
    // CHARGINGSTATUS_CHARGING und PLUGGED_BOTH_SIDES sind die ersten Enum-Werte und fehlen deshalb.
    chargingstatus: { metadata: meta() },
    charge_coupler_a_c_status: { metadata: meta() },
    charging_power: { value: 10.8, metadata: meta() },
    ...extra,
  };
}

function stateFrom(...updates) {
  const state = new VehicleState(VIN);
  for (const update of updates) state.applyStatus(update);
  return state;
}

const summarize = (state) => summarizeEv(state, { now: NOW, timeZone: TZ });

// Lade- und Grunddaten des Zustands; die weiteren Werte prüft vehicle-details.test.js.
const BASE_FIELDS = [
  'vin',
  'soc',
  'maxSoc',
  'rangeKm',
  'chargingActive',
  'chargingStatus',
  'chargingPowerKw',
  'endOfCharge',
  'minutesRemaining',
  'pluggedIn',
  'selectedChargeProgram',
  'odometerKm',
  'ignition',
  'dataTimestamp',
];
const baseFields = (ev) => Object.fromEntries(BASE_FIELDS.map((key) => [key, ev[key]]));

/** Schickt ein Update im alten Format durch die echte Kodierung, wie es vom Server käme. */
function vepUpdate(update) {
  const data = Buffer.from(
    PushMessage.encode(PushMessage.fromObject({ vepUpdates: { sequence_number: 1, updates: { [VIN]: update } } })).finish(),
  );
  return toPlainObject(decodePushMessage(data).message).vepUpdates.updates[VIN];
}

test('canonicalKey wandelt die Namen des neuen Formats in die des alten', () => {
  assert.equal(canonicalKey('soc'), 'soc');
  assert.equal(canonicalKey('charging_power'), 'chargingPower');
  assert.equal(canonicalKey('charge_coupler_a_c_status'), 'chargeCouplerACStatus');
  assert.equal(canonicalKey('endof_charge_time_weekday'), 'endofChargeTimeWeekday');
  assert.equal(canonicalKey('tire_press_meas_timestamp'), 'lastTirepressureTimestamp');
});

test('geparktes Fahrzeug ohne Kabel (neues Format)', () => {
  const state = stateFrom(idleStatusUpdate());
  const { lastUpdate, ...ev } = summarize(state);

  assert.deepEqual(baseFields(ev), {
    vin: VIN,
    soc: 78,
    // Nicht direkt gemeldet, sondern aus dem gewählten Ladeprogramm (DEFAULT).
    maxSoc: 80,
    rangeKm: 267,
    chargingActive: false,
    chargingStatus: 'CHARGE_CABLE_UNPLUGGED',
    chargingPowerKw: null,
    endOfCharge: null,
    minutesRemaining: null,
    pluggedIn: false,
    selectedChargeProgram: 'DEFAULT',
    odometerKm: 12345,
    ignition: 'LOCK',
    dataTimestamp: DATA_TIMESTAMP,
  });
  assert.ok(Date.parse(lastUpdate) <= Date.now());
  assert.equal(state.format, 'status');
});

test('ausgelassene Standardwerte werden nur bei gültigem Status ergänzt', () => {
  const state = stateFrom(idleStatusUpdate());

  assert.deepEqual(state.get('chargingactive'), {
    value: false,
    status: 'VALID',
    timestamp: 1797350000500,
    unit: null,
    displayValue: null,
  });
  assert.equal(state.get('ignitionstate').value, 'IGNITIONSTATE_LOCK');
  assert.equal(state.get('chargingPower').value, null);
  assert.equal(state.get('chargingPower').status, 'INVALID');
  assert.equal(state.get('maxSoc').status, 'NOT_AVAILABLE');
  assert.equal(state.value('maxSoc'), null);
  assert.equal(state.value('gibtEsNicht'), null);
});

test('eine getrennte Datenverbindung fehlt als Standardwert und bleibt nicht auf verbunden stehen', () => {
  // mbapi2020 8387920: Beide Enums lassen ihren Wert 0 auf der Leitung weg.
  const state = stateFrom({
    fin_or_vin: VIN,
    full_update: true,
    vehicle_data_connection_state: { value: 'VEHICLE_DATA_CONNECTION_STATE_CONNECTED', metadata: meta() },
    tcu_connection_state_low_channel: { value: 'TCU_CONNECTION_STATE_LOW_CHANNEL_RECONNECTED', metadata: meta() },
  });
  assert.equal(state.label('vehicleDataConnectionState'), 'CONNECTED');

  const changed = state.applyStatus({
    fin_or_vin: VIN,
    vehicle_data_connection_state: { metadata: meta() },
    tcu_connection_state_low_channel: { metadata: meta() },
  });

  assert.deepEqual(changed.sort(), ['tcuConnectionStateLowChannel', 'vehicleDataConnectionState']);
  assert.equal(state.value('vehicleDataConnectionState'), 'VEHICLE_DATA_CONNECTION_STATE_DISCONNECTED');
  assert.equal(state.label('vehicleDataConnectionState'), 'DISCONNECTED');
  assert.equal(state.value('tcuConnectionStateLowChannel'), 'TCU_CONNECTION_STATE_LOW_CHANNEL_UNKNOWN');
  assert.equal(summarize(state).awake, false);
});

test('Teilupdates ergänzen den Stand und melden nur echte Änderungen', () => {
  const state = stateFrom(idleStatusUpdate());

  const changed = state.applyStatus({
    fin_or_vin: VIN,
    soc: { value: 79, metadata: meta(), unit: 'PERCENT' },
    rangeelectric: { value: 267, metadata: meta(), unit: 'KILOMETERS' },
  });

  assert.deepEqual(changed, ['soc']);
  const ev = summarize(state);
  assert.equal(ev.soc, 79);
  assert.equal(ev.rangeKm, 267);
  assert.equal(ev.maxSoc, 80);
  assert.equal(ev.chargingStatus, 'CHARGE_CABLE_UNPLUGGED');
});

test('ein vollständiges Update ersetzt den bisherigen Stand', () => {
  const state = stateFrom(idleStatusUpdate());

  const changed = state.applyStatus({
    fin_or_vin: VIN,
    full_update: true,
    soc: { value: 78, metadata: meta() },
  });

  assert.equal(state.attributes.size, 1);
  assert.ok(changed.includes('rangeelectric'));
  assert.ok(!changed.includes('soc'));
  assert.equal(summarize(state).rangeKm, null);
});

test('Laden mit Uhrzeit und Wochentag als Ladeende', () => {
  const state = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { value: 390, metadata: meta(), unit: 'T24H' },
      endof_charge_time_weekday: { value: 'WEEKDAY_WEDNESDAY', metadata: meta() },
    }),
  );
  const ev = summarize(state);

  assert.equal(ev.chargingActive, true);
  assert.equal(ev.chargingStatus, 'CHARGING');
  assert.equal(ev.chargingPowerKw, 10.8);
  assert.equal(ev.pluggedIn, true);
  // Mittwoch 06:30 Uhr in Berlin, also 8,5 Stunden nach Dienstag 22:00 Uhr
  assert.equal(ev.endOfCharge, '2026-12-16T05:30:00.000Z');
  assert.equal(ev.minutesRemaining, 510);
});

test('Laden an Wechselstrom in der Form eines echten Mitschnitts', () => {
  // Beim Laden fehlen die Werte von Ladestatus, Steckern, Verriegelung und Klappe:
  // Es sind jeweils die ersten Enum-Werte (CHARGING, PLUGGED_BOTH_SIDES, LOCKED, OPEN).
  const state = stateFrom({
    ...idleStatusUpdate(),
    chargingactive: { value: true, metadata: meta() },
    chargingstatus: { metadata: meta() },
    charge_coupler_a_c_status: { metadata: meta() },
    charge_coupler_d_c_status: { metadata: meta() },
    charge_coupler_d_c_lock_status: { metadata: meta() },
    charge_flap_d_c_status: { metadata: meta() },
    charging_power: { value: 4.099999999999994, metadata: meta() },
    endofchargetime: { value: 1125, metadata: meta(), unit: 'T24H', display_value: '18:45' },
    endof_charge_time_weekday: { value: 'WEEKDAY_WEDNESDAY', metadata: meta() },
  });
  // Mittwoch, 16.12.2026, 17:23:50 Uhr in Berlin
  const now = new Date('2026-12-16T16:23:50Z');
  const ev = summarizeEv(state, { now, timeZone: TZ });

  assert.equal(ev.chargingActive, true);
  assert.equal(ev.chargingStatus, 'CHARGING');
  assert.equal(ev.pluggedIn, true);
  assert.equal(state.value('chargeCouplerDCLockStatus'), 'CHARGE_COUPLER_LOCK_STATUS_LOCKED');
  assert.equal(state.value('chargeFlapDCStatus'), 'CHARGE_FLAP_STATUS_OPEN');
  // Das Rechenrauschen der gemeldeten Ladeleistung verschwindet.
  assert.equal(ev.chargingPowerKw, 4.1);
  // 18:45 Uhr am selben Tag
  assert.equal(ev.endOfCharge, '2026-12-16T17:45:00.000Z');
  assert.equal(ev.minutesRemaining, 81);

  state.applyStatus({ fin_or_vin: VIN, charging_power: { value: 10.400000000000006, metadata: meta() } });
  assert.equal(summarizeEv(state, { now, timeZone: TZ }).chargingPowerKw, 10.4);
});

test('nach Ladeende in der Form eines echten Mitschnitts', () => {
  // Das Kabel steckt noch. Ladeleistung und "lädt" fehlen als Standardwerte (0, false),
  // die Uhrzeit des Ladeendes ist ungültig.
  const state = stateFrom({
    ...idleStatusUpdate(),
    soc: { value: 80, metadata: meta(), unit: 'PERCENT', display_value: '80' },
    chargingstatus: { value: 'CHARGINGSTATUS_END_OF_CHARGE', metadata: meta() },
    chargingactive: { metadata: meta() },
    charging_power: { metadata: meta() },
    charge_coupler_a_c_status: { metadata: meta() },
    charge_coupler_d_c_status: { metadata: meta() },
  });
  const ev = summarize(state);

  assert.equal(ev.soc, 80);
  assert.equal(ev.chargingActive, false);
  assert.equal(ev.chargingStatus, 'END_OF_CHARGE');
  assert.equal(ev.chargingPowerKw, 0);
  assert.equal(ev.pluggedIn, true);
  assert.equal(ev.endOfCharge, null);
  assert.equal(ev.minutesRemaining, null);
});

test('Ladeende am selben Wochentag und um Mitternacht', () => {
  // Dienstag ist der zweite Enum-Wert, 22:45 Uhr liegt 45 Minuten nach der Bezugszeit.
  const sameDay = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { value: 1365, metadata: meta() },
      endof_charge_time_weekday: { value: 'WEEKDAY_TUESDAY', metadata: meta() },
    }),
  );
  assert.equal(summarize(sameDay).minutesRemaining, 45);

  // 00:00 Uhr am Mittwoch: Der Wert 0 fehlt in der Nachricht, der Status ist gültig.
  const midnight = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { metadata: meta() },
      endof_charge_time_weekday: { value: 'WEEKDAY_WEDNESDAY', metadata: meta() },
    }),
  );
  assert.equal(summarize(midnight).endOfCharge, '2026-12-15T23:00:00.000Z');
  assert.equal(summarize(midnight).minutesRemaining, 120);
});

test('ein überschrittenes Ladeende springt nach Mitternacht nicht um eine Woche', () => {
  // Ende laut Fahrzeug: Montag, 23:50 Uhr. Es lädt darüber hinaus weiter.
  const state = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { value: 1430, metadata: meta() },
      // Montag ist der erste Enum-Wert und fehlt deshalb als Wert.
      endof_charge_time_weekday: { metadata: meta() },
    }),
  );
  const at = (time) => {
    const { endOfCharge, minutesRemaining } = summarizeEv(state, { now: new Date(time), timeZone: TZ });
    return { endOfCharge, minutesRemaining };
  };
  const end = '2026-12-14T22:50:00.000Z';

  // Montag 23:45 Uhr, Montag 23:55 Uhr und Dienstag 00:05 Uhr in Berlin
  assert.deepEqual(at('2026-12-14T22:45:00Z'), { endOfCharge: end, minutesRemaining: 5 });
  assert.deepEqual(at('2026-12-14T22:55:00Z'), { endOfCharge: end, minutesRemaining: 0 });
  assert.deepEqual(at('2026-12-14T23:05:00Z'), { endOfCharge: end, minutesRemaining: 0 });
  // Ein Ende in drei Tagen bleibt in der Zukunft: Freitag 23:50 Uhr.
  assert.deepEqual(at('2026-12-18T22:50:00Z'), { endOfCharge: '2026-12-21T22:50:00.000Z', minutesRemaining: 4320 });
});

test('toObject liefert eine Kopie und lässt den Standort auf Wunsch weg', () => {
  const state = stateFrom(idleStatusUpdate(), {
    fin_or_vin: VIN,
    position_lat: { value: 48.5, metadata: meta() },
    position_long: { value: 9.25, metadata: meta() },
    position_heading: { value: 180, metadata: meta() },
    smart_charging_information: { value: { location_name: 'Zuhause' }, metadata: meta() },
  });

  const attributes = state.toObject();
  assert.equal(attributes.positionLat.value, 48.5);
  attributes.soc.value = -1;
  attributes.chargePrograms.value.length = 0;
  assert.equal(state.value('soc'), 78);
  assert.equal(summarize(state).maxSoc, 80);

  const withoutPosition = state.toObject({ position: false });
  assert.deepEqual(
    Object.keys(attributes).filter((key) => !(key in withoutPosition)).sort(),
    ['positionHeading', 'positionLat', 'positionLong', 'smartChargingInformation'],
  );
});

test('das Ladeende stimmt auch über eine Zeitumstellung hinweg', () => {
  const state = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { value: 360, metadata: meta() },
      endof_charge_time_weekday: { value: 'WEEKDAY_SUNDAY', metadata: meta() },
    }),
  );
  const at = (time) => summarizeEv(state, { now: new Date(time), timeZone: TZ }).endOfCharge;

  // Samstag 23:00 Uhr in Berlin, Ladeende Sonntag 06:00 Uhr: Beginn und Ende der Sommerzeit
  assert.equal(at('2027-03-27T22:00:00Z'), '2027-03-28T04:00:00.000Z');
  assert.equal(at('2027-10-30T21:00:00Z'), '2027-10-31T05:00:00.000Z');
});

test('ohne Wochentag gilt heute, bei vergangener Uhrzeit morgen', () => {
  const weekday = { endof_charge_time_weekday: { value: 'WEEKDAY_NOT_SET', metadata: meta() } };
  const today = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({ endofchargetime: { value: 1380, metadata: meta() }, ...weekday }),
  );
  assert.equal(summarize(today).minutesRemaining, 60);

  const tomorrow = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({ endofchargetime: { value: 390, metadata: meta() } }),
  );
  assert.equal(summarize(tomorrow).endOfCharge, '2026-12-16T05:30:00.000Z');
});

test('ein vorhergesagter Zeitpunkt hat Vorrang vor der Uhrzeit', () => {
  const state = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      endofchargetime: { value: 390, metadata: meta() },
      charging_prediction_max_soc: {
        value: { predicted_end_time: { seconds: 1797382800 }, predicted_electrical_energy_range: 410 },
        metadata: meta(),
      },
    }),
  );
  const ev = summarize(state);

  assert.equal(ev.endOfCharge, new Date(1797382800000).toISOString());
  assert.equal(ev.minutesRemaining, Math.round((1797382800000 - NOW.getTime()) / 60_000));
});

test('ohne Kabel oder nach Ladeende wird keine veraltete Uhrzeit gemeldet', () => {
  const unplugged = stateFrom(idleStatusUpdate(), {
    fin_or_vin: VIN,
    endofchargetime: { value: 390, metadata: meta() },
  });
  assert.equal(summarize(unplugged).endOfCharge, null);

  const finished = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      chargingactive: { metadata: meta() },
      chargingstatus: { value: 'CHARGINGSTATUS_END_OF_CHARGE', metadata: meta() },
      endofchargetime: { value: 390, metadata: meta() },
    }),
  );
  const ev = summarize(finished);
  assert.equal(ev.pluggedIn, true);
  assert.equal(ev.endOfCharge, null);
  assert.equal(ev.minutesRemaining, null);
});

test('Max SOC: direkter Wert, gewähltes Programm und unbekanntes Programm', () => {
  const direct = stateFrom(idleStatusUpdate(), {
    fin_or_vin: VIN,
    max_soc: { value: 85, metadata: meta(), unit: 'PERCENT' },
  });
  assert.equal(summarize(direct).maxSoc, 85);

  const home = stateFrom(idleStatusUpdate(), {
    fin_or_vin: VIN,
    selected_charge_program: { value: 'SELECTED_CHARGE_PROGRAM_HOME', metadata: meta() },
  });
  assert.equal(summarize(home).maxSoc, 90);
  assert.equal(summarize(home).selectedChargeProgram, 'HOME');

  const other = stateFrom(idleStatusUpdate(), {
    fin_or_vin: VIN,
    selected_charge_program: { value: 'SELECTED_CHARGE_PROGRAM_AC_EV_TIMER', metadata: meta() },
  });
  assert.equal(summarize(other).maxSoc, null);
});

test('der Steckerstatus fällt auf den Ladestatus zurück', () => {
  const state = new VehicleState(VIN);
  state.applyStatus({
    fin_or_vin: VIN,
    full_update: true,
    chargingstatus: { value: 'CHARGINGSTATUS_CHARGE_CABLE_UNPLUGGED', metadata: meta() },
  });
  assert.equal(summarize(state).pluggedIn, false);

  state.applyStatus({ fin_or_vin: VIN, full_update: true, soc: { value: 50, metadata: meta() } });
  assert.equal(summarize(state).pluggedIn, null);
});

test('neuere Modelle melden den Stecker über eine Liste der Ladebuchsen', () => {
  const plugged = (extra) => {
    const state = new VehicleState(VIN);
    state.applyStatus({ fin_or_vin: VIN, full_update: true, soc: { value: 50, metadata: meta() }, ...extra });
    return summarize(state).pluggedIn;
  };
  const inlets = (...couplers) => ({
    charge_inlets: {
      value: couplers.map((coupler, id) => ({ id, ...(coupler ? { coupler_state: coupler } : {}) })),
      metadata: meta(),
    },
  });
  const coupler = (value) => ({ value, metadata: meta() });

  assert.equal(plugged(inlets('CHARGE_INLETS_COUPLER_STATE_PLUGGED')), true);
  assert.equal(plugged(inlets('CHARGE_INLETS_COUPLER_STATE_VEHICLE_PLUGGED')), true);
  assert.equal(plugged(inlets('CHARGE_INLETS_COUPLER_STATE_VEHICLE_NOT_PLUGGED')), false);
  // Bei zwei Buchsen genügt ein gestecktes Kabel; ohne Kabel müssen beide frei sein.
  assert.equal(
    plugged(inlets('CHARGE_INLETS_COUPLER_STATE_VEHICLE_NOT_PLUGGED', 'CHARGE_INLETS_COUPLER_STATE_PLUGGED')),
    true,
  );
  assert.equal(
    plugged(inlets('CHARGE_INLETS_COUPLER_STATE_VEHICLE_NOT_PLUGGED', 'CHARGE_INLETS_COUPLER_STATE_DEFECT')),
    null,
  );
  // UNKNOWN ist der erste Enum-Wert und fehlt; auch eine leere Liste sagt nichts.
  assert.equal(plugged(inlets(undefined)), null);
  assert.equal(plugged(inlets()), null);

  // Der Ladestatus entscheidet weiterhin, wenn die Buchsen nichts melden.
  assert.equal(
    plugged({ ...inlets(undefined), chargingstatus: coupler('CHARGINGSTATUS_CHARGE_CABLE_UNPLUGGED') }),
    false,
  );
  // Melden die Steckerwerte ein Kabel, gilt es als gesteckt, auch wenn die Liste keines nennt.
  assert.equal(
    plugged({
      ...inlets('CHARGE_INLETS_COUPLER_STATE_VEHICLE_NOT_PLUGGED'),
      charge_coupler_a_c_status: coupler('CHARGE_COUPLER_STATUS_PLUGGED_VEHICLE_SIDE'),
    }),
    true,
  );
});

test('die vorhergesagte Reichweite gilt nur, solange geladen werden kann', () => {
  const prediction = (range) => ({
    charging_prediction_max_soc: {
      value: {
        predicted_end_time: { seconds: 1797377400 },
        ...(range === undefined ? {} : { predicted_electrical_energy_range: range }),
      },
      metadata: meta(),
    },
  });

  const charging = stateFrom(idleStatusUpdate(), chargingStatusUpdate(prediction(412)));
  assert.equal(summarize(charging).rangeAtEndOfChargeKm, 412);
  assert.equal(summarize(charging).endOfCharge, '2026-12-15T23:30:00.000Z');

  // Ohne Angabe gibt es keine Vorhersage.
  assert.equal(summarize(stateFrom(idleStatusUpdate(), chargingStatusUpdate(prediction()))).rangeAtEndOfChargeKm, null);
  assert.equal(summarize(stateFrom(idleStatusUpdate(), chargingStatusUpdate())).rangeAtEndOfChargeKm, null);

  // Nach Ladeende und ohne Kabel wäre der Wert veraltet.
  const finished = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({
      ...prediction(412),
      chargingstatus: { value: 'CHARGINGSTATUS_END_OF_CHARGE', metadata: meta() },
    }),
  );
  assert.equal(summarize(finished).rangeAtEndOfChargeKm, null);
  assert.equal(summarize(stateFrom({ ...idleStatusUpdate(), ...prediction(412) })).rangeAtEndOfChargeKm, null);
});

test('altes Format: Zahlen werden zu Enum-Namen, Entfernungen bleiben in Kilometern', () => {
  const state = new VehicleState(VIN);
  const changed = state.applyVep(
    vepUpdate({
      vin: VIN,
      full_update: true,
      attributes: {
        soc: { int_value: 64, timestamp_in_ms: 1797350000500, ratio_unit: 'PERCENT', display_value: '64' },
        // Die App zeigt Meilen an; der Wert kommt trotzdem in Kilometern.
        rangeelectric: { int_value: 100, distance_unit: 'MILES', display_value: '62' },
        odo: { int_value: 8514, distance_unit: 'MILES', display_value: '5290' },
        chargingactive: { bool_value: true },
        chargingstatus: { int_value: 0 },
        chargingPower: { double_value: 7.2 },
        selectedChargeProgram: { int_value: 2 },
        chargePrograms: {
          charge_programs_value: {
            charge_program_parameters: [
              { charge_program: 'DEFAULT_CHARGE_PROGRAM', max_soc: 80 },
              { charge_program: 'INSTANT_CHARGE_PROGRAM', max_soc: 100 },
              { charge_program: 'HOME_CHARGE_PROGRAM', max_soc: 90 },
            ],
          },
        },
        endofchargetime: { int_value: 390 },
        endofChargeTimeWeekday: { int_value: 2 },
        ignitionstate: { int_value: 4 },
        maxSoc: { nil_value: true, status: 4 },
        chargeCouplerACStatus: { int_value: 0 },
      },
    }),
  );
  const { lastUpdate, ...ev } = summarize(state);

  assert.equal(changed.length, 13);
  assert.equal(state.format, 'vep');
  assert.deepEqual(state.get('soc'), {
    value: 64,
    status: 'VALID',
    timestamp: 1797350000500,
    unit: 'PERCENT',
    displayValue: '64',
  });
  assert.equal(state.get('maxSoc').status, 'NOT_AVAILABLE');
  assert.deepEqual(baseFields(ev), {
    vin: VIN,
    soc: 64,
    maxSoc: 90,
    rangeKm: 100,
    chargingActive: true,
    chargingStatus: 'CHARGING',
    chargingPowerKw: 7.2,
    endOfCharge: '2026-12-16T05:30:00.000Z',
    minutesRemaining: 510,
    pluggedIn: true,
    selectedChargeProgram: 'HOME',
    odometerKm: 8514,
    ignition: 'ON',
    dataTimestamp: DATA_TIMESTAMP,
  });
});

test('Ladeende ohne Wert: Die Status 1, 3 und 4 löschen die zuletzt gemeldete Uhrzeit', () => {
  // Abgleich mit mbapi2020 61a64fe: Ältere Fahrzeuge senden endofchargetime ohne Wert,
  // solange sie nicht laden, mit 1 (nicht empfangen), 3 (ungültig) oder 4 (nicht verfügbar).
  // Die zuvor gemeldete Uhrzeit darf dann nicht stehen bleiben.
  const charging = {
    vin: VIN,
    full_update: true,
    attributes: {
      chargingactive: { bool_value: true },
      chargingstatus: { int_value: 0 },
      chargeCouplerACStatus: { int_value: 0 },
      endofchargetime: { int_value: 390 },
    },
  };
  for (const [status, name] of [
    [1, 'NOT_RECEIVED'],
    [3, 'INVALID'],
    [4, 'NOT_AVAILABLE'],
  ]) {
    const state = new VehicleState(VIN);
    state.applyVep(vepUpdate(charging));
    assert.equal(summarize(state).endOfCharge, '2026-12-16T05:30:00.000Z');

    const changed = state.applyVep(vepUpdate({ attributes: { endofchargetime: { nil_value: true, status } } }));

    assert.deepEqual(changed, ['endofchargetime'], `Status ${status}`);
    assert.equal(state.get('endofchargetime').status, name);
    assert.equal(state.get('endofchargetime').value, null);
    assert.equal(summarize(state).endOfCharge, null, `Status ${status}`);
    assert.equal(summarize(state).minutesRemaining, null, `Status ${status}`);
  }

  // Im neuen Format gilt dasselbe für einen Status ohne Wert.
  const state = stateFrom(
    idleStatusUpdate(),
    chargingStatusUpdate({ endofchargetime: { value: 390, metadata: meta() } }),
  );
  assert.equal(summarize(state).endOfCharge, '2026-12-16T05:30:00.000Z');
  state.applyStatus({ fin_or_vin: VIN, endofchargetime: { metadata: meta('VALUE_NOT_RECEIVED'), unit: 'T24H' } });
  assert.equal(summarize(state).endOfCharge, null);
});

test('altes Format: Teilupdates ergänzen den Stand', () => {
  const state = new VehicleState(VIN);
  state.applyVep(vepUpdate({ full_update: true, attributes: { soc: { int_value: 64 }, chargingactive: { bool_value: true } } }));

  const changed = state.applyVep(vepUpdate({ attributes: { soc: { int_value: 65 }, chargingactive: { bool_value: true } } }));

  assert.deepEqual(changed, ['soc']);
  assert.equal(state.value('soc'), 65);
  assert.equal(state.value('chargingactive'), true);
});
