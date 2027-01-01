'use strict';

/**
 * Schwärzt Mitschnitte, damit sie sich als Testdaten weitergeben lassen:
 * VINs werden durch Platzhalter ersetzt, Standortwerte entfernt und Nachrichten
 * mit Kontodaten (Name, Adresse, Bild, PIN) ganz weggelassen.
 */

// Nur von diesen Nachrichtentypen wird der Inhalt aufgezeichnet.
const RECORDED_TYPES = new Set([
  'vepUpdates',
  'vehicle_status_updates',
  'assigned_vehicles',
  'apptwin_pending_command_request',
  'command_capabilities_update',
  'refresh_vehicle_status_update',
  'debugMessage',
]);

const POSITION_KEY = /^position_?(lat|long|heading)$/i;
// Nennt Ladeort und Ladestation; das Attribut entfällt ganz, weil sein Inhalt je Format anders heißt.
const CHARGING_PLACE_KEY = /^smart_?charging_?information$/i;
const VALUE_KEYS = ['value', 'display_value', 'double_value', 'int_value', 'string_value'];
const VIN_LIKE = /^[A-HJ-NPR-Z0-9]{17}$/;

class Redactor {
  constructor(knownVins = []) {
    this._placeholders = new Map();
    for (const vin of knownVins) this.placeholderFor(vin);
  }

  /** Liefert für jede VIN einen gleichbleibenden Platzhalter mit 17 Zeichen. */
  placeholderFor(vin) {
    let placeholder = this._placeholders.get(vin);
    if (!placeholder) {
      placeholder = `TESTVIN${String(this._placeholders.size + 1).padStart(10, '0')}`;
      this._placeholders.set(vin, placeholder);
    }
    return placeholder;
  }

  _string(text) {
    if (VIN_LIKE.test(text) && /\d/.test(text) && /[A-Z]/.test(text) && !text.startsWith('TESTVIN')) {
      return this.placeholderFor(text);
    }
    let result = text;
    for (const [vin, placeholder] of this._placeholders) {
      if (result.includes(vin)) result = result.split(vin).join(placeholder);
    }
    return result;
  }

  _value(value, key) {
    if (typeof value === 'string') return this._string(value);
    if (Array.isArray(value)) return value.map((item) => this._value(item));
    if (value === null || typeof value !== 'object') return value;
    if (key && CHARGING_PLACE_KEY.test(key)) return { redacted: true };

    const result = {};
    for (const [name, child] of Object.entries(value)) {
      result[this._string(name)] = this._value(child, name);
    }
    if (key && POSITION_KEY.test(key)) {
      for (const name of VALUE_KEYS) delete result[name];
      result.redacted = true;
    }
    return result;
  }

  /**
   * Schwärzt eine Nachricht.
   * @returns {{type: string|null, data: object|null}} `data` ist null, wenn der Typ nicht aufgezeichnet wird
   */
  message(type, data) {
    if (!RECORDED_TYPES.has(type)) return { type, data: null };
    return { type, data: this._value(data) };
  }
}

module.exports = { Redactor, RECORDED_TYPES };
