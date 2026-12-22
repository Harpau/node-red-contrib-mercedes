'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MercedesSocket, STATE } = require('../lib/socket');
const { MercedesClient } = require('../lib/client');
const { AppProfile } = require('../lib/app-profile');
const { AuthError } = require('../lib/errors');
const { PushMessage } = require('../lib/proto');
const { createFetchMock, createMemoryStore, createToken, createSocketServer, waitFor } = require('./helpers');

const configFetch = () => createFetchMock(() => ({ status: 200, body: {} }));
const encodePush = (object) => Buffer.from(PushMessage.encode(PushMessage.fromObject(object)).finish());

// Kurze Zeiten, damit die Tests schnell laufen; ohne Leerlauf-Abschaltung, wo sie nicht geprüft wird.
const FAST = {
  idleTimeoutMs: 10_000,
  reconnectDelayMs: 30,
  pingIntervalMs: 10_000,
  retryBaseMs: 20,
  retryMaxMs: 40,
  rejectedRetryBaseMs: 20,
  rejectedRetryMaxMs: 40,
  closeTimeoutMs: 200,
};

function createAuthStub(overrides = {}) {
  const stub = {
    tokens: ['access-1'],
    reloginCalls: 0,
    expired: 0,
    canRelogin: false,
    async getAccessToken() {
      return stub.tokens[stub.tokens.length - 1];
    },
    async relogin() {
      stub.reloginCalls += 1;
      stub.tokens.push(`access-${stub.tokens.length + 1}`);
    },
    expireAccessToken() {
      stub.expired += 1;
    },
    ...overrides,
  };
  return stub;
}

function createSocket(server, options = {}) {
  const { auth = createAuthStub(), ...rest } = options;
  const socket = new MercedesSocket({
    profile: new AppProfile('Europe', { fetchImpl: configFetch() }),
    auth,
    url: server.url,
    sessionId: 'SESSION-1',
    ...FAST,
    ...rest,
  });
  const states = [];
  const errors = [];
  socket.on('state', (state) => states.push(state));
  socket.on('error', (error) => errors.push(error));
  return { socket, auth, states, errors };
}

test('der Handshake sendet Token und App-Kennung wie die App', async (t) => {
  const server = await createSocketServer();
  const { socket } = createSocket(server);
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden' });

  const [headers] = server.handshakes;
  assert.equal(headers.authorization, 'access-1');
  assert.equal(headers['output-format'], 'PROTO');
  assert.equal(headers['app-session-id'], 'SESSION-1');
  assert.equal(headers['x-sessionid'], 'SESSION-1');
  assert.equal(headers['x-applicationname'], 'mycar-store-ece');
  assert.equal(headers['ris-os-name'], 'ios');
  assert.match(headers['user-agent'], /^Mercedes-Benz\//);
});

test('Nachrichten werden dekodiert, gemeldet und bestätigt', async (t) => {
  const server = await createSocketServer();
  const { socket } = createSocket(server);
  t.after(async () => {
    await socket.stop();
    await server.close();
  });
  const messages = [];
  socket.on('message', (message) => messages.push(message));

  socket.start();
  await waitFor(() => server.connections.length === 1, { label: 'Verbindung am Server' });
  const [connection] = server.connections;
  connection.send(encodePush({ assigned_vehicles: { vins: ['VIN00000000000001'] } }));
  connection.send(encodePush({ vepUpdates: { sequence_number: 7 } }));
  connection.send(encodePush({ debugMessage: { message: 'ohne Bestätigung' } }));

  await waitFor(() => messages.length === 3, { label: 'drei Nachrichten' });
  await waitFor(() => server.received.length === 2, { label: 'zwei Bestätigungen' });

  assert.deepEqual(
    messages.map((message) => message.type),
    ['assigned_vehicles', 'vepUpdates', 'debugMessage'],
  );
  assert.deepEqual(server.received, ['ba0100', 'b201020807']);
});

test('ein Fehler in einem Listener verhindert die Bestätigung nicht', async (t) => {
  const server = await createSocketServer();
  const { socket, errors } = createSocket(server);
  t.after(async () => {
    await socket.stop();
    await server.close();
  });
  socket.on('message', () => {
    throw new Error('Listener kaputt');
  });

  socket.start();
  await waitFor(() => server.connections.length === 1, { label: 'Verbindung am Server' });
  server.connections[0].send(encodePush({ vepUpdates: { sequence_number: 1 } }));

  await waitFor(() => server.received.length === 1, { label: 'Bestätigung' });
  assert.equal(errors[0].message, 'Listener kaputt');
  assert.ok(socket.isConnected);
});

test('im Leerlauf wird getrennt und nach der Pause neu verbunden', async (t) => {
  const server = await createSocketServer();
  const { socket, states } = createSocket(server, { idleTimeoutMs: 40, reconnectDelayMs: 40 });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });
  const closes = [];
  socket.on('close', (info) => closes.push(info));

  socket.start();
  await waitFor(() => server.handshakes.length === 2, { label: 'zweiter Handshake' });

  assert.equal(closes[0].code, 1000);
  assert.deepEqual(states.slice(0, 4), [STATE.CONNECTING, STATE.CONNECTED, STATE.WAITING, STATE.CONNECTING]);
});

test('keepAlive hält die Verbindung trotz Leerlauf offen', async (t) => {
  const server = await createSocketServer();
  let keepAlive = true;
  const { socket } = createSocket(server, { idleTimeoutMs: 30, reconnectDelayMs: 30, keepAlive: () => keepAlive });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(socket.isConnected);
  assert.equal(server.handshakes.length, 1);

  keepAlive = false;
  await waitFor(() => server.handshakes.length === 2, { label: 'Neuverbindung nach Zündung aus' });
});

test('bleiben die Antworten auf Pings aus, wird die Verbindung neu aufgebaut', async (t) => {
  let answering = true;
  const server = await createSocketServer(undefined, { autoPong: false });
  server.wss.on('connection', (ws) => ws.on('ping', () => answering && ws.pong()));
  // Wie bei eingeschalteter Zündung: Die Verbindung bleibt trotz Leerlauf offen.
  const { socket, errors } = createSocket(server, { pingIntervalMs: 40, keepAlive: () => true });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden' });
  await new Promise((resolve) => setTimeout(resolve, 250));
  // Solange der Server antwortet, bleibt die Verbindung bestehen.
  assert.equal(server.handshakes.length, 1);
  assert.equal(errors.length, 0);

  answering = false;
  await waitFor(() => server.handshakes.length === 2, { label: 'Neuverbindung' });
  assert.match(errors[0].message, /antwortet nicht mehr/);
});

test('ein Server, der Pings nie beantwortet, behält seine Verbindung', async (t) => {
  let pings = 0;
  const server = await createSocketServer(undefined, { autoPong: false });
  server.wss.on('connection', (ws) => ws.on('ping', () => (pings += 1)));
  const { socket, errors } = createSocket(server, { pingIntervalMs: 20, keepAlive: () => true });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => pings >= 5, { label: 'mehrere Pings ohne Antwort' });
  assert.ok(socket.isConnected);
  assert.equal(server.handshakes.length, 1);
  assert.equal(errors.length, 0);
});

test('bei HTTP 429 wird neu angemeldet und danach wieder verbunden', async (t) => {
  const server = await createSocketServer((request, count) => (count === 1 ? 429 : true));
  const auth = createAuthStub({ canRelogin: true });
  const { socket } = createSocket(server, { auth });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });
  const blocked = [];
  socket.on('blocked', (info) => blocked.push(info));

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden nach Sperre' });

  assert.deepEqual(blocked, [{ status: 429, relogin: 'ok' }]);
  assert.equal(auth.reloginCalls, 1);
  // Der zweite Handshake verwendet das neue Token.
  assert.equal(server.handshakes[1].authorization, 'access-2');
});

test('bleibt die Sperre bestehen, folgt nach wenigen Versuchen die lange Pause', async (t) => {
  const server = await createSocketServer(() => 429);
  const auth = createAuthStub({ canRelogin: true });
  const { socket } = createSocket(server, { auth, blockedRetryLimit: 2, blockedPauseMs: 60 * 60_000 });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => server.handshakes.length === 3, { label: 'drei abgelehnte Handshakes' });
  await waitFor(() => socket.nextAttemptAt && socket.nextAttemptAt - Date.now() > 50 * 60_000, {
    label: 'lange Pause geplant',
  });

  assert.equal(socket.state, STATE.BLOCKED);
  // Nach einer erfolgreichen Neuanmeldung wird bis zur nächsten Verbindung nicht erneut angemeldet.
  assert.equal(auth.reloginCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(server.handshakes.length, 3);
});

test('ohne Zugangsdaten wird bei HTTP 429 nicht neu angemeldet', async (t) => {
  const server = await createSocketServer(() => 429);
  const { socket, auth } = createSocket(server, { blockedRetryLimit: 0, blockedPauseMs: 60 * 60_000 });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });
  const blocked = [];
  socket.on('blocked', (info) => blocked.push(info));

  socket.start();
  await waitFor(() => socket.state === STATE.BLOCKED, { label: 'gesperrt' });

  assert.deepEqual(blocked, [{ status: 429, relogin: 'none' }]);
  assert.equal(auth.reloginCalls, 0);
  assert.equal(server.handshakes.length, 1);
});

test('nach stop während einer Sperre verbindet start wieder', async (t) => {
  // Abgleich mit mbapi2020 d23e05d: Dort blieb nach einem abgebrochenen Handshake-Versuch
  // ein Merker gesetzt, der jeden späteren Verbindungsaufbau verhinderte.
  let reject = true;
  const server = await createSocketServer(() => (reject ? 429 : true));
  let finishRelogin;
  const auth = createAuthStub({
    canRelogin: true,
    relogin: () =>
      new Promise((resolve) => {
        finishRelogin = resolve;
      }),
  });
  const { socket } = createSocket(server, { auth, blockedRetryLimit: 0, blockedPauseMs: 60 * 60_000 });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  // stop, während die Neuanmeldung nach dem 429 noch läuft
  socket.start();
  await waitFor(() => finishRelogin, { label: 'Neuanmeldung begonnen' });
  await socket.stop();
  finishRelogin();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(socket.state, STATE.STOPPED);
  assert.equal(server.handshakes.length, 1);

  // stop während der langen Pause nach der Sperre
  socket.start();
  await waitFor(() => socket.state === STATE.BLOCKED, { label: 'gesperrt' });
  await socket.stop();
  assert.equal(server.handshakes.length, 2);

  reject = false;
  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden nach Neustart' });
  assert.equal(server.handshakes.length, 3);
});

test('bei HTTP 401 im Handshake wird das Token als abgelaufen markiert', async (t) => {
  const server = await createSocketServer((request, count) => (count === 1 ? 401 : true));
  const { socket, auth, errors } = createSocket(server);
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden nach 401' });

  assert.equal(auth.expired, 1);
  assert.match(errors[0].message, /HTTP 401/);
});

test('ohne gültiges Token wartet die Verbindung auf eine Anmeldung', async (t) => {
  const server = await createSocketServer();
  const auth = createAuthStub({
    async getAccessToken() {
      throw new AuthError('Kein Token vorhanden – bitte zuerst anmelden.');
    },
  });
  const { socket, errors } = createSocket(server, { auth, authRetryMs: 60_000 });
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => socket.state === STATE.AUTH_REQUIRED, { label: 'Anmeldung nötig' });

  assert.ok(errors[0] instanceof AuthError);
  assert.equal(server.handshakes.length, 0);
});

test('trennt der Server die Verbindung, wird neu verbunden', async (t) => {
  const server = await createSocketServer();
  const { socket } = createSocket(server);
  t.after(async () => {
    await socket.stop();
    await server.close();
  });

  socket.start();
  await waitFor(() => server.connections.length === 1, { label: 'erste Verbindung' });
  server.connections[0].close(1001, 'Server geht');
  await waitFor(() => server.handshakes.length === 2 && socket.isConnected, { label: 'Neuverbindung' });
});

test('ist der Server nicht erreichbar, wird mit wachsender Pause wiederholt', async (t) => {
  const server = await createSocketServer();
  const url = server.url;
  await server.close();
  const { socket, states, errors } = createSocket({ url });
  t.after(() => socket.stop());

  socket.start();
  await waitFor(() => states.filter((state) => state === STATE.CONNECTING).length >= 3, { label: 'drei Versuche' });

  assert.ok(errors.length >= 2);
  assert.ok(!socket.isConnected);
});

test('stop beendet die Verbindung und alle Wiederholungen', async (t) => {
  const server = await createSocketServer();
  const { socket } = createSocket(server, { idleTimeoutMs: 30, reconnectDelayMs: 30 });
  t.after(() => server.close());

  socket.start();
  await waitFor(() => socket.isConnected, { label: 'verbunden' });
  await socket.stop();
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(socket.state, STATE.STOPPED);
  assert.equal(server.handshakes.length, 1);
  assert.throws(() => socket.send(Buffer.from('00', 'hex')), /nicht geöffnet/);
});

test('MercedesClient meldet Nachrichten als einfache Objekte und verfolgt die Zündung', async (t) => {
  const server = await createSocketServer();
  const client = new MercedesClient({
    tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken() }),
    fetchImpl: configFetch(),
    socket: { url: server.url, ...FAST },
  });
  t.after(async () => {
    await client.disconnect();
    await server.close();
  });
  const events = [];
  client.on('message', ({ type }) => events.push(type));
  const updates = [];
  client.on('vepUpdates', (data) => updates.push(data));
  const vehicles = [];
  client.on('vehicle', (event) => vehicles.push(event));

  assert.equal(await client.init(), true);
  client.connect();
  await waitFor(() => server.connections.length === 1, { label: 'Verbindung am Server' });
  assert.equal(server.handshakes[0].authorization, 'access-1');

  server.connections[0].send(
    encodePush({
      vepUpdates: {
        sequence_number: 3,
        updates: {
          VIN00000000000001: {
            vin: 'VIN00000000000001',
            full_update: true,
            attributes: { soc: { int_value: 80 }, ignitionstate: { int_value: 4 } },
          },
        },
      },
    }),
  );
  await waitFor(() => updates.length === 1, { label: 'vepUpdates-Ereignis' });

  assert.deepEqual(events, ['vepUpdates']);
  assert.equal(updates[0].sequence_number, 3);
  assert.equal(updates[0].updates.VIN00000000000001.attributes.soc.int_value, 80);
  assert.equal(client.isAnyIgnitionOn(), true);
  // Der zusammengeführte Fahrzeugzustand wird als eigenes Ereignis gemeldet.
  assert.equal(vehicles.length, 1);
  assert.equal(vehicles[0].vin, 'VIN00000000000001');
  assert.equal(vehicles[0].fullUpdate, true);
  assert.equal(vehicles[0].ev.soc, 80);
  assert.equal(vehicles[0].ev.ignition, 'ON');
  assert.deepEqual(vehicles[0].changedKeys.sort(), ['ignitionstate', 'soc']);
  assert.equal(client.getEvState('VIN00000000000001').soc, 80);
  assert.equal(client.getEvState('UNBEKANNT'), null);

  server.connections[0].send(
    encodePush({
      vepUpdates: {
        sequence_number: 4,
        updates: { VIN00000000000001: { attributes: { ignitionstate: { int_value: 0 } } } },
      },
    }),
  );
  await waitFor(() => updates.length === 2, { label: 'zweites Update' });
  assert.equal(client.isAnyIgnitionOn(), false);
  // Das Teilupdate ändert nur die Zündung; der SOC bleibt erhalten.
  assert.deepEqual(vehicles[1].changedKeys, ['ignitionstate']);
  assert.equal(vehicles[1].ev.soc, 80);
  assert.equal(vehicles[1].ev.ignition, 'LOCK');
});
