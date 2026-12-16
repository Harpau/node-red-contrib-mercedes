'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MercedesClient } = require('../lib/client');
const { CommandError } = require('../lib/errors');
const { PushMessage, ClientMessage, toPlainObject } = require('../lib/proto');
const { wallClock } = require('../lib/vehicle-state');
const { createFetchMock, createMemoryStore, createToken, createSocketServer, waitFor } = require('./helpers');

const VIN = 'TESTVIN0000000001';
const TZ = 'Europe/Berlin';
const meta = { timestamp: { seconds: 1797350000 } };

const FAST_SOCKET = {
  idleTimeoutMs: 10_000,
  reconnectDelayMs: 10_000,
  pingIntervalMs: 10_000,
  retryBaseMs: 20,
  retryMaxMs: 40,
  rejectedRetryBaseMs: 20,
  rejectedRetryMaxMs: 40,
  closeTimeoutMs: 200,
};
const FAST_COMMANDS = { timeoutMs: 400, holdMs: 2_000, stateWaitMs: 250, connectTimeoutMs: 1_000 };

const encodePush = (object) => Buffer.from(PushMessage.encode(PushMessage.fromObject(object)).finish());
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Hinweis: Das Schema kennt die Arten der Vorklimatisierung in zwei Schreibweisen
// (now/NOW, departure/DEPARTURE) mit demselben Wert; beim Dekodieren erscheint die kleine.

/** Fähigkeiten in der Form, wie sie ein echtes Fahrzeug meldet. */
function capabilities(overrides = {}) {
  const maxSoc = { parameterName: 'MAX_SOC', minValue: 50, maxValue: 100, steps: 10 };
  const commands = {
    CHARGE_PROGRAM_CONFIGURE: {
      isAvailable: true,
      parameters: [
        {
          parameterName: 'CHARGE_PROGRAM',
          allowedEnums: ['DEFAULT_CHARGEPROGRAM', 'HOME_CHARGEPROGRAM', 'WORK_CHARGEPROGRAM'],
        },
        maxSoc,
      ],
    },
    BATTERY_MAX_SOC_CONFIGURE: { isAvailable: true, parameters: [maxSoc] },
    CHARGING_CONFIGURE: { isAvailable: false },
    ZEV_PRECONDITIONING_START: { isAvailable: true },
    ZEV_PRECONDITIONING_STOP: { isAvailable: true },
    ...overrides,
  };
  return {
    commands: Object.entries(commands).map(([commandName, command]) => ({ commandName, parameters: [], ...command })),
  };
}

function statusUpdate(attributes, fullUpdate = true) {
  return encodePush({
    vehicle_status_updates: {
      sequence_number: 1,
      vehicle_status_updates: { [VIN]: { fin_or_vin: VIN, full_update: fullUpdate, ...attributes } },
    },
  });
}

/** Zustand: Programm DEFAULT gewählt, Grenzen 80 % (DEFAULT), 90 % (HOME), 70 % (WORK). */
const idleState = (extra = {}) =>
  statusUpdate({
    soc: { value: 78, metadata: meta },
    selected_charge_program: { metadata: meta },
    charge_programs: {
      value: [
        { max_soc: 80 },
        { charge_program: 'INSTANT_CHARGE_PROGRAM', max_soc: 100 },
        { charge_program: 'HOME_CHARGE_PROGRAM', max_soc: 90 },
        { charge_program: 'WORK_CHARGE_PROGRAM', max_soc: 70 },
      ],
      metadata: meta,
    },
    ...extra,
  });

/**
 * Client gegen einen lokalen Server. `respond(request)` bestimmt die Antwort auf
 * einen Befehl: eine Liste von Zuständen (Standard: ENQUEUED, FINISHED), ein
 * Objekt `{states, errors, delayMs}` oder null für keine Antwort.
 */
async function setup(t, { commandCapabilities = capabilities(), vehicleCapabilities, respond, socket = {} } = {}) {
  const server = await createSocketServer();
  const requests = [];
  let sequence = 100;

  server.wss.on('connection', (ws) => {
    ws.on('message', async (data) => {
      const message = toPlainObject(ClientMessage.decode(data));
      if (!message.commandRequest) return;
      const request = message.commandRequest;
      requests.push(request);

      let answer = respond ? respond(request) : ['ENQUEUED', 'FINISHED'];
      if (answer === null) return;
      if (Array.isArray(answer)) answer = { states: answer };
      if (answer.delayMs) await pause(answer.delayMs);
      for (const state of answer.states) {
        const status = { process_id: 4711, request_id: request.request_id, state, timestamp_in_ms: 1797350000000 };
        if (state === 'FAILED') status.errors = answer.errors ?? [];
        ws.send(
          encodePush({
            apptwin_command_status_updates_by_vin: {
              sequence_number: (sequence += 1),
              updates_by_vin: { [VIN]: { vin: VIN, updates_by_pid: { 4711: status } } },
            },
          }),
        );
      }
    });
  });

  const fetchImpl = createFetchMock(({ url }) => {
    if (url.pathname === '/v1/config') return { status: 200, body: {} };
    if (url.pathname === `/v1/vehicle/${VIN}/capabilities/commands`) return { status: 200, body: commandCapabilities };
    if (url.pathname === `/v1/vehicle/${VIN}/capabilities`) {
      return vehicleCapabilities === null
        ? { status: 401, body: {} }
        : { status: 200, body: vehicleCapabilities ?? { features: { precondNow: true }, vehicle: { headUnitType: 'NTG7' } } };
    }
    return undefined;
  });

  const client = new MercedesClient({
    tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken() }),
    fetchImpl,
    timeZone: TZ,
    socket: { url: server.url, ...FAST_SOCKET, ...socket },
    commands: FAST_COMMANDS,
  });
  client.on('error', () => {});
  t.after(async () => {
    await client.disconnect();
    await server.close();
  });

  client.connect();
  await waitFor(() => server.connections.length === 1, { label: 'Verbindung am Server' });
  const sendState = async (message = idleState()) => {
    server.connections.at(-1).send(message);
    await waitFor(() => client.vehicles.has(VIN), { label: 'Fahrzeugzustand' });
    await pause(10);
  };
  const capabilityCalls = () => fetchImpl.calls.filter((call) => call.url.pathname.endsWith('/capabilities/commands')).length;
  return { client, server, requests, sendState, capabilityCalls };
}

const rejectsWith = (promise, code, pattern) =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof CommandError, `CommandError erwartet, erhalten: ${error}`);
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });

test('Ladegrenze setzen: sendet den Befehl für das gewählte Programm und wartet auf die Bestätigung', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState();
  const events = [];
  client.on('command', (event) => events.push(event));

  const result = await client.executeCommand(VIN, 'maxSoc', { value: 90 });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].vin, VIN);
  assert.match(requests[0].request_id, /^[0-9a-f-]{36}$/);
  assert.equal(requests[0].command, 'charge_program_configure');
  // Programm DEFAULT ist der Standardwert des Enums und wird deshalb nicht übertragen.
  assert.deepEqual(requests[0].charge_program_configure, { max_soc: { value: 90 } });

  assert.equal(result.command, 'maxSoc');
  assert.equal(result.state, 'FINISHED');
  assert.equal(result.vin, VIN);
  assert.equal(result.requestId, requests[0].request_id);
  assert.deepEqual(
    events.map((event) => [event.command, event.state]),
    [
      ['maxSoc', 'ENQUEUED'],
      ['maxSoc', 'FINISHED'],
    ],
  );
});

test('Ladegrenze setzen: behält das Programm bei, das im Fahrzeug gewählt ist', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState(idleState({ selected_charge_program: { value: 'SELECTED_CHARGE_PROGRAM_HOME', metadata: meta } }));

  await client.executeCommand(VIN, 'maxSoc', { value: '70' });

  assert.deepEqual(requests[0].charge_program_configure, {
    charge_program: 'HOME_CHARGE_PROGRAM',
    max_soc: { value: 70 },
  });
});

test('Ladegrenze setzen: ein ausdrücklich genanntes Programm hat Vorrang und braucht keinen Zustand', async (t) => {
  const { client, requests } = await setup(t);

  await client.executeCommand(VIN, 'maxSoc', { value: 100, program: 'work' });

  assert.deepEqual(requests[0].charge_program_configure, {
    charge_program: 'WORK_CHARGE_PROGRAM',
    max_soc: { value: 100 },
  });
});

test('Ladegrenze setzen: ungültige Werte werden nicht gesendet', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState();

  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 85 }), 'INVALID', /50 bis 100 % in Schritten von 10/);
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 40 }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 'voll' }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', {}), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 80, program: 'INSTANT' }), 'INVALID', /DEFAULT, HOME, WORK/);
  await rejectsWith(client.executeCommand(VIN, 'gibtEsNicht'), 'INVALID');
  await rejectsWith(client.executeCommand('', 'maxSoc', { value: 80 }), 'INVALID');

  assert.equal(requests.length, 0);
});

test('Ladegrenze setzen: ohne bekannten Zustand wird nichts gesendet', async (t) => {
  const { client, requests } = await setup(t);

  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 80 }), 'NO_STATE');
  assert.equal(requests.length, 0);
});

test('Ladegrenze setzen: wartet kurz auf den Zustand, der nach dem Verbindungsaufbau eintrifft', async (t) => {
  const { client, server, requests } = await setup(t);

  const pending = client.executeCommand(VIN, 'maxSoc', { value: 60 });
  await pause(80);
  server.connections[0].send(idleState());

  assert.equal((await pending).state, 'FINISHED');
  assert.deepEqual(requests[0].charge_program_configure, { max_soc: { value: 60 } });
});

test('Ladegrenze setzen: nutzt charging_configure, wenn das Fahrzeug es anbietet', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({ CHARGING_CONFIGURE: { isAvailable: true } }),
  });

  await client.executeCommand(VIN, 'maxSoc', { value: 80 });

  assert.equal(requests[0].command, 'charging_configure');
  assert.deepEqual(requests[0].charging_configure, { max_soc: { value: 80 } });
});

test('Ladeprogramm wählen: sendet die bisherige Grenze des Programms mit', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState();

  const result = await client.executeCommand(VIN, 'chargeProgram', { program: 'home' });

  assert.equal(result.command, 'chargeProgram');
  assert.deepEqual(requests[0].charge_program_configure, {
    charge_program: 'HOME_CHARGE_PROGRAM',
    max_soc: { value: 90 },
  });

  await client.executeCommand(VIN, 'chargeProgram', { program: 'WORK_CHARGEPROGRAM', maxSoc: 60 });
  assert.deepEqual(requests[1].charge_program_configure, {
    charge_program: 'WORK_CHARGE_PROGRAM',
    max_soc: { value: 60 },
  });
});

test('Ladeprogramm wählen: unbekannte Programme werden nicht gesendet', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState();

  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', { program: 'INSTANT' }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', {}), 'INVALID');
  assert.equal(requests.length, 0);
});

test('Vorklimatisierung: neuere Fahrzeuge starten und stoppen als "jetzt"', async (t) => {
  const { client, requests } = await setup(t);

  const start = await client.executeCommand(VIN, 'preconditioningStart');
  const stop = await client.executeCommand(VIN, 'preconditioningStop');

  assert.equal(start.state, 'FINISHED');
  assert.equal(requests[0].command, 'zev_preconditioning_start');
  assert.deepEqual(requests[0].zev_preconditioning_start, { type: 'now' });
  assert.equal(stop.command, 'preconditioningStop');
  assert.deepEqual(requests[1].zev_preconditioning_stop, { type: 'now' });
});

test('Vorklimatisierung: ältere Fahrzeuge bekommen eine Abfahrtszeit eine Viertelstunde voraus', async (t) => {
  const { client, requests, sendState } = await setup(t, {
    vehicleCapabilities: { features: {}, vehicle: { headUnitType: 'NTG6' } },
  });
  await sendState(statusUpdate({ soc: { value: 50, metadata: meta }, precond_active: { value: true, metadata: meta } }));

  const expected = (wallClock(new Date(), TZ).minutes + 15) % 1440;
  await client.executeCommand(VIN, 'preconditioningStart');
  await client.executeCommand(VIN, 'preconditioningStop');

  assert.equal(requests[0].zev_preconditioning_start.type, 'departure');
  const departure = requests[0].zev_preconditioning_start.departure_time ?? 0;
  assert.ok(Math.abs(departure - expected) <= 1 || Math.abs(departure - expected) >= 1439, `Abfahrtszeit ${departure}`);
  // Eine laufende Abfahrts-Vorklimatisierung wird als solche gestoppt.
  assert.deepEqual(requests[1].zev_preconditioning_stop, { type: 'departure' });
});

test('Vorklimatisierung: meldet ein älteres Fahrzeug den "jetzt"-Zustand, wird auch so gestartet', async (t) => {
  const { client, requests, sendState } = await setup(t, { vehicleCapabilities: null });
  await sendState(statusUpdate({ soc: { value: 50, metadata: meta }, precond_now: { value: 'PRECOND_NOW_ACTIVE', metadata: meta } }));

  await client.executeCommand(VIN, 'preconditioningStart');
  await client.executeCommand(VIN, 'preconditioningStop');

  assert.deepEqual(requests[0].zev_preconditioning_start, { type: 'now' });
  assert.deepEqual(requests[1].zev_preconditioning_stop, { type: 'now' });
});

test('nicht unterstützte Befehle werden nicht gesendet', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({
      CHARGE_PROGRAM_CONFIGURE: { isAvailable: false },
      BATTERY_MAX_SOC_CONFIGURE: { isAvailable: false },
      ZEV_PRECONDITIONING_START: { isAvailable: false },
      ZEV_PRECONDITIONING_STOP: { isAvailable: false },
    }),
  });

  assert.deepEqual(await client.getAvailableCommands(VIN), []);
  for (const [name, params] of [
    ['maxSoc', { value: 80 }],
    ['chargeProgram', { program: 'HOME' }],
    ['preconditioningStart', {}],
    ['preconditioningStop', {}],
  ]) {
    await rejectsWith(client.executeCommand(VIN, name, params), 'UNSUPPORTED');
  }
  assert.equal(requests.length, 0);
});

test('getAvailableCommands nennt die Befehle, die das Fahrzeug annimmt', async (t) => {
  const { client } = await setup(t);
  assert.deepEqual(await client.getAvailableCommands(VIN), [
    'maxSoc',
    'chargeProgram',
    'preconditioningStart',
    'preconditioningStop',
  ]);
});

test('lehnt das Fahrzeug den Befehl ab, enthält der Fehler dessen Meldungen', async (t) => {
  const { client } = await setup(t, {
    respond: () => ({ states: ['PROCESSING', 'FAILED'], errors: [{ code: 'RIS_CHARGE_1', message: 'Fahrzeug fährt' }] }),
  });

  await assert.rejects(client.executeCommand(VIN, 'preconditioningStart'), (error) => {
    assert.ok(error instanceof CommandError);
    assert.equal(error.code, 'FAILED');
    assert.deepEqual(error.errors, [{ code: 'RIS_CHARGE_1', message: 'Fahrzeug fährt' }]);
    assert.match(error.message, /RIS_CHARGE_1: Fahrzeug fährt/);
    assert.match(error.requestId, /^[0-9a-f-]{36}$/);
    return true;
  });
});

test('bleibt die Bestätigung aus, endet der Befehl mit einer Zeitüberschreitung', async (t) => {
  const { client, requests } = await setup(t, { respond: () => ['ENQUEUED', 'PROCESSING'] });

  await rejectsWith(client.executeCommand(VIN, 'preconditioningStart'), 'TIMEOUT', /kann trotzdem noch ausgeführt werden/);
  assert.equal(requests.length, 1);

  // Danach ist das Fahrzeug wieder frei für den nächsten Befehl.
  await rejectsWith(client.executeCommand(VIN, 'preconditioningStop'), 'TIMEOUT');
  assert.equal(requests.length, 2);
});

test('je Fahrzeug läuft nur ein Befehl gleichzeitig', async (t) => {
  const { client, requests } = await setup(t, { respond: () => ({ states: ['FINISHED'], delayMs: 80 }) });

  const first = client.executeCommand(VIN, 'preconditioningStart');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningStop'), 'BUSY');

  assert.equal((await first).state, 'FINISHED');
  assert.equal(requests.length, 1);
});

test('wartet die Verbindung gerade auf den nächsten Aufbau, wird für den Befehl sofort verbunden', async (t) => {
  const { client, server, requests } = await setup(t, { socket: { idleTimeoutMs: 40, reconnectDelayMs: 60_000 } });
  await waitFor(() => client.state === 'waiting', { label: 'Leerlauf-Pause' });

  const result = await client.executeCommand(VIN, 'preconditioningStart');

  assert.equal(result.state, 'FINISHED');
  assert.equal(server.handshakes.length, 2);
  assert.equal(requests.length, 1);
});

test('solange die Bestätigung aussteht, bleibt die Verbindung trotz Leerlauf offen', async (t) => {
  const { client, server } = await setup(t, {
    socket: { idleTimeoutMs: 40, reconnectDelayMs: 60_000 },
    respond: () => ({ states: ['FINISHED'], delayMs: 200 }),
  });

  const result = await client.executeCommand(VIN, 'preconditioningStart');

  assert.equal(result.state, 'FINISHED');
  // Kein Neuaufbau zwischendurch: der Befehl lief über die bestehende Verbindung.
  assert.equal(server.handshakes.length, 1);
  // Nach dem Befehl gilt die Leerlauf-Abschaltung wieder.
  await waitFor(() => client.state === 'waiting', { label: 'Leerlauf nach dem Befehl' });
});

test('ohne gestartete Verbindung wird kein Befehl gesendet', async (t) => {
  const { client, requests } = await setup(t);
  await client.disconnect();

  await rejectsWith(client.executeCommand(VIN, 'preconditioningStart'), 'NOT_CONNECTED', /nicht gestartet/);
  assert.equal(requests.length, 0);
});

test('die Fähigkeiten werden vorgehalten und nach einer Änderungsmeldung neu geladen', async (t) => {
  const { client, server, capabilityCalls } = await setup(t);

  await client.executeCommand(VIN, 'preconditioningStart');
  await client.executeCommand(VIN, 'preconditioningStop');
  assert.equal(capabilityCalls(), 1);

  server.connections[0].send(
    encodePush({ command_capabilities_update: { sequence_number: 5, fin_or_vin: VIN, full_update: true } }),
  );
  await pause(50);
  await client.executeCommand(VIN, 'preconditioningStart');
  assert.equal(capabilityCalls(), 2);
});
