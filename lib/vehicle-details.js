'use strict';

/**
 * Weitere Werte des Fahrzeugzustands neben den Ladedaten: Verriegelung, Türen,
 * Fenster, Klappen, Reifen, Warnungen, Diebstahlschutz und Fahrtdaten.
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

  // Fahrzeuge haben eine oder zwei Ladeklappen (Gleich- und Wechselstrom).
  const flaps = [state.label('chargeFlapDCStatus'), state.label('chargeFlapACStatus')].filter(
    (flap) => flap !== null,
  );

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
    chargeFlapClosed: all(flaps.map((flap) => flap === 'CLOSED')),
    secured,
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

/** Alarmanlage und letzter Alarm. */
function summarizeAlarm(state) {
  // Zeitpunkt als {seconds} (neues Format) oder als Zahl in Sekunden oder Millisekunden
  const raw = state.value('lastTheftWarning');
  let millis = null;
  if (raw && typeof raw === 'object') millis = Number(raw.seconds ?? 0) * 1000;
  else if (typeof raw === 'number') millis = raw > 1e11 ? raw : raw * 1000;

  const reason = state.label('lastTheftWarningReason');
  return {
    alarmArmed: state.flag('theftSystemArmed'),
    alarmActive: state.flag('theftAlarmActive'),
    lastAlarm: millis ? new Date(millis).toISOString() : null,
    lastAlarmReason: reason === 'NO_ALARM' ? null : reason,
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
  return {
    ...summarizeBody(state),
    preconditioningActive: preconditioningActive(state),
    ...summarizeAlarm(state),
    ...summarizeTires(state),
    ...summarizeWarnings(state),
    // Das Fahrzeug hält nur im wachen Zustand eine Datenverbindung.
    awake: is(state.label('vehicleDataConnectionState'), 'CONNECTED'),
    trip: { sinceStart: summarizeTrip(state, 'Start'), sinceReset: summarizeTrip(state, 'Reset') },
    serviceDays: number(state, 'serviceintervaldays'),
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

module.exports = { summarizeDetails, summarizePosition };
