'use strict';

const protobuf = require('protobufjs');

/**
 * Protobuf-Schema der Mercedes-Benz-App. Das Bundle wird mit
 * `npm run update-proto` aus mbapi2020 erzeugt.
 */
const root = protobuf.Root.fromJSON(require('../proto/mercedes.json'));
// Typverweise auflösen, damit sich das Schema auswerten lässt (z. B. Enum-Werte je Feld).
root.resolveAll();

const PushMessage = root.lookupType('proto.PushMessage');
const ClientMessage = root.lookupType('proto.ClientMessage');
const VehicleStatusUpdate = root.lookupType('proto.VehicleStatusUpdate');

/**
 * Welche Bestätigung der Server für welchen Nachrichtentyp erwartet.
 * `sequence: true` heißt: die Sequenznummer der Nachricht wird zurückgesendet.
 * Typen, die hier fehlen, werden nicht bestätigt.
 */
const ACKNOWLEDGEMENTS = {
  vepUpdates: { field: 'acknowledge_vep_updates_by_vin', sequence: true },
  vehicle_status_updates: { field: 'acknowledge_vehicle_status_updates', sequence: true },
  service_status_updates: { field: 'acknowledge_service_status_update', sequence: true },
  user_data_update: { field: 'acknowledge_user_data_update', sequence: true },
  user_vehicle_auth_changed_update: { field: 'acknowledge_user_vehicle_auth_changed_update', sequence: true },
  user_picture_update: { field: 'acknowledge_user_picture_update', sequence: true },
  user_pin_update: { field: 'acknowledge_user_pin_update', sequence: true },
  vehicle_updated: { field: 'acknowledge_vehicle_updated', sequence: true },
  preferred_dealer_change: { field: 'acknowledge_preferred_dealer_change', sequence: true },
  apptwin_command_status_updates_by_vin: {
    field: 'acknowledge_apptwin_command_status_update_by_vin',
    sequence: true,
  },
  data_change_event: { field: 'acknowledge_data_change_event', sequence: true },
  command_capabilities_update: { field: 'acknowledge_command_capabilities_update', sequence: true },
  refresh_vehicle_status_update: { field: 'acknowledge_refresh_vehicle_status_updates', sequence: true },
  assigned_vehicles: { field: 'acknowledge_assigned_vehicles', sequence: false },
  apptwin_pending_command_request: { field: 'apptwin_pending_commands_response', sequence: false },
};

const TO_OBJECT_OPTIONS = { longs: Number, enums: String, bytes: String, oneofs: true };

/**
 * Dekodiert eine Nachricht des Servers.
 * @param {Uint8Array} data
 * @returns {{type: string|null, message: object}} `type` ist der gesetzte Zweig der
 *          Nachricht (z. B. `vepUpdates`) oder null, wenn der Typ im Schema fehlt.
 */
function decodePushMessage(data) {
  const message = PushMessage.decode(data);
  return { type: message.msg ?? null, message };
}

/** Wandelt eine dekodierte Nachricht in ein einfaches Objekt (Enums als Namen, int64 als Zahl). */
function toPlainObject(message) {
  return message.$type.toObject(message, TO_OBJECT_OPTIONS);
}

/** Kodiert eine Nachricht an den Server. */
function encodeClientMessage(object) {
  const error = ClientMessage.verify(object);
  if (error) throw new Error(`Ungültige ClientMessage: ${error}`);
  return Buffer.from(ClientMessage.encode(ClientMessage.fromObject(object)).finish());
}

/**
 * Baut die Bestätigung zu einer dekodierten Server-Nachricht.
 * @returns {Buffer|null} null, wenn der Typ keine Bestätigung braucht
 */
function buildAcknowledgement(type, message) {
  const rule = ACKNOWLEDGEMENTS[type];
  if (!rule) return null;
  const payload = rule.sequence ? { sequence_number: message[type]?.sequence_number ?? 0 } : {};
  return encodeClientMessage({ [rule.field]: payload });
}

/** Dekodiert die Antwort des Widget-Endpunkts (ein einzelnes Fahrzeug). */
function decodeVehicleStatusUpdate(data) {
  return VehicleStatusUpdate.decode(data);
}

module.exports = {
  root,
  PushMessage,
  ClientMessage,
  VehicleStatusUpdate,
  ACKNOWLEDGEMENTS,
  decodePushMessage,
  toPlainObject,
  encodeClientMessage,
  buildAcknowledgement,
  decodeVehicleStatusUpdate,
};
