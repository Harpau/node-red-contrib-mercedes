'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VehicleState,
  summarizeEv,
  summarizeDetails,
  summarizeCharging,
  summarizePosition,
} = require('../lib/vehicle-state');
const { PushMessage, decodePushMessage, toPlainObject } = require('../lib/proto');

const VIN = 'TESTVIN0000000001';
const CORNERS = ['frontLeft', 'frontRight', 'rearLeft', 'rearRight'];

const meta = (status) => ({ timestamp: { seconds: 1797350000 }, ...(status ? { status } : {}) });
/**
 * Gültiges Attribut. Ohne Wert steht es für den Standardwert, den proto3 nicht überträgt.
 * Die Einheit gehört zum Anzeigetext, nicht zum Wert.
 */
const valid = (value, unit, displayValue) => ({
  ...(value === undefined ? {} : { value }),
  metadata: meta(),
  ...(unit ? { unit } : {}),
  ...(displayValue === undefined ? {} : { display_value: displayValue }),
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
    precond_error: valid(),
    precond_now_error: valid(),
    // FRONT_LEFT ist der erste Enum-Wert und fehlt deshalb als Zone.
    temperature_points: valid([
      { temperature: { value: 21, unit: 'CELSIUS', display_value: '21.0' } },
      { zone: 'FRONT_RIGHT', temperature: { value: 20.5, unit: 'CELSIUS', display_value: '20.5' } },
      { zone: 'REAR_CENTER', temperature: { value: 19, unit: 'CELSIUS', display_value: '19.0' } },
    ]),
    precond_seat_front_left: valid('PRECOND_SEAT_ON'),
    precond_seat_front_right: valid(),
    precond_seat_rear_left: valid(),
    precond_seat_rear_right: valid(),
    departuretime: valid(-1, 'T24H'),
    departure_time_mode: valid(),
    interior_protection_sensor_status: valid('PROTECTION_SENSOR_STATUS_ACTIVE'),
    tow_protection_sensor_status: valid('PROTECTION_SENSOR_STATUS_ACTIVE'),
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
    serviceintervaldistance: valid(8500, 'KILOMETERS'),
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
    preconditioningError: null,
    targetTemperature: { frontLeft: 21, frontRight: 20.5, rearCenter: 19 },
    preconditioningSeats: { frontLeft: true, frontRight: false, rearLeft: false, rearRight: false },
    departureTime: null,
    departureTimeMode: 'INACTIVE',
    alarmArmed: true,
    alarmActive: false,
    lastAlarm: '2026-09-21T14:13:20.000Z',
    lastAlarmReason: 'DOOR_REAR_LEFT',
    interiorProtectionSelected: true,
    interiorProtectionActive: true,
    towProtectionSelected: true,
    towProtectionActive: true,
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
    serviceKm: 8500,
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

test('neuere Modelle melden die Ladeklappen als Liste', () => {
  const flaps = (...positions) =>
    details(
      parkedUpdate({
        charge_flap_d_c_status: missing(),
        charge_flaps: valid(positions.map((position, id) => ({ id, ...(position ? { position_state: position } : {}) }))),
      }),
    ).chargeFlapClosed;

  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_CLOSED'), true);
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_OPEN'), false);
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_FLAP_PRESSED'), false);
  // Mit zwei Klappen müssen beide geschlossen sein.
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_CLOSED', 'CHARGE_FLAPS_POSITION_STATE_CLOSED'), true);
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_CLOSED', 'CHARGE_FLAPS_POSITION_STATE_OPEN'), false);
  // DEFAULT ist der erste Enum-Wert und fehlt; er sagt wie UNKNOWN nichts über die Klappe.
  assert.equal(flaps(undefined), null);
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_UNKNOWN'), null);
  assert.equal(flaps('CHARGE_FLAPS_POSITION_STATE_CLOSED', 'CHARGE_FLAPS_POSITION_STATE_UNKNOWN'), null);
  // Eine leere Liste und ein nicht gemeldeter Wert ergeben ebenfalls nichts.
  assert.equal(flaps(), null);
  assert.equal(details(parkedUpdate({ charge_flap_d_c_status: missing(), charge_flaps: missing() })).chargeFlapClosed, null);

  // Das Fahrzeug bleibt mit offener Ladeklappe gesichert.
  const open = details(
    parkedUpdate({
      charge_flap_d_c_status: missing(),
      charge_flaps: valid([{ position_state: 'CHARGE_FLAPS_POSITION_STATE_OPEN' }]),
    }),
  );
  assert.equal(open.secured, true);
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
  assert.equal(result.preconditioningError, null);
  assert.deepEqual(result.targetTemperature, {});
  assert.deepEqual(result.preconditioningSeats, each(null));
  assert.equal(result.departureTime, null);
  assert.equal(result.departureTimeMode, null);
  assert.equal(result.interiorProtectionSelected, null);
  assert.equal(result.interiorProtectionActive, null);
  assert.equal(result.towProtectionSelected, null);
  assert.equal(result.towProtectionActive, null);
  assert.equal(result.serviceKm, null);
  assert.deepEqual(summarizeCharging(new VehicleState(VIN)), {
    cableLocked: null,
    chargingPowerLimitKw: null,
    chargingRestrictions: null,
    chargingError: null,
    batteryConditioningActive: null,
  });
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
    tirepressureFrontLeft: { double_value: 250, pressure_unit: 'PSI', display_value: '36.3' },
    tirewarningsrdk: { int_value: 2 },
    warningwashwater: { bool_value: true },
    warningbrakefluid: { bool_value: false },
    starterBatteryState: { int_value: 1 },
    vehicleDataConnectionState: { int_value: 0 },
    tirewarningsprw: { int_value: 0 },
    precondNowError: { int_value: 6 },
    precondSeatFrontLeft: { bool_value: true },
    precondSeatFrontRight: { int_value: 0 },
    departuretime: { int_value: 405 },
    departureTimeMode: { int_value: 1 },
    interiorProtectionSensorStatus: { int_value: 1 },
    towProtectionSensorStatus: { int_value: 0 },
    serviceintervaldistance: { int_value: 5000, distance_unit: 'MILES', display_value: '3107' },
    chargingPowerEcoLimit: { int_value: 7 },
    chargingErrorDetails: { int_value: 18 },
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
  assert.equal(result.preconditioningError, 'OPEN_WINDOWS_DOORS');
  assert.deepEqual(result.preconditioningSeats, { frontLeft: true, frontRight: false, rearLeft: null, rearRight: null });
  assert.equal(result.departureTime, '06:45');
  assert.equal(result.departureTimeMode, 'ADHOC_ACTIVE');
  assert.equal(result.interiorProtectionSelected, false);
  assert.equal(result.interiorProtectionActive, false);
  assert.equal(result.towProtectionSelected, true);
  assert.equal(result.towProtectionActive, false);
  assert.equal(result.serviceKm, 5000);
  const charging = summarizeCharging(state);
  assert.equal(charging.chargingPowerLimitKw, 7);
  assert.equal(charging.chargingError, 'REPLUG_CHARGING_CABLE');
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

test('altes Format: Listen und zusammengesetzte Werte stehen unter eigenen Schlüsseln', () => {
  const state = vepState({
    temperaturePoints: {
      temperature_points_value: {
        temperature_points: [
          { zone: 'frontLeft', temperature: 72, temperature_display_value: '72' },
          { zone: 'frontRight', temperature: 68, temperature_display_value: '68' },
        ],
      },
      temperature_unit: 'FAHRENHEIT',
    },
    chargeFlaps: { charge_flaps: { entries: [{ id: 1, position_state: 'CHARGE_FLAPS_POSITION_STATE_OPEN' }] } },
    chargeInlets: {
      charge_inlets: {
        entries: [
          {
            id: 1,
            coupler_state: 'CHARGE_INLETS_COUPLER_STATE_PLUGGED',
            lock_state: 'CHARGE_INLETS_LOCK_STATE_LOCKED',
          },
        ],
      },
    },
    chargingPowerRestriction: {
      charging_power_restrictions: {
        charging_power_restriction: ['CHARGING_POWER_RESTRICTION_REDUCED_DUE_TO_CUSTOMER_SETTING'],
      },
    },
    hvBatteryPrecondState: { hv_battery_precond_state: { discharging: 'DISCHARGING_HEATING_ACTIVE' } },
    chargingPredictionMaxSoc: {
      charging_prediction_soc: { predicted_end_time: { seconds: 1797400000 }, predicted_electrical_energy_range: 412 },
    },
  });
  const ev = summarizeEv(state);

  // 72 °F und 68 °F
  assert.deepEqual(ev.targetTemperature, { frontLeft: 22, frontRight: 20 });
  assert.equal(ev.chargeFlapClosed, false);
  assert.equal(ev.pluggedIn, true);
  assert.equal(ev.cableLocked, true);
  assert.deepEqual(ev.chargingRestrictions, ['REDUCED_DUE_TO_CUSTOMER_SETTING']);
  assert.equal(ev.batteryConditioningActive, true);
  assert.equal(ev.rangeAtEndOfChargeKm, 412);

  // Eine leere Liste fehlt im alten Format ganz; der Wert gilt trotzdem als gemeldet.
  const empty = vepState({ chargingPowerRestriction: { charging_power_restrictions: {} } });
  assert.deepEqual(summarizeCharging(empty).chargingRestrictions, []);
});

test('die Vorklimatisierung gilt als laufend, sobald ein Wert es meldet', () => {
  const active = (extra) => details(parkedUpdate(extra)).preconditioningActive;

  assert.equal(active({}), false);
  assert.equal(active({ precond_now: valid('PRECOND_NOW_ACTIVE') }), true);
  assert.equal(active({ precond_active: valid(true) }), true);
  assert.equal(active({ precond_state: valid({ activation_state: true, precond_immediate_support: true }) }), true);
  assert.equal(active({ precond_now: missing(), precond_active: missing(), precond_state: missing() }), null);
});

test('Zieltemperaturen je Zone in Grad Celsius', () => {
  const temperatures = (points) => details(parkedUpdate({ temperature_points: points })).targetTemperature;
  const point = (zone, value, extra = {}) => ({
    ...(zone ? { zone } : {}),
    temperature: { value, unit: 'CELSIUS', ...extra },
  });

  assert.deepEqual(temperatures(valid([point(undefined, 22), point('REAR_2_LEFT', 18.5)])), {
    frontLeft: 22,
    rear2Left: 18.5,
  });
  // Zeigt die App Fahrenheit an, bleibt ein Wert in Celsius unverändert.
  assert.deepEqual(
    temperatures(valid([point('FRONT_RIGHT', 21.5, { unit: 'FAHRENHEIT', display_value: '71' })])),
    { frontRight: 21.5 },
  );
  // Kommt der Wert selbst in Fahrenheit, wird er umgerechnet und auf halbe Grad gerundet.
  assert.deepEqual(temperatures(valid([point('FRONT_RIGHT', 71, { unit: 'FAHRENHEIT' })])), { frontRight: 21.5 });
  // Eine Zone ohne gültige Temperatur fehlt.
  assert.deepEqual(
    temperatures(
      valid([point(undefined, 22), point('FRONT_RIGHT', 0, { metadata: { status: 'VALUE_NOT_AVAILABLE' } })]),
    ),
    { frontLeft: 22 },
  );
  assert.deepEqual(temperatures(valid()), {});
  assert.deepEqual(temperatures(missing()), {});
});

test('Sitzheizung der Vorklimatisierung je Sitz', () => {
  const result = details(
    parkedUpdate({
      precond_seat_front_left: valid(),
      precond_seat_front_right: valid('PRECOND_SEAT_ON'),
      precond_seat_rear_left: valid('PRECOND_SEAT_ON'),
      precond_seat_rear_right: missing(),
    }),
  );
  assert.deepEqual(result.preconditioningSeats, { frontLeft: false, frontRight: true, rearLeft: true, rearRight: null });
});

test('die Abfahrtszeit erscheint nur, wenn sie eingeschaltet ist', () => {
  const departure = (minutes, mode) => {
    const result = details(parkedUpdate({ departuretime: minutes, departure_time_mode: mode }));
    return [result.departureTime, result.departureTimeMode];
  };

  assert.deepEqual(departure(valid(450, 'T24H'), valid('DEPARTURE_TIME_MODE_ADHOC_ACTIVE')), ['07:30', 'ADHOC_ACTIVE']);
  assert.deepEqual(departure(valid(1385, 'T24H'), valid('DEPARTURE_TIME_MODE_WEEKLYSET_ACTIVE')), [
    '23:05',
    'WEEKLYSET_ACTIVE',
  ]);
  // 0 ist der Standardwert und fehlt: Mitternacht.
  assert.deepEqual(departure(valid(undefined, 'T24H'), valid('DEPARTURE_TIME_MODE_ADHOC_ACTIVE')), [
    '00:00',
    'ADHOC_ACTIVE',
  ]);
  // Ausgeschaltet: INACTIVE ist der erste Enum-Wert; eine noch gemeldete Uhrzeit zählt nicht.
  assert.deepEqual(departure(valid(-1, 'T24H'), valid()), [null, 'INACTIVE']);
  assert.deepEqual(departure(valid(450, 'T24H'), valid()), [null, 'INACTIVE']);
  // Ohne gemeldeten Modus gilt die Uhrzeit.
  assert.deepEqual(departure(valid(450, 'T24H'), missing()), ['07:30', null]);
  assert.deepEqual(departure(missing('VALUE_INVALID'), valid('DEPARTURE_TIME_MODE_ADHOC_ACTIVE')), [null, 'ADHOC_ACTIVE']);
});

test('ein Fehler der Vorklimatisierung wird mit Namen gemeldet', () => {
  const error = (extra) => details(parkedUpdate(extra)).preconditioningError;

  assert.equal(error({}), null);
  assert.equal(error({ precond_error: valid('PRECOND_ERROR_ENERGY_BUDGET_LOW') }), 'ENERGY_BUDGET_LOW');
  // Der Fehler des sofortigen Starts hat Vorrang.
  assert.equal(
    error({
      precond_error: valid('PRECOND_ERROR_ENERGY_BUDGET_LOW'),
      precond_now_error: valid('PRECOND_ERROR_OPEN_WINDOWS_DOORS'),
    }),
    'OPEN_WINDOWS_DOORS',
  );
  assert.equal(error({ precond_error: missing(), precond_now_error: missing() }), null);
});

test('Innenraum- und Abschleppschutz: gewählt und überwachend', () => {
  const interior = (extra) => {
    const result = details(parkedUpdate(extra));
    return [result.interiorProtectionSelected, result.interiorProtectionActive];
  };
  const sensor = (value) => ({ interior_protection_sensor_status: value });

  assert.deepEqual(interior(sensor(valid('PROTECTION_SENSOR_STATUS_ACTIVE'))), [true, true]);
  // NOT_ACTIVE_BUT_SELECTED ist der erste Enum-Wert: gewählt, aber das Fahrzeug überwacht gerade nicht.
  assert.deepEqual(interior(sensor(valid())), [true, false]);
  assert.deepEqual(interior(sensor(valid('PROTECTION_SENSOR_STATUS_NOT_ACTIVE_NOT_SELECTED'))), [false, false]);
  assert.deepEqual(interior(sensor(valid('PROTECTION_SENSOR_STATUS_PROCESSING'))), [null, null]);
  assert.deepEqual(interior(sensor(missing())), [null, null]);

  // Neuere Modelle melden Auswahl und Aktivierung getrennt (DESELETED und OFF sind die ersten Enum-Werte).
  const separate = (selection, activation) =>
    interior({
      ...sensor(missing()),
      interior_protection_selection_status: selection,
      interior_protection_activation_status: activation,
    });
  assert.deepEqual(
    separate(valid('INTERIOR_PROTECTION_SELECTION_STATUS_SELECTED'), valid('PROTECTION_ACTIVATION_STATUS_ON')),
    [true, true],
  );
  assert.deepEqual(separate(valid('INTERIOR_PROTECTION_SELECTION_STATUS_SELECTED'), valid()), [true, false]);
  assert.deepEqual(separate(valid(), valid()), [false, false]);
  assert.deepEqual(
    separate(valid('INTERIOR_PROTECTION_SELECTION_STATUS_SELECTED'), valid('PROTECTION_ACTIVATION_STATUS_INIT')),
    [true, null],
  );

  // Der Abschleppschutz wird unabhängig vom Innenraumschutz gemeldet.
  const tow = details(
    parkedUpdate({ tow_protection_sensor_status: valid('PROTECTION_SENSOR_STATUS_NOT_ACTIVE_NOT_SELECTED') }),
  );
  assert.equal(tow.towProtectionSelected, false);
  assert.equal(tow.towProtectionActive, false);
  assert.equal(tow.interiorProtectionSelected, true);
});

test('Kabelverriegelung aus Steckerwerten oder Ladebuchsen', () => {
  const locked = (extra) => summarizeCharging(stateFrom(parkedUpdate(extra))).cableLocked;
  const inlets = (...locks) => ({
    charge_inlets: valid(locks.map((lock, id) => ({ id, ...(lock ? { lock_state: lock } : {}) }))),
  });

  assert.equal(locked({}), null);
  // LOCKED ist der erste Enum-Wert. Fahrzeuge mit gemeinsamer Buchse melden die
  // Verriegelung auch beim Laden an Wechselstrom über den Gleichstromwert.
  assert.equal(locked({ charge_coupler_d_c_lock_status: valid() }), true);
  assert.equal(locked({ charge_coupler_d_c_lock_status: valid('CHARGE_COUPLER_LOCK_STATUS_UNLOCKED') }), false);
  assert.equal(locked({ charge_coupler_d_c_lock_status: valid('CHARGE_COUPLER_LOCK_STATUS_NOT_CLEAR') }), null);
  assert.equal(
    locked({
      charge_coupler_a_c_lock_status: valid(),
      charge_coupler_d_c_lock_status: valid('CHARGE_COUPLER_LOCK_STATUS_UNLOCKED'),
    }),
    true,
  );

  assert.equal(locked(inlets('CHARGE_INLETS_LOCK_STATE_LOCKED')), true);
  assert.equal(locked(inlets('CHARGE_INLETS_LOCK_STATE_UNLOCKED')), false);
  assert.equal(locked(inlets('CHARGE_INLETS_LOCK_STATE_UNLOCKED', 'CHARGE_INLETS_LOCK_STATE_LOCKED')), true);
  // UNKNOWN ist der erste Enum-Wert und fehlt.
  assert.equal(locked(inlets(undefined)), null);
  assert.equal(locked(inlets('CHARGE_INLETS_LOCK_STATE_LOCK_STATE_NOT_CLEAR')), null);
  assert.equal(locked(inlets('CHARGE_INLETS_LOCK_STATE_NOT_AVAILABLE')), null);
});

test('Begrenzung der Ladeleistung und ihre Gründe', () => {
  const charging = (extra) => summarizeCharging(stateFrom(parkedUpdate(extra)));

  const limited = charging({
    charging_power_eco_limit: valid(11),
    charging_power_restriction: valid([
      'CHARGING_POWER_RESTRICTION_ECO_CHARGING_ACTIVE',
      'CHARGING_POWER_RESTRICTION_REDUCED_DUE_TO_CUSTOMER_SETTING',
    ]),
  });
  assert.equal(limited.chargingPowerLimitKw, 11);
  assert.deepEqual(limited.chargingRestrictions, ['ECO_CHARGING_ACTIVE', 'REDUCED_DUE_TO_CUSTOMER_SETTING']);

  // Ohne Begrenzung: 0 als Grenze (fehlt als Standardwert) und keine Gründe.
  const free = charging({
    charging_power_eco_limit: valid(),
    charging_power_restriction: valid(['CHARGING_POWER_RESTRICTION_NO_RESTRICTION']),
  });
  assert.equal(free.chargingPowerLimitKw, null);
  assert.deepEqual(free.chargingRestrictions, []);
  assert.deepEqual(charging({ charging_power_restriction: valid() }).chargingRestrictions, []);

  const unknown = charging({ charging_power_eco_limit: missing(), charging_power_restriction: missing() });
  assert.equal(unknown.chargingPowerLimitKw, null);
  assert.equal(unknown.chargingRestrictions, null);
});

test('Enum-Werte, die das Schema nicht kennt, kommen als Zahl und brechen nichts', () => {
  // mbapi2020 a748667: Dort ging die ganze Nachricht verloren, wenn ein solcher Wert als Text behandelt wurde.
  const state = stateFrom(
    parkedUpdate({
      charging_power_restriction: valid(['CHARGING_POWER_RESTRICTION_ECO_CHARGING_ACTIVE', 99]),
      temperature_points: valid([
        { temperature: { value: 22, unit: 'CELSIUS' } },
        { zone: 42, temperature: { value: 19, unit: 'CELSIUS' } },
      ]),
    }),
  );
  assert.deepEqual(summarizeCharging(state).chargingRestrictions, ['ECO_CHARGING_ACTIVE', '99']);
  assert.deepEqual(summarizeDetails(state).targetTemperature, { frontLeft: 22, 42: 19 });
});

test('ein Ladefehler wird mit Namen gemeldet', () => {
  const error = (value) => summarizeCharging(stateFrom(parkedUpdate({ charging_error_details: value }))).chargingError;

  // NO_ERROR ist der erste Enum-Wert.
  assert.equal(error(valid()), null);
  assert.equal(error(valid('CHARGING_ERROR_DETAILS_NO_INFO_OR_ERROR_MESSAGE')), null);
  assert.equal(error(valid('CHARGING_ERROR_DETAILS_AUTHORIZATION_FAILED')), 'AUTHORIZATION_FAILED');
  assert.equal(error(missing()), null);
});

test('die Batterie-Vorkonditionierung läuft, solange geheizt oder gekühlt wird', () => {
  const active = (value) =>
    summarizeCharging(stateFrom(parkedUpdate({ hv_battery_precond_state: value }))).batteryConditioningActive;

  assert.equal(active(valid({ charging: 'CHARGING_HEATING_ACTIVE' })), true);
  assert.equal(active(valid({ charging: 'CHARGING_COOLING_ACTIVE' })), true);
  assert.equal(active(valid({ discharging: 'DISCHARGING_HEATING_ACTIVE' })), true);
  assert.equal(active(valid({ discharging: 'DISCHARGING_COOLING_ACTIVE' })), true);
  // Abgeschlossen oder nur empfohlen zählt nicht als laufend.
  assert.equal(active(valid({ charging: 'CHARGING_HEATING_SUCCESSFUL' })), false);
  assert.equal(active(valid({ discharging: 'DISCHARGING_COOLING_RECOMMENDATION' })), false);
  // Im Ruhezustand stehen beide Phasen auf dem ersten Enum-Wert und fehlen.
  assert.equal(active(valid({})), false);
  assert.equal(active(valid()), false);
  assert.equal(active(missing()), null);
});

test('Kilometer bis zum Service', () => {
  const serviceKm = (value) => details(parkedUpdate({ serviceintervaldistance: value })).serviceKm;

  assert.equal(serviceKm(valid(12000, 'KILOMETERS')), 12000);
  // Der Wert kommt auch dann in Kilometern, wenn die App Meilen anzeigt.
  assert.equal(serviceKm(valid(1000, 'MILES', '621')), 1000);
  assert.equal(serviceKm(missing('VALUE_INVALID')), null);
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

test('Reifendruck in bar, gleich welche Einheit die App anzeigt; jede Warnung zählt', () => {
  const units = details(
    parkedUpdate({
      tirepressure_front_left: valid(240, 'BAR', '2.4'),
      tirepressure_front_right: valid(250, 'PSI', '36.3'),
      tirepressure_rear_left: valid(260),
      tirepressure_rear_right: missing(),
    }),
  );
  assert.deepEqual(units.tirePressure, { frontLeft: 2.4, frontRight: 2.5, rearLeft: 2.6, rearRight: null });

  const warning = (extra) => details(parkedUpdate(extra)).tireWarning;
  assert.equal(warning({ tirewarningsrdk: valid('TIREWARNINGSRDK_LOW_PRESSURE') }), true);
  assert.equal(warning({ tirewarninglamp: valid('TIREWARNINGLAMP_CONSTANT_LIGHT') }), true);
  assert.equal(warning({ tire_marker_rear_left: valid('TIRE_MARKER_SOFT_WARNING') }), true);

  // Der Plattrollwarner zählt mit; NO_WARNING ist jeweils der erste Enum-Wert.
  assert.equal(warning({ tirewarningsprw: valid(), tire_warning_level_prw: valid() }), false);
  assert.equal(warning({ tirewarningsprw: valid('TIREWARNINGSPRW_WARNING') }), true);
  assert.equal(warning({ tire_warning_level_prw: valid('TIRE_WARNING_LEVEL_PRW_GO_TO_WORKSHOP') }), true);
  // Meldet das Fahrzeug nur den Plattrollwarner, gilt er allein.
  const onlyPrw = (value) =>
    warning({
      tirewarningsrdk: missing(),
      tirewarninglamp: missing(),
      tire_marker_front_left: missing(),
      tire_marker_front_right: missing(),
      tire_marker_rear_left: missing(),
      tire_marker_rear_right: missing(),
      tirewarningsprw: value,
    });
  assert.equal(onlyPrw(valid()), false);
  assert.equal(onlyPrw(valid('TIREWARNINGSPRW_WARNING')), true);
  assert.equal(onlyPrw(missing()), null);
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

test('Fahrtdaten sind metrisch, gleich welche Einheiten die App anzeigt', () => {
  const trip = details(
    parkedUpdate({
      distance_start: valid(16.1, 'MILES', '10.0'),
      average_speed_start: valid(48.3, 'M_PER_HOUR', '30'),
      electricconsumptionstart: valid(25, 'KM_PER_KWH', '4.0'),
      distance_reset: valid(160.9, 'MILES', '100.0'),
      average_speed_reset: missing(),
      electricconsumptionreset: valid(24.9, 'KWH_PER_100MI', '40.1'),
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
});

test('Fahrtdaten: Geschwindigkeit und Verbrauch in der Anzeigeeinheit werden umgerechnet', () => {
  const start = (extra) => details(parkedUpdate(extra)).trip.sinceStart;

  assert.equal(start({ average_speed_start: valid(30.2, 'M_PER_HOUR', '30') }).averageSpeedKmh, 48.6);
  assert.equal(start({ electricconsumptionstart: valid(2.5, 'M_PER_KWH', '2.5') }).consumptionKwhPer100Km, 24.9);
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
