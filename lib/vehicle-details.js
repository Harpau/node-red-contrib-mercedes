'use strict';

/**
 * Weitere Werte des Fahrzeugzustands neben den Ladedaten: Verriegelung, Türen,
 * Fenster, Klappen, Klimatisierung, Reifen, Warnungen, Diebstahlschutz und
 * Fahrtdaten, dazu ergänzende Ladewerte wie die Kabelverriegelung.
 *
 * Die Funktionen lesen aus einem `VehicleState` und liefern einfache Werte. Was das
 * Fahrzeug nicht oder nicht gültig meldet, ist null. Für Abfragen in Flows gibt es
 * Ja/Nein-Werte (`locked`, `doorsClosed`, ...), daneben die Einzelwerte je Tür und
 * Fenster mit den Zustandsnamen des Fahrzeugs.
 */

const MILES_TO_KM = 1.609344;
const PRESSURE_TO_BAR = { KPA: 0.01, BAR: 1, PSI: 0.0689476 };

// Tür- und Fensterpositionen: Feldname hier → Namensteil im Attribut
const CORNERS = { frontLeft: 'frontleft', frontRight: 'frontright', rearLeft: 'rearleft', rearRight: 'rearright' };
const TIRES = { frontLeft: 'FrontLeft', frontRight: 'FrontRight', rearLeft: 'RearLeft', rearRight: 'RearRight' };

// Zustände in den Listen der Ladebuchsen und Ladeklappen, die neuere Modelle melden
const INLET_COUPLER = {
  CHARGE_INLETS_COUPLER_STATE_PLUGGED: true,
  CHARGE_INLETS_COUPLER_STATE_VEHICLE_PLUGGED: true,
  CHARGE_INLETS_COUPLER_STATE_VEHICLE_NOT_PLUGGED: false,
};
const INLET_LOCK = { CHARGE_INLETS_LOCK_STATE_LOCKED: true, CHARGE_INLETS_LOCK_STATE_UNLOCKED: false };
// Eine gedrückte Klappe gilt wie bei den Einzelwerten als nicht geschlossen.
const FLAP_CLOSED = {
  CHARGE_FLAPS_POSITION_STATE_CLOSED: true,
  CHARGE_FLAPS_POSITION_STATE_OPEN: false,
  CHARGE_FLAPS_POSITION_STATE_FLAP_PRESSED: false,
};
const COUPLER_LOCK = { LOCKED: true, UNLOCKED: false };
// Die Batterie wird zum Laden oder für die Fahrt geheizt oder gekühlt.
const BATTERY_CONDITIONING = new Set([
  'CHARGING_HEATING_ACTIVE',
  'CHARGING_COOLING_ACTIVE',
  'DISCHARGING_HEATING_ACTIVE',
  'DISCHARGING_COOLING_ACTIVE',
]);
const NO_CHARGING_ERROR = new Set(['NO_ERROR', 'NO_INFO_OR_ERROR_MESSAGE']);
// Ältere Modelle melden Auswahl und Überwachung eines Schutzes in einem gemeinsamen Zustand.
const PROTECTION_SENSOR = {
  ACTIVE: { selected: true, active: true },
  NOT_ACTIVE_BUT_SELECTED: { selected: true, active: false },
  NOT_ACTIVE_NOT_SELECTED: { selected: false, active: false },
};
const SEATS = {
  frontLeft: 'precondSeatFrontLeft',
  frontRight: 'precondSeatFrontRight',
  rearLeft: 'precondSeatRearLeft',
  rearRight: 'precondSeatRearRight',
};

// Die kleine Zugabe gleicht Gleitkommafehler aus, damit 2,525 zu 2,53 wird und nicht zu 2,52.
const round = (value, digits) => Math.round((value + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const mapValues = (object, callback) =>
  Object.fromEntries(Object.entries(object).map(([name, part]) => [name, callback(part)]));

/** true/false, je nachdem ob der Name dem erwarteten entspricht; ohne Wert null. */
const is = (label, expected) => (label === null ? null : label === expected);

/**
 * Fasst mehrere Ja/Nein-Werte zusammen: false, sobald einer false ist; true, wenn
 * alle true sind; sonst null (nichts bekannt oder nur teilweise bekannt).
 */
function all(values) {
  if (values.some((value) => value === false)) return false;
  return values.length > 0 && values.every((value) => value === true) ? true : null;
}

/** true, sobald einer der Werte true ist; false, wenn mindestens einer bekannt ist; sonst null. */
function any(values) {
  if (values.some((value) => value === true)) return true;
  return values.some((value) => value === false) ? false : null;
}

function number(state, key) {
  const value = state.value(key);
  return typeof value === 'number' ? value : null;
}

/**
 * Einträge eines Listenwerts oder null, wenn das Fahrzeug ihn nicht meldet. Das neue
 * Format überträgt die Liste direkt, das alte als Objekt mit der Liste unter `property`.
 */
function listOf(state, key, property) {
  const value = state.value(key);
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Array.isArray(value[property]) ? value[property] : [];
  return null;
}

/**
 * Ladebuchsen neuerer Modelle, die statt einzelner Steckerwerte eine Liste melden:
 * je Buchse, ob ein Kabel steckt und ob es verriegelt ist (true, false oder null,
 * wenn das Fahrzeug es nicht eindeutig meldet).
 */
function chargeInlets(state) {
  return (listOf(state, 'chargeInlets', 'entries') ?? []).map((inlet) => ({
    plugged: INLET_COUPLER[inlet.coupler_state] ?? null,
    locked: INLET_LOCK[inlet.lock_state] ?? null,
  }));
}

/** Verriegelung, Türen, Fenster, Schiebedach, Klappen und Feststellbremse. */
function summarizeBody(state) {
  // INTERNAL_LOCKED: von innen verriegelt; SELECTIVE_UNLOCKED: nur die Fahrertür ist entriegelt
  const lockStatus = state.label('doorlockstatusvehicle');
  const locked =
    lockStatus === null ? null : lockStatus === 'INTERNAL_LOCKED' || lockStatus === 'EXTERNAL_LOCKED';

  const doors = mapValues(CORNERS, (part) => state.label(`doorstatus${part}`));
  const doorsOverall = state.label('doorStatusOverall');
  let doorsClosed = all(Object.values(doors).map((door) => is(door, 'CLOSED')));
  if (doorsOverall === 'ALL_DOORS_CLOSED') doorsClosed = true;
  else if (doorsOverall === 'ANY_DOOR_OPEN') doorsClosed = false;

  const windows = mapValues(CORNERS, (part) => state.label(`windowstatus${part}`));
  const windowsOverall = state.label('windowStatusOverall');
  let windowsClosed = all(Object.values(windows).map((window) => is(window, 'COMPLETELY_CLOSED')));
  if (windowsOverall !== null) windowsClosed = windowsOverall === 'CLOSED';

  const sunroof = state.label('sunroofstatus');
  const sunroofClosed = is(sunroof, 'CLOSED');
  const trunkClosed = is(state.label('decklidstatus'), 'CLOSED');
  const hoodClosed = is(state.label('engineHoodStatus'), 'CLOSED');

  // Fahrzeuge haben eine oder zwei Ladeklappen (Gleich- und Wechselstrom). Neuere
  // Modelle melden sie als Liste statt über die beiden Einzelwerte.
  const flaps = [
    ...[state.label('chargeFlapDCStatus'), state.label('chargeFlapACStatus')]
      .filter((flap) => flap !== null)
      .map((flap) => flap === 'CLOSED'),
    // Eine Klappe der Liste mit unbekanntem Zustand lässt den Sammelwert offen.
    ...(listOf(state, 'chargeFlaps', 'entries') ?? []).map((flap) => FLAP_CLOSED[flap.position_state] ?? null),
  ];

  // Gesichert: verriegelt und alles geschlossen. Schiebedach und Motorhaube zählen
  // nur mit, wenn das Fahrzeug sie meldet; die Ladeklappe steht beim Laden offen.
  const optional = [sunroofClosed, hoodClosed].filter((value) => value !== null);
  const secured = all([locked, doorsClosed, windowsClosed, trunkClosed, ...optional]);

  return {
    locked,
    lockStatus,
    locks: {
      ...mapValues(CORNERS, (part) => state.label(`doorlockstatus${part}`)),
      trunk: state.label('doorlockstatusdecklid'),
      // Tank- oder Ladeklappe
      chargeFlap: state.label('doorlockstatusgas'),
    },
    doorsClosed,
    doors,
    windowsClosed,
    windows,
    sunroofClosed,
    sunroof,
    trunkClosed,
    hoodClosed,
    parkingBrakeEngaged: is(state.label('parkbrakestatus'), 'ENGAGED'),
    chargeFlapClosed: all(flaps),
    secured,
  };
}

/** Weitere Ladewerte: Kabelverriegelung, Leistungsgrenze, Ladefehler und Batterie-Vorkonditionierung. */
function summarizeCharging(state) {
  // Fahrzeuge mit einer gemeinsamen Buchse für Wechsel- und Gleichstrom melden die
  // Verriegelung auch beim Laden an Wechselstrom über den Gleichstromwert.
  const locks = [
    ...['chargeCouplerACLockStatus', 'chargeCouplerDCLockStatus'].map((key) => COUPLER_LOCK[state.label(key)] ?? null),
    ...chargeInlets(state).map((inlet) => inlet.locked),
  ];

  const limit = number(state, 'chargingPowerEcoLimit');
  const restrictions = listOf(state, 'chargingPowerRestriction', 'charging_power_restriction');
  const error = state.label('chargingErrorDetails');

  // Im Ruhezustand stehen beide Phasen auf dem ersten Enum-Wert; der Wert kann dann ganz fehlen.
  const conditioning = state.get('hvBatteryPrecondState');
  const phases = conditioning?.status === 'VALID' ? (conditioning.value ?? {}) : null;

  return {
    cableLocked: any(locks),
    // Ohne Begrenzung melden Fahrzeuge 0.
    chargingPowerLimitKw: limit !== null && limit > 0 ? limit : null,
    // Gründe einer Begrenzung, etwa ECO_CHARGING_ACTIVE; ohne Begrenzung eine leere Liste
    chargingRestrictions:
      restrictions &&
      restrictions
        .map((name) => String(name).replace(/^CHARGING_POWER_RESTRICTION_/, ''))
        .filter((name) => name !== 'NO_RESTRICTION'),
    chargingError: error === null || NO_CHARGING_ERROR.has(error) ? null : error,
    batteryConditioningActive:
      phases && [phases.charging, phases.discharging].some((phase) => BATTERY_CONDITIONING.has(phase)),
  };
}

/** Ob die Vorklimatisierung läuft. Fahrzeuge melden das über bis zu drei Attribute. */
function preconditioningActive(state) {
  const precondState = state.value('precondState');
  return any([
    is(state.label('precondNow'), 'ACTIVE'),
    state.flag('precondActive'),
    precondState && typeof precondState === 'object' ? precondState.activation_state === true : null,
  ]);
}

/** 'FRONT_LEFT' → 'frontLeft', 'REAR_2_LEFT' → 'rear2Left'; 'frontLeft' bleibt unverändert. */
function zoneName(zone) {
  const text = String(zone);
  return /^[A-Z0-9_]+$/.test(text) ? text.toLowerCase().replace(/_(\w)/g, (match, letter) => letter.toUpperCase()) : text;
}

/**
 * Zieltemperaturen der Klimatisierung je Zone in Grad Celsius, etwa
 * `{frontLeft: 22, frontRight: 21.5}`. Enthält nur die Zonen, die das Fahrzeug meldet.
 */
function targetTemperatures(state) {
  const result = {};
  for (const point of listOf(state, 'temperaturePoints', 'temperature_points') ?? []) {
    // Neues Format: Temperatur mit eigener Einheit; altes Format: Zahl, die Einheit steht am Attribut.
    const temperature =
      point.temperature !== null && typeof point.temperature === 'object'
        ? point.temperature
        : { value: point.temperature, unit: state.get('temperaturePoints').unit };
    const status = temperature.metadata?.status;
    if (typeof temperature.value !== 'number' || (status && status !== 'VALUE_VALID')) continue;

    const degrees = temperature.unit === 'FAHRENHEIT' ? (temperature.value - 32) / 1.8 : temperature.value;
    // FRONT_LEFT ist der erste Enum-Wert und fehlt deshalb im neuen Format.
    result[zoneName(point.zone ?? 'FRONT_LEFT')] = Math.round(degrees * 2) / 2;
  }
  return result;
}

/** Einstellungen der Klimatisierung: Zieltemperaturen, Sitzheizung, Abfahrtszeit und Fehler. */
function summarizeClimate(state) {
  const mode = state.label('departureTimeMode');
  // Minuten nach Mitternacht; ohne Abfahrtszeit melden Fahrzeuge -1.
  const minutes = number(state, 'departuretime');
  const hasTime = mode !== 'INACTIVE' && minutes !== null && minutes >= 0 && minutes < 1440;
  const twoDigits = (value) => String(value).padStart(2, '0');

  const errors = [state.label('precondNowError'), state.label('precondError')];

  return {
    preconditioningActive: preconditioningActive(state),
    preconditioningError: errors.find((error) => error !== null && error !== 'NO_ERROR') ?? null,
    targetTemperature: targetTemperatures(state),
    preconditioningSeats: mapValues(SEATS, (key) => is(state.label(key), 'ON')),
    departureTime: hasTime ? `${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}` : null,
    departureTimeMode: mode,
  };
}

/**
 * Innenraum- oder Abschleppschutz: ob er gewählt ist und ob er gerade überwacht.
 * Neuere Modelle melden beides getrennt, ältere in einem gemeinsamen Zustand.
 */
function protection(state, name) {
  const sensor = PROTECTION_SENSOR[state.label(`${name}ProtectionSensorStatus`)] ?? {};
  const selection = state.label(`${name}ProtectionSelectionStatus`);
  const activation = { ON: true, OFF: false }[state.label(`${name}ProtectionActivationStatus`)];
  return {
    selected: selection === null ? (sensor.selected ?? null) : selection === 'SELECTED',
    active: activation ?? sensor.active ?? null,
  };
}

/** Alarmanlage und letzter Alarm. */
function summarizeAlarm(state) {
  // Zeitpunkt als {seconds} (neues Format) oder als Zahl in Sekunden oder Millisekunden
  const raw = state.value('lastTheftWarning');
  let millis = null;
  if (raw && typeof raw === 'object') millis = Number(raw.seconds ?? 0) * 1000;
  else if (typeof raw === 'number') millis = raw > 1e11 ? raw : raw * 1000;

  const reason = state.label('lastTheftWarningReason');
  const interior = protection(state, 'interior');
  const tow = protection(state, 'tow');
  return {
    alarmArmed: state.flag('theftSystemArmed'),
    alarmActive: state.flag('theftAlarmActive'),
    lastAlarm: millis ? new Date(millis).toISOString() : null,
    lastAlarmReason: reason === 'NO_ALARM' ? null : reason,
    interiorProtectionSelected: interior.selected,
    interiorProtectionActive: interior.active,
    towProtectionSelected: tow.selected,
    towProtectionActive: tow.active,
  };
}

/** Reifendruck in bar und ob eine Reifenwarnung anliegt. */
function summarizeTires(state) {
  const pressure = (key) => {
    const value = number(state, key);
    if (value === null) return null;
    // Ohne Einheit gilt Kilopascal, wie es die Fahrzeuge üblicherweise melden.
    return round(value * (PRESSURE_TO_BAR[state.get(key).unit] ?? PRESSURE_TO_BAR.KPA), 2);
  };
  const warnings = [
    ['tirewarningsrdk', 'NO_WARNING'],
    ['tirewarninglamp', 'NO_COMBI_MESSAGE'],
    // Plattrollwarner: Warnung vor Druckverlust
    ['tirewarningsprw', 'NO_WARNING'],
    ['tireWarningLevelPrw', 'NO_WARNING'],
    ...Object.values(TIRES).map((tire) => [`tireMarker${tire}`, 'NO_WARNING']),
  ].map(([key, quiet]) => {
    const label = state.label(key);
    return label === null ? null : label !== quiet;
  });

  return {
    tirePressure: mapValues(TIRES, (tire) => pressure(`tirepressure${tire}`)),
    tireWarning: any(warnings),
  };
}

/** Warnungen und Zustand der Starterbatterie. */
function summarizeWarnings(state) {
  // Waschwasser kommt je nach Format als Zustandsname oder als Wahrheitswert.
  const washWater = state.label('warningwashwater');
  return {
    warnings: {
      brakeFluid: state.flag('warningbrakefluid'),
      brakeLiningWear: state.flag('warningBrakeLiningWear'),
      washWater: washWater === null ? state.flag('warningwashwater') : washWater === 'TRIGGERED',
    },
    starterBattery: state.label('starterBatteryState'),
  };
}

/** Fahrtdaten seit Start (`Start`) oder seit dem letzten Zurücksetzen (`Reset`). */
function summarizeTrip(state, suffix) {
  const distance = number(state, `distance${suffix}`);
  const speed = number(state, `averageSpeed${suffix}`);
  const consumptionKey = `electricconsumption${suffix.toLowerCase()}`;
  const consumption = number(state, consumptionKey);

  let consumptionPer100Km = null;
  if (consumption !== null) {
    const unit = state.get(consumptionKey).unit;
    if (!unit || unit === 'KWH_PER_100KM') consumptionPer100Km = consumption;
    else if (unit === 'KWH_PER_100MI') consumptionPer100Km = consumption / MILES_TO_KM;
    else if (unit === 'KM_PER_KWH' && consumption > 0) consumptionPer100Km = 100 / consumption;
    else if (unit === 'M_PER_KWH' && consumption > 0) consumptionPer100Km = 100 / (consumption * MILES_TO_KM);
  }

  return {
    distanceKm:
      distance === null
        ? null
        : round(state.get(`distance${suffix}`).unit === 'MILES' ? distance * MILES_TO_KM : distance, 1),
    drivenMinutes: number(state, `drivenTime${suffix}`),
    averageSpeedKmh:
      speed === null
        ? null
        : round(state.get(`averageSpeed${suffix}`).unit === 'M_PER_HOUR' ? speed * MILES_TO_KM : speed, 1),
    consumptionKwhPer100Km: consumptionPer100Km === null ? null : round(consumptionPer100Km, 1),
  };
}

/**
 * Alle weiteren Werte für den Fahrzeugzustand, ohne den Standort.
 * @param {import('./vehicle-state').VehicleState} state
 */
function summarizeDetails(state) {
  const serviceDistance = number(state, 'serviceintervaldistance');
  return {
    ...summarizeBody(state),
    ...summarizeClimate(state),
    ...summarizeAlarm(state),
    ...summarizeTires(state),
    ...summarizeWarnings(state),
    // Das Fahrzeug hält nur im wachen Zustand eine Datenverbindung.
    awake: is(state.label('vehicleDataConnectionState'), 'CONNECTED'),
    trip: { sinceStart: summarizeTrip(state, 'Start'), sinceReset: summarizeTrip(state, 'Reset') },
    serviceDays: number(state, 'serviceintervaldays'),
    serviceKm:
      serviceDistance === null
        ? null
        : Math.round(state.get('serviceintervaldistance').unit === 'MILES' ? serviceDistance * MILES_TO_KM : serviceDistance),
  };
}

/**
 * Standort des Fahrzeugs oder null, wenn es keinen meldet.
 * @returns {{latitude: number, longitude: number, heading: number|null}|null}
 */
function summarizePosition(state) {
  const latitude = number(state, 'positionLat');
  const longitude = number(state, 'positionLong');
  if (latitude === null || longitude === null) return null;
  return { latitude, longitude, heading: number(state, 'positionHeading') };
}

module.exports = { summarizeDetails, summarizeCharging, summarizePosition, chargeInlets, targetTemperatures };
