'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Redactor } = require('../tools/redact');

const VIN = 'W1N4630001A123456';

test('ersetzt VINs in Schlüsseln und Werten durch gleichbleibende Platzhalter', () => {
  const redactor = new Redactor([VIN]);
  const { data } = redactor.message('vehicle_status_updates', {
    sequence_number: 1,
    vehicle_status_updates: { [VIN]: { fin_or_vin: VIN, full_update: true, soc: { value: 78 } } },
  });

  assert.deepEqual(Object.keys(data.vehicle_status_updates), ['TESTVIN0000000001']);
  assert.equal(data.vehicle_status_updates.TESTVIN0000000001.fin_or_vin, 'TESTVIN0000000001');
  assert.equal(data.vehicle_status_updates.TESTVIN0000000001.soc.value, 78);
  assert.doesNotMatch(JSON.stringify(data), new RegExp(VIN));
});

test('ersetzt auch VINs, die vorher nicht bekannt waren', () => {
  const redactor = new Redactor();
  const { data } = redactor.message('assigned_vehicles', { vins: [VIN, 'WDD2130041A654321', VIN] });
  assert.deepEqual(data.vins, ['TESTVIN0000000001', 'TESTVIN0000000002', 'TESTVIN0000000001']);
});

test('entfernt Standortwerte in beiden Formaten', () => {
  const redactor = new Redactor([VIN]);
  const status = redactor.message('vehicle_status_updates', {
    vehicle_status_updates: {
      [VIN]: {
        position_lat: { value: 48.7758, metadata: { timestamp: { seconds: 1 } } },
        position_long: { value: 9.1829 },
        position_heading: { value: 180.5 },
        smart_charging_information: { value: { location_name: 'Zuhause' } },
      },
    },
  }).data.vehicle_status_updates.TESTVIN0000000001;
  assert.deepEqual(status.position_lat, { metadata: { timestamp: { seconds: 1 } }, redacted: true });
  assert.deepEqual(status.position_long, { redacted: true });
  assert.deepEqual(status.position_heading, { redacted: true });
  assert.deepEqual(status.smart_charging_information, { redacted: true });

  const vep = redactor.message('vepUpdates', {
    updates: { [VIN]: { attributes: { positionLat: { double_value: 48.7758, display_value: '48.7758' } } } },
  }).data.updates.TESTVIN0000000001;
  assert.deepEqual(vep.attributes.positionLat, { redacted: true });
});

test('lässt Nachrichten mit Kontodaten ganz weg', () => {
  const redactor = new Redactor();
  assert.deepEqual(redactor.message('user_data_update', { first_name: 'Max' }), {
    type: 'user_data_update',
    data: null,
  });
});

test('verändert gewöhnliche Zeichenketten und Zahlen nicht', () => {
  const redactor = new Redactor([VIN]);
  const { data } = redactor.message('vehicle_status_updates', {
    note: 'CHARGINGSTATUS_CHARGING',
    count: 17,
    flag: false,
    nothing: null,
  });
  assert.deepEqual(data, { note: 'CHARGINGSTATUS_CHARGING', count: 17, flag: false, nothing: null });
});
