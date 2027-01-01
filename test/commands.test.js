'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MercedesClient } = require('../lib/client');
const { ApiError, CommandError } = require('../lib/errors');
const { LastKnown } = require('../lib/last-known');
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
async function setup(
  t,
  { commandCapabilities = capabilities(), vehicleCapabilities, respond, socket = {}, commands = {}, lastKnown } = {},
) {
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
        const status = { process_id: 4711, request_id: request.request_id, state, timestamp_in_ms: 1797350000000, ...answer.status };
        if (state === 'FAILED') status.errors = answer.errors ?? [];
        ws.send(
          encodePush({
            apptwin_command_status_updates_by_vin: {
              sequence_number: (sequence += 1),
              updates_by_vin: { [VIN]: { vin: VIN, updates_by_pid: { [status.process_id]: status } } },
            },
          }),
        );
      }
    });
  });

  const fetchImpl = createFetchMock(({ url }) => {
    if (url.pathname === '/v1/config') return { status: 200, body: {} };
    // Eine Funktion legt die Antwort je Aufruf fest, etwa für eine Störung des Servers.
    if (url.pathname === `/v1/vehicle/${VIN}/capabilities/commands`) {
      return typeof commandCapabilities === 'function' ? commandCapabilities() : { status: 200, body: commandCapabilities };
    }
    if (url.pathname === `/v1/vehicle/${VIN}/capabilities`) {
      if (typeof vehicleCapabilities === 'function') return vehicleCapabilities();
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
    commands: { ...FAST_COMMANDS, ...commands },
    ...(lastKnown ? { lastKnown } : {}),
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

test('Ladegrenze setzen: ein genanntes Programm geht auch mit charging_configure nicht verloren', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({ CHARGING_CONFIGURE: { isAvailable: true } }),
  });

  await client.executeCommand(VIN, 'maxSoc', { value: 80, program: 'WORK' });

  assert.equal(requests[0].command, 'charge_program_configure');
  assert.deepEqual(requests[0].charge_program_configure, {
    charge_program: 'WORK_CHARGE_PROGRAM',
    max_soc: { value: 80 },
  });
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 80, program: 'gibtEsNicht' }), 'INVALID');
  assert.equal(requests.length, 1);
});

test('Ladegrenze setzen: kann das Fahrzeug sie nicht je Programm setzen, wird das gemeldet', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({
      CHARGING_CONFIGURE: { isAvailable: true },
      CHARGE_PROGRAM_CONFIGURE: { isAvailable: false },
    }),
  });

  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 80, program: 'WORK' }), 'UNSUPPORTED', /Ladeprogramm weglassen/);
  assert.equal(requests.length, 0);

  // Ein leeres Feld zählt nicht als genanntes Programm.
  for (const program of [undefined, null, '']) await client.executeCommand(VIN, 'maxSoc', { value: 80, program });
  assert.deepEqual(requests.map((request) => request.command), Array(3).fill('charging_configure'));
});

test('Ladegrenze setzen: geprüft wird gegen den Bereich des Befehls, der gesendet wird', async (t) => {
  // mbapi2020 de2031a: charging_configure nimmt ohne eigene Angabe 0 bis 100 % in Einerschritten.
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({ CHARGING_CONFIGURE: { isAvailable: true } }),
  });

  await client.executeCommand(VIN, 'maxSoc', { value: 85 });
  assert.equal(requests[0].command, 'charging_configure');
  assert.deepEqual(requests[0].charging_configure, { max_soc: { value: 85 } });
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 101 }), 'INVALID', /0 bis 100 %\./);
  // Mit genanntem Programm geht charge_program_configure hinaus, mit dessen Bereich.
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 85, program: 'HOME' }), 'INVALID', /Schritten von 10/);
  assert.equal(requests.length, 1);

  // Der Dialog zeigt je nach Befehl und Programm den passenden Bereich.
  const { options } = await client.describeCommands(VIN);
  assert.deepEqual(options.maxSoc, { min: 0, max: 100, step: 1 });
  assert.deepEqual(options.programMaxSoc, { min: 50, max: 100, step: 10 });
});

test('Ladegrenze setzen: nennt charging_configure einen eigenen Bereich, gilt dieser', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: capabilities({
      CHARGING_CONFIGURE: {
        isAvailable: true,
        parameters: [{ parameterName: 'CHARGING_MAX_SOC', minValue: 20, maxValue: 100, steps: 5 }],
      },
    }),
  });

  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 15 }), 'INVALID', /20 bis 100 % in Schritten von 5/);
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 27 }), 'INVALID');
  await client.executeCommand(VIN, 'maxSoc', { value: 25 });
  assert.deepEqual(requests.map((request) => request.charging_configure), [{ max_soc: { value: 25 } }]);
});

test('Ladegrenze setzen: die Grenzen, die das Fahrzeug meldet, engen den Bereich ein', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState(
    idleState({
      max_soc_lower_limit: { value: 60, metadata: meta },
      max_soc_upper_limit: { value: 90, metadata: meta },
    }),
  );

  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 50 }), 'INVALID', /60 bis 90 % in Schritten von 10/);
  await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value: 100 }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', maxSoc: 100 }), 'INVALID');
  assert.equal(requests.length, 0);

  await client.executeCommand(VIN, 'maxSoc', { value: 90 });
  assert.deepEqual(requests[0].charge_program_configure, { max_soc: { value: 90 } });
  assert.deepEqual((await client.describeCommands(VIN)).options.maxSoc, { min: 60, max: 90, step: 10 });
});

test('Ladegrenze setzen: die Grenzen des Fahrzeugs verschieben die Schritte des Befehls nicht', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState(
    idleState({
      max_soc_lower_limit: { value: 55, metadata: meta },
      max_soc_upper_limit: { value: 95, metadata: meta },
    }),
  );
  assert.deepEqual((await client.describeCommands(VIN)).options.maxSoc, { min: 60, max: 90, step: 10 });

  for (const value of [55, 65, 95, 100]) {
    await rejectsWith(client.executeCommand(VIN, 'maxSoc', { value }), 'INVALID', /60 bis 90 % in Schritten von 10/);
  }
  for (const value of [60, 80, 90]) await client.executeCommand(VIN, 'maxSoc', { value });
  assert.deepEqual(requests.map((request) => request.charge_program_configure.max_soc.value), [60, 80, 90]);
});

test('Ladegrenze setzen: gültige Grenzen ohne Wert zählen nicht', async (t) => {
  // Auf der Leitung fehlt der Wert 0; als Obergrenze ließe er bei charging_configure nur 0 % zu.
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: capabilities({ CHARGING_CONFIGURE: { isAvailable: true } }),
  });
  await sendState(idleState({ max_soc_lower_limit: { metadata: meta }, max_soc_upper_limit: { metadata: meta } }));

  assert.deepEqual((await client.describeCommands(VIN)).options.maxSoc, { min: 0, max: 100, step: 1 });
  await client.executeCommand(VIN, 'maxSoc', { value: 80 });
  assert.deepEqual(requests[0].charging_configure, { max_soc: { value: 80 } });
});

test('Ladegrenze setzen: Grenzen, die den Bereich leeren würden, bleiben unbeachtet', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState(
    idleState({
      max_soc_lower_limit: { value: 95, metadata: meta },
      // Ein ungültiger Wert zählt nicht.
      max_soc_upper_limit: { value: 40, metadata: { ...meta, status: 'VALUE_INVALID' } },
    }),
  );
  assert.deepEqual((await client.describeCommands(VIN)).options.maxSoc, { min: 100, max: 100, step: 10 });

  await sendState(
    idleState({
      max_soc_lower_limit: { value: 95, metadata: meta },
      max_soc_upper_limit: { value: 60, metadata: meta },
    }),
  );
  assert.deepEqual((await client.describeCommands(VIN)).options.maxSoc, { min: 50, max: 100, step: 10 });
  await client.executeCommand(VIN, 'maxSoc', { value: 50 });
  assert.equal(requests.length, 1);
});

test('Ladeprogramm wählen: ohne bekannten Zustand geht der Befehl nur mit Ladegrenze hinaus', async (t) => {
  const { client, requests, sendState } = await setup(t);

  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', { program: 'HOME' }), 'NO_STATE', /nicht gesendet/);
  assert.equal(requests.length, 0);

  await client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', maxSoc: 80 });
  assert.deepEqual(requests[0].charge_program_configure, { charge_program: 'HOME_CHARGE_PROGRAM', max_soc: { value: 80 } });

  // Meldet das Fahrzeug zwar Daten, aber keine Grenzen je Programm, gibt es nichts zu erhalten.
  await sendState(statusUpdate({ soc: { value: 50, metadata: meta } }));
  await client.executeCommand(VIN, 'chargeProgram', { program: 'WORK' });
  assert.deepEqual(requests[1].charge_program_configure, { charge_program: 'WORK_CHARGE_PROGRAM' });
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

test('Befehle an dasselbe Fahrzeug laufen nacheinander in der Reihenfolge ihres Aufrufs', async (t) => {
  const { client, requests } = await setup(t, { respond: () => ({ states: ['FINISHED'], delayMs: 60 }) });
  const events = [];
  const run = (label, name, params) =>
    client
      .executeCommand(VIN, name, params, {
        onWaiting: () => events.push(`${label} wartet`),
        onStart: () => events.push(`${label} beginnt mit ${requests.length} gesendeten`),
      })
      .then((result) => events.push(`${label} fertig: ${result.command}`));

  await Promise.all([
    run('A', 'preconditioningStart'),
    run('B', 'maxSoc', { value: 80, program: 'HOME' }),
    run('C', 'preconditioningStop'),
  ]);

  assert.deepEqual(
    requests.map((request) => request.command),
    ['zev_preconditioning_start', 'charge_program_configure', 'zev_preconditioning_stop'],
  );
  assert.deepEqual(events.filter((event) => event.includes('wartet')), ['B wartet', 'C wartet']);
  assert.deepEqual(events.filter((event) => event.includes('beginnt')), [
    'A beginnt mit 0 gesendeten',
    'B beginnt mit 1 gesendeten',
    'C beginnt mit 2 gesendeten',
  ]);
  assert.deepEqual(events.filter((event) => event.includes('fertig')), [
    'A fertig: preconditioningStart',
    'B fertig: maxSoc',
    'C fertig: preconditioningStop',
  ]);
});

test('scheitert ein Befehl, folgt der nächste trotzdem', async (t) => {
  const answers = [{ states: ['FAILED'], errors: [{ code: 'X', message: 'abgelehnt' }] }, null, ['FINISHED']];
  const { client, requests } = await setup(t, { respond: () => answers.shift() });

  const rejected = client.executeCommand(VIN, 'preconditioningStart');
  const invalid = client.executeCommand(VIN, 'maxSoc', { value: 85 });
  const unanswered = client.executeCommand(VIN, 'preconditioningStart');
  const last = client.executeCommand(VIN, 'preconditioningStop');

  await Promise.all([rejectsWith(rejected, 'FAILED'), rejectsWith(invalid, 'INVALID'), rejectsWith(unanswered, 'TIMEOUT')]);
  assert.equal((await last).state, 'FINISHED');
  assert.equal(requests.length, 3);
});

test('ein Befehl an ein anderes Fahrzeug wartet nicht', async (t) => {
  const { client } = await setup(t, { respond: () => ({ states: ['FINISHED'], delayMs: 150 }) });
  let finished = false;
  const first = client.executeCommand(VIN, 'preconditioningStart').then(() => (finished = true));

  // Zu diesem Fahrzeug kennt der Server nichts; der Befehl scheitert sofort statt zu warten.
  const onWaiting = () => assert.fail('darf nicht warten');
  await assert.rejects(client.executeCommand('TESTVIN0000000002', 'preconditioningStart', {}, { onWaiting }));
  assert.equal(finished, false);
  await first;
});

test('warten schon zu viele Befehle, wird ein weiterer abgelehnt', async (t) => {
  const { client, requests } = await setup(t, {
    respond: () => ({ states: ['FINISHED'], delayMs: 40 }),
    commands: { queueLimit: 2 },
  });
  const accepted = [1, 2, 3].map(() => client.executeCommand(VIN, 'preconditioningStart'));

  await rejectsWith(client.executeCommand(VIN, 'preconditioningStop'), 'BUSY', /warten bereits 2 Befehle.*nicht gesendet/);
  await Promise.all(accepted);
  assert.equal(requests.length, 3);

  // Danach ist wieder Platz.
  await client.executeCommand(VIN, 'preconditioningStop');
  assert.equal(requests.length, 4);
});

test('wartet ein Befehl zu lange, wird er verworfen und nicht verspätet gesendet', async (t) => {
  const { client, requests } = await setup(t, {
    respond: () => ({ states: ['FINISHED'], delayMs: 200 }),
    commands: { queueWaitMs: 80 },
  });
  const first = client.executeCommand(VIN, 'preconditioningStart');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningStop'), 'BUSY', /auf frühere Befehle gewartet.*nicht gesendet/);

  await first;
  await pause(30);
  assert.equal(requests.length, 1);
  await client.executeCommand(VIN, 'preconditioningStop');
  assert.equal(requests.length, 2);
});

test('ein Abbruch verwirft Befehle, solange sie nicht gesendet sind', async (t) => {
  const { client, requests } = await setup(t, { respond: () => ({ states: ['FINISHED'], delayMs: 80 }) });
  const cancel = new AbortController();
  const options = { signal: cancel.signal };

  const sent = client.executeCommand(VIN, 'preconditioningStart', {}, options);
  const waiting = client.executeCommand(VIN, 'preconditioningStop', {}, options);
  const other = client.executeCommand(VIN, 'maxSoc', { value: 80, program: 'HOME' });
  await waitFor(() => requests.length === 1, { label: 'erster Befehl am Server' });
  cancel.abort();

  // Der gesendete Befehl läuft zu Ende, und ein fremder in der Warteschlange bleibt unberührt.
  await rejectsWith(waiting, 'CANCELLED');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningStop', {}, options), 'CANCELLED');
  assert.equal((await sent).state, 'FINISHED');
  await other;
  assert.deepEqual(requests.map((request) => request.command), ['zev_preconditioning_start', 'charge_program_configure']);
});

test('ein Abbruch verwirft auch den Befehl, der noch auf den Fahrzeugzustand wartet', async (t) => {
  const { client, requests, sendState } = await setup(t);
  const cancel = new AbortController();

  const running = client.executeCommand(VIN, 'maxSoc', { value: 80 }, { signal: cancel.signal });
  await pause(30);
  cancel.abort();
  await Promise.all([rejectsWith(running, 'CANCELLED'), sendState()]);

  assert.equal(requests.length, 0);
  await client.executeCommand(VIN, 'maxSoc', { value: 80 });
  assert.equal(requests.length, 1);
});

test('ein Folgebefehl macht den vorigen nicht rückgängig, auch wenn das Fahrzeug noch alte Werte meldet', async (t) => {
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: () => ({ status: 200, body: { commands: [...capabilities().commands, ...extendedCapabilities().commands] } }),
  });
  await sendState(temperatureState());

  await Promise.all([
    client.executeCommand(VIN, 'temperature', { temperature: { frontLeft: 19 } }),
    client.executeCommand(VIN, 'temperature', { temperature: { frontRight: 24 } }),
    // HOME hatte 90 %; die Grenze ohne Programm gilt danach für HOME und nicht für DEFAULT.
    client.executeCommand(VIN, 'chargeProgram', { program: 'HOME' }),
    client.executeCommand(VIN, 'maxSoc', { value: 60 }),
    client.executeCommand(VIN, 'chargeProgram', { program: 'HOME' }),
  ]);

  assert.deepEqual(sentTemperatures(requests[1]), { frontleft: 19, frontright: 24 });
  const home = (value) => ({ charge_program: 'HOME_CHARGE_PROGRAM', max_soc: { value } });
  assert.deepEqual(requests.slice(2).map((request) => request.charge_program_configure), [home(90), home(60), home(60)]);
});

test('ein bestätigter Wert gilt nur kurz, danach zählt wieder der gemeldete Zustand', async (t) => {
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: extendedCapabilities(),
    commands: { confirmedValidMs: 40 },
  });
  await sendState(temperatureState());

  await client.executeCommand(VIN, 'temperature', { temperature: { frontLeft: 19 } });
  await pause(60);
  await client.executeCommand(VIN, 'temperature', { temperature: { frontRight: 24 } });

  assert.deepEqual(sentTemperatures(requests[1]), { frontleft: 23, frontright: 24 });
});

test('eine abgelehnte Änderung zählt nicht als bestätigt', async (t) => {
  const answers = [['FAILED'], ['FINISHED']];
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: extendedCapabilities(),
    respond: () => answers.shift(),
  });
  await sendState(temperatureState());

  await rejectsWith(client.executeCommand(VIN, 'temperature', { temperature: { frontLeft: 19 } }), 'FAILED');
  await client.executeCommand(VIN, 'temperature', { temperature: { frontRight: 24 } });

  assert.deepEqual(sentTemperatures(requests[1]), { frontleft: 23, frontright: 24 });
});

test('eine verspätete Meldung ohne Anfrage-ID gilt nicht für den nachgerückten Befehl', async (t) => {
  let processId = 0;
  const { client, server, requests } = await setup(t, {
    respond: () => ({ states: ['ENQUEUED'], status: { process_id: (processId += 1), request_id: '' } }),
  });
  const update = (pid, state) =>
    server.connections[0].send(
      encodePush({
        apptwin_command_status_updates_by_vin: {
          sequence_number: 500 + pid,
          updates_by_vin: { [VIN]: { vin: VIN, updates_by_pid: { [pid]: { process_id: pid, state } } } },
        },
      }),
    );

  const first = client.executeCommand(VIN, 'preconditioningStart');
  const second = client.executeCommand(VIN, 'preconditioningStop');
  await rejectsWith(first, 'TIMEOUT');
  await waitFor(() => requests.length === 2, { label: 'zweiter Befehl am Server' });
  await pause(20);

  // Die Ablehnung gehört zum ersten, längst abgelaufenen Befehl.
  update(1, 'FAILED');
  await pause(20);
  update(2, 'FINISHED');
  assert.equal((await second).state, 'FINISHED');
});

test('eine Meldung ohne Anfrage-ID mit anderer Vorgangsnummer beendet den laufenden Befehl nicht', async (t) => {
  const { client, requests, server } = await setup(t, {
    respond: () => ({ states: ['ENQUEUED'], status: { process_id: 500 }, delayMs: 60 }),
  });
  const update = (pid, state) =>
    server.connections[0].send(
      encodePush({
        apptwin_command_status_updates_by_vin: {
          sequence_number: pid,
          updates_by_vin: { [VIN]: { vin: VIN, updates_by_pid: { [pid]: { process_id: pid, state } } } },
        },
      }),
    );

  const running = client.executeCommand(VIN, 'preconditioningStart');
  await waitFor(() => requests.length === 1, { label: 'Befehl am Server' });
  // Etwa Befehle aus der App an dasselbe Fahrzeug, vor und nach der ersten eigenen Meldung
  update(501, 'FINISHED');
  await pause(100);
  update(502, 'FINISHED');
  await pause(20);
  update(500, 'FAILED');
  await rejectsWith(running, 'FAILED');
});

test('endet ein Befehl, bleibt die Verbindung für den eines anderen Fahrzeugs offen', async (t) => {
  const { client } = await setup(t, { commands: { stateWaitMs: 150 } });
  let released = false;
  const release = client.socket.release.bind(client.socket);
  client.socket.release = () => {
    released = true;
    release();
  };

  // Der erste wartet noch auf den Fahrzeugzustand, der zweite scheitert sofort.
  const waiting = client.executeCommand(VIN, 'maxSoc', { value: 80 });
  await assert.rejects(client.executeCommand('TESTVIN0000000002', 'preconditioningStart'));
  assert.equal(released, false);
  await rejectsWith(waiting, 'NO_STATE');
  assert.equal(released, true);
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

// ---------------------------------------------------------------------------
// Weitere Befehle: Klima, Verriegeln und Schließen, Lichtsignal, Alarmanlage
// ---------------------------------------------------------------------------

/** Fähigkeiten eines Fahrzeugs, das alle hier umgesetzten Befehle annimmt. */
function extendedCapabilities(overrides = {}) {
  const available = { isAvailable: true };
  return capabilities({
    DOORS_LOCK: available,
    WINDOWS_CLOSE: available,
    SUNROOF_CLOSE: available,
    TEMPERATURE_CONFIGURE: {
      isAvailable: true,
      parameters: [
        { parameterName: 'TEMPERATURE_POINTS_ZONE', allowedEnums: ['FRONT_LEFT', 'FRONT_RIGHT', 'REAR_CENTER'] },
        { parameterName: 'TEMPERATURE_POINTS_TEMPERATURE', minValue: 16, maxValue: 28, steps: 1 },
      ],
    },
    ZEV_PRECONDITION_CONFIGURE: {
      isAvailable: true,
      parameters: [
        { parameterName: 'DEPARTURE_TIME', minValue: 0, maxValue: 1439, steps: 1 },
        { parameterName: 'DEPARTURE_TIME_MODE', allowedEnums: ['DISABLED', 'SINGLE_DEPARTURE', 'WEEKLY_DEPARTURE'] },
      ],
    },
    ZEV_PRECONDITION_CONFIGURE_SEATS: {
      isAvailable: true,
      capabilityInformation: ['ONLY_DRIVER_OR_ALL_SEATS'],
      parameters: [
        { parameterName: 'FRONT_LEFT_SEAT', allowedBools: 'TRUE_AND_FALSE' },
        { parameterName: 'FRONT_RIGHT_SEAT', allowedBools: 'ONLY_TRUE' },
        { parameterName: 'REAR_LEFT_SEAT', allowedBools: 'TRUE_AND_FALSE' },
        { parameterName: 'REAR_RIGHT_SEAT', allowedBools: 'TRUE_AND_FALSE' },
      ],
    },
    SIGPOS_START: {
      isAvailable: true,
      parameters: [
        { parameterName: 'SIGPOS_DURATION', minValue: 0, maxValue: 10, steps: 1 },
        { parameterName: 'SIGPOS_TYPE', allowedEnums: ['LIGHT_ONLY'] },
      ],
    },
    THEFTALARM_START: available,
    THEFTALARM_STOP: available,
    THEFTALARM_SELECT_INTERIOR: available,
    THEFTALARM_DESELECT_INTERIOR: available,
    THEFTALARM_SELECT_TOW: available,
    THEFTALARM_DESELECT_TOW: available,
    HVBATTERY_START_CONDITIONING: available,
    HVBATTERY_STOP_CONDITIONING: available,
    STOP_CHARGING: available,
    ...overrides,
  });
}

/** Zieltemperaturen 23 °C (vorn links), 21,5 °C (vorn rechts) und 22 °C (hinten Mitte). */
const temperatureState = () =>
  idleState({
    temperature_points: {
      value: [
        // FRONT_LEFT ist der erste Enum-Wert und fehlt deshalb als Zone.
        { temperature: { value: 23, unit: 'CELSIUS' } },
        { zone: 'FRONT_RIGHT', temperature: { value: 21.5, unit: 'CELSIUS' } },
        { zone: 'REAR_CENTER', temperature: { value: 22, unit: 'CELSIUS' } },
      ],
      metadata: meta,
    },
  });

/** Temperaturpunkte eines gesendeten Befehls als {zone: Grad}; die Zone in einheitlicher Schreibweise. */
const sentTemperatures = (request) =>
  Object.fromEntries(
    request.temperature_configure.temperature_points.map((point) => [
      String(point.zone ?? 'unknown').replace(/_/g, '').toLowerCase(),
      point.temperature_in_celsius,
    ]),
  );

test('Befehle ohne Angaben senden die passende leere Nachricht', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  for (const [name, field, expected] of [
    ['lock', 'doors_lock', {}],
    ['windowsClose', 'windows_close', {}],
    ['sunroofClose', 'sunroof_close', {}],
    ['alarmStop', 'theftalarm_stop', {}],
    ['batteryConditioningStart', 'hv_battery_start_conditioning', {}],
    ['batteryConditioningStop', 'hv_battery_stop_conditioning', {}],
    ['chargingStop', 'charging_configure', { action: 'STOP' }],
  ]) {
    const result = await client.executeCommand(VIN, name);
    const request = requests.at(-1);
    assert.equal(request.command, field, name);
    assert.deepEqual(request[field], expected, name);
    assert.equal(result.command, name);
    assert.equal(result.state, 'FINISHED');
  }
  assert.equal(requests.length, 7);
});

test('Temperatur: eine Zahl gilt für alle vorderen Zonen', async (t) => {
  const { client, requests, sendState } = await setup(t, { commandCapabilities: extendedCapabilities() });
  await sendState(temperatureState());

  await client.executeCommand(VIN, 'temperature', { temperature: 21 });
  assert.equal(requests[0].command, 'temperature_configure');
  assert.deepEqual(sentTemperatures(requests[0]), { frontleft: 21, frontright: 21 });

  await client.executeCommand(VIN, 'temperature', { temperature: '22.5' });
  assert.deepEqual(sentTemperatures(requests[1]), { frontleft: 22.5, frontright: 22.5 });
});

test('Temperatur: einzelne Zonen; die übrigen vorderen behalten ihren Wert', async (t) => {
  const { client, requests, sendState } = await setup(t, { commandCapabilities: extendedCapabilities() });
  await sendState(temperatureState());

  await client.executeCommand(VIN, 'temperature', { temperature: { frontLeft: 20 } });
  assert.deepEqual(sentTemperatures(requests[0]), { frontleft: 20, frontright: 21.5 });

  // Hintere Zonen gehen nur mit, wenn eine von ihnen genannt ist.
  await client.executeCommand(VIN, 'temperature', { temperature: { REAR_CENTER: 19.5 } });
  // Vorn links gilt der eben bestätigte Wert, auch wenn das Fahrzeug noch 23 °C meldet.
  assert.deepEqual(sentTemperatures(requests[1]), { frontleft: 20, frontright: 21.5, rearcenter: 19.5 });
});

test('Temperatur: zeigt die App Fahrenheit an, behalten die übrigen Zonen trotzdem ihren Wert', async (t) => {
  const { client, requests, sendState } = await setup(t, { commandCapabilities: extendedCapabilities() });
  await sendState(
    idleState({
      temperature_points: {
        value: [
          { temperature: { value: 23, unit: 'FAHRENHEIT', display_value: '73' } },
          { zone: 'FRONT_RIGHT', temperature: { value: 21.5, unit: 'FAHRENHEIT', display_value: '71' } },
        ],
        metadata: meta,
      },
    }),
  );

  await client.executeCommand(VIN, 'temperature', { temperature: { frontLeft: 20 } });

  assert.deepEqual(sentTemperatures(requests[0]), { frontleft: 20, frontright: 21.5 });
});

test('Temperatur: ohne bekannten Zustand bleibt eine nicht genannte Zone weg', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  await client.executeCommand(VIN, 'temperature', { temperature: { frontRight: 24 } });

  assert.deepEqual(sentTemperatures(requests[0]), { frontright: 24 });
});

test('Temperatur: ungültige Werte und Zonen werden nicht gesendet', async (t) => {
  const { client, requests, sendState } = await setup(t, { commandCapabilities: extendedCapabilities() });
  await sendState(temperatureState());

  for (const temperature of [15, 28.5, 21.3, 'warm', undefined, {}, { frontLeft: 40 }]) {
    await rejectsWith(client.executeCommand(VIN, 'temperature', { temperature }), 'INVALID');
  }
  // Dieses Fahrzeug hat hinten nur eine mittlere Zone.
  await rejectsWith(client.executeCommand(VIN, 'temperature', { temperature: { rearLeft: 21 } }), 'INVALID', /rearCenter/);
  assert.equal(requests.length, 0);
});

test('Sitzheizung der Vorklimatisierung: nur die genannten Sitze werden gesendet', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  await client.executeCommand(VIN, 'preconditioningSeats', { seats: { frontLeft: true, rearLeft: false, rearRight: '' } });

  assert.equal(requests[0].command, 'zev_precondition_configure_seats');
  // Ein ausgeschalteter Sitz geht als leere Hülle mit, ein nicht genannter gar nicht.
  assert.deepEqual(requests[0].zev_precondition_configure_seats, { front_left: { value: true }, rear_left: {} });

  await client.executeCommand(VIN, 'preconditioningSeats', { seats: { frontRight: 'on', rearRight: 'aus' } });
  assert.deepEqual(requests[1].zev_precondition_configure_seats, { front_right: { value: true }, rear_right: {} });
});

test('Sitzheizung der Vorklimatisierung: ungültige Angaben werden nicht gesendet', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  // Dieses Fahrzeug lässt den Beifahrersitz nur einschalten.
  await rejectsWith(client.executeCommand(VIN, 'preconditioningSeats', { seats: { frontRight: false } }), 'INVALID', /einschalten/);
  await rejectsWith(client.executeCommand(VIN, 'preconditioningSeats', { seats: { middle: true } }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningSeats', { seats: { frontLeft: 'vielleicht' } }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningSeats', { seats: {} }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'preconditioningSeats', {}), 'INVALID');
  assert.equal(requests.length, 0);
});

test('Abfahrtszeit: Uhrzeit, Minuten und Abschalten', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  await client.executeCommand(VIN, 'departureTime', { time: '07:30' });
  assert.equal(requests[0].command, 'zev_precondition_configure');
  assert.deepEqual(requests[0].zev_precondition_configure, { departure_time_mode: 'SINGLE_DEPARTURE', departure_time: 450 });

  await client.executeCommand(VIN, 'departureTime', { time: 1439 });
  assert.equal(requests[1].zev_precondition_configure.departure_time, 1439);

  // DISABLED ist der erste Enum-Wert; die Nachricht ist dann leer.
  for (const time of ['off', false, 'aus']) {
    await client.executeCommand(VIN, 'departureTime', { time });
    assert.deepEqual(requests.at(-1).zev_precondition_configure, {});
  }
});

test('Abfahrtszeit: 0 bedeutet Mitternacht und schaltet nicht ab', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  for (const time of [0, '0', '00:00', '0:00']) {
    await client.executeCommand(VIN, 'departureTime', { time });
    // Null Minuten sind der Standardwert des Felds und werden deshalb nicht übertragen.
    assert.deepEqual(requests.at(-1).zev_precondition_configure, { departure_time_mode: 'SINGLE_DEPARTURE' }, `time: ${JSON.stringify(time)}`);
  }
});

test('Abfahrtszeit: ungültige Zeiten werden nicht gesendet', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  for (const time of ['24:00', '07:60', 'morgens', 1440, -5, 7.5, undefined]) {
    await rejectsWith(client.executeCommand(VIN, 'departureTime', { time }), 'INVALID');
  }
  assert.equal(requests.length, 0);
});

test('Lichtsignal: Dauer mit Standardwert und Obergrenze des Fahrzeugs', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  await client.executeCommand(VIN, 'flashLights');
  assert.equal(requests[0].command, 'sigpos_start');
  // Hupe aus und "nur Licht" sind die ersten Enum-Werte und fehlen deshalb.
  assert.deepEqual(requests[0].sigpos_start, { light_type: 'DIPPED_HEAD_LIGHT', sigpos_duration: 8 });

  await client.executeCommand(VIN, 'flashLights', { duration: '5' });
  assert.equal(requests[1].sigpos_start.sigpos_duration, 5);

  for (const duration of [11, 0, 2.5, 'lang']) {
    await rejectsWith(client.executeCommand(VIN, 'flashLights', { duration }), 'INVALID');
  }
  assert.equal(requests.length, 2);
});

test('Lichtsignal: ein Fahrzeug mit kürzerer Obergrenze bekommt sie als Standard', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: extendedCapabilities({
      SIGPOS_START: { isAvailable: true, parameters: [{ parameterName: 'SIGPOS_DURATION', minValue: 0, maxValue: 5, steps: 1 }] },
    }),
  });

  await client.executeCommand(VIN, 'flashLights');

  assert.equal(requests[0].sigpos_start.sigpos_duration, 5);
});

test('Lichtsignal: nimmt das Fahrzeug nur Hupsignale an, wird nichts gesendet', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: extendedCapabilities({
      SIGPOS_START: { isAvailable: true, parameters: [{ parameterName: 'SIGPOS_TYPE', allowedEnums: ['HORN_ONLY'] }] },
    }),
  });

  await rejectsWith(client.executeCommand(VIN, 'flashLights'), 'UNSUPPORTED');
  assert.equal(requests.length, 0);
});

test('Alarmanlage: Alarm auslösen und Schutzfunktionen schalten', async (t) => {
  const { client, requests } = await setup(t, { commandCapabilities: extendedCapabilities() });

  await client.executeCommand(VIN, 'alarmStart');
  assert.equal(requests[0].command, 'theftalarm_start');
  assert.deepEqual(requests[0].theftalarm_start, { alarm_duration_in_seconds: 30 });

  await client.executeCommand(VIN, 'alarmStart', { duration: 10 });
  assert.equal(requests[1].theftalarm_start.alarm_duration_in_seconds, 10);

  for (const [name, enabled, field] of [
    ['interiorProtection', true, 'theftalarm_select_interior'],
    ['interiorProtection', false, 'theftalarm_deselect_interior'],
    ['towProtection', 'on', 'theftalarm_select_tow'],
    ['towProtection', 'aus', 'theftalarm_deselect_tow'],
  ]) {
    await client.executeCommand(VIN, name, { enabled });
    assert.equal(requests.at(-1).command, field);
    assert.deepEqual(requests.at(-1)[field], {});
  }

  for (const duration of [0, 301, 1.5]) {
    await rejectsWith(client.executeCommand(VIN, 'alarmStart', { duration }), 'INVALID');
  }
  await rejectsWith(client.executeCommand(VIN, 'interiorProtection', { enabled: 'vielleicht' }), 'INVALID');
  await rejectsWith(client.executeCommand(VIN, 'towProtection', {}), 'INVALID');
  assert.equal(requests.length, 6);
});

test('Alarmanlage: lässt sich ein Schutz nur einschalten, wird das Ausschalten nicht gesendet', async (t) => {
  const { client, requests } = await setup(t, {
    commandCapabilities: extendedCapabilities({ THEFTALARM_DESELECT_INTERIOR: { isAvailable: false } }),
  });

  await client.executeCommand(VIN, 'interiorProtection', { enabled: true });
  await rejectsWith(client.executeCommand(VIN, 'interiorProtection', { enabled: false }), 'UNSUPPORTED');
  assert.equal(requests.length, 1);
});

test('Ladeprogramm wählen: die Entriegelung des Ladekabels wird nur auf Wunsch gesendet', async (t) => {
  const withAutoUnlock = capabilities().commands.find((command) => command.commandName === 'CHARGE_PROGRAM_CONFIGURE');
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: capabilities({
      CHARGE_PROGRAM_CONFIGURE: {
        isAvailable: true,
        parameters: [...withAutoUnlock.parameters, { parameterName: 'AUTO_UNLOCK', allowedBools: 'TRUE_AND_FALSE' }],
      },
    }),
  });
  await sendState();

  await client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', autoUnlock: true });
  assert.deepEqual(requests[0].charge_program_configure, {
    charge_program: 'HOME_CHARGE_PROGRAM',
    max_soc: { value: 90 },
    auto_unlock: { value: true },
  });

  // "Nicht entriegeln" geht als leere Hülle mit.
  await client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', autoUnlock: 'false' });
  assert.deepEqual(requests[1].charge_program_configure.auto_unlock, {});

  // Ohne Angabe bleibt die Einstellung des Fahrzeugs unberührt.
  await client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', autoUnlock: '' });
  assert.equal('auto_unlock' in requests[2].charge_program_configure, false);

  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', autoUnlock: 'manchmal' }), 'INVALID');
  assert.equal(requests.length, 3);
});

test('Ladeprogramm wählen: die Grenze eines anderen Programms geht nicht mit', async (t) => {
  const { client, requests, sendState } = await setup(t, {
    commandCapabilities: capabilities({ CHARGE_PROGRAM_CONFIGURE: { isAvailable: true } }),
  });
  // INSTANT fehlt in der Liste; an seiner Stelle steht WORK.
  await sendState(
    idleState({
      charge_programs: { value: [{ max_soc: 80 }, { charge_program: 'WORK_CHARGE_PROGRAM', max_soc: 70 }], metadata: meta },
      selected_charge_program: { value: 'SELECTED_CHARGE_PROGRAM_INSTANT', metadata: meta },
    }),
  );

  assert.equal(client.getEvState(VIN).maxSoc, null);
  await client.executeCommand(VIN, 'chargeProgram', { program: 'INSTANT' });
  // Die Befehlsnachricht führt INSTANT nicht mit Namen, nur als 1.
  assert.deepEqual(requests[0].charge_program_configure, { charge_program: 1 });
});

test('Ladeprogramm wählen: kennt das Fahrzeug die Kabel-Einstellung nicht, wird nichts gesendet', async (t) => {
  const { client, requests, sendState } = await setup(t);
  await sendState();

  await rejectsWith(client.executeCommand(VIN, 'chargeProgram', { program: 'HOME', autoUnlock: true }), 'UNSUPPORTED');
  assert.equal(requests.length, 0);
});

test('die neuen Befehle werden ohne passende Fähigkeit nicht gesendet', async (t) => {
  const { client, requests } = await setup(t);

  for (const [name, params] of [
    ['lock', {}],
    ['windowsClose', {}],
    ['sunroofClose', {}],
    ['temperature', { temperature: 21 }],
    ['preconditioningSeats', { seats: { frontLeft: true } }],
    ['departureTime', { time: '07:30' }],
    ['flashLights', {}],
    ['alarmStart', {}],
    ['alarmStop', {}],
    ['interiorProtection', { enabled: true }],
    ['towProtection', { enabled: false }],
    ['batteryConditioningStart', {}],
    ['batteryConditioningStop', {}],
    ['chargingStop', {}],
  ]) {
    await rejectsWith(client.executeCommand(VIN, name, params), 'UNSUPPORTED');
  }
  assert.equal(requests.length, 0);
});

test('describeCommands nennt die Befehle des Fahrzeugs und die Werte dazu', async (t) => {
  const { client } = await setup(t, { commandCapabilities: extendedCapabilities() });

  const { commands, options } = await client.describeCommands(VIN);

  assert.deepEqual(commands, require('../lib').COMMAND_NAMES);
  assert.equal(commands.length, 18);
  assert.deepEqual(options, {
    maxSoc: { min: 50, max: 100, step: 10 },
    chargePrograms: ['DEFAULT', 'HOME', 'WORK'],
    programMaxSoc: { min: 50, max: 100, step: 10 },
    autoUnlock: false,
    temperature: { min: 16, max: 28, zones: ['frontLeft', 'frontRight', 'rearCenter'] },
    seats: { frontLeft: 'TRUE_AND_FALSE', frontRight: 'ONLY_TRUE', rearLeft: 'TRUE_AND_FALSE', rearRight: 'TRUE_AND_FALSE' },
    seatsRule: ['ONLY_DRIVER_OR_ALL_SEATS'],
    flashLights: { maxSeconds: 10 },
    interiorProtection: { on: true, off: true },
    towProtection: { on: true, off: true },
  });
});

test('describeCommands: ein Fahrzeug mit wenigen Befehlen bekommt nur diese', async (t) => {
  const { client } = await setup(t);

  const { commands, options } = await client.describeCommands(VIN);

  assert.deepEqual(commands, ['maxSoc', 'chargeProgram', 'preconditioningStart', 'preconditioningStop']);
  assert.deepEqual(Object.keys(options), ['maxSoc', 'chargePrograms', 'programMaxSoc', 'autoUnlock']);
});

// ---------------------------------------------------------------------------
// Störungen bei der Abfrage der Fähigkeiten
// ---------------------------------------------------------------------------

/** Antwort eines Servers, die sich während des Tests auf eine Störung umstellen lässt. */
function switchable(body) {
  const answer = () => (answer.status === 200 ? { status: 200, body } : { status: answer.status, body: 'Bad Gateway' });
  answer.status = 200;
  return answer;
}
// Jeder Befehl fragt die Fähigkeiten neu ab.
const ALWAYS_REFRESH = { capabilityMaxAgeMs: 0 };

test('beantwortet Mercedes die Fähigkeiten mit einem Serverfehler, gilt der zuletzt bekannte Stand', async (t) => {
  const commandCapabilities = switchable(capabilities());
  const { client, requests, capabilityCalls } = await setup(t, { commandCapabilities, commands: ALWAYS_REFRESH });

  await client.executeCommand(VIN, 'preconditioningStart');
  const before = await client.describeCommands(VIN);
  assert.equal(before.stale, false);

  commandCapabilities.status = 502;
  const calls = capabilityCalls();
  const result = await client.executeCommand(VIN, 'preconditioningStop');

  assert.equal(result.state, 'FINISHED');
  assert.equal(requests.length, 2);
  // Die Abfrage wurde versucht, ihr Scheitern hat den Befehl nicht verhindert.
  assert.equal(capabilityCalls(), calls + 1);

  const during = await client.describeCommands(VIN);
  assert.equal(during.stale, true);
  assert.equal(during.updatedAt, before.updatedAt);
  assert.deepEqual(during.commands, before.commands);
  assert.deepEqual(during.options, before.options);

  // Sobald Mercedes wieder antwortet, gilt der neue Stand.
  commandCapabilities.status = 200;
  const after = await client.describeCommands(VIN);
  assert.equal(after.stale, false);
  assert.ok(after.updatedAt >= before.updatedAt);
});

test('eine Antwort ohne Befehlsliste zählt als Störung, nicht als Fahrzeug ohne Befehle', async (t) => {
  let answer = { status: 200, body: capabilities() };
  const { client, requests } = await setup(t, { commandCapabilities: () => answer, commands: ALWAYS_REFRESH });
  await client.executeCommand(VIN, 'preconditioningStart');

  // Etwa eine Wartungsseite statt der erwarteten Daten
  answer = { status: 200, body: '<html>Wartung</html>' };
  await client.executeCommand(VIN, 'preconditioningStop');
  assert.equal(requests.length, 2);
  assert.equal((await client.describeCommands(VIN)).stale, true);

  answer = { status: 200, body: {} };
  assert.deepEqual(await client.getAvailableCommands(VIN), ['maxSoc', 'chargeProgram', 'preconditioningStart', 'preconditioningStop']);
});

test('ohne bekannten Stand wird der Befehl bei einer Störung nicht gesendet', async (t) => {
  const commandCapabilities = switchable(capabilities());
  commandCapabilities.status = 502;
  const { client, requests } = await setup(t, { commandCapabilities });

  await rejectsWith(client.executeCommand(VIN, 'preconditioningStart'), 'NO_CAPABILITIES', /nicht gesendet.*HTTP 502/);
  assert.equal(requests.length, 0);
  // Die Abfrage für den Editor nennt den Fehler des Servers.
  await assert.rejects(client.describeCommands(VIN), (error) => error instanceof ApiError && error.status === 502);

  // Der nächste Versuch fragt neu ab und gelingt, sobald Mercedes wieder antwortet.
  commandCapabilities.status = 200;
  await client.executeCommand(VIN, 'preconditioningStart');
  assert.equal(requests.length, 1);
});

test('eine dauerhafte Ablehnung der Abfrage gilt nicht als Störung', async (t) => {
  const commandCapabilities = switchable(capabilities());
  const { client, requests } = await setup(t, { commandCapabilities, commands: ALWAYS_REFRESH });
  await client.executeCommand(VIN, 'preconditioningStart');

  // Etwa wenn das Fahrzeug dem Konto nicht mehr zugeordnet ist
  commandCapabilities.status = 403;
  await assert.rejects(client.executeCommand(VIN, 'preconditioningStop'), (error) => error instanceof ApiError && error.status === 403);
  assert.equal(requests.length, 1);
});

test('mit einer Ablage gelten die Fähigkeiten auch nach einem Neustart', async (t) => {
  const store = createMemoryStore();
  const first = await setup(t, { lastKnown: new LastKnown({ store }) });
  await first.client.executeCommand(VIN, 'preconditioningStart');
  assert.deepEqual(Object.keys(store.data.entries), [`capabilities:${VIN}`]);

  // Neuer Client mit derselben Ablage, während Mercedes die Abfrage nicht beantwortet:
  // Innerhalb der Geltungsdauer wird gar nicht erst abgefragt, ...
  const down = switchable(capabilities());
  down.status = 502;
  const second = await setup(t, { commandCapabilities: down, lastKnown: new LastKnown({ store }) });
  await second.client.executeCommand(VIN, 'preconditioningStop');
  assert.equal(second.requests.length, 1);
  assert.equal(second.capabilityCalls(), 0);

  // ... danach scheitert die Abfrage, und der gespeicherte Stand gilt weiter.
  const third = await setup(t, { commandCapabilities: down, lastKnown: new LastKnown({ store }), commands: ALWAYS_REFRESH });
  await third.client.executeCommand(VIN, 'preconditioningStart');
  assert.deepEqual(third.requests[0].zev_preconditioning_start, { type: 'now' });
  assert.equal(third.capabilityCalls(), 1);
  assert.equal((await third.client.describeCommands(VIN)).stale, true);
});

test('eine Störung bei den Zusatzangaben lässt Head-Unit und Startart unverändert', async (t) => {
  const vehicleCapabilities = switchable({ features: {}, vehicle: { headUnitType: 'NTG7' } });
  const { client, requests } = await setup(t, { vehicleCapabilities, commands: ALWAYS_REFRESH });
  await client.executeCommand(VIN, 'preconditioningStart');

  // Die Befehlsliste kommt weiter, nur die Zusatzangaben fallen aus.
  vehicleCapabilities.status = 503;
  await client.executeCommand(VIN, 'preconditioningStart');
  assert.deepEqual(requests[1].zev_preconditioning_start, { type: 'now' });
  assert.equal((await client.describeCommands(VIN)).stale, false);

  // Lehnt das Fahrzeug die Abfrage dagegen ab, fehlen die Zusatzangaben wie bisher.
  vehicleCapabilities.status = 401;
  await client.executeCommand(VIN, 'preconditioningStart');
  assert.equal(requests[2].zev_preconditioning_start.type, 'departure');
});

test('fehlen die Zusatzangaben beim ersten Abruf, werden sie vor der nächsten Vorklimatisierung nachgeholt', async (t) => {
  const vehicleCapabilities = switchable({ features: {}, vehicle: { headUnitType: 'NTG7' } });
  vehicleCapabilities.status = 503;
  const store = createMemoryStore();
  const { client, requests, sendState, capabilityCalls } = await setup(t, { vehicleCapabilities, lastKnown: new LastKnown({ store }) });
  await sendState();

  // Andere Befehle brauchen die Zusatzangaben nicht und fragen deshalb nicht erneut ab.
  await client.executeCommand(VIN, 'maxSoc', { value: 80 });
  await client.executeCommand(VIN, 'maxSoc', { value: 90 });
  assert.equal(capabilityCalls(), 1);

  // Solange die Störung anhält, gilt weiter die Ausweichlösung; der Befehl geht hinaus.
  await client.executeCommand(VIN, 'preconditioningStart');
  assert.equal(requests.at(-1).zev_preconditioning_start.type, 'departure');
  assert.equal(capabilityCalls(), 2);

  // Danach zählt die Antwort sofort und nicht erst nach zehn Minuten.
  vehicleCapabilities.status = 200;
  await client.executeCommand(VIN, 'preconditioningStart');
  await client.executeCommand(VIN, 'preconditioningStop');
  assert.deepEqual(requests.at(-2).zev_preconditioning_start, { type: 'now' });
  assert.deepEqual(requests.at(-1).zev_preconditioning_stop, { type: 'now' });
  assert.equal(capabilityCalls(), 3);
  assert.equal('extrasMissing' in store.data.entries[`capabilities:${VIN}`].value, false);
});

test('lehnt ein Fahrzeug die Zusatzangaben dauerhaft ab, wird nicht vor jedem Befehl neu abgefragt', async (t) => {
  const { client, requests, sendState, capabilityCalls } = await setup(t, { vehicleCapabilities: null });
  await sendState();

  await client.executeCommand(VIN, 'preconditioningStart');
  await client.executeCommand(VIN, 'preconditioningStart');

  assert.equal(requests.length, 2);
  assert.equal(capabilityCalls(), 1);
});
