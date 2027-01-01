'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');

const accountNode = require('../nodes/mercedes-account');
const vehicleNode = require('../nodes/mercedes-vehicle');
const commandNode = require('../nodes/mercedes-command');
const connectionNode = require('../nodes/mercedes-connection');
const { withReason } = require('../nodes/common');
const { MercedesClient } = require('../lib');
const { PushMessage, ClientMessage, toPlainObject } = require('../lib/proto');
const { createLoginServer, createToken, createSocketServer, waitFor, TOKEN_RESPONSE } = require('./helpers');

const VIN = 'TESTVIN0000000001';
const OTHER_VIN = 'TESTVIN0000000002';
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercedes-nodes-'));
const tokenFile = (id) => path.join(userDir, 'mercedes', `${id}.json`);
// Zuletzt bekannter Stand von Fahrzeugliste und Fähigkeiten
const knownFile = (id) => path.join(userDir, 'mercedes', `${id}.known.json`);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

helper.init(require.resolve('node-red'), { userDir });

const FAST = {
  idleTimeoutMs: 10_000,
  reconnectDelayMs: 30,
  pingIntervalMs: 10_000,
  retryBaseMs: 20,
  retryMaxMs: 40,
  rejectedRetryBaseMs: 20,
  rejectedRetryMaxMs: 40,
  closeTimeoutMs: 200,
  authRetryMs: 60_000,
};

const FAST_COMMANDS = { timeoutMs: 400, holdMs: 2_000, stateWaitMs: 250, connectTimeoutMs: 1_000 };
const NODES = [accountNode, vehicleNode, commandNode, connectionNode];

const meta = { timestamp: { seconds: 1797350000 } };

const MAX_SOC_PARAMETER = { parameterName: 'MAX_SOC', minValue: 50, maxValue: 100, steps: 10 };
const COMMAND_CAPABILITIES = {
  commands: [
    {
      commandName: 'CHARGE_PROGRAM_CONFIGURE',
      isAvailable: true,
      parameters: [
        { parameterName: 'CHARGE_PROGRAM', allowedEnums: ['DEFAULT_CHARGEPROGRAM', 'HOME_CHARGEPROGRAM', 'WORK_CHARGEPROGRAM'] },
        MAX_SOC_PARAMETER,
      ],
    },
    { commandName: 'ZEV_PRECONDITIONING_START', isAvailable: true, parameters: [] },
    { commandName: 'ZEV_PRECONDITIONING_STOP', isAvailable: true, parameters: [] },
    { commandName: 'DOORS_LOCK', isAvailable: true, parameters: [] },
    {
      commandName: 'TEMPERATURE_CONFIGURE',
      isAvailable: true,
      parameters: [
        { parameterName: 'TEMPERATURE_POINTS_ZONE', allowedEnums: ['FRONT_LEFT', 'FRONT_RIGHT', 'REAR_CENTER'] },
        { parameterName: 'TEMPERATURE_POINTS_TEMPERATURE', minValue: 16, maxValue: 28, steps: 1 },
      ],
    },
    { commandName: 'ZEV_PRECONDITION_CONFIGURE', isAvailable: true, parameters: [] },
    { commandName: 'ZEV_PRECONDITION_CONFIGURE_SEATS', isAvailable: true, parameters: [] },
    {
      commandName: 'SIGPOS_START',
      isAvailable: true,
      parameters: [{ parameterName: 'SIGPOS_DURATION', minValue: 0, maxValue: 10, steps: 1 }],
    },
    { commandName: 'THEFTALARM_SELECT_INTERIOR', isAvailable: true, parameters: [] },
    { commandName: 'THEFTALARM_DESELECT_INTERIOR', isAvailable: true, parameters: [] },
    // Ein Befehl, den das Fahrzeug kennt, aber nicht annimmt
    { commandName: 'WINDOWS_CLOSE', isAvailable: false, parameters: [] },
  ],
};

function statusUpdate(vin, attributes, fullUpdate = false) {
  return Buffer.from(
    PushMessage.encode(
      PushMessage.fromObject({
        vehicle_status_updates: {
          sequence_number: 1,
          vehicle_status_updates: { [vin]: { fin_or_vin: vin, full_update: fullUpdate, ...attributes } },
        },
      }),
    ).finish(),
  );
}

const fullUpdate = (vin = VIN, soc = 78) =>
  statusUpdate(
    vin,
    {
      soc: { value: soc, metadata: meta, unit: 'PERCENT' },
      rangeelectric: { value: 267, metadata: meta, unit: 'KILOMETERS' },
      chargingstatus: { value: 'CHARGINGSTATUS_CHARGE_CABLE_UNPLUGGED', metadata: meta },
      chargingactive: { metadata: meta },
      selected_charge_program: { metadata: meta },
      charge_programs: { value: [{ max_soc: 80 }], metadata: meta },
    },
    true,
  );

/** Startet einen lokalen WebSocket-Server und lässt die Nodes dagegen arbeiten. */
async function setup(
  t,
  {
    flow,
    credentials = {},
    token = createToken(),
    tokenExtra = {},
    known = null,
    loginRoutes = {},
    commandAnswer = () => ({ states: ['FINISHED'] }),
    onUpgrade,
  },
) {
  const server = await createSocketServer(onUpgrade);
  // Der Server beantwortet Befehle mit den Statusmeldungen aus `commandAnswer`.
  const commandRequests = [];
  server.wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const request = toPlainObject(ClientMessage.decode(data)).commandRequest;
      if (!request) return;
      commandRequests.push(request);
      const answer = commandAnswer(request);
      for (const state of answer.states) {
        const status = { process_id: 1, request_id: request.request_id, state };
        if (state === 'FAILED') status.errors = answer.errors ?? [];
        ws.send(
          Buffer.from(
            PushMessage.encode(
              PushMessage.fromObject({
                apptwin_command_status_updates_by_vin: {
                  sequence_number: 50 + commandRequests.length,
                  updates_by_vin: { [request.vin]: { vin: request.vin, updates_by_pid: { 1: status } } },
                },
              }),
            ).finish(),
          ),
        );
      }
    });
  });
  const fetchImpl = createLoginServer({
    [`GET /v1/vehicle/${VIN}/capabilities/commands`]: () => ({ status: 200, body: COMMAND_CAPABILITIES }),
    [`GET /v1/vehicle/${VIN}/capabilities`]: () => ({
      status: 200,
      body: { features: { precondNow: true }, vehicle: { headUnitType: 'NTG7' } },
    }),
    'GET /v2/vehicles': () => ({
      status: 200,
      body: {
        assignedVehicles: [
          {
            vin: VIN,
            licensePlate: 'S-EQ 123',
            salesRelatedInformation: { baumuster: { baumusterDescription: 'EQ Testmodell' } },
          },
        ],
      },
    }),
    ...loginRoutes,
  });
  accountNode.setClientFactory(
    (options) =>
      new MercedesClient({
        ...options,
        fetchImpl,
        socket: { ...options.socket, url: server.url, ...FAST },
        commands: FAST_COMMANDS,
      }),
  );

  fs.rmSync(path.join(userDir, 'mercedes'), { recursive: true, force: true });
  if (token) {
    fs.mkdirSync(path.join(userDir, 'mercedes'), { recursive: true });
    fs.writeFileSync(tokenFile('acc'), JSON.stringify({ region: 'Europe', deviceGuid: 'device-1', token, ...tokenExtra }));
  }
  if (known) {
    fs.mkdirSync(path.join(userDir, 'mercedes'), { recursive: true });
    fs.writeFileSync(knownFile('acc'), JSON.stringify(known));
  }

  t.after(async () => {
    await helper.unload();
    accountNode.setClientFactory();
    accountNode.setUnusedDisconnectDelay();
    await server.close();
  });

  await helper.load(NODES, flow, credentials);

  const messages = [];
  const out = helper.getNode('out');
  out?.on('input', (msg) => messages.push(msg));
  return {
    server,
    fetchImpl,
    messages,
    commandRequests,
    vehicle: helper.getNode('veh'),
    command: helper.getNode('cmd'),
    account: helper.getNode('acc'),
  };
}

const baseFlow = (vehicle = {}) => [
  { id: 'acc', type: 'mercedes-account', name: 'Konto', region: 'Europe', timeZone: 'Europe/Berlin', reconnectDelay: 60 },
  { id: 'veh', type: 'mercedes-vehicle', account: 'acc', vin: '', output: 'change', attributes: false, wires: [['out']], ...vehicle },
  { id: 'out', type: 'helper' },
];

const connected = (server) => waitFor(() => server.connections.length >= 1, { label: 'Verbindung am Server' });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test.before(() => new Promise((resolve) => helper.startServer(resolve)));
test.after(async () => {
  await new Promise((resolve) => helper.stopServer(resolve));
  fs.rmSync(userDir, { recursive: true, force: true });
});

test('der Fahrzeug-Node sendet den Zustand, sobald sich ein Wert ändert', async (t) => {
  const { server, messages, vehicle } = await setup(t, { flow: baseFlow() });
  const statuses = [];
  vehicle.on('call:status', (call) => statuses.push(call.args[0]));

  await connected(server);
  // Das gespeicherte Token wird verwendet, eine Anmeldung findet nicht statt.
  assert.equal(server.handshakes[0].authorization, 'access-1');

  server.connections[0].send(fullUpdate());
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });

  assert.equal(messages[0].topic, VIN);
  assert.equal(messages[0].payload.vin, VIN);
  assert.equal(messages[0].payload.soc, 78);
  assert.equal(messages[0].payload.maxSoc, 80);
  assert.equal(messages[0].payload.rangeKm, 267);
  assert.equal(messages[0].payload.chargingStatus, 'CHARGE_CABLE_UNPLUGGED');
  assert.ok(messages[0].changed.includes('soc'));
  assert.equal(messages[0].attributes, undefined);
  assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: '78 % · 267 km' });

  // Ein Update ohne geänderten Wert löst nichts aus ...
  server.connections[0].send(statusUpdate(VIN, { soc: { value: 78, metadata: meta } }));
  await pause(80);
  assert.equal(messages.length, 1);

  // ... ein geänderter Wert schon.
  server.connections[0].send(
    statusUpdate(VIN, {
      soc: { value: 79, metadata: meta },
      chargingactive: { value: true, metadata: meta },
      charging_power: { value: 10.8, metadata: meta },
    }),
  );
  await waitFor(() => messages.length === 2, { label: 'zweite Nachricht' });
  assert.deepEqual(messages[1].changed.sort(), ['chargingActive', 'chargingPowerKw', 'soc']);
  assert.equal(messages[1].payload.rangeKm, 267);
  assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: '79 % · 267 km · 10.8 kW' });

  // Attribute eines vorgeschalteten Nodes, womöglich mit dessen Standort, gehen nicht durch.
  vehicle.receive({ attributes: { positionLat: { value: 48.5 } } });
  await waitFor(() => messages.length === 3, { label: 'Antwort auf Anfrage' });
  assert.equal(messages[2].attributes, undefined);
});

test('im Modus "bei jedem Update" wird auch ohne Änderung gesendet', async (t) => {
  const { server, messages } = await setup(t, { flow: baseFlow({ output: 'update' }) });
  await connected(server);

  server.connections[0].send(fullUpdate());
  server.connections[0].send(statusUpdate(VIN, { soc: { value: 78, metadata: meta } }));
  await waitFor(() => messages.length === 2, { label: 'zwei Nachrichten' });

  assert.deepEqual(messages[1].changed, []);
});

test('auf Anfrage wird der aktuelle Zustand ausgegeben und die Nachricht bleibt erhalten', async (t) => {
  const { server, messages, vehicle } = await setup(t, { flow: baseFlow({ output: 'request', attributes: true }) });
  const errors = [];
  vehicle.on('call:error', (call) => errors.push(String(call.args[0])));
  await connected(server);

  // Vor den ersten Daten endet die Anfrage mit einem Fehler.
  vehicle.receive({ payload: 'jetzt' });
  await waitFor(() => errors.length === 1, { label: 'Fehler ohne Daten' });
  assert.equal(messages.length, 0);

  server.connections[0].send(fullUpdate());
  await pause(80);
  // Im Anfrage-Modus sendet der Node nicht von sich aus.
  assert.equal(messages.length, 0);

  // Ein Inject-Node ohne eingetragenes Topic sendet ein leeres.
  vehicle.receive({ payload: 'jetzt', topic: '' });
  await waitFor(() => messages.length === 1, { label: 'Antwort mit VIN als Topic' });
  assert.equal(messages.shift().topic, VIN);

  vehicle.receive({ payload: 'jetzt', topic: 'mein-topic', marker: 42, changed: ['soc'] });
  await waitFor(() => messages.length === 1, { label: 'Antwort auf Anfrage' });

  assert.equal(messages[0].topic, 'mein-topic');
  assert.equal(messages[0].marker, 42);
  assert.equal(messages[0].payload.soc, 78);
  assert.equal(messages[0].changed, undefined);
  assert.deepEqual(messages[0].attributes.soc, {
    value: 78,
    status: 'VALID',
    timestamp: 1797350000000,
    unit: 'PERCENT',
    displayValue: null,
  });
});

test('mit VIN verarbeitet der Node nur dieses Fahrzeug, ohne VIN alle', async (t) => {
  const flow = [
    ...baseFlow({ vin: OTHER_VIN.toLowerCase() }),
    { id: 'all', type: 'mercedes-vehicle', account: 'acc', vin: '', output: 'request', wires: [['allOut']] },
    { id: 'allOut', type: 'helper' },
  ];
  const { server, messages } = await setup(t, { flow });
  const allMessages = [];
  helper.getNode('allOut').on('input', (msg) => allMessages.push(msg));
  await connected(server);

  server.connections[0].send(fullUpdate(VIN, 78));
  await pause(80);
  assert.equal(messages.length, 0);

  server.connections[0].send(fullUpdate(OTHER_VIN, 55));
  await waitFor(() => messages.length === 1, { label: 'Nachricht für das gewählte Fahrzeug' });
  assert.equal(messages[0].payload.vin, OTHER_VIN);
  assert.equal(messages[0].payload.soc, 55);

  // Ohne VIN liefert eine Anfrage je Fahrzeug eine Nachricht.
  helper.getNode('all').receive({ payload: true });
  await waitFor(() => allMessages.length === 2, { label: 'eine Nachricht je Fahrzeug' });
  assert.deepEqual(allMessages.map((msg) => msg.payload.soc).sort(), [55, 78]);
  assert.deepEqual(allMessages.map((msg) => msg.topic).sort(), [VIN, OTHER_VIN]);
});

test('eine geöffnete Tür löst eine Nachricht aus und steht in changed', async (t) => {
  const { server, messages } = await setup(t, { flow: baseFlow() });
  await connected(server);

  // CLOSED ist der erste Enum-Wert und fehlt deshalb als Wert.
  const closed = { metadata: meta };
  server.connections[0].send(
    statusUpdate(
      VIN,
      {
        soc: { value: 78, metadata: meta },
        doorlockstatusvehicle: { value: 'DOORLOCKSTATUSVEHICLE_EXTERNAL_LOCKED', metadata: meta },
        doorstatusfrontleft: closed,
        doorstatusfrontright: closed,
        doorstatusrearleft: closed,
        doorstatusrearright: closed,
        door_status_overall: { value: 'DOOR_STATUS_OVERALL_ALL_DOORS_CLOSED', metadata: meta },
      },
      true,
    ),
  );
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });
  assert.equal(messages[0].payload.locked, true);
  assert.equal(messages[0].payload.doorsClosed, true);
  assert.deepEqual(messages[0].payload.doors, {
    frontLeft: 'CLOSED',
    frontRight: 'CLOSED',
    rearLeft: 'CLOSED',
    rearRight: 'CLOSED',
  });
  // Ohne eingeschalteten Standort gibt es das Feld nicht, auch nicht in changed.
  assert.equal('position' in messages[0].payload, false);
  assert.ok(!messages[0].changed.includes('position'));

  // Dieselben Werte noch einmal: Die Türen sind ein Objekt und gelten trotzdem als unverändert.
  server.connections[0].send(statusUpdate(VIN, { doorstatusfrontleft: closed }));
  await pause(80);
  assert.equal(messages.length, 1);

  // Tür vorn links geöffnet, Fahrzeug entriegelt (jeweils die ersten Enum-Werte)
  server.connections[0].send(
    statusUpdate(VIN, {
      doorstatusfrontleft: { value: 'DOORSTATUS_OPEN', metadata: meta },
      door_status_overall: { metadata: meta },
      doorlockstatusvehicle: { metadata: meta },
    }),
  );
  await waitFor(() => messages.length === 2, { label: 'Nachricht zur geöffneten Tür' });
  assert.deepEqual(messages[1].changed.sort(), ['doors', 'doorsClosed', 'lockStatus', 'locked', 'secured']);
  assert.equal(messages[1].payload.doors.frontLeft, 'OPEN');
  assert.equal(messages[1].payload.doorsClosed, false);
  assert.equal(messages[1].payload.locked, false);
  assert.equal(messages[1].payload.secured, false);
});

test('Rückmeldewerte zu Befehlen lösen eine Nachricht aus und stehen in changed', async (t) => {
  const { server, messages } = await setup(t, { flow: baseFlow() });
  await connected(server);

  // FRONT_LEFT ist der erste Enum-Wert und fehlt deshalb als Zone.
  const temperature = (value) => ({
    temperature_points: { value: [{ temperature: { value, unit: 'CELSIUS' } }], metadata: meta },
  });
  server.connections[0].send(
    statusUpdate(
      VIN,
      {
        soc: { value: 78, metadata: meta },
        ...temperature(22),
        departuretime: { value: -1, metadata: meta },
        // INACTIVE ist der erste Enum-Wert.
        departure_time_mode: { metadata: meta },
        interior_protection_sensor_status: { value: 'PROTECTION_SENSOR_STATUS_ACTIVE', metadata: meta },
        charge_coupler_d_c_lock_status: { value: 'CHARGE_COUPLER_LOCK_STATUS_UNLOCKED', metadata: meta },
      },
      true,
    ),
  );
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });
  assert.deepEqual(messages[0].payload.targetTemperature, { frontLeft: 22 });
  assert.equal(messages[0].payload.departureTime, null);
  assert.equal(messages[0].payload.interiorProtectionSelected, true);
  assert.equal(messages[0].payload.cableLocked, false);

  // Dieselbe Temperatur noch einmal: Das Objekt gilt als unverändert.
  server.connections[0].send(statusUpdate(VIN, temperature(22)));
  await pause(80);
  assert.equal(messages.length, 1);

  // Temperatur verstellt, Abfahrtszeit gesetzt, Innenraumschutz abgewählt, Kabel verriegelt
  server.connections[0].send(
    statusUpdate(VIN, {
      ...temperature(20.5),
      departuretime: { value: 450, metadata: meta },
      departure_time_mode: { value: 'DEPARTURE_TIME_MODE_ADHOC_ACTIVE', metadata: meta },
      interior_protection_sensor_status: { value: 'PROTECTION_SENSOR_STATUS_NOT_ACTIVE_NOT_SELECTED', metadata: meta },
      // LOCKED ist der erste Enum-Wert.
      charge_coupler_d_c_lock_status: { metadata: meta },
    }),
  );
  await waitFor(() => messages.length === 2, { label: 'Nachricht zu den geänderten Werten' });
  assert.deepEqual(messages[1].changed.sort(), [
    'cableLocked',
    'departureTime',
    'departureTimeMode',
    'interiorProtectionActive',
    'interiorProtectionSelected',
    'targetTemperature',
  ]);
  assert.deepEqual(messages[1].payload.targetTemperature, { frontLeft: 20.5 });
  assert.equal(messages[1].payload.departureTime, '07:30');
  assert.equal(messages[1].payload.departureTimeMode, 'ADHOC_ACTIVE');
  assert.equal(messages[1].payload.interiorProtectionSelected, false);
  assert.equal(messages[1].payload.cableLocked, true);
});

test('der Standort wird nur ausgegeben, wenn er im Node eingeschaltet ist', async (t) => {
  const flow = [
    ...baseFlow(),
    { id: 'pos', type: 'mercedes-vehicle', account: 'acc', vin: '', output: 'change', position: true, wires: [['posOut']] },
    { id: 'posOut', type: 'helper' },
  ];
  const { server, messages, vehicle } = await setup(t, { flow });
  const withPosition = [];
  helper.getNode('posOut').on('input', (msg) => withPosition.push(msg));
  await connected(server);

  const position = (latitude) => ({
    position_lat: { value: latitude, metadata: meta },
    position_long: { value: 9.25, metadata: meta },
    position_heading: { value: 180, metadata: meta },
  });
  server.connections[0].send(statusUpdate(VIN, { soc: { value: 78, metadata: meta }, ...position(48.5) }, true));
  await waitFor(() => messages.length === 1 && withPosition.length === 1, { label: 'erste Nachrichten' });

  assert.equal('position' in messages[0].payload, false);
  assert.deepEqual(withPosition[0].payload.position, { latitude: 48.5, longitude: 9.25, heading: 180 });
  assert.ok(withPosition[0].changed.includes('position'));

  // Ein neuer Standort löst nur beim Node mit eingeschaltetem Standort eine Nachricht aus.
  server.connections[0].send(statusUpdate(VIN, position(48.6)));
  await waitFor(() => withPosition.length === 2, { label: 'Nachricht zum neuen Standort' });
  assert.deepEqual(withPosition[1].changed, ['position']);
  await pause(80);
  assert.equal(messages.length, 1);

  // Dasselbe gilt für Anfragen.
  helper.getNode('pos').receive({ payload: true });
  vehicle.receive({ payload: true });
  await waitFor(() => withPosition.length === 3 && messages.length === 2, { label: 'Antworten auf Anfragen' });
  assert.equal(withPosition[2].payload.position.latitude, 48.6);
  assert.equal('position' in messages[1].payload, false);
});

test('der Editor kann die Fahrzeuge eines Kontos abrufen', async (t) => {
  await setup(t, { flow: baseFlow() });

  const response = await helper.request().get('/mercedes/accounts/acc/vehicles').expect(200);
  assert.deepEqual(response.body, [{ vin: VIN, model: 'EQ Testmodell', licensePlate: 'S-EQ 123' }]);

  await helper.request().get('/mercedes/accounts/unbekannt/vehicles').expect(404);
  await helper.request().get('/mercedes/accounts/veh/vehicles').expect(404);
});

test('ohne Token meldet sich der Konto-Node mit den Zugangsdaten an', async (t) => {
  const { server, fetchImpl } = await setup(t, {
    flow: baseFlow(),
    token: null,
    credentials: { acc: { email: 'user@example.com', password: 'geheim' } },
  });

  await connected(server);

  assert.equal(server.handshakes[0].authorization, 'access-new');
  const stored = JSON.parse(fs.readFileSync(tokenFile('acc'), 'utf8'));
  assert.equal(stored.token.access_token, 'access-new');
  assert.equal(stored.user, sha256('user@example.com'));
  // Die Zugangsdaten selbst stehen nicht in der Token-Datei.
  assert.doesNotMatch(JSON.stringify(stored), /geheim|user@example\.com/);
  assert.equal(fetchImpl.calls.filter((call) => call.url.pathname === '/ciam/auth/login/pass').length, 1);
});

test('ein Token eines anderen Kontos wird nicht weiterverwendet', async (t) => {
  const { server } = await setup(t, {
    flow: baseFlow(),
    tokenExtra: { user: sha256('alt@example.com') },
    credentials: { acc: { email: 'Neu@Example.com', password: 'geheim' } },
  });

  await connected(server);

  // Statt des gespeicherten Tokens (access-1) wurde neu angemeldet.
  assert.equal(server.handshakes[0].authorization, 'access-new');
  assert.equal(JSON.parse(fs.readFileSync(tokenFile('acc'), 'utf8')).user, sha256('neu@example.com'));
});

test('eine beschädigte Token-Datei führt zu einer neuen Anmeldung', async (t) => {
  const { server, account } = await setup(t, { flow: baseFlow(), credentials: { acc: { email: 'user@example.com', password: 'geheim' } } });
  await connected(server);
  await account.close();
  // Etwa nach einem Stromausfall
  fs.writeFileSync(tokenFile('acc'), '');
  accountNode.setUnusedDisconnectDelay(10);
  await helper.unload();
  await helper.load(NODES, baseFlow(), { acc: { email: 'user@example.com', password: 'geheim' } });

  await waitFor(() => server.handshakes.at(-1).authorization === 'access-new', { label: 'neue Anmeldung' });
  assert.equal(JSON.parse(fs.readFileSync(tokenFile('acc'), 'utf8')).token.refresh_token, 'refresh-new');
});

test('ohne Token und Zugangsdaten zeigt der Fahrzeug-Node, dass eine Anmeldung fehlt', async (t) => {
  const { server, vehicle, account } = await setup(t, { flow: baseFlow(), token: null });
  const statuses = [];
  vehicle.on('call:status', (call) => statuses.push(call.args[0]));

  await waitFor(() => account.connection.state === 'auth-required', { label: 'Anmeldung nötig' });
  await waitFor(() => statuses.some((status) => status.fill === 'red'), { label: 'roter Status' });

  assert.equal(server.handshakes.length, 0);
  assert.match(account.connection.error, /credentials|Zugangsdaten/i);
});

test('abgelehnte Zugangsdaten werden nur einmal gesendet', async (t) => {
  const { server, fetchImpl, account } = await setup(t, {
    flow: baseFlow(),
    token: null,
    credentials: { acc: { email: 'user@example.com', password: 'falsch' } },
    loginRoutes: { 'POST /ciam/auth/login/pass': () => ({ status: 401, body: { error: 'invalid_credentials' } }) },
  });
  const errors = [];
  account.on('call:error', (call) => errors.push(String(call.args[0])));

  await waitFor(() => account.connection.state === 'auth-required', { label: 'Anmeldung abgelehnt' });
  await pause(100);

  assert.equal(server.handshakes.length, 0);
  assert.equal(fetchImpl.calls.filter((call) => call.url.pathname === '/ciam/auth/login/pass').length, 1);
  assert.match(account.connection.error, /HTTP 401/);
  assert.doesNotMatch(account.connection.error, /falsch/);
});

test('ein Fahrzeug-Node ohne Konto meldet das im Status', async (t) => {
  t.after(() => helper.unload());
  await helper.load(NODES, [
    { id: 'veh', type: 'mercedes-vehicle', account: '', vin: '' },
    { id: 'cmd', type: 'mercedes-command', account: '', vin: '', command: 'maxSoc' },
  ]);
  helper.getNode('cmd').receive({ payload: 80 });
  // Der Node bleibt funktionslos, wirft aber keinen Fehler.
  helper.getNode('veh').receive({ payload: true });
  await pause(20);
  assert.equal(lastStatus(helper.getNode('veh')).text, 'mercedes-vehicle.status.no-account');
  assert.equal(lastStatus(helper.getNode('cmd')).text, 'mercedes-command.status.no-account');
});

test('beim Löschen des Konto-Nodes verschwinden sein Token und der gemerkte Stand', async (t) => {
  const { server, account } = await setup(t, { flow: baseFlow() });
  await connected(server);
  await helper.request().get('/mercedes/accounts/acc/vehicles').expect(200);
  assert.ok(fs.existsSync(tokenFile('acc')));
  assert.ok(fs.existsSync(knownFile('acc')));

  await account.close(true);

  assert.ok(!fs.existsSync(tokenFile('acc')));
  assert.ok(!fs.existsSync(knownFile('acc')));
  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
});

const commandFlow = (command = {}) => [
  { id: 'acc', type: 'mercedes-account', name: 'Konto', region: 'Europe', timeZone: 'Europe/Berlin', reconnectDelay: 60 },
  { id: 'cmd', type: 'mercedes-command', account: 'acc', vin: '', command: 'maxSoc', maxSoc: '', program: '', wires: [['out']], ...command },
  { id: 'out', type: 'helper' },
];

/** Sammelt Status und Fehler des Befehls-Nodes. */
function watch(node) {
  const statuses = [];
  const errors = [];
  node.on('call:status', (call) => statuses.push(call.args[0]));
  node.on('call:error', (call) => errors.push(call.args[0]));
  return { statuses, errors };
}

test('der Befehls-Node setzt die Ladegrenze aus msg.payload und gibt das Ergebnis aus', async (t) => {
  const { server, messages, command, commandRequests, account } = await setup(t, { flow: commandFlow() });
  const { statuses } = watch(command);
  await connected(server);
  // Der Zustand nennt das gewählte Programm, das beim Setzen der Grenze erhalten bleibt.
  server.connections[0].send(fullUpdate());
  await waitFor(() => account.client.vehicles.has(VIN), { label: 'Fahrzeugzustand' });

  command.receive({ payload: 90, marker: 7 });
  await waitFor(() => messages.length === 1, { label: 'Ergebnis des Befehls' });

  // Ohne eingetragene VIN gilt das einzige Fahrzeug des Kontos.
  assert.equal(commandRequests.length, 1);
  assert.equal(commandRequests[0].vin, VIN);
  assert.deepEqual(commandRequests[0].charge_program_configure, { max_soc: { value: 90 } });

  assert.equal(messages[0].marker, 7);
  assert.equal(messages[0].topic, VIN);
  assert.equal(messages[0].payload.command, 'maxSoc');
  assert.equal(messages[0].payload.state, 'FINISHED');
  assert.equal(messages[0].payload.vin, VIN);
  assert.equal(statuses[0].fill, 'blue');
  assert.equal(statuses.at(-1).fill, 'green');
});

test('im Befehls-Node eingetragene Werte haben Vorrang vor der Nachricht', async (t) => {
  const { server, messages, command, commandRequests } = await setup(t, {
    flow: commandFlow({ vin: VIN.toLowerCase(), maxSoc: '70', program: 'HOME' }),
  });
  await connected(server);

  command.receive({ payload: 100 });
  await waitFor(() => messages.length === 1, { label: 'Ergebnis des Befehls' });

  assert.deepEqual(commandRequests[0].charge_program_configure, {
    charge_program: 'HOME_CHARGE_PROGRAM',
    max_soc: { value: 70 },
  });
});

test('der Befehls-Node wählt ein Ladeprogramm und nimmt Objekte als payload', async (t) => {
  const { server, messages, command, commandRequests, account } = await setup(t, {
    flow: commandFlow({ command: 'chargeProgram' }),
  });
  await connected(server);
  // Ohne Ladegrenze braucht der Befehl den Zustand, um die bisherige Grenze zu erhalten.
  server.connections[0].send(fullUpdate());
  await waitFor(() => account.client.vehicles.has(VIN), { label: 'Fahrzeugzustand' });

  command.receive({ payload: 'work' });
  await waitFor(() => messages.length === 1, { label: 'erstes Ergebnis' });
  command.receive({ payload: { program: 'HOME', maxSoc: 60 } });
  await waitFor(() => messages.length === 2, { label: 'zweites Ergebnis' });

  assert.equal(commandRequests[0].charge_program_configure.charge_program, 'WORK_CHARGE_PROGRAM');
  assert.deepEqual(commandRequests[1].charge_program_configure, {
    charge_program: 'HOME_CHARGE_PROGRAM',
    max_soc: { value: 60 },
  });
  assert.equal(messages[1].payload.command, 'chargeProgram');
});

test('der Befehl kann aus msg.command kommen', async (t) => {
  const { server, messages, command, commandRequests } = await setup(t, { flow: commandFlow({ command: 'msg' }) });
  const { errors } = watch(command);
  await connected(server);

  command.receive({ command: 'preconditioningStart' });
  await waitFor(() => messages.length === 1, { label: 'Ergebnis des Befehls' });
  assert.equal(commandRequests[0].command, 'zev_preconditioning_start');
  assert.equal(messages[0].payload.command, 'preconditioningStart');

  command.receive({ command: 'tuerenOeffnen' });
  await waitFor(() => errors.length === 1, { label: 'Fehler bei unbekanntem Befehl' });
  // Der Test-Helfer lädt keine Übersetzungen; dort erscheint statt des Textes dessen Schlüssel.
  assert.match(String(errors[0]), /unknown-command|tuerenOeffnen/);
  assert.equal(commandRequests.length, 1);
});

test('kommt der Befehl aus msg.command, gelten Werte eines früher gewählten Befehls nicht', async (t) => {
  const context = await setup(t, {
    flow: commandFlow({ command: 'msg', maxSoc: '80', program: 'HOME', enabled: 'false' }),
  });
  await connected(context.server);

  const limit = await sendCommand(context, { command: 'maxSoc', payload: { value: 60, program: 'WORK' } });
  assert.deepEqual(limit.charge_program_configure, { charge_program: 'WORK_CHARGE_PROGRAM', max_soc: { value: 60 } });
  const protection = await sendCommand(context, { command: 'interiorProtection', payload: true });
  assert.equal(protection.command, 'theftalarm_select_interior');
});

test('ungültige Werte und abgelehnte Befehle enden als Fehler ohne Ausgabe', async (t) => {
  const { server, messages, command, commandRequests } = await setup(t, {
    flow: commandFlow({ program: 'DEFAULT' }),
    commandAnswer: () => ({ states: ['PROCESSING', 'FAILED'], errors: [{ code: 'RIS_1', message: 'nicht möglich' }] }),
  });
  const { statuses, errors } = watch(command);
  await connected(server);

  // Ungültige Ladegrenze: Es wird nichts gesendet.
  command.receive({ payload: 85 });
  await waitFor(() => errors.length === 1, { label: 'Fehler bei ungültigem Wert' });
  assert.equal(commandRequests.length, 0);
  assert.equal(errors[0].code, 'INVALID');

  // Gültiger Wert, aber das Fahrzeug lehnt ab.
  command.receive({ payload: 80 });
  await waitFor(() => errors.length === 2, { label: 'Fehler bei Ablehnung' });
  assert.equal(commandRequests.length, 1);
  assert.equal(errors[1].code, 'FAILED');
  assert.match(errors[1].message, /RIS_1: nicht möglich/);

  assert.equal(messages.length, 0);
  assert.equal(statuses.at(-1).fill, 'red');
  // Der Status nennt den Grund, bei einer Ablehnung den des Fahrzeugs.
  const reasons = statuses.map((status) => status.text).filter((text) => /status\.failed/.test(text));
  assert.match(reasons[0], /status\.failed: .*50 bis 100 %/);
  assert.match(reasons[1], /status\.failed: .*RIS_1: nicht möglich/);
});

// ---------------------------------------------------------------------------
// Weitere Befehle des Befehls-Nodes
// ---------------------------------------------------------------------------

/** Schickt eine Nachricht an den Befehls-Node und liefert den dabei gesendeten Befehl. */
async function sendCommand(context, msg) {
  const before = context.commandRequests.length;
  const results = context.messages.length;
  context.command.receive(msg);
  await waitFor(() => context.messages.length === results + 1, { label: 'Ergebnis des Befehls' });
  assert.equal(context.commandRequests.length, before + 1);
  return context.commandRequests.at(-1);
}

const temperatures = (request) =>
  Object.fromEntries(
    request.temperature_configure.temperature_points.map((point) => [
      String(point.zone).replace(/_/g, '').toLowerCase(),
      point.temperature_in_celsius,
    ]),
  );

test('Befehle ohne Angaben: der Zeitstempel eines Inject-Nodes stört nicht', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'lock' }) });
  await connected(context.server);

  const request = await sendCommand(context, { payload: 1797350000000 });

  assert.equal(request.command, 'doors_lock');
  assert.equal(context.messages[0].payload.command, 'lock');
  assert.equal(context.messages[0].payload.state, 'FINISHED');
});

test('Temperatur: der im Node eingetragene Wert hat Vorrang und gilt für die vorderen Zonen', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'temperature', temperature: '21.5' }) });
  await connected(context.server);

  const request = await sendCommand(context, { payload: 26 });

  assert.deepEqual(temperatures(request), { frontleft: 21.5, frontright: 21.5 });
});

test('Temperatur: Wert aus der Nachricht, als Zahl für die gewählte Zone oder als Zonenliste', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'temperature', zone: 'frontRight' }) });
  await connected(context.server);

  // Eine Zahl gilt für die im Node gewählte Zone.
  assert.deepEqual(temperatures(await sendCommand(context, { payload: 22 })), { frontright: 22 });
  // Eine Zonenliste gilt so, wie sie ist; vorn rechts behält den eben bestätigten Wert.
  assert.deepEqual(temperatures(await sendCommand(context, { payload: { frontLeft: 20, rearCenter: 19 } })), {
    frontleft: 20,
    frontright: 22,
    rearcenter: 19,
  });
  assert.deepEqual(temperatures(await sendCommand(context, { payload: { temperature: 23.5 } })), {
    frontleft: 20,
    frontright: 23.5,
  });
});

test('Sitzheizung: Angaben aus dem Node und aus der Nachricht ergänzen sich', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'preconditioningSeats', seatFrontLeft: 'true', seatRearRight: '' }) });
  await connected(context.server);

  const request = await sendCommand(context, { payload: { frontLeft: false, rearLeft: false, rearRight: true } });

  // Vorn links gilt der Node, die übrigen Sitze kommen aus der Nachricht.
  assert.deepEqual(request.zev_precondition_configure_seats, {
    front_left: { value: true },
    rear_left: {},
    rear_right: { value: true },
  });
});

test('Abfahrtszeit: aus der Nachricht, auch zum Abschalten und wenn im Node nur ein Leerzeichen steht', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'departureTime', time: ' ' }) });
  await connected(context.server);

  const set = await sendCommand(context, { command: 'departureTime', payload: '06:45' });
  assert.deepEqual(set.zev_precondition_configure, { departure_time_mode: 'SINGLE_DEPARTURE', departure_time: 405 });

  for (const payload of ['off', false, { time: 'off' }]) {
    const off = await sendCommand(context, { command: 'departureTime', payload });
    assert.deepEqual(off.zev_precondition_configure, {});
  }
});

test('Lichtsignal: die Dauer kommt aus dem Node oder aus msg.payload.duration', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'flashLights' }) });
  await connected(context.server);

  // Der Zeitstempel eines Inject-Nodes gilt nicht als Dauer.
  assert.equal((await sendCommand(context, { payload: 1797350000000 })).sigpos_start.sigpos_duration, 8);
  assert.equal((await sendCommand(context, { payload: { duration: 3 } })).sigpos_start.sigpos_duration, 3);
});

test('Schutzfunktionen: Ein und Aus aus der Nachricht oder aus dem Node', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'interiorProtection' }) });
  const { errors } = watch(context.command);
  await connected(context.server);

  assert.equal((await sendCommand(context, { payload: false })).command, 'theftalarm_deselect_interior');
  assert.equal((await sendCommand(context, { payload: 'on' })).command, 'theftalarm_select_interior');
  assert.equal((await sendCommand(context, { payload: { enabled: false } })).command, 'theftalarm_deselect_interior');

  // Ohne Ja oder Nein wird nichts gesendet.
  context.command.receive({ payload: 1797350000000 });
  await waitFor(() => errors.length === 1, { label: 'Fehler ohne Angabe' });
  assert.equal(context.commandRequests.length, 3);
});

test('Schutzfunktionen: der im Node gewählte Zustand hat Vorrang', async (t) => {
  const context = await setup(t, { flow: commandFlow({ command: 'interiorProtection', enabled: 'true' }) });
  await connected(context.server);

  assert.equal((await sendCommand(context, { payload: false })).command, 'theftalarm_select_interior');
});

test('der Editor erfährt, welche Befehle ein Fahrzeug annimmt', async (t) => {
  await setup(t, { flow: commandFlow() });
  const ask = (account, body) => helper.request().post(`/mercedes/accounts/${account}/commands`).send(body);

  // Ohne VIN gilt das einzige Fahrzeug des Kontos.
  const response = await ask('acc', { vin: '' }).expect(200);
  assert.equal(response.body.vin, VIN);
  assert.deepEqual(response.body.commands, [
    'maxSoc',
    'chargeProgram',
    'preconditioningStart',
    'preconditioningStop',
    'temperature',
    'preconditioningSeats',
    'departureTime',
    'lock',
    'flashLights',
    'interiorProtection',
  ]);
  // Befehle, die das Fahrzeug nicht annimmt, fehlen.
  assert.ok(!response.body.commands.includes('windowsClose'));
  assert.deepEqual(response.body.options.maxSoc, { min: 50, max: 100, step: 10 });
  assert.deepEqual(response.body.options.chargePrograms, ['DEFAULT', 'HOME', 'WORK']);
  assert.deepEqual(response.body.options.temperature, { min: 16, max: 28, zones: ['frontLeft', 'frontRight', 'rearCenter'] });
  assert.deepEqual(response.body.options.flashLights, { maxSeconds: 10 });
  assert.deepEqual(response.body.options.interiorProtection, { on: true, off: true });
  // Die Angaben sind frisch abgefragt.
  assert.equal(response.body.stale, false);
  assert.ok(Math.abs(response.body.updatedAt - Date.now()) < 5000);

  // Die VIN steht im Rumpf der Anfrage; Groß- und Kleinschreibung ist egal.
  assert.equal((await ask('acc', { vin: VIN.toLowerCase() }).expect(200)).body.vin, VIN);

  assert.equal((await ask('acc', { vin: OTHER_VIN }).expect(400)).body.error, 'unknown-vin');
  await ask('unbekannt', { vin: '' }).expect(404);
  await ask('cmd', { vin: '' }).expect(404);
});

// ---------------------------------------------------------------------------
// Störungen bei Mercedes: Fahrzeugliste und Fähigkeiten
// ---------------------------------------------------------------------------

/** Antwort eines Servers, die sich während des Tests auf eine Störung umstellen lässt. */
function switchable(body) {
  const answer = () => (answer.status === 200 ? { status: 200, body } : { status: answer.status, body: 'Bad Gateway' });
  answer.status = 200;
  return answer;
}
const VEHICLE_LIST = {
  assignedVehicles: [
    { vin: VIN, licensePlate: 'S-EQ 123', salesRelatedInformation: { baumuster: { baumusterDescription: 'EQ Testmodell' } } },
  ],
};
const describeCommands = () => helper.request().post('/mercedes/accounts/acc/commands').send({ vin: '' });

test('beantwortet Mercedes die Fähigkeiten nicht, sendet der Befehls-Node mit dem zuletzt bekannten Stand', async (t) => {
  const capabilities = switchable(COMMAND_CAPABILITIES);
  const { server, messages, command, commandRequests, account } = await setup(t, {
    flow: commandFlow({ program: 'DEFAULT' }),
    loginRoutes: { [`GET /v1/vehicle/${VIN}/capabilities/commands`]: capabilities },
  });
  const warnings = [];
  account.on('call:warn', (call) => warnings.push(call.args[0]));
  await connected(server);

  command.receive({ payload: 80 });
  await waitFor(() => messages.length === 1, { label: 'erster Befehl' });

  // Die Fähigkeiten sind neu abzufragen, und Mercedes antwortet mit einem Serverfehler.
  capabilities.status = 502;
  account.client.commands.invalidate(VIN);
  command.receive({ payload: 90 });
  await waitFor(() => messages.length === 2, { label: 'Befehl während der Störung' });

  assert.equal(commandRequests.length, 2);
  assert.deepEqual(commandRequests[1].charge_program_configure, { max_soc: { value: 90 } });
  assert.equal(messages[1].payload.state, 'FINISHED');

  // Der Dialog zeigt weiter die Befehle des Fahrzeugs und erfährt, dass der Stand nicht frisch ist.
  const described = (await describeCommands().expect(200)).body;
  assert.equal(described.stale, true);
  assert.ok(described.commands.includes('maxSoc') && !described.commands.includes('windowsClose'));

  // Die Störung steht einmal im Protokoll, nicht bei jeder Abfrage.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 502.*zuletzt bekannte Stand/);
  assert.doesNotMatch(warnings[0], new RegExp(VIN));
});

test('ohne bekannten Stand scheitert der Befehl bei einer Störung mit einer klaren Meldung', async (t) => {
  const capabilities = switchable(COMMAND_CAPABILITIES);
  capabilities.status = 502;
  const { server, messages, command, commandRequests } = await setup(t, {
    flow: commandFlow({ program: 'DEFAULT' }),
    loginRoutes: { [`GET /v1/vehicle/${VIN}/capabilities/commands`]: capabilities },
  });
  const { errors } = watch(command);
  await connected(server);

  command.receive({ payload: 80 });
  await waitFor(() => errors.length === 1, { label: 'Fehler des Befehls' });

  assert.equal(errors[0].code, 'NO_CAPABILITIES');
  assert.match(errors[0].message, /Der Befehl wurde nicht gesendet/i);
  assert.equal(commandRequests.length, 0);
  // Auch der Dialog erfährt den Grund.
  assert.match((await describeCommands().expect(502)).body.error, /HTTP 502/);

  // Der nächste Versuch gelingt, sobald Mercedes wieder antwortet.
  capabilities.status = 200;
  command.receive({ payload: 80 });
  await waitFor(() => messages.length === 1, { label: 'Befehl nach der Störung' });
});

test('ohne bekannte Fahrzeugliste scheitert ein Befehl ohne VIN bei einer Störung mit einer klaren Meldung', async (t) => {
  const vehicles = switchable(VEHICLE_LIST);
  vehicles.status = 502;
  const { server, messages, command, commandRequests } = await setup(t, {
    flow: commandFlow({ program: 'DEFAULT' }),
    loginRoutes: { 'GET /v2/vehicles': vehicles },
  });
  const { errors } = watch(command);
  await connected(server);

  command.receive({ payload: 80 });
  await waitFor(() => errors.length === 1, { label: 'Fehler des Befehls' });

  // Im Test sind die Textkataloge nicht geladen; die Meldung ist dann ihr Schlüssel.
  assert.equal(errors[0].message, 'mercedes-command.errors.vehicles-failed');
  for (const language of ['de', 'en-US']) {
    const catalog = require(`../nodes/locales/${language}/mercedes-command.json`);
    assert.match(catalog['mercedes-command'].errors['vehicles-failed'], /__error__/);
  }
  assert.equal(commandRequests.length, 0);

  vehicles.status = 200;
  command.receive({ payload: 80 });
  await waitFor(() => messages.length === 1, { label: 'Befehl nach der Störung' });
});

test('Fahrzeugliste und Fähigkeiten überstehen einen Neustart und eine Störung bei Mercedes', async (t) => {
  const capabilities = switchable(COMMAND_CAPABILITIES);
  const vehicles = switchable(VEHICLE_LIST);
  const flow = commandFlow({ program: 'DEFAULT' });
  const { server, messages, command, commandRequests } = await setup(t, {
    flow,
    loginRoutes: { [`GET /v1/vehicle/${VIN}/capabilities/commands`]: capabilities, 'GET /v2/vehicles': vehicles },
  });
  await connected(server);
  command.receive({ payload: 80 });
  await waitFor(() => messages.length === 1, { label: 'Befehl vor dem Neustart' });

  // Beides liegt neben dem Token im Benutzerverzeichnis.
  const stored = JSON.parse(fs.readFileSync(knownFile('acc'), 'utf8'));
  assert.deepEqual(Object.keys(stored.entries).sort(), [`capabilities:${VIN}`, 'vehicles']);
  assert.equal(stored.region, 'Europe');
  assert.deepEqual(stored.entries.vehicles.value, [{ vin: VIN, model: 'EQ Testmodell', licensePlate: 'S-EQ 123' }]);
  assert.equal(fs.statSync(knownFile('acc')).mode & 0o777, 0o600);

  // Neustart eine Stunde später, während Mercedes beide Abfragen nicht beantwortet
  await helper.unload();
  for (const entry of Object.values(stored.entries)) entry.time -= 3_600_000;
  fs.writeFileSync(knownFile('acc'), JSON.stringify(stored));
  capabilities.status = 502;
  vehicles.status = 502;
  await helper.load(NODES, flow, {});
  const after = [];
  helper.getNode('out').on('input', (msg) => after.push(msg));
  await waitFor(() => server.connections.length === 2, { label: 'Verbindung nach dem Neustart' });

  // Ohne eingetragene VIN braucht der Befehl die Fahrzeugliste und die Fähigkeiten.
  helper.getNode('cmd').receive({ payload: 90 });
  await waitFor(() => after.length === 1, { label: 'Befehl nach dem Neustart' });
  assert.equal(commandRequests.length, 2);
  assert.equal(commandRequests[1].vin, VIN);

  // Der Dialog bekommt Fahrzeuge und Befehle aus dem gemerkten Stand und dessen Zeitpunkt.
  const list = await helper.request().get('/mercedes/accounts/acc/vehicles').expect(200);
  assert.deepEqual(list.body, [{ vin: VIN, model: 'EQ Testmodell', licensePlate: 'S-EQ 123' }]);
  const described = (await describeCommands().expect(200)).body;
  assert.equal(described.stale, true);
  assert.equal(described.updatedAt, stored.entries[`capabilities:${VIN}`].time);
  assert.ok(described.commands.includes('maxSoc'));
});

test('der gemerkte Stand eines anderen Kontos wird nicht verwendet', async (t) => {
  const vehicles = switchable(VEHICLE_LIST);
  vehicles.status = 502;
  await setup(t, {
    flow: commandFlow(),
    credentials: { acc: { email: 'neu@example.com', password: 'geheim' } },
    tokenExtra: { user: sha256('neu@example.com') },
    known: {
      user: sha256('alt@example.com'),
      region: 'Europe',
      entries: { vehicles: { time: Date.now(), value: [{ vin: OTHER_VIN, model: 'Fremdes Fahrzeug', licensePlate: '' }] } },
    },
    loginRoutes: { 'GET /v2/vehicles': vehicles },
  });
  const list = () => helper.request().get('/mercedes/accounts/acc/vehicles');

  // Die fremde Liste gilt weder als frisch noch als Rückfall bei einer Störung.
  assert.match((await list().expect(502)).body.error, /HTTP 502/);

  vehicles.status = 200;
  assert.deepEqual((await list().expect(200)).body, [{ vin: VIN, model: 'EQ Testmodell', licensePlate: 'S-EQ 123' }]);
  const stored = JSON.parse(fs.readFileSync(knownFile('acc'), 'utf8'));
  assert.equal(stored.user, sha256('neu@example.com'));
  assert.doesNotMatch(JSON.stringify(stored), /Fremdes Fahrzeug|geheim|neu@example\.com/);
});

// ---------------------------------------------------------------------------
// Unabhängige Nachrichten, Statusanzeige und Deploy
// ---------------------------------------------------------------------------

test('ein Flow, der seine Nachricht verändert, stört weder den Vergleich noch andere Nodes', async (t) => {
  const flow = [
    ...baseFlow({ attributes: true }),
    { id: 'veh2', type: 'mercedes-vehicle', account: 'acc', vin: '', output: 'change', wires: [['out2']] },
    { id: 'out2', type: 'helper' },
  ];
  const { server, messages, account } = await setup(t, { flow });
  helper.getNode('out').on('input', (msg) => {
    msg.payload.soc = 'verändert';
    msg.attributes.soc.value = -1;
  });
  const others = [];
  helper.getNode('out2').on('input', (msg) => others.push(msg));
  await connected(server);

  server.connections[0].send(fullUpdate());
  await waitFor(() => messages.length === 1 && others.length === 1, { label: 'erste Nachrichten' });
  // Dasselbe Update noch einmal: Es hat sich nichts geändert.
  server.connections[0].send(statusUpdate(VIN, { soc: { value: 78, metadata: meta } }));
  await pause(80);

  assert.equal(messages.length, 1);
  assert.equal(others.length, 1);
  assert.equal(others[0].payload.soc, 78);
  assert.equal(account.client.getEvState(VIN).soc, 78);
});

test('msg.attributes enthält den Standort nur, wenn er im Node eingeschaltet ist', async (t) => {
  const flow = [
    ...baseFlow({ attributes: true }),
    { id: 'pos', type: 'mercedes-vehicle', account: 'acc', vin: '', output: 'change', attributes: true, position: true, wires: [['posOut']] },
    { id: 'posOut', type: 'helper' },
  ];
  const { server, messages, vehicle } = await setup(t, { flow });
  const withPosition = [];
  helper.getNode('posOut').on('input', (msg) => withPosition.push(msg));
  await connected(server);

  server.connections[0].send(
    statusUpdate(
      VIN,
      {
        soc: { value: 78, metadata: meta },
        position_lat: { value: 48.5, metadata: meta },
        position_long: { value: 9.25, metadata: meta },
        position_heading: { value: 180, metadata: meta },
      },
      true,
    ),
  );
  await waitFor(() => messages.length === 1 && withPosition.length === 1, { label: 'erste Nachrichten' });
  vehicle.receive({ payload: true });
  await waitFor(() => messages.length === 2, { label: 'Antwort auf Anfrage' });

  assert.equal(withPosition[0].attributes.positionLat.value, 48.5);
  for (const msg of messages) {
    assert.equal(msg.attributes.soc.value, 78);
    assert.doesNotMatch(JSON.stringify(msg), /position|48\.5|9\.25/i);
  }
});

test('ein Ausfall der Verbindung ist am Status zu sehen, ein kurzer Abbruch nicht', async (t) => {
  let available = true;
  const { server, messages, vehicle, account } = await setup(t, { flow: baseFlow(), onUpgrade: () => (available ? true : 503) });
  const statuses = [];
  vehicle.on('call:status', (call) => statuses.push(call.args[0]));
  await connected(server);
  server.connections[0].send(fullUpdate());
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });
  const healthy = { fill: 'green', shape: 'dot', text: '78 % · 267 km' };
  assert.deepEqual(statuses.at(-1), healthy);

  // Die Verbindung bricht ab, der nächste Versuch gelingt: Der Status bleibt, wie er ist.
  const before = statuses.length;
  server.connections[0].terminate();
  await waitFor(() => server.connections.length === 2 && account.connection.state === 'connected', { label: 'Neuverbindung' });
  assert.equal(statuses.length, before);

  // Der Server nimmt keine Verbindung mehr an.
  available = false;
  server.connections[1].terminate();
  await waitFor(() => statuses.at(-1).fill === 'yellow', { label: 'gelber Status' });
  assert.match(account.connection.error, /HTTP 503/);
  assert.match(statuses.at(-1).text, /status\.error: .*HTTP 503/);

  available = true;
  await waitFor(() => statuses.at(-1).fill === 'green', { label: 'grüner Status nach dem Ausfall' });
  assert.deepEqual(statuses.at(-1), healthy);
});

test('der Befehls-Node zeigt eine Sperre nur, solange sie besteht', async (t) => {
  let blocked = true;
  const { server, messages, command, account } = await setup(t, {
    flow: commandFlow({ command: 'lock' }),
    onUpgrade: () => (blocked ? 429 : true),
  });
  // Der Status kann schon vor dem ersten Zugriff des Tests gesetzt sein.
  const statuses = () => command.status.args.map(([status]) => status);
  await waitFor(() => statuses().at(-1)?.fill === 'red', { label: 'gesperrt' });

  blocked = false;
  await waitFor(() => account.connection.state === 'connected', { label: 'verbunden' });
  assert.deepEqual(statuses().at(-1), {});

  // Das Ergebnis eines Befehls bleibt dagegen auch über eine Neuverbindung hinweg stehen.
  command.receive({ payload: true });
  await waitFor(() => messages.length === 1, { label: 'Ergebnis des Befehls' });
  server.connections.at(-1).terminate();
  await waitFor(() => server.connections.length === 2, { label: 'Neuverbindung' });
  await pause(50);
  assert.equal(statuses().at(-1).fill, 'green');
});

test('nach einem Deploy der geänderten Nodes zeigt der Fahrzeug-Node die bekannten Daten', async (t) => {
  const { server, messages } = await setup(t, { flow: baseFlow() });
  await connected(server);
  server.connections[0].send(fullUpdate());
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });

  await helper.setFlows(baseFlow({ output: 'update' }), 'nodes');
  const vehicle = helper.getNode('veh');
  await waitFor(() => vehicle.status.called, { label: 'Status des neuen Nodes' });

  assert.deepEqual(vehicle.status.args.at(-1)[0], { fill: 'green', shape: 'dot', text: '78 % · 267 km' });
  // Die Verbindung blieb dabei bestehen.
  assert.equal(server.handshakes.length, 1);
});

test('ohne Fahrzeug- und Befehls-Nodes endet die Verbindung und beginnt mit dem nächsten wieder', async (t) => {
  accountNode.setUnusedDisconnectDelay(60);
  const { server, account } = await setup(t, { flow: baseFlow() });
  await connected(server);

  const [accountConfig, , out] = baseFlow();
  await helper.setFlows([accountConfig, out], 'nodes');
  assert.equal(helper.getNode('acc'), account);
  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
  await pause(80);
  assert.equal(account.connection.state, 'stopped');
  assert.equal(server.handshakes.length, 1);

  await helper.setFlows(baseFlow(), 'nodes');
  await waitFor(() => account.connection.state === 'connected', { label: 'erneut verbunden' });
  assert.equal(server.handshakes.length, 2);
});

test('eine Node-ID mit Pfadangaben führt nicht aus dem Ordner heraus', async (t) => {
  const victim = path.join(userDir, 'opfer.json');
  fs.writeFileSync(victim, 'unverändert');
  t.after(() => fs.rmSync(victim, { force: true }));
  const id = '../opfer';
  const [accountConfig, vehicle, out] = baseFlow();
  const { server } = await setup(t, {
    flow: [{ ...accountConfig, id }, { ...vehicle, account: id }, out],
    token: null,
    credentials: { [id]: { email: 'user@example.com', password: 'geheim' } },
  });
  await connected(server);

  // Das Token liegt im vorgesehenen Ordner, unter dem Hash der ID.
  assert.deepEqual(fs.readdirSync(path.join(userDir, 'mercedes')), [`id-${sha256(id)}.json`]);
  await helper.getNode(id).close(true);
  assert.deepEqual(fs.readdirSync(path.join(userDir, 'mercedes')), []);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'unverändert');
});

// ---------------------------------------------------------------------------
// Verbindung über einen Deploy hinweg
// ---------------------------------------------------------------------------

/** Vollständiger Deploy: Node-RED schließt alle Nodes und legt sie neu an. */
async function deploy(flow, credentials) {
  await helper.setFlows(flow, 'full', credentials);
  const messages = [];
  helper.getNode('out')?.on('input', (msg) => messages.push(msg));
  return { messages, account: helper.getNode('acc'), vehicle: helper.getNode('veh'), command: helper.getNode('cmd') };
}
const loginCount = (fetchImpl) => fetchImpl.calls.filter((call) => call.url.pathname === '/ciam/auth/login/pass').length;
// Der Test-Helfer zeichnet die Aufrufe aller Nodes gemeinsam auf; hier zählt nur der eine.
const callsOf = (node, method) => node[method].getCalls().filter((call) => call.thisValue === node);
const lastStatus = (node) => callsOf(node, 'status').at(-1)?.args[0];

test('die Verbindung übersteht einen vollständigen Deploy, und der Flow bekommt den bekannten Stand', async (t) => {
  const { server, messages, account } = await setup(t, { flow: baseFlow() });
  await connected(server);
  server.connections[0].send(fullUpdate());
  await waitFor(() => messages.length === 1, { label: 'erste Nachricht' });

  // Der Name des Kontos hat mit der Verbindung nichts zu tun.
  const [accountConfig, ...others] = baseFlow();
  const after = await deploy([{ ...accountConfig, name: 'Umbenannt' }, ...others]);

  assert.notEqual(after.account, account);
  assert.equal(after.account.client, account.client);
  assert.equal(after.account.connection.state, 'connected');
  await waitFor(() => after.messages.length === 1, { label: 'bekannter Stand nach dem Deploy' });
  assert.equal(after.messages[0].payload.soc, 78);
  assert.ok(after.messages[0].changed.includes('soc'));
  assert.deepEqual(lastStatus(after.vehicle), { fill: 'green', shape: 'dot', text: '78 % · 267 km' });

  // Ein Update kommt einmal an, nur beim neuen Node, und meldet nur die echte Änderung.
  server.connections[0].send(statusUpdate(VIN, { soc: { value: 79, metadata: meta } }));
  await waitFor(() => after.messages.length === 2, { label: 'Update nach dem Deploy' });
  await pause(50);
  assert.deepEqual(after.messages[1].changed, ['soc']);
  assert.equal(after.messages.length, 2);
  assert.equal(messages.length, 1);
  assert.equal(server.handshakes.length, 1);
});

test('auch mehrere Deploys hintereinander brauchen nur eine Verbindung und eine Anmeldung', async (t) => {
  const credentials = { acc: { email: 'user@example.com', password: 'geheim' } };
  const { server, fetchImpl } = await setup(t, { flow: baseFlow(), token: null, credentials });
  await connected(server);

  for (let i = 0; i < 5; i += 1) await deploy(baseFlow(), credentials);
  await pause(50);

  assert.equal(server.handshakes.length, 1);
  assert.equal(server.wss.clients.size, 1);
  assert.equal(loginCount(fetchImpl), 1);
});

test('im Modus "nur auf Anfrage" sendet der Node auch nach einem Deploy nichts von sich aus', async (t) => {
  const flow = baseFlow({ output: 'request' });
  const { server, account } = await setup(t, { flow });
  await connected(server);
  server.connections[0].send(fullUpdate());
  await waitFor(() => account.client.vehicles.has(VIN), { label: 'Fahrzeugzustand' });

  const after = await deploy(flow);
  await pause(50);
  assert.equal(after.messages.length, 0);

  after.vehicle.receive({ payload: true });
  await waitFor(() => after.messages.length === 1, { label: 'Antwort auf die Anfrage' });
  assert.equal(after.messages[0].payload.soc, 78);
});

for (const [label, change, credentials] of [
  ['die Pause', { reconnectDelay: 90 }, { email: 'user@example.com', password: 'geheim' }],
  ['die Zeitzone', { timeZone: 'Europe/London' }, { email: 'user@example.com', password: 'geheim' }],
  ['das Passwort', {}, { email: 'user@example.com', password: 'neu' }],
  ['die E-Mail', {}, { email: 'andere@example.com', password: 'geheim' }],
]) {
  test(`ändert sich ${label}, beginnt nach dem Deploy eine neue Verbindung`, async (t) => {
    const open = [];
    let server;
    const context = await setup(t, {
      flow: baseFlow(),
      credentials: { acc: { email: 'user@example.com', password: 'geheim' } },
      onUpgrade: () => {
        open.push(server?.wss.clients.size ?? 0);
        return true;
      },
    });
    server = context.server;
    await connected(server);
    server.connections[0].send(fullUpdate());
    await waitFor(() => context.messages.length === 1, { label: 'erste Nachricht' });

    const [accountConfig, ...others] = baseFlow();
    const after = await deploy([{ ...accountConfig, ...change }, ...others], { acc: credentials });
    await waitFor(() => after.account.connection.state === 'connected', { label: 'neue Verbindung' });

    assert.notEqual(after.account.client, context.account.client);
    assert.equal(server.handshakes.length, 2);
    // Die alte Verbindung war geschlossen, bevor die neue begann.
    assert.equal(open[1], 0);
    // Daten der alten Verbindung erscheinen nicht unter dem geänderten Konto.
    assert.equal(after.messages.length, 0);
    assert.equal(server.wss.clients.size, 1);
  });
}

test('nach abgelehnten Zugangsdaten versucht es ein Deploy erneut', async (t) => {
  const credentials = { acc: { email: 'user@example.com', password: 'geheim' } };
  let rejected = true;
  const { server, fetchImpl, account } = await setup(t, {
    flow: baseFlow(),
    token: null,
    credentials,
    loginRoutes: {
      'POST /ciam/auth/login/pass': () =>
        rejected
          ? { status: 401, body: { error: 'invalid_credentials' } }
          : { status: 200, body: { result: 'RESUME2OIDCP', token: 'pre-login-token' } },
    },
  });
  await waitFor(() => account.connection.state === 'auth-required', { label: 'Anmeldung abgelehnt' });

  rejected = false;
  const after = await deploy(baseFlow(), credentials);
  await waitFor(() => after.account.connection.state === 'connected', { label: 'verbunden nach dem Deploy' });

  assert.equal(loginCount(fetchImpl), 2);
  assert.equal(server.handshakes.length, 1);
});

test('eine verspätete Antwort an die alte Sitzung überschreibt nicht das Token eines anderen Kontos', async (t) => {
  const renewals = [];
  const { account } = await setup(t, {
    flow: baseFlow(),
    token: createToken({ expires_at: 0 }),
    tokenExtra: { user: sha256('alt@example.com') },
    credentials: { acc: { email: 'alt@example.com', password: 'geheim' } },
    loginRoutes: {
      'POST /as/token.oauth2': (call) => {
        if (new URLSearchParams(call.body).get('grant_type') !== 'refresh_token') return { status: 200, body: TOKEN_RESPONSE };
        // Die erste Erneuerung scheitert, die zweite bleibt offen.
        return new Promise((resolve) => renewals.push(resolve) === 1 && resolve({ status: 503 }));
      },
    },
  });
  await waitFor(() => renewals.length === 2, { label: 'zweite Erneuerung' });
  assert.match(account.connection.error, /HTTP 503/);

  await deploy(baseFlow(), { acc: { email: 'neu@example.com', password: 'geheim' } });
  const saved = () => JSON.parse(fs.readFileSync(tokenFile('acc'), 'utf8')).token.refresh_token;
  await waitFor(() => saved() === 'refresh-new', { label: 'Token des neuen Kontos' });
  renewals[1]({ status: 200, body: { ...TOKEN_RESPONSE, refresh_token: 'refresh-alt' } });
  await pause(50);
  assert.equal(saved(), 'refresh-new');
});

test('ein während eines Deploys erneuertes Token desselben Kontos bleibt erhalten', async (t) => {
  const renewals = [];
  await setup(t, {
    flow: baseFlow(),
    token: createToken({ expires_at: 0 }),
    loginRoutes: { 'POST /as/token.oauth2': () => new Promise((resolve) => renewals.push(resolve)) },
  });
  await waitFor(() => renewals.length === 1, { label: 'Erneuerung' });

  // Eine andere Zeitzone ergibt eine neue Sitzung.
  const [accountConfig, ...rest] = baseFlow();
  await deploy([{ ...accountConfig, timeZone: 'Europe/London' }, ...rest]);
  await waitFor(() => renewals.length === 2, { label: 'Erneuerung der neuen Sitzung' });
  renewals[1]({ status: 400, body: { error: 'invalid_grant' } });
  renewals[0]({ status: 200, body: TOKEN_RESPONSE });

  const saved = () => JSON.parse(fs.readFileSync(tokenFile('acc'), 'utf8')).token.refresh_token;
  await waitFor(() => saved() === 'refresh-new', { label: 'erneuertes Token' });
});

test('nach einem Verbindungsfehler versucht es ein Deploy sofort erneut', async (t) => {
  let available = false;
  const { server, account } = await setup(t, { flow: baseFlow(), onUpgrade: () => (available ? true : 503) });
  await waitFor(() => account.connection.error, { label: 'Verbindungsfehler' });

  available = true;
  const after = await deploy(baseFlow());
  await waitFor(() => after.account.connection.state === 'connected', { label: 'verbunden nach dem Deploy' });
  assert.notEqual(after.account.client, account.client);
  assert.equal(server.wss.clients.size, 1);
});

test('die Pause nach einer Sperre läuft über einen Deploy weiter', async (t) => {
  // Ohne Zugangsdaten folgt nach vier abgelehnten Versuchen die lange Pause.
  const { server, account } = await setup(t, { flow: baseFlow(), onUpgrade: () => 429 });
  await waitFor(() => account.connection.nextAttemptAt - Date.now() > 3_600_000, { label: 'lange Pause' });
  const { nextAttemptAt } = account.connection;
  const attempts = server.handshakes.length;

  const after = await deploy(baseFlow());
  await pause(80);

  assert.equal(server.handshakes.length, attempts);
  assert.equal(after.account.connection.state, 'blocked');
  assert.equal(after.account.connection.nextAttemptAt, nextAttemptAt);
  assert.equal(lastStatus(after.vehicle).fill, 'red');
});

test('wurde bei einer Sperre auch die Anmeldung abgelehnt, versucht es ein Deploy erneut', async (t) => {
  const credentials = { acc: { email: 'user@example.com', password: 'geheim' } };
  let blocked = true;
  const { server, account } = await setup(t, {
    flow: baseFlow(),
    credentials,
    tokenExtra: { user: sha256('user@example.com') },
    onUpgrade: () => (blocked ? 429 : true),
    loginRoutes: { 'POST /ciam/auth/login/pass': () => ({ status: 401, body: { error: 'invalid_credentials' } }) },
  });
  await waitFor(() => account.connection.state === 'blocked' && account.client.auth.loginRejected, { label: 'gesperrt und abgelehnt' });

  blocked = false;
  const after = await deploy(baseFlow(), credentials);
  await waitFor(() => after.account.connection.state === 'connected', { label: 'verbunden nach dem Deploy' });
  assert.notEqual(after.account.client, account.client);
  assert.equal(server.wss.clients.size, 1);
});

test('werden die Flows angehalten oder Node-RED beendet, endet die Verbindung sofort', async (t) => {
  const { server, account } = await setup(t, { flow: baseFlow() });
  await connected(server);

  await helper._redNodes.stopFlows();

  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
  assert.equal(account.connection.state, 'stopped');
});

test('verschwinden mit einem Deploy alle Fahrzeug-Nodes, endet die weitergeführte Verbindung', async (t) => {
  accountNode.setUnusedDisconnectDelay(60);
  const { server } = await setup(t, { flow: baseFlow() });
  await connected(server);

  const [accountConfig, , out] = baseFlow();
  const after = await deploy([accountConfig, out]);
  assert.equal(after.account.connection.state, 'connected');

  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
  assert.equal(after.account.connection.state, 'stopped');
});

test('kommt nach dem Schließen kein neuer Konto-Node, endet die wartende Verbindung', async (t) => {
  accountNode.setUnusedDisconnectDelay(60);
  const { server, account } = await setup(t, { flow: baseFlow() });
  await connected(server);

  await account.close(false);
  assert.equal(server.wss.clients.size, 1);

  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
  assert.ok(fs.existsSync(tokenFile('acc')));
});

test('wird das Konto mit einem Deploy gelöscht, endet die Verbindung, und seine Dateien verschwinden', async (t) => {
  const { server } = await setup(t, { flow: baseFlow() });
  await connected(server);

  await deploy([{ id: 'out', type: 'helper' }]);

  await waitFor(() => server.wss.clients.size === 0, { label: 'Verbindung getrennt' });
  assert.ok(!fs.existsSync(tokenFile('acc')));
});

test('ein Befehl, dessen Node ein Deploy ersetzt, meldet sich nicht mehr beim Nachfolger', async (t) => {
  const flow = commandFlow({ command: 'lock' });
  // Der Server bestätigt den Befehl nur als eingereiht, nie als erledigt.
  const { server, command, commandRequests } = await setup(t, { flow, commandAnswer: () => ({ states: ['ENQUEUED'] }) });
  await connected(server);
  command.receive({ payload: true });
  await waitFor(() => commandRequests.length === 1, { label: 'Befehl am Server' });

  const after = await deploy(flow);
  const { errors } = watch(after.command);

  // Der Befehl läuft auf der weitergeführten Verbindung noch, ein zweiter wartet auf ihn.
  after.command.receive({ payload: true });
  await pause(50);
  assert.equal(commandRequests.length, 1);
  assert.match(lastStatus(after.command).text, /waiting/);

  // Nach dem Ablauf der Wartezeit folgt der zweite, und der geschlossene Node meldet weder
  // Status noch Fehler.
  await waitFor(() => commandRequests.length === 2, { label: 'neuer Befehl am Server' });
  assert.deepEqual(lastStatus(command), {});
  assert.equal(callsOf(command, 'error').length, 0);
  assert.equal(callsOf(command, 'warn').length, 0);
  assert.equal(errors.length, 0);
  assert.equal(after.messages.length, 0);
  assert.equal(server.handshakes.length, 1);
});

test('ein Deploy verwirft wartende Befehle und nennt sie im Protokoll', async (t) => {
  const flow = commandFlow({ command: 'msg' });
  const { server, command, commandRequests } = await setup(t, { flow, commandAnswer: () => ({ states: ['ENQUEUED'] }) });
  await connected(server);
  command.receive({ command: 'lock' });
  command.receive({ command: 'preconditioningStart' });
  await waitFor(() => commandRequests.length === 1, { label: 'erster Befehl am Server' });

  await deploy(flow);
  await waitFor(() => callsOf(command, 'warn').length === 1, { label: 'Hinweis auf den verworfenen Befehl' });
  assert.match(callsOf(command, 'warn')[0].args[0], /cancelled/);
  assert.deepEqual(lastStatus(command), {});

  // Auch nach dem Ende des ersten Befehls geht der verworfene nicht mehr hinaus.
  await pause(FAST_COMMANDS.timeoutMs + 50);
  assert.equal(commandRequests.length, 1);
  assert.equal(callsOf(command, 'error').length, 0);
});

test('schnell aufeinanderfolgende Befehle werden nacheinander gesendet, der Status zeigt die Warteschlange', async (t) => {
  const { server, messages, command, commandRequests } = await setup(t, { flow: commandFlow({ command: 'msg' }) });
  const { statuses, errors } = watch(command);
  await connected(server);

  command.receive({ command: 'temperature', payload: 21, marker: 1 });
  command.receive({ command: 'preconditioningStart', marker: 2 });
  command.receive({ command: 'lock', marker: 3 });
  await waitFor(() => messages.length === 3, { label: 'drei Ergebnisse' });

  assert.deepEqual(commandRequests.map((request) => request.command), [
    'temperature_configure',
    'zev_preconditioning_start',
    'doors_lock',
  ]);
  assert.deepEqual(messages.map((msg) => [msg.marker, msg.payload.command]), [
    [1, 'temperature'],
    [2, 'preconditioningStart'],
    [3, 'lock'],
  ]);
  assert.equal(errors.length, 0);
  assert.ok(statuses.some((status) => /sending-more/.test(status.text)));
  // "erledigt" erscheint erst, wenn kein Befehl mehr offen ist.
  assert.deepEqual(statuses.map((status) => /done/.test(status.text)).filter(Boolean).length, 1);
  assert.match(statuses.at(-1).text, /done/);
});

test('zwei Befehls-Nodes am selben Fahrzeug warten aufeinander', async (t) => {
  const [accountConfig, commandConfig, out] = commandFlow({ command: 'lock' });
  const flow = [accountConfig, commandConfig, { ...commandConfig, id: 'cmd2', command: 'preconditioningStart' }, out];
  const { server, messages, command, commandRequests } = await setup(t, { flow });
  await connected(server);
  const other = helper.getNode('cmd2');
  const { statuses, errors } = watch(other);

  command.receive({});
  other.receive({});
  await waitFor(() => messages.length === 2, { label: 'beide Ergebnisse' });

  assert.deepEqual(commandRequests.map((request) => request.command), ['doors_lock', 'zev_preconditioning_start']);
  assert.equal(errors.length, 0);
  assert.ok(statuses.some((status) => status.shape === 'ring' && /status\.waiting/.test(status.text)));
});

// ---------------------------------------------------------------------------
// Verbindungs-Node
// ---------------------------------------------------------------------------

const connectionFlow = (connection = {}) => [
  { id: 'acc', type: 'mercedes-account', name: 'Konto', region: 'Europe', timeZone: 'Europe/Berlin', reconnectDelay: 60 },
  { id: 'con', type: 'mercedes-connection', account: 'acc', delay: 0, wires: [['out']], ...connection },
  { id: 'out', type: 'helper' },
];
const states = (messages) => messages.map((msg) => msg.payload.state);

test('Verbindung: meldet den Zustand einmal, die regelmäßigen Neuverbindungen nicht', async (t) => {
  const { server, messages, account } = await setup(t, { flow: connectionFlow() });
  await waitFor(() => messages.length === 1, { label: 'erste Meldung' });

  assert.deepEqual(messages[0].payload, { state: 'connected', ok: true, error: null, nextAttemptAt: null });
  assert.equal(messages[0].previous, null);
  assert.equal(messages[0].topic, 'Konto');

  for (const count of [2, 3]) {
    server.connections.at(-1).close();
    await waitFor(() => server.connections.length === count && account.connection.state === 'connected', { label: 'Neuverbindung' });
  }
  await pause(30);
  assert.equal(messages.length, 1);
  assert.deepEqual(lastStatus(helper.getNode('con')), { fill: 'green', shape: 'dot', text: 'mercedes-connection.status.connected' });
});

test('Verbindung: eine Störung kommt einmal mit Grund, ihr Ende ebenfalls', async (t) => {
  let available = true;
  const { server, messages } = await setup(t, { flow: connectionFlow(), onUpgrade: () => (available ? true : 503) });
  await waitFor(() => messages.length === 1, { label: 'verbunden' });

  available = false;
  server.connections[0].terminate();
  await waitFor(() => server.handshakes.length >= 5, { label: 'mehrere gescheiterte Versuche' });
  assert.deepEqual(states(messages), ['connected', 'error']);
  const [, failure] = messages;
  assert.equal(failure.previous, 'connected');
  assert.equal(failure.payload.ok, false);
  assert.match(failure.payload.error, /HTTP 503/);
  assert.equal(new Date(failure.payload.nextAttemptAt).toISOString(), failure.payload.nextAttemptAt);
  assert.match(lastStatus(helper.getNode('con')).text, /status\.error: .*HTTP 503/);

  available = true;
  await waitFor(() => messages.length === 3, { label: 'wieder verbunden' });
  assert.equal(messages[2].previous, 'error');
  assert.deepEqual(messages[2].payload, { state: 'connected', ok: true, error: null, nextAttemptAt: null });
});

test('Verbindung: eine Störung unter der eingestellten Dauer bleibt ungemeldet, eine längere nicht', async (t) => {
  let answer = true;
  const { server, messages, account } = await setup(t, { flow: connectionFlow({ delay: 0.3 }), onUpgrade: () => answer });
  await waitFor(() => messages.length === 1, { label: 'verbunden' });

  answer = 429;
  server.connections[0].terminate();
  await waitFor(() => account.connection.state === 'blocked', { label: 'gesperrt' });
  // Der Status zeigt die Störung sofort.
  assert.equal(lastStatus(helper.getNode('con')).fill, 'red');
  answer = true;
  await waitFor(() => account.connection.state === 'connected', { label: 'Sperre vorbei' });
  await pause(350);
  assert.deepEqual(states(messages), ['connected']);

  answer = 503;
  server.connections.at(-1).terminate();
  await waitFor(() => messages.length === 2, { label: 'gemeldete Störung' });
  assert.equal(messages[1].payload.state, 'error');
  // Wechselt eine gemeldete Störung ihre Art, erfährt der Flow das ohne neue Wartezeit.
  answer = 429;
  await waitFor(() => messages.length === 3, { label: 'gesperrt', timeoutMs: 250 });
  assert.equal(messages[2].payload.state, 'blocked');
  assert.equal(messages[2].previous, 'error');
});

test('Verbindung: eine Sperre nennt ihren Grund und nicht den eines früheren Fehlers', async (t) => {
  const { messages } = await setup(t, { flow: connectionFlow(), onUpgrade: (request, count) => (count === 1 ? 503 : 429) });
  await waitFor(() => messages.length === 2, { label: 'gesperrt' });

  assert.match(messages[0].payload.error, /HTTP 503/);
  assert.equal(messages[1].payload.state, 'blocked');
  assert.equal(messages[1].payload.error, 'mercedes-connection.errors.blocked');
  assert.equal(messages[1].previous, 'error');
});

test('Verbindung: eine fehlende Anmeldung kommt sofort, auch bei langer Wartezeit', async (t) => {
  const { messages } = await setup(t, { flow: connectionFlow({ delay: 60 }), token: null });
  await waitFor(() => messages.length === 1, { label: 'Anmeldung nötig' });

  // Der gescheiterte Versuch davor zählt nicht als eigene Störung.
  assert.deepEqual(states(messages), ['auth-required']);
  assert.equal(messages[0].payload.error, 'mercedes-account.errors.no-credentials');
  assert.deepEqual(lastStatus(helper.getNode('con')), {
    fill: 'red',
    shape: 'ring',
    text: 'mercedes-connection.status.auth-required: mercedes-account.errors.no-credentials',
  });
});

test('Verbindung: ohne Angabe gilt eine Wartezeit, eine Anfrage bekommt den Zustand sofort', async (t) => {
  // Ein geleertes Feld liefert einen leeren Text, der nicht als 0 zählen darf.
  const { server, messages } = await setup(t, { flow: connectionFlow({ delay: '' }), onUpgrade: () => 503 });
  const node = helper.getNode('con');
  await waitFor(() => server.handshakes.length >= 3, { label: 'gescheiterte Versuche' });
  assert.equal(messages.length, 0);

  node.receive({ payload: 'egal', topic: 'eigenes', marker: 7 });
  await waitFor(() => messages.length === 1, { label: 'Antwort auf Anfrage' });
  assert.equal(messages[0].payload.state, 'error');
  assert.match(messages[0].payload.error, /HTTP 503/);
  assert.equal(messages[0].topic, 'eigenes');
  assert.equal(messages[0].marker, 7);
  assert.equal('previous' in messages[0], false);
});

test('Verbindung: nach einem Deploy kommt der Zustand einmal, der alte Node meldet nichts mehr', async (t) => {
  let answer = true;
  const { server, messages } = await setup(t, { flow: connectionFlow({ delay: 0.2 }), onUpgrade: () => answer });
  await waitFor(() => messages.length === 1, { label: 'verbunden' });

  const after = await deploy(connectionFlow({ delay: 0.2 }));
  await waitFor(() => after.messages.length === 1, { label: 'Zustand nach dem Deploy' });
  assert.equal(after.messages[0].payload.state, 'connected');
  assert.equal(after.messages[0].previous, null);
  assert.equal(server.handshakes.length, 1);

  // Ein Deploy mitten in der Wartezeit: Nur der neue Node meldet die Störung.
  answer = 429;
  server.connections[0].terminate();
  await waitFor(() => server.handshakes.length >= 2, { label: 'gesperrt' });
  await pause(20);
  const old = helper.getNode('con');
  const last = await deploy(connectionFlow({ delay: 0.2 }));
  await waitFor(() => last.messages.length === 1, { label: 'gemeldete Sperre' });
  await pause(250);
  assert.deepEqual(states(last.messages), ['blocked']);
  assert.equal(callsOf(old, 'send').length, 1);
});

test('Verbindung: ohne Konto zeigt der Node das an', async (t) => {
  await setup(t, { flow: connectionFlow({ account: '' }) });
  assert.equal(lastStatus(helper.getNode('con')).text, 'mercedes-connection.status.no-account');
});

test('der Grund im Status bleibt einzeilig und kurz', () => {
  assert.equal(withReason('Fehler', null), 'Fehler');
  assert.equal(withReason('Fehler', ' erste\n  zweite '), 'Fehler: erste zweite');
  const long = withReason('Fehler', 'x'.repeat(200));
  assert.equal(long, `Fehler: ${'x'.repeat(79)}…`);
});

test('jeder Node hat Texte und Hilfe in beiden Sprachen mit denselben Schlüsseln', () => {
  const { nodes } = require('../package.json')['node-red'];
  const keys = (value, prefix = '') =>
    Object.entries(value).flatMap(([key, child]) => (typeof child === 'object' ? keys(child, `${prefix}${key}.`) : `${prefix}${key}`));
  for (const [type, file] of Object.entries(nodes)) {
    const catalogs = ['de', 'en-US'].map((language) => {
      const base = path.join(__dirname, `../nodes/locales/${language}/${type}`);
      assert.match(fs.readFileSync(`${base}.html`, 'utf8'), new RegExp(`data-help-name="${type}"`));
      return keys(JSON.parse(fs.readFileSync(`${base}.json`, 'utf8'))).sort();
    });
    assert.deepEqual(catalogs[0], catalogs[1]);
    // Jeder fest im Code genannte Text muss im Katalog stehen.
    const source = ['.js', '.html'].map((extension) => fs.readFileSync(path.join(__dirname, '..', file.replace('.js', extension)), 'utf8')).join('');
    const used = [...source.matchAll(new RegExp(`["'\\]](${type}\\.[a-z-]+\\.[a-z-]+)["']`, 'g'))].map((match) => match[1]);
    assert.ok(used.length > 0);
    for (const key of used) assert.ok(catalogs[0].includes(key), `${key} fehlt im Katalog`);
  }
});
