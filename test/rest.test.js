'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RestClient } = require('../lib/rest');
const { AppProfile } = require('../lib/app-profile');
const { ApiError, RateLimitedError, TemporaryError } = require('../lib/errors');
const { VehicleStatusUpdate } = require('../lib/proto');
const { createFetchMock } = require('./helpers');

const auth = { getAccessToken: async () => 'access-1' };

function createRest(routes) {
  const fetchImpl = createFetchMock((call) => {
    if (call.url.pathname === '/v1/config') return { status: 200, body: {} };
    return routes[`${call.method} ${call.url.pathname}`]?.(call);
  });
  const profile = new AppProfile('Europe', { fetchImpl });
  const rest = new RestClient({ profile, auth, sessionId: 'SESSION-1', fetchImpl });
  const apiCalls = () => fetchImpl.calls.filter((call) => call.url.pathname !== '/v1/config');
  return { rest, apiCalls };
}

test('getVehicles fasst zugeordnete und Flottenfahrzeuge zusammen', async () => {
  const { rest, apiCalls } = createRest({
    'GET /v2/vehicles': () => ({
      status: 200,
      body: {
        assignedVehicles: [
          {
            fin: 'FIN00000000000001',
            vin: 'VIN00000000000001',
            licensePlate: ' S-EQ 123 ',
            isOwner: true,
            salesRelatedInformation: { baumuster: { baumusterDescription: 'EQA 250' } },
          },
          { fin: 'FIN00000000000002' },
          { vin: 'VIN00000000000001' },
        ],
        fleets: [{ bookedVehicles: [{ vin: 'VIN00000000000003', licensePlate: '' }] }],
      },
    }),
  });

  const vehicles = await rest.getVehicles();

  assert.deepEqual(
    vehicles.map(({ raw, ...rest }) => rest),
    [
      { vin: 'VIN00000000000003', licensePlate: '', model: '', isOwner: null },
      { vin: 'VIN00000000000001', licensePlate: 'S-EQ 123', model: 'EQA 250', isOwner: true },
      // Ohne VIN-Eintrag gilt die FIN.
      { vin: 'FIN00000000000002', licensePlate: '', model: '', isOwner: null },
    ],
  );

  const [call] = apiCalls();
  assert.equal(call.url.href, 'https://bff.emea-prod.mobilesdk.mercedes-benz.com/v2/vehicles');
  assert.equal(call.headers.authorization, 'Bearer access-1');
  assert.equal(call.headers['x-sessionid'], 'SESSION-1');
  assert.equal(call.headers['x-applicationname'], 'mycar-store-ece');
  assert.equal(call.headers['ris-os-name'], 'ios');
});

test('getVehicles liefert bei leerer Antwort eine leere Liste', async () => {
  const { rest } = createRest({ 'GET /v2/vehicles': () => ({ status: 200, body: {} }) });
  assert.deepEqual(await rest.getVehicles(), []);
});

test('getVehicles: eine unlesbare Antwort ist eine Störung, keine leere Liste', async () => {
  const { rest } = createRest({ 'GET /v2/vehicles': () => ({ status: 200, body: '<html>Wartung</html>' }) });
  await assert.rejects(rest.getVehicles(), (error) => error instanceof TemporaryError && /nicht lesbar/.test(error.message));
});

test('Fehlerstatus werden in passende Fehlerklassen übersetzt, ohne die VIN zu nennen', async () => {
  const { rest } = createRest({
    'GET /v2/vehicles': () => ({ status: 429, headers: { 'retry-after': '60' } }),
    'GET /v1/user': () => ({ status: 401, body: { code: 'unauthorized' } }),
    'GET /v1/vehicle/VIN00000000000001/capabilities': () => ({ status: 500, body: { code: 42 } }),
  });

  await assert.rejects(rest.getMasterData(), (error) => {
    assert.ok(error instanceof RateLimitedError);
    assert.equal(error.retryAfterSeconds, 60);
    return true;
  });
  await assert.rejects(rest.getUser(), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 401);
    return true;
  });
  await assert.rejects(rest.getCapabilities('VIN00000000000001'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 500);
    assert.doesNotMatch(error.message, /VIN00000000000001/);
    return true;
  });
});

test('getWidgetAttributes dekodiert die Antwort und kann das Android-Profil verwenden', async () => {
  const payload = Buffer.from(
    VehicleStatusUpdate.encode(
      VehicleStatusUpdate.fromObject({ fin_or_vin: 'VIN00000000000001', full_update: true, soc: { value: 64 } }),
    ).finish(),
  );
  const fetchImpl = createFetchMock((call) => {
    if (call.url.pathname === '/v1/config') return { status: 200, body: {} };
    return undefined;
  });
  // Binäre Antwort: eigener fetch-Ersatz statt des JSON-Helfers
  const binaryFetch = async (url, init) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/vehicleattributes')) {
      binaryFetch.calls.push({ url: target, headers: init.headers });
      return new Response(payload, { status: 200 });
    }
    return fetchImpl(url, init);
  };
  binaryFetch.calls = [];
  const profile = new AppProfile('Europe', { fetchImpl: binaryFetch });
  const rest = new RestClient({ profile, auth, fetchImpl: binaryFetch });

  const data = await rest.getWidgetAttributes('VIN00000000000001', { android: true });

  assert.equal(data.fin_or_vin, 'VIN00000000000001');
  assert.equal(data.soc.value, 64);
  const [call] = binaryFetch.calls;
  assert.equal(call.url.host, 'widget.emea-prod.mobilesdk.mercedes-benz.com');
  assert.equal(call.url.searchParams.get('usecase'), 'widget_tank');
  assert.equal(call.headers['ris-os-name'], 'android');
});

test('getWidgetAttributes meldet eine Fehlerantwort als ApiError, statt sie zu dekodieren', async () => {
  // Abgleich mit mbapi2020 7ab7eca: Dort ging die leere Antwort auf HTTP 400 als Daten an den
  // Protobuf-Parser und ergab einen leeren Datensatz ohne Hinweis auf den Fehler.
  const { rest, apiCalls } = createRest({
    'GET /v1/vehicle/VIN00000000000001/vehicleattributes': () => ({ status: 400 }),
  });

  await assert.rejects(rest.getWidgetAttributes('VIN00000000000001'), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 400);
    assert.match(error.message, /vehicleattributes.*HTTP 400/);
    assert.doesNotMatch(error.message, /VIN00000000000001/);
    return true;
  });
  const [call] = apiCalls();
  assert.equal(call.url.host, 'widget.emea-prod.mobilesdk.mercedes-benz.com');
  assert.equal(call.url.searchParams.get('usecase'), 'widget_tank');
});
