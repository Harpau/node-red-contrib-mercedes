'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PushMessage,
  ACKNOWLEDGEMENTS,
  decodePushMessage,
  toPlainObject,
  encodeClientMessage,
  buildAcknowledgement,
} = require('../lib/proto');

const encodePush = (object) => Buffer.from(PushMessage.encode(PushMessage.fromObject(object)).finish());

test('Bestätigungen ohne Sequenznummer entsprechen den Bytes des Referenzprojekts', () => {
  // mbapi2020 sendet diese beiden Bestätigungen als feste Hex-Werte.
  assert.equal(encodeClientMessage({ acknowledge_assigned_vehicles: {} }).toString('hex'), 'ba0100');
  assert.equal(encodeClientMessage({ apptwin_pending_commands_response: {} }).toString('hex'), 'aa0100');
});

test('dekodiert vepUpdates und erhält Nullwerte in Attributen', () => {
  const data = encodePush({
    vepUpdates: {
      sequence_number: 7,
      updates: {
        VIN0000000000001: {
          vin: 'VIN0000000000001',
          full_update: true,
          attributes: {
            soc: { int_value: 80, timestamp_in_ms: 1765833600000 },
            rangeelectric: { int_value: 0 },
            chargingactive: { bool_value: false },
            chargingPower: { double_value: 10.5 },
          },
        },
      },
    },
  });

  const { type, message } = decodePushMessage(data);
  assert.equal(type, 'vepUpdates');

  const update = toPlainObject(message).vepUpdates.updates.VIN0000000000001;
  assert.equal(update.full_update, true);
  assert.equal(update.attributes.soc.int_value, 80);
  assert.equal(update.attributes.soc.timestamp_in_ms, 1765833600000);
  assert.equal(update.attributes.soc.attribute_type, 'int_value');
  // 0 und false müssen erhalten bleiben, sonst wären "0 km" und "lädt nicht" nicht erkennbar.
  assert.equal(update.attributes.rangeelectric.int_value, 0);
  assert.equal(update.attributes.chargingactive.bool_value, false);
  assert.equal(update.attributes.chargingPower.double_value, 10.5);
});

test('baut Bestätigungen mit der Sequenznummer der Nachricht', () => {
  const vep = decodePushMessage(encodePush({ vepUpdates: { sequence_number: 5 } }));
  assert.equal(buildAcknowledgement(vep.type, vep.message).toString('hex'), 'b201020805');

  const status = decodePushMessage(encodePush({ vehicle_status_updates: { sequence_number: 300 } }));
  assert.deepEqual(
    toPlainObject(
      require('../lib/proto').ClientMessage.decode(buildAcknowledgement(status.type, status.message)),
    ),
    { acknowledge_vehicle_status_updates: { sequence_number: 300 }, msg: 'acknowledge_vehicle_status_updates' },
  );
});

test('bestätigt user_vehicle_auth_changed_update mit der Sequenznummer', () => {
  // Abgleich mit mbapi2020 05eabe0: Ohne Bestätigung stellt der Server die Nachricht
  // bei der nächsten Verbindung erneut zu.
  const { ClientMessage } = require('../lib/proto');
  const auth = decodePushMessage(encodePush({ user_vehicle_auth_changed_update: { sequence_number: 42 } }));
  assert.equal(auth.type, 'user_vehicle_auth_changed_update');

  const acknowledgement = buildAcknowledgement(auth.type, auth.message);
  assert.ok(acknowledgement, 'keine Bestätigung gebaut');
  assert.deepEqual(toPlainObject(ClientMessage.decode(acknowledgement)), {
    acknowledge_user_vehicle_auth_changed_update: { sequence_number: 42 },
    msg: 'acknowledge_user_vehicle_auth_changed_update',
  });
});

test('bestätigt assigned_vehicles und lässt Typen ohne Bestätigung aus', () => {
  const assigned = decodePushMessage(encodePush({ assigned_vehicles: { vins: ['VIN0000000000001'] } }));
  assert.equal(buildAcknowledgement(assigned.type, assigned.message).toString('hex'), 'ba0100');

  const debug = decodePushMessage(encodePush({ debugMessage: { message: 'hallo' } }));
  assert.equal(debug.type, 'debugMessage');
  assert.equal(buildAcknowledgement(debug.type, debug.message), null);
});

test('jede Bestätigungsregel verweist auf vorhandene Felder im Schema', () => {
  const { ClientMessage } = require('../lib/proto');
  for (const [pushType, rule] of Object.entries(ACKNOWLEDGEMENTS)) {
    assert.ok(PushMessage.fields[pushType], `PushMessage.${pushType} fehlt`);
    assert.ok(ClientMessage.fields[rule.field], `ClientMessage.${rule.field} fehlt`);
    if (rule.sequence) {
      const payloadType = PushMessage.fields[pushType].resolvedType;
      assert.ok(payloadType.fields.sequence_number, `${pushType} hat keine sequence_number`);
    }
  }
});

test('meldet einen unbekannten Nachrichtentyp als null', () => {
  // Feld 99 existiert im Schema nicht: Tag (99 << 3 | 2) = 0x9a 0x06, Länge 0
  const { type } = decodePushMessage(Buffer.from('9a0600', 'hex'));
  assert.equal(type, null);
});
