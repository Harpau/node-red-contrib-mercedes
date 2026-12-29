'use strict';

/**
 * Einheiten der gemeldeten Werte.
 *
 * Mercedes liefert den Wert eines Attributs metrisch: Entfernungen in Kilometern,
 * Reifendruck in Kilopascal. `unit` beschreibt nur den Anzeigetext (`displayValue`) und
 * folgt den Einheiten, die in der Mercedes-App für das angemeldete Konto eingestellt sind.
 * Ein Kilometerstand von 8514 km kommt deshalb auch mit der Einheit MILES als 8514, nur der
 * Anzeigetext lautet dann '5290'. Belegt ist das durch Werte von Nutzern in mbapi2020
 * (Issues 61 und 141, Pull Request 547).
 *
 * Für Geschwindigkeit, Verbrauch und Temperatur gibt es keine solchen Belege. Auch sie
 * gelten als metrisch, außer der Wert selbst zeigt, dass er in der Anzeigeeinheit kommt.
 */

const MILES_TO_KM = 1.609344;
const KPA_TO_BAR = 0.01;
// Zieltemperaturen liegen in Celsius höchstens bei 30 und in Fahrenheit mindestens bei etwa 60.
const HIGHEST_CELSIUS = 40;

// Je Anzeigeeinheit: metrischer Wert → angezeigter Wert (`shown`) und zurück (`metric`).
const reciprocal = (factor) => ({ shown: (value) => factor / value, metric: (value) => factor / value });
const CONVERSIONS = {
  M_PER_HOUR: { shown: (kmh) => kmh / MILES_TO_KM, metric: (mph) => mph * MILES_TO_KM },
  // Metrisch ist der Verbrauch in kWh je 100 km.
  KWH_PER_100MI: { shown: (value) => value * MILES_TO_KM, metric: (value) => value / MILES_TO_KM },
  KM_PER_KWH: reciprocal(100),
  M_PER_KWH: reciprocal(100 / MILES_TO_KM),
  // Eine Gallone Benzin entspricht 33,705 kWh.
  MPGE: reciprocal(3370.5 / MILES_TO_KM),
};

/** true, wenn der Anzeigetext den Wert zeigt, gerundet auf seine Nachkommastellen. */
function isShownAs(value, displayValue) {
  const text = String(displayValue ?? '').trim().replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(text)) return false;
  const digits = text.split('.')[1]?.length ?? 0;
  return Math.abs(value - Number(text)) <= 0.5 * 10 ** -digits + 1e-6;
}

/**
 * Geschwindigkeit in km/h oder Verbrauch in kWh je 100 km. Umgerechnet wird nur, wenn der
 * Anzeigetext genau den Wert zeigt und nicht den aus ihm umgerechneten.
 * @param {{value: number, unit: string|null, displayValue: string|null}} attribute
 */
function toMetric({ value, unit, displayValue }) {
  const conversion = CONVERSIONS[unit];
  if (!conversion || value === 0) return value;
  const inDisplayUnit = isShownAs(value, displayValue) && !isShownAs(conversion.shown(value), displayValue);
  return inDisplayUnit ? conversion.metric(value) : value;
}

/** Zieltemperatur in Grad Celsius. */
function toCelsius(value, unit) {
  return unit === 'FAHRENHEIT' && value > HIGHEST_CELSIUS ? (value - 32) / 1.8 : value;
}

module.exports = { KPA_TO_BAR, toMetric, toCelsius };
