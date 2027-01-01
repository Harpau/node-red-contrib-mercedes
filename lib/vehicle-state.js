'use strict';

const protobuf = require('protobufjs');
const { root, VehicleStatusUpdate } = require('./proto');

/**
 * Fahrzeugzustand aus den Push-Nachrichten.
 *
 * Fahrzeuge melden ihre Daten in einem von zwei Formaten: ältere als `vepUpdates`
 * (Attributnamen wie `chargingPower`, Enums als Zahlen), neuere als
 * `vehicle_status_updates` (Namen wie `charging_power`, Enums als Namen). Beide
 * werden hier auf eine gemeinsame Form gebracht und Teilupdates mit dem bisherigen
 * Stand zusammengeführt. Schlüssel sind die Namen des älteren Formats.
 *
 * Ein Attribut hat die Form
 *   { value, status, timestamp, unit, displayValue }
 * mit `status` 'VALID', 'NOT_RECEIVED', 'INVALID' oder 'NOT_AVAILABLE' und
 * `timestamp` in Millisekunden. `unit` gehört zu `displayValue`, nicht zu `value`
 * (siehe units.js).
 */

const STATUS_FROM_NAME = {
  VALUE_VALID: 'VALID',
  VALUE_NOT_RECEIVED: 'NOT_RECEIVED',
  VALUE_INVALID: 'INVALID',
  VALUE_NOT_AVAILABLE: 'NOT_AVAILABLE',
};
const STATUS_FROM_NUMBER = { 0: 'VALID', 1: 'NOT_RECEIVED', 3: 'INVALID', 4: 'NOT_AVAILABLE' };

const RESERVED_KEYS = new Set(['fin_or_vin', 'full_update']);
// Attribute, die den Standort des Fahrzeugs verraten; das letzte nennt Ladeort und Ladestation.
const POSITION_KEYS = new Set(['positionLat', 'positionLong', 'positionHeading', 'smartChargingInformation']);
// Schlüssel, bei denen die allgemeine Umwandlung nicht den Namen des älteren Formats ergibt.
const KEY_OVERRIDES = {
  tire_press_meas_timestamp: 'lastTirepressureTimestamp',
  warningbrakeliningwear: 'warningBrakeLiningWear',
};

/** `charging_power` → `chargingPower`; Namen ohne Unterstrich bleiben unverändert. */
function snakeToCamel(name) {
  const [first, ...rest] = name.split('_');
  return first + rest.map((part) => (part ? part[0].toUpperCase() + part.slice(1) : '')).join('');
}

function canonicalKey(snakeKey) {
  return KEY_OVERRIDES[snakeKey] ?? snakeToCamel(snakeKey);
}

/** google.protobuf.Timestamp ({seconds, nanos}) → Millisekunden oder null. */
function toMillis(timestamp) {
  if (!timestamp || typeof timestamp !== 'object') return null;
  return Number(timestamp.seconds ?? 0) * 1000 + Math.floor(Number(timestamp.nanos ?? 0) / 1e6);
}

/**
 * Was das Schema über jedes Attribut weiß: die Art des Werts und – bei Enums – die
 * Wertenamen. Daraus ergeben sich die Standardwerte, die proto3 auf der Leitung
 * weglässt (0, false, erster Enum-Wert), und die Namen zu den Zahlen des alten Formats.
 */
const ATTRIBUTE_SCHEMA = new Map();
for (const field of VehicleStatusUpdate.fieldsArray) {
  const valueField = field.resolvedType?.fields?.value;
  if (RESERVED_KEYS.has(field.name) || !valueField) continue;

  const info = { kind: 'number', enumType: null };
  if (valueField.repeated) info.kind = 'list';
  else if (valueField.resolvedType instanceof protobuf.Enum) {
    info.kind = 'enum';
    info.enumType = valueField.resolvedType;
  } else if (valueField.resolvedType) info.kind = 'message';
  else if (valueField.type === 'bool') info.kind = 'bool';
  else if (valueField.type === 'string') info.kind = 'string';
  ATTRIBUTE_SCHEMA.set(canonicalKey(field.name), info);
}

function defaultValue(info) {
  switch (info?.kind) {
    case 'number':
      return 0;
    case 'bool':
      return false;
    case 'string':
      return '';
    case 'list':
      return [];
    case 'enum':
      return info.enumType.valuesById[0] ?? null;
    default:
      return null;
  }
}

/** Bringt ein Attribut des neuen Formats (`vehicle_status_updates`) auf die gemeinsame Form. */
function fromStatusAttribute(key, attribute) {
  const info = ATTRIBUTE_SCHEMA.get(key);
  const metadata = attribute.metadata;
  const status = STATUS_FROM_NAME[metadata?.status] ?? 'VALID';

  let value = attribute.value;
  if (value === undefined) {
    // Fehlt der Wert bei gültigem Status, hat das Fahrzeug den Standardwert gemeldet,
    // den proto3 nicht überträgt. Bei jedem anderen Status gibt es keinen Wert.
    value = status === 'VALID' && metadata ? defaultValue(info) : null;
  }
  return {
    value,
    status,
    timestamp: toMillis(metadata?.timestamp),
    unit: attribute.unit ?? null,
    displayValue: attribute.display_value ?? null,
  };
}

/** Bringt ein Attribut des alten Formats (`vepUpdates`) auf die gemeinsame Form. */
function fromVepAttribute(key, attribute) {
  const info = ATTRIBUTE_SCHEMA.get(key);
  const type = attribute.attribute_type;

  let value = null;
  if (type === 'int_value' || type === 'double_value') value = Number(attribute[type]);
  else if (type === 'bool_value' || type === 'string_value') value = attribute[type];
  else if (type === 'charge_programs_value') value = attribute[type]?.charge_program_parameters ?? [];
  else if (type && type !== 'nil_value' && type !== 'unsupported_value') value = attribute[type];

  // Das alte Format überträgt Enums als Zahl; mit dem Schema wird daraus der Name.
  if (info?.kind === 'enum' && typeof value === 'number') {
    value = info.enumType.valuesById[value] ?? value;
  }

  let timestamp = null;
  if (attribute.timestamp_in_ms) timestamp = Number(attribute.timestamp_in_ms);
  else if (attribute.timestamp) timestamp = Number(attribute.timestamp) * 1000;

  return {
    value,
    status: STATUS_FROM_NUMBER[attribute.status ?? 0] ?? 'INVALID',
    timestamp,
    unit: attribute.display_unit ? (attribute[attribute.display_unit] ?? null) : null,
    displayValue: attribute.display_value ?? null,
  };
}

const sameValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Gemeinsamer Präfix aller Wertenamen eines Enums, bis zum letzten Unterstrich:
 * 'DOORSTATUS_' bei DOORSTATUS_OPEN und DOORSTATUS_CLOSED.
 */
const enumPrefixes = new Map();
function enumPrefix(enumType) {
  if (!enumPrefixes.has(enumType)) {
    const names = Object.keys(enumType.values);
    let prefix = names[0] ?? '';
    for (const name of names) {
      while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
    }
    enumPrefixes.set(enumType, names.length > 1 ? prefix.slice(0, prefix.lastIndexOf('_') + 1) : '');
  }
  return enumPrefixes.get(enumType);
}

/** Aktueller Stand aller Attribute eines Fahrzeugs. */
class VehicleState {
  constructor(vin) {
    this.vin = vin;
    this.attributes = new Map();
    /** 'vep' oder 'status', je nachdem, welches Format das Fahrzeug zuletzt gesendet hat */
    this.format = null;
    this.lastUpdate = null;
  }

  /**
   * Übernimmt ein Update im alten Format (ein Eintrag aus `vepUpdates.updates`).
   * @returns {string[]} Schlüssel der Attribute, deren Wert oder Status sich geändert hat
   */
  applyVep(update) {
    const entries = Object.entries(update.attributes ?? {}).map(([key, attribute]) => [
      key,
      fromVepAttribute(key, attribute),
    ]);
    return this._apply('vep', Boolean(update.full_update), entries);
  }

  /**
   * Übernimmt ein Update im neuen Format (ein Eintrag aus
   * `vehicle_status_updates.vehicle_status_updates`).
   * @returns {string[]} Schlüssel der geänderten Attribute
   */
  applyStatus(update) {
    const entries = [];
    for (const [snakeKey, attribute] of Object.entries(update)) {
      if (RESERVED_KEYS.has(snakeKey) || !attribute || typeof attribute !== 'object') continue;
      const key = canonicalKey(snakeKey);
      entries.push([key, fromStatusAttribute(key, attribute)]);
    }
    return this._apply('status', Boolean(update.full_update), entries);
  }

  _apply(format, fullUpdate, entries) {
    const previous = this.attributes;
    // Ein vollständiges Update ersetzt den Stand, ein Teilupdate ergänzt ihn.
    const next = fullUpdate ? new Map() : new Map(previous);
    for (const [key, attribute] of entries) next.set(key, attribute);

    const changed = [];
    for (const [key, attribute] of next) {
      const before = previous.get(key);
      if (!before || before.status !== attribute.status || !sameValue(before.value, attribute.value)) {
        changed.push(key);
      }
    }
    for (const key of previous.keys()) if (!next.has(key)) changed.push(key);

    this.attributes = next;
    this.format = format;
    this.lastUpdate = Date.now();
    return changed;
  }

  /** Attribut in der gemeinsamen Form oder undefined. */
  get(key) {
    return this.attributes.get(key);
  }

  /** Wert eines Attributs, sofern er gültig ist; sonst null. */
  value(key) {
    const attribute = this.attributes.get(key);
    return attribute && attribute.status === 'VALID' ? (attribute.value ?? null) : null;
  }

  /**
   * Name eines Enum-Werts ohne den Präfix des Enums, etwa 'CLOSED' statt
   * 'DOORSTATUS_CLOSED'; ohne gültigen Wert null. Das alte Format überträgt manche
   * dieser Werte als Zahl oder Wahrheitswert, hier kommt in beiden Fällen der Name.
   */
  label(key) {
    let value = this.value(key);
    const info = ATTRIBUTE_SCHEMA.get(key);
    if (info?.kind === 'enum') {
      if (typeof value === 'boolean') value = Number(value);
      if (typeof value === 'number') value = info.enumType.valuesById[value];
      if (typeof value !== 'string') return null;
      const prefix = enumPrefix(info.enumType);
      return value.startsWith(prefix) ? value.slice(prefix.length) : value;
    }
    return typeof value === 'string' ? value : null;
  }

  /** Wahrheitswert eines Attributs (auch wenn es als Zahl kommt); ohne gültigen Wert null. */
  flag(key) {
    const value = this.value(key);
    if (typeof value === 'boolean') return value;
    return typeof value === 'number' ? value > 0 : null;
  }

  /** Zeitstempel des jüngsten Attributs in Millisekunden oder null. */
  get newestTimestamp() {
    let newest = null;
    for (const attribute of this.attributes.values()) {
      if (attribute.timestamp !== null && (newest === null || attribute.timestamp > newest)) {
        newest = attribute.timestamp;
      }
    }
    return newest;
  }

  /**
   * Alle Attribute als einfaches Objekt. Es ist eine Kopie: Änderungen daran lassen den
   * Fahrzeugzustand unberührt.
   * @param {{position?: boolean}} [options] `position: false` lässt den Standort weg
   */
  toObject({ position = true } = {}) {
    const entries = [...this.attributes].filter(([key]) => position || !POSITION_KEYS.has(key));
    return structuredClone(Object.fromEntries(entries));
  }
}

const { summarizeDetails, summarizeCharging, summarizePosition, chargeInlets } = require('./vehicle-details');

const ChargeProgram = root.lookupEnum('proto.ChargeProgram');
const SelectedChargeProgram = root.lookupEnum('proto.SelectedChargeProgram');
const Weekday = root.lookupEnum('proto.Weekday');

// Weiter als eine halbe Woche liegt ein gemeldetes Ladeende nie in der Zukunft.
const MAX_CHARGING_MINUTES = 3.5 * 1440;
const PLUGGED_COUPLER = new Set(['CHARGE_COUPLER_STATUS_PLUGGED_BOTH_SIDES', 'CHARGE_COUPLER_STATUS_PLUGGED_VEHICLE_SIDE']);
const UNPLUGGED_COUPLER = 'CHARGE_COUPLER_STATUS_NOT_PLUGGED_VEHICLE_SIDE';

const stripPrefix = (value, prefix) =>
  typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : value;

/** Entfernung in Kilometern. So kommt der Wert auch dann, wenn die App Meilen anzeigt (siehe units.js). */
function distanceInKm(state, key) {
  const value = state.value(key);
  return typeof value === 'number' ? value : null;
}

/** Ladegrenze eines Ladeprogramms in Prozent oder null, wenn das Fahrzeug das Programm nicht meldet. */
function programMaxSoc(state, index) {
  const programs = state?.value('chargePrograms');
  if (!Array.isArray(programs)) return null;
  // DEFAULT ist der erste Enum-Wert und fehlt deshalb auf der Leitung.
  const program = programs.find((entry) => ChargeProgram.values[entry.charge_program ?? ChargeProgram.valuesById[0]] === index);
  return typeof program?.max_soc === 'number' ? program.max_soc : null;
}

/** Wert des gewählten Ladeprogramms oder undefined, wenn er nicht bekannt ist. */
function selectedProgram(state) {
  const selected = state?.value('selectedChargeProgram');
  return typeof selected === 'number' ? selected : SelectedChargeProgram.values[selected];
}

/**
 * Max SOC: Manche Fahrzeuge melden ihn direkt, bei den übrigen steht er im
 * gewählten Ladeprogramm.
 */
function maxSoc(state) {
  const direct = state.value('maxSoc');
  if (typeof direct === 'number' && direct > 0) return direct;
  const index = selectedProgram(state);
  return index === undefined ? null : programMaxSoc(state, index);
}

function pluggedIn(state, chargingStatus) {
  const couplers = [state.value('chargeCouplerACStatus'), state.value('chargeCouplerDCStatus')];
  // Neuere Modelle melden ihre Ladebuchsen als Liste statt über die beiden Steckerwerte.
  const inlets = chargeInlets(state).map((inlet) => inlet.plugged);

  if (couplers.some((status) => PLUGGED_COUPLER.has(status)) || inlets.includes(true)) return true;
  if (chargingStatus === 'CHARGE_CABLE_UNPLUGGED') return false;
  if (couplers.every((status) => status === UNPLUGGED_COUPLER)) return false;
  // Ohne die beiden Steckerwerte zählen die Ladebuchsen allein.
  const onlyInlets = couplers.every((status) => status === null) && inlets.length > 0;
  if (onlyInlets && inlets.every((plugged) => plugged === false)) return false;
  return null;
}

/**
 * Reichweite, die das Fahrzeug für das Ladeende vorhersagt, in Kilometern. Der Wert
 * hat keine Einheit und ist immer in Kilometern; fehlt er, gibt es keine Vorhersage.
 */
function rangeAtEndOfCharge(state) {
  const range = Number(state.value('chargingPredictionMaxSoc')?.predicted_electrical_energy_range);
  return range > 0 ? range : null;
}

/** Wochentag (Montag = 0) und Minuten seit Mitternacht in der gewünschten Zeitzone. */
function wallClock(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type) => parts.find((entry) => entry.type === type).value;
  return {
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(part('weekday')),
    minutes: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

/**
 * Ladeende. Neuere Modelle melden einen Zeitpunkt, ältere eine Uhrzeit (Minuten
 * nach Mitternacht, Ortszeit) samt Wochentag.
 * @returns {Date|null}
 */
function endOfCharge(state, now, timeZone) {
  const predicted = toMillis(state.value('chargingPredictionMaxSoc')?.predicted_end_time);
  if (predicted) return new Date(predicted);

  const endMinutes = state.value('endofchargetime');
  if (typeof endMinutes !== 'number') return null;

  const clock = wallClock(now, timeZone);
  const weekdayValue = state.value('endofChargeTimeWeekday');
  const weekday = typeof weekdayValue === 'number' ? weekdayValue : Weekday.values[weekdayValue];

  let deltaMinutes = endMinutes - clock.minutes;
  if (weekday !== undefined && weekday >= 0) {
    deltaMinutes += ((weekday - clock.weekday + 7) % 7) * 1440;
    // Kein Ladevorgang dauert mehrere Tage: Läge das Ende so weit voraus, ist der
    // vergangene Wochentag gemeint, etwa kurz nach Mitternacht das Ende von gestern.
    if (deltaMinutes > MAX_CHARGING_MINUTES) deltaMinutes -= 7 * 1440;
  } else if (deltaMinutes < 0) {
    // Ohne Wochentag: Ist die Uhrzeit heute schon vorbei, ist morgen gemeint.
    deltaMinutes += 1440;
  }
  const startOfMinute = Math.floor(now.getTime() / 60_000) * 60_000;
  const end = startOfMinute + deltaMinutes * 60_000;
  // Liegt eine Zeitumstellung dazwischen, zeigt die Uhr dann eine Stunde mehr oder weniger an.
  const shift = ((wallClock(new Date(end), timeZone).minutes - endMinutes + 2160) % 1440) - 720;
  return new Date(end - shift * 60_000);
}

/**
 * Die wichtigsten Werte eines Elektrofahrzeugs in einheitlicher Form. Werte, die
 * das Fahrzeug nicht oder nicht gültig meldet, sind null.
 *
 * @param {VehicleState} state
 * @param {object} [options]
 * @param {Date} [options.now] Bezugszeit für das Ladeende (Standard: jetzt)
 * @param {string} [options.timeZone] Zeitzone des Fahrzeugs, z. B. 'Europe/Berlin'
 *        (Standard: Zeitzone des Systems). Nur für Modelle nötig, die das Ladeende
 *        als Uhrzeit melden.
 * @param {boolean} [options.position] nimmt den Standort als `position` auf (Standard: nein)
 */
function summarizeEv(state, { now = new Date(), timeZone, position = false } = {}) {
  const chargingStatus = stripPrefix(state.value('chargingstatus'), 'CHARGINGSTATUS_');
  const plugged = pluggedIn(state, chargingStatus);

  // Ohne Kabel oder nach Ladeende wären eine gemeldete Uhrzeit und Reichweite veraltet.
  const predicting = plugged !== false && chargingStatus !== 'END_OF_CHARGE';
  const end = predicting ? endOfCharge(state, now, timeZone) : null;
  const power = state.value('chargingPower');
  const newest = state.newestTimestamp;

  return {
    vin: state.vin,
    soc: state.value('soc'),
    maxSoc: maxSoc(state),
    rangeKm: distanceInKm(state, 'rangeelectric'),
    chargingActive: state.value('chargingactive'),
    chargingStatus: chargingStatus ?? null,
    // Fahrzeuge melden Werte wie 4.099999999999994; zwei Nachkommastellen entfernen das Rauschen.
    chargingPowerKw: typeof power === 'number' ? Math.round(power * 100) / 100 : null,
    endOfCharge: end ? end.toISOString() : null,
    minutesRemaining: end ? Math.max(0, Math.round((end.getTime() - now.getTime()) / 60_000)) : null,
    rangeAtEndOfChargeKm: predicting ? rangeAtEndOfCharge(state) : null,
    pluggedIn: plugged,
    ...summarizeCharging(state),
    selectedChargeProgram: stripPrefix(state.value('selectedChargeProgram'), 'SELECTED_CHARGE_PROGRAM_'),
    odometerKm: distanceInKm(state, 'odo'),
    ignition: stripPrefix(state.value('ignitionstate'), 'IGNITIONSTATE_'),
    ...summarizeDetails(state),
    ...(position ? { position: summarizePosition(state) } : {}),
    dataTimestamp: newest === null ? null : new Date(newest).toISOString(),
    lastUpdate: state.lastUpdate === null ? null : new Date(state.lastUpdate).toISOString(),
  };
}

module.exports = {
  VehicleState,
  summarizeEv,
  summarizeDetails,
  summarizeCharging,
  summarizePosition,
  canonicalKey,
  toMillis,
  wallClock,
  programMaxSoc,
  selectedProgram,
};
