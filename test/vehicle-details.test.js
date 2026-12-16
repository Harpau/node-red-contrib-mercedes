'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VehicleState, summarizeEv, summarizeDetails, summarizePosition } = require('../lib/vehicle-state');
const { PushMessage, decodePushMessage, toPlainObject } = require('../lib/proto');

const VIN = 'TESTVIN0000000001';
const CORNERS = ['frontLeft', 'frontRight', 'rearLeft', 'rearRight'];

const meta = (status) => ({ timestamp: { seconds: 1797350000 }, ...(status ? { status } : {}) });
/** Gültiges Attribut. Ohne Wert steht es für den Standardwert, den proto3 nicht überträgt. */
const valid = (value, unit) => ({
  ...(value === undefined ? {} : { value }),
  metadata: meta(),
  ...(unit ? { unit } : {}),
});
const missing = (status = 'VALUE_NOT_AVAILABLE') => ({ metadata: meta(status) });

/**
 * Geparktes, verriegeltes Fahrzeug im neuen Format, in der Form eines echten
 * Mitschnitts: Die jeweils ersten Enum-Werte (LOCKED, CLOSED, GREEN, ...) und
 * `false` fehlen als Wert.
 */
function parkedUpdate(extra = {}) {
  return {
    fin_or_vin: VIN,
    full_update: true,
    doorlockstatusvehicle: valid('DOORLOCKSTATUSVEHICLE_EXTERNAL_LOCKED'),
    doorlockstatusfrontleft: valid(),
    doorlockstatusfrontright: valid(),
    doorlockstatusrearleft: valid(),
    doorlockstatusrearright: valid(),
    doorlockstatusdecklid: valid(),
    doorlockstatusgas: valid(),
    doorstatusfrontleft: valid(),
    doorstatusfrontright: valid(),
    doorstatusrearleft: valid(),
    doorstatusrearright: valid(),
    door_status_overall: valid('DOOR_STATUS_OVERALL_ALL_DOORS_CLOSED'),
    windowstatusfrontleft: valid('WINDOWSTATUS_COMPLETELY_CLOSED'),
    windowstatusfrontright: valid('WINDOWSTATUS_COMPLETELY_CLOSED'),
    windowstatusrearleft: valid('WINDOWSTATUS_COMPLETELY_CLOSED'),
    windowstatusrearright: valid('WINDOWSTATUS_COMPLETELY_CLOSED'),
    window_status_overall: valid('WINDOW_STATUS_OVERALL_CLOSED'),
    sunroofstatus: valid(),
    decklidstatus: valid(),
    engine_hood_status: valid(),
    parkbrakestatus: valid('PARKBRAKESTATUS_ENGAGED'),
    charge_flap_d_c_status: valid('CHARGE_FLAP_STATUS_CLOSED'),
    precond_now: valid(),
    precond_active: valid(),
    precond_state: valid({ precond_immediate_support: true }),
    theft_system_armed: valid(true),
    theft_alarm_active: valid(),
    last_theft_warning: valid({ seconds: 1790000000 }),
    last_theft_warning_reason: valid('LAST_THEFT_WARNING_REASON_DOOR_REAR_LEFT'),
    tirepressure_front_left: valid(242.5, 'KPA'),
    tirepressure_front_right: valid(240, 'KPA'),
    tirepressure_rear_left: valid(272.5, 'KPA'),
    tirepressure_rear_right: valid(270, 'KPA'),
    tirewarningsrdk: valid(),
    tirewarninglamp: valid(),
    tire_marker_front_left: valid(),
    tire_marker_front_right: valid(),
    tire_marker_rear_left: valid(),
    tire_marker_rear_right: valid(),
    warningbrakefluid: valid(),
    warningbrakeliningwear: valid(),
    warningwashwater: valid(),
    starter_battery_state: valid(),
    vehicle_data_connection_state: valid('VEHICLE_DATA_CONNECTION_STATE_CONNECTED'),
    distance_start: valid(12.5, 'KILOMETERS'),
    driven_time_start: valid(20),
    average_speed_start: valid(37.5, 'KM_PER_HOUR'),
    electricconsumptionstart: valid(24.3, 'KWH_PER_100KM'),
    distance_reset: valid(1500.4, 'KILOMETERS'),
    driven_time_reset: valid(2400),
    average_speed_reset: valid(41.2, 'KM_PER_HOUR'),
    electricconsumptionreset: valid(27.8, 'KWH_PER_100KM'),
    serviceintervaldays: valid(120),
    position_lat: valid(48.5),
    position_long: valid(9.25),
    position_heading: valid(180),
    ...extra,
  };
}

function stateFrom(...updates) {
  const state = new VehicleState(VIN);
  for (const update of updates) state.applyStatus(update);
  return state;
}

const details = (...updates) => summarizeDetails(stateFrom(...updates));
const each = (value) => Object.fromEntries(CORNERS.map((corner) => [corner, value]));

/** Schickt ein Update im alten Format durch die echte Kodierung, wie es vom Server käme. */
function vepState(attributes) {
  const data = Buffer.from(
    PushMessage.encode(
      PushMessage.fromObject({
        vepUpdates: { sequence_number: 1, updates: { [VIN]: { vin: VIN, full_update: true, attributes } } },
      }),
    ).finish(),
  );
  const state = new VehicleState(VIN);
  state.applyVep(toPlainObject(decodePushMessage(data).message).vepUpdates.updates[VIN]);
  return state;
}

test('geparkt und verriegelt: Sammelwerte und Einzelwerte', () => {
  assert.deepEqual(details(parkedUpdate()), {
    locked: true,
    lockStatus: 'EXTERNAL_LOCKED',
    locks: { ...each('LOCKED'), trunk: 'LOCKED', chargeFlap: 'LOCKED' },
    doorsClosed: true,
    doors: each('CLOSED'),
    windowsClosed: true,
    windows: each('COMPLETELY_CLOSED'),
    sunroofClosed: true,
    sunroof: 'CLOSED',
    trunkClosed: true,
    hoodClosed: true,
    parkingBrakeEngaged: true,
    chargeFlapClosed: true,
    secured: true,
    preconditioningActive: false,
    alarmArmed: true,
    alarmActive: false,
    lastAlarm: '2026-09-21T14:13:20.000Z',
    lastAlarmReason: 'DOOR_REAR_LEFT',
    tirePressure: { frontLeft: 2.43, frontRight: 2.4, rearLeft: 2.73, rearRight: 2.7 },
    tireWarning: false,
    warnings: { brakeFluid: false, brakeLiningWear: false, washWater: false },
    starterBattery: 'GREEN',
    awake: true,
    trip: {
      sinceStart: { distanceKm: 12.5, drivenMinutes: 20, averageSpeedKmh: 37.5, consumptionKwhPer100Km: 24.3 },
      sinceReset: { distanceKm: 1500.4, drivenMinutes: 2400, averageSpeedKmh: 41.2, consumptionKwhPer100Km: 27.8 },
    },
    serviceDays: 120,
  });
});

test('die weiteren Werte stehen im Fahrzeugzustand vor den Zeitstempeln', () => {
  const ev = summarizeEv(stateFrom(parkedUpdate()));
  const keys = Object.keys(ev);

  assert.equal(ev.locked, true);
  assert.equal(ev.secured, true);
  assert.deepEqual(keys.slice(-2), ['dataTimestamp', 'lastUpdate']);
  assert.ok(keys.indexOf('ignition') < keys.indexOf('locked'));
});

test('entriegelt: nur von außen oder innen verriegelt gilt als verriegelt', () => {
  const lockStatus = (value) => details(parkedUpdate({ doorlockstatusvehicle: valid(value) }));

  // UNLOCKED ist der erste Enum-Wert und fehlt deshalb als Wert.
  const unlocked = lockStatus(undefined);
  assert.equal(unlocked.locked, false);
  assert.equal(unlocked.lockStatus, 'UNLOCKED');
  assert.equal(unlocked.secured, false);

  assert.equal(lockStatus('DOORLOCKSTATUSVEHICLE_INTERNAL_LOCKED').locked, true);
  const selective = lockStatus('DOORLOCKSTATUSVEHICLE_SELECTIVE_UNLOCKED');
  assert.equal(selective.locked, false);
  assert.equal(selective.lockStatus, 'SELECTIVE_UNLOCKED');
});

test('offene Tür, offenes Fenster, Schiebedach, Kofferraum und Motorhaube', () => {
  const door = details(parkedUpdate(), {
    fin_or_vin: VIN,
    doorstatusfrontleft: valid('DOORSTATUS_OPEN'),
    // ANY_DOOR_OPEN ist der erste Enum-Wert.
    door_status_overall: valid(),
    doorlockstatusfrontleft: valid('DOORLOCKSTATUS_UNLOCKED'),
  });
  assert.equal(door.doorsClosed, false);
  assert.deepEqual(door.doors, { ...each('CLOSED'), frontLeft: 'OPEN' });
  assert.equal(door.locks.frontLeft, 'UNLOCKED');
  assert.equal(door.secured, false);

  const window = details(parkedUpdate(), {
    fin_or_vin: VIN,
    windowstatusrearright: valid('WINDOWSTATUS_AIRING_POSITION'),
    window_status_overall: valid('WINDOW_STATUS_OVERALL_AIRING'),
  });
  assert.equal(window.windowsClosed, false);
  assert.equal(window.windows.rearRight, 'AIRING_POSITION');
  assert.equal(window.secured, false);

  const sunroof = details(parkedUpdate({ sunroofstatus: valid('SUNROOFSTATUS_LIFTING_OPEN') }));
  assert.equal(sunroof.sunroofClosed, false);
  assert.equal(sunroof.sunroof, 'LIFTING_OPEN');
  assert.equal(sunroof.secured, false);

  const trunk = details(parkedUpdate({ decklidstatus: valid('DOORSTATUS_OPEN') }));
  assert.equal(trunk.trunkClosed, false);
  assert.equal(trunk.secured, false);

  const hood = details(parkedUpdate({ engine_hood_status: valid('ENGINE_HOOD_STATUS_OPEN') }));
  assert.equal(hood.hoodClosed, false);
  assert.equal(hood.secured, false);

  // NOT_ENGAGED ist der erste Enum-Wert.
  assert.equal(details(parkedUpdate({ parkbrakestatus: valid() })).parkingBrakeEngaged, false);
});

test('die Ladeklappe steht beim Laden offen, das Fahrzeug bleibt gesichert', () => {
  // OPEN ist der erste Enum-Wert.
  const charging = details(parkedUpdate({ charge_flap_d_c_status: valid() }));
  assert.equal(charging.chargeFlapClosed, false);
  assert.equal(charging.secured, true);

  // Mit zwei Klappen müssen beide geschlossen sein.
  const twoFlaps = (acStatus) =>
    details(parkedUpdate({ charge_flap_a_c_status: valid(acStatus) })).chargeFlapClosed;
  assert.equal(twoFlaps('CHARGE_FLAP_STATUS_CLOSED'), true);
  assert.equal(twoFlaps('CHARGE_FLAP_STATUS_FLAP_PRESSED'), false);
});

test('ohne Schiebedach und ohne Gesamtwerte zählen die Einzelwerte', () => {
  const result = details(
    parkedUpdate({
      sunroofstatus: missing(),
      door_status_overall: missing(),
      window_status_overall: missing(),
    }),
  );
  assert.equal(result.sunroofClosed, null);
  assert.equal(result.sunroof, null);
  assert.equal(result.doorsClosed, true);
  assert.equal(result.windowsClosed, true);
  // Ein nicht gemeldetes Schiebedach verhindert "gesichert" nicht.
  assert.equal(result.secured, true);

  const open = details(
    parkedUpdate({
      door_status_overall: missing(),
      window_status_overall: missing(),
      doorstatusrearleft: valid('DOORSTATUS_OPEN'),
      windowstatusfrontright: valid('WINDOWSTATUS_COMPLETELY_OPENED'),
    }),
  );
  assert.equal(open.doorsClosed, false);
  assert.equal(open.windowsClosed, false);

  // Fehlt ein Einzelwert und ist keiner offen, bleibt der Sammelwert unbekannt.
  const partial = details(parkedUpdate({ door_status_overall: missing(), doorstatusrearleft: missing() }));
  assert.equal(partial.doorsClosed, null);
  assert.equal(partial.secured, null);
});

test('ohne Daten sind alle Werte null', () => {
  const result = summarizeDetails(new VehicleState(VIN));

  assert.equal(result.locked, null);
  assert.equal(result.doorsClosed, null);
  assert.equal(result.windowsClosed, null);
  assert.equal(result.chargeFlapClosed, null);
  assert.equal(result.secured, null);
  assert.equal(result.preconditioningActive, null);
  assert.equal(result.tireWarning, null);
  assert.equal(result.awake, null);
  assert.equal(result.lastAlarm, null);
  assert.deepEqual(result.doors, each(null));
  assert.deepEqual(result.tirePressure, each(null));
  assert.deepEqual(result.warnings, { brakeFluid: null, brakeLiningWear: null, washWater: null });
  assert.deepEqual(result.trip.sinceStart, {
    distanceKm: null,
    drivenMinutes: null,
    averageSpeedKmh: null,
    consumptionKwhPer100Km: null,
  });
});

test('altes Format: Zahlen und Wahrheitswerte ergeben dieselben Namen', () => {
  const state = vepState({
    doorlockstatusvehicle: { int_value: 2 },
    doorlockstatusfrontleft: { bool_value: false },
    doorlockstatusfrontright: { bool_value: true },
    doorlockstatusdecklid: { bool_value: false },
    doorstatusfrontleft: { bool_value: false },
    doorstatusfrontright: { bool_value: false },
    doorstatusrearleft: { bool_value: true },
    doorstatusrearright: { bool_value: false },
    doorStatusOverall: { int_value: 0 },
    windowstatusfrontleft: { int_value: 2 },
    windowstatusfrontright: { int_value: 2 },
    windowstatusrearleft: { int_value: 1 },
    windowstatusrearright: { int_value: 2 },
    windowStatusOverall: { int_value: 0 },
    sunroofstatus: { int_value: 0 },
    decklidstatus: { bool_value: false },
    engineHoodStatus: { bool_value: false },
    parkbrakestatus: { bool_value: true },
    chargeFlapDCStatus: { int_value: 1 },
    precondActive: { bool_value: true },
    theftSystemArmed: { bool_value: true },
    theftAlarmActive: { bool_value: false },
    lastTheftWarning: { int_value: 1790000000 },
    lastTheftWarningReason: { int_value: 0 },
    tirepressureFrontLeft: { double_value: 36.3, pressure_unit: 'PSI' },
    tirewarningsrdk: { int_value: 2 },
    warningwashwater: { bool_value: true },
    warningbrakefluid: { bool_value: false },
    starterBatteryState: { int_value: 1 },
    vehicleDataConnectionState: { int_value: 0 },
  });
  const result = summarizeDetails(state);

  assert.equal(result.locked, true);
  assert.equal(result.lockStatus, 'EXTERNAL_LOCKED');
  assert.equal(result.locks.frontLeft, 'LOCKED');
  assert.equal(result.locks.frontRight, 'UNLOCKED');
  assert.equal(result.locks.trunk, 'LOCKED');
  assert.equal(result.locks.chargeFlap, null);
  assert.deepEqual(result.doors, { ...each('CLOSED'), rearLeft: 'OPEN' });
  assert.equal(result.doorsClosed, false);
  assert.equal(result.windows.rearLeft, 'COMPLETELY_OPENED');
  assert.equal(result.windowsClosed, false);
  assert.equal(result.sunroofClosed, true);
  assert.equal(result.trunkClosed, true);
  assert.equal(result.hoodClosed, true);
  assert.equal(result.parkingBrakeEngaged, true);
  assert.equal(result.chargeFlapClosed, true);
  assert.equal(result.secured, false);
  assert.equal(result.preconditioningActive, true);
  assert.equal(result.alarmArmed, true);
  assert.equal(result.alarmActive, false);
  assert.equal(result.lastAlarm, '2026-09-21T14:13:20.000Z');
  assert.equal(result.lastAlarmReason, null);
  assert.equal(result.tirePressure.frontLeft, 2.5);
  assert.equal(result.tireWarning, true);
  assert.equal(result.warnings.washWater, true);
  assert.equal(result.warnings.brakeFluid, false);
  assert.equal(result.starterBattery, 'YELLOW');
  assert.equal(result.awake, false);
});

test('die Vorklimatisierung gilt als laufend, sobald ein Wert es meldet', () => {
  const active = (extra) => details(parkedUpdate(extra)).preconditioningActive;

  assert.equal(active({}), false);
  assert.equal(active({ precond_now: valid('PRECOND_NOW_ACTIVE') }), true);
  assert.equal(active({ precond_active: valid(true) }), true);
  assert.equal(active({ precond_state: valid({ activation_state: true, precond_immediate_support: true }) }), true);
  assert.equal(active({ precond_now: missing(), precond_active: missing(), precond_state: missing() }), null);
});

test('ohne Alarm gibt es keinen Auslöser und keinen Zeitpunkt', () => {
  const result = details(
    // NO_ALARM ist der erste Enum-Wert.
    parkedUpdate({ last_theft_warning: missing('VALUE_INVALID'), last_theft_warning_reason: valid() }),
  );
  assert.equal(result.lastAlarm, null);
  assert.equal(result.lastAlarmReason, null);

  assert.equal(details(parkedUpdate({ theft_alarm_active: valid(true) })).alarmActive, true);
});

test('Reifendruck: Einheiten werden in bar umgerechnet, jede Warnung zählt', () => {
  const units = details(
    parkedUpdate({
      tirepressure_front_left: valid(2.4, 'BAR'),
      tirepressure_front_right: valid(36.3, 'PSI'),
      tirepressure_rear_left: valid(260),
      tirepressure_rear_right: missing(),
    }),
  );
  assert.deepEqual(units.tirePressure, { frontLeft: 2.4, frontRight: 2.5, rearLeft: 2.6, rearRight: null });

  const warning = (extra) => details(parkedUpdate(extra)).tireWarning;
  assert.equal(warning({ tirewarningsrdk: valid('TIREWARNINGSRDK_LOW_PRESSURE') }), true);
  assert.equal(warning({ tirewarninglamp: valid('TIREWARNINGLAMP_CONSTANT_LIGHT') }), true);
  assert.equal(warning({ tire_marker_rear_left: valid('TIRE_MARKER_SOFT_WARNING') }), true);
});

test('Warnungen und Starterbatterie', () => {
  const result = details(
    parkedUpdate({
      warningbrakefluid: valid(true),
      warningbrakeliningwear: missing('VALUE_NOT_RECEIVED'),
      warningwashwater: valid('WARNINGWASHWATER_TRIGGERED'),
      starter_battery_state: valid('STARTER_BATTERY_STATE_RED'),
    }),
  );
  assert.deepEqual(result.warnings, { brakeFluid: true, brakeLiningWear: null, washWater: true });
  assert.equal(result.starterBattery, 'RED');
});

test('wach oder im Ruhezustand', () => {
  // DISCONNECTED ist der erste Enum-Wert.
  assert.equal(details(parkedUpdate({ vehicle_data_connection_state: valid() })).awake, false);
  assert.equal(details(parkedUpdate({ vehicle_data_connection_state: missing() })).awake, null);
});

test('Fahrtdaten: Meilen und andere Verbrauchseinheiten werden umgerechnet', () => {
  const trip = details(
    parkedUpdate({
      distance_start: valid(10, 'MILES'),
      average_speed_start: valid(30, 'M_PER_HOUR'),
      electricconsumptionstart: valid(4, 'KM_PER_KWH'),
      distance_reset: valid(100, 'MILES'),
      average_speed_reset: missing(),
      electricconsumptionreset: valid(40, 'KWH_PER_100MI'),
    }),
  ).trip;

  assert.deepEqual(trip.sinceStart, {
    distanceKm: 16.1,
    drivenMinutes: 20,
    averageSpeedKmh: 48.3,
    consumptionKwhPer100Km: 25,
  });
  assert.deepEqual(trip.sinceReset, {
    distanceKm: 160.9,
    drivenMinutes: 2400,
    averageSpeedKmh: null,
    consumptionKwhPer100Km: 24.9,
  });

  // Meilen je kWh und eine Einheit ohne Umrechnung
  const consumption = (value, unit) =>
    details(parkedUpdate({ electricconsumptionstart: valid(value, unit) })).trip.sinceStart.consumptionKwhPer100Km;
  assert.equal(consumption(2.5, 'M_PER_KWH'), 24.9);
  assert.equal(consumption(90, 'MPGE'), null);
});

test('der Standort erscheint nur auf Wunsch', () => {
  const state = stateFrom(parkedUpdate());

  assert.equal('position' in summarizeEv(state), false);
  assert.equal('position' in summarizeDetails(state), false);
  assert.deepEqual(summarizeEv(state, { position: true }).position, { latitude: 48.5, longitude: 9.25, heading: 180 });

  const withoutHeading = stateFrom(parkedUpdate({ position_heading: missing() }));
  assert.deepEqual(summarizePosition(withoutHeading), { latitude: 48.5, longitude: 9.25, heading: null });

  const unknown = stateFrom(parkedUpdate({ position_lat: missing('VALUE_INVALID') }));
  assert.equal(summarizeEv(unknown, { position: true }).position, null);
});
