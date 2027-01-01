'use strict';

/**
 * Stand-in for the Mercedes-Benz backend and one car, started by `control.js up`.
 * It is the only thing this skill fakes: login pages, REST, WebSocket and the car's answers,
 * spoken over real HTTP and real WebSocket with the repo's own protobuf schema.
 *
 * Usage: node cloud.js <run directory>   (prints its port to <run directory>/cloud.port)
 *
 * /__verify/* is the control side for `control.js cloud …`. Everything else is what the
 * package under test sees. Each request and message goes to <run directory>/cloud.jsonl.
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../../..');
const { WebSocketServer } = require(path.join(repo, 'node_modules/ws'));
const { PushMessage, ClientMessage, root, toPlainObject } = require(path.join(repo, 'lib/proto'));

const runDir = process.argv[2];
const VIN = 'TESTVIN0000000001';
const SECOND_VIN = 'TESTVIN0000000002';
const ACCOUNT = { email: 'driver@example.com', password: 'verify-password' };
const RESUME = '/as/VERIFY/resume/as/authorization.ping';
const HEARTBEAT_MS = 10_000;

/** Behaviour that `control.js cloud set key=value` changes. The first value is the default. */
const CHOICES = {
  login: ['ok', 'otp', 'terms', 'down'],
  ws: ['ok', '429', '503'],
  rest: ['ok', '503'],
  vehicles: ['1', '0', '2'],
  command: ['finish', 'fail', 'silent'],
  // The real backend falls silent while the car sleeps and the client then pauses for
  // `reconnectDelay`. The heartbeat keeps the connection open so that a push always arrives.
  heartbeat: ['on', 'off'],
};
const config = Object.fromEntries(Object.entries(CHOICES).map(([key, values]) => [key, values[0]]));

const log = (entry) => fs.appendFileSync(path.join(runDir, 'cloud.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
const metadata = () => ({ timestamp: { seconds: Math.floor(Date.now() / 1000) } });

// The car: parked, unlocked, not plugged in, charge limit 80 %. Names as in proto.VehicleStatusUpdate.
const car = {
  soc: { value: 62, unit: 'PERCENT' },
  rangeelectric: { value: 318, unit: 'KILOMETERS' },
  odo: { value: 12345, unit: 'KILOMETERS' },
  chargingactive: { value: false },
  chargingstatus: { value: 'CHARGINGSTATUS_CHARGE_CABLE_UNPLUGGED' },
  selected_charge_program: { value: 0 },
  charge_programs: {
    value: [
      { charge_program: 0, max_soc: 80 },
      { charge_program: 1, max_soc: 80 },
      { charge_program: 2, max_soc: 80 },
      { charge_program: 3, max_soc: 80 },
    ],
  },
  ignitionstate: { value: 'IGNITIONSTATE_LOCK' },
  doorlockstatusvehicle: { value: 'DOORLOCKSTATUSVEHICLE_UNLOCKED' },
  door_status_overall: { value: 'DOOR_STATUS_OVERALL_ALL_DOORS_CLOSED' },
  decklidstatus: { value: 'DOORSTATUS_CLOSED' },
  window_status_overall: { value: 'WINDOW_STATUS_OVERALL_CLOSED' },
  precond_now: { value: 'PRECOND_NOW_INACTIVE' },
  temperature_points: {
    value: [
      { zone: 'FRONT_LEFT', temperature: { value: 22, unit: 'CELSIUS' } },
      { zone: 'FRONT_RIGHT', temperature: { value: 22, unit: 'CELSIUS' } },
    ],
  },
  position_lat: { value: 48.5 },
  position_long: { value: 9.5 },
};

const MAX_SOC = { parameterName: 'MAX_SOC', minValue: 50, maxValue: 100, steps: 10 };
const command = (commandName, parameters = [], isAvailable = true) => ({ commandName, isAvailable, parameters });
const COMMAND_CAPABILITIES = {
  commands: [
    command('CHARGE_PROGRAM_CONFIGURE', [
      { parameterName: 'CHARGE_PROGRAM', allowedEnums: ['DEFAULT_CHARGEPROGRAM', 'HOME_CHARGEPROGRAM', 'WORK_CHARGEPROGRAM'] },
      MAX_SOC,
    ]),
    command('ZEV_PRECONDITIONING_START'),
    command('ZEV_PRECONDITIONING_STOP'),
    command('DOORS_LOCK'),
    command('TEMPERATURE_CONFIGURE', [
      { parameterName: 'TEMPERATURE_POINTS_ZONE', allowedEnums: ['FRONT_LEFT', 'FRONT_RIGHT'] },
      { parameterName: 'TEMPERATURE_POINTS_TEMPERATURE', minValue: 16, maxValue: 28, steps: 1 },
    ]),
    command('SIGPOS_START', [{ parameterName: 'SIGPOS_DURATION', minValue: 0, maxValue: 10, steps: 1 }]),
    // Known to the car but not accepted
    command('WINDOWS_CLOSE', [], false),
  ],
};

const vehicle = (vin, licensePlate) => ({
  vin,
  licensePlate,
  isOwner: true,
  salesRelatedInformation: { baumuster: { baumusterDescription: 'EQ Testmodell' } },
});
const vehicles = () => [vehicle(VIN, 'S-EQ 123'), vehicle(SECOND_VIN, 'S-EQ 456')].slice(0, Number(config.vehicles));

const tokens = new Set();
let counter = 0;
function issueToken() {
  counter += 1;
  const token = { access_token: `access-${counter}`, refresh_token: `refresh-${counter}`, token_type: 'Bearer', expires_in: 7200 };
  tokens.add(token.access_token);
  return { status: 200, body: token };
}

function login(body) {
  const { username, password } = JSON.parse(body || '{}');
  if (username !== ACCOUNT.email || password !== ACCOUNT.password) return { status: 401, body: { error: 'invalid_credentials' } };
  if (config.login === 'otp') return { status: 200, body: { result: 'GOTO_LOGIN_OTP' } };
  if (config.login === 'terms') return { status: 200, body: { result: 'GOTO_LOGIN_LEGAL_TEXTS' } };
  return { status: 200, body: { result: 'RESUME2OIDCP', token: 'pre-login-token' } };
}

/** What the package under test sees. Routes as in test/helpers.js and lib/rest.js. */
function answer(method, pathname, headers, body) {
  if (pathname.startsWith('/as/') || pathname.startsWith('/ciam/')) {
    if (config.login === 'down') return { status: 500, body: {} };
    switch (`${method} ${pathname}`) {
      case 'GET /as/authorization.oauth2':
        return { status: 302, headers: { location: `/ciam/auth/login?resume=${encodeURIComponent(RESUME)}` } };
      case 'GET /ciam/auth/login':
        return { status: 200, body: '<html></html>' };
      case 'POST /ciam/auth/ua':
      case 'POST /ciam/auth/login/user':
        return { status: 200, body: {} };
      case 'POST /ciam/auth/login/pass':
        return login(body);
      case `POST ${RESUME}`:
        return { status: 302, headers: { location: 'rismycar://login-callback?code=VERIFY' } };
      case 'POST /as/token.oauth2':
        return issueToken();
      default:
        return { status: 404, body: {} };
    }
  }
  if (pathname === '/v1/config') return { status: 200, body: { forceUpdate: { status: 'OK' } } };
  if (config.rest !== 'ok') return { status: Number(config.rest), body: {} };
  if (!tokens.has((headers.authorization ?? '').replace(/^Bearer /, ''))) return { status: 401, body: {} };
  if (pathname === '/v2/vehicles') return { status: 200, body: { assignedVehicles: vehicles() } };
  if (/^\/v1\/vehicle\/[^/]+\/capabilities\/commands$/.test(pathname)) return { status: 200, body: COMMAND_CAPABILITIES };
  if (/^\/v1\/vehicle\/[^/]+\/capabilities$/.test(pathname)) {
    return { status: 200, body: { features: { precondNow: true }, vehicle: { headUnitType: 'NTG7' } } };
  }
  return { status: 404, body: {} };
}

let sequence = 0;
const encode = (message) => Buffer.from(PushMessage.encode(PushMessage.fromObject(message)).finish());
const wss = new WebSocketServer({ noServer: true });
function broadcast(message, clients = wss.clients) {
  const data = encode(message);
  let sent = 0;
  for (const client of clients) {
    client.send(data);
    sent += 1;
  }
  return sent;
}

function statusUpdate(vin, attributes, full) {
  sequence += 1;
  const stamped = Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, { metadata: metadata(), ...value }]));
  return { vehicle_status_updates: { sequence_number: sequence, vehicle_status_updates: { [vin]: { fin_or_vin: vin, full_update: full, ...stamped } } } };
}

/** Changes the car and reports the changed values, as a car does after a command or a trip. */
function push(attributes) {
  const fields = root.lookupType('proto.VehicleStatusUpdate').fields;
  const unknown = Object.keys(attributes).filter((key) => !fields[key]?.resolvedType);
  if (unknown.length > 0) throw new Error(`unknown attribute: ${unknown.join(', ')}`);
  // fromObject() silently drops an unknown enum name; the decoded value would be the default.
  for (const [key, attribute] of Object.entries(attributes)) {
    const values = fields[key].resolvedType.fields.value?.resolvedType?.values;
    if (values && typeof attribute.value === 'string' && !(attribute.value in values)) {
      throw new Error(`${key}: "${attribute.value}" is not one of ${Object.keys(values).join(', ')}`);
    }
  }
  for (const [key, value] of Object.entries(attributes)) car[key] = { ...car[key], ...value };
  const changed = Object.fromEntries(Object.keys(attributes).map((key) => [key, car[key]]));
  const sent = broadcast(statusUpdate(VIN, changed, false));
  log({ event: 'push', attributes, sent });
  return sent;
}

/** How a confirmed command shows up in the car's own state. Other commands are only confirmed. */
function applyCommand(request) {
  if (request.doors_lock) push({ doorlockstatusvehicle: { value: 'DOORLOCKSTATUSVEHICLE_EXTERNAL_LOCKED' } });
  if (request.zev_preconditioning_start) push({ precond_now: { value: 'PRECOND_NOW_ACTIVE' } });
  if (request.zev_preconditioning_stop) push({ precond_now: { value: 'PRECOND_NOW_INACTIVE' } });
  if (request.charge_program_configure) {
    const { charge_program: name, max_soc: limit } = request.charge_program_configure;
    const program = { HOME_CHARGE_PROGRAM: 2, WORK_CHARGE_PROGRAM: 3 }[name] ?? 0;
    push({
      selected_charge_program: { value: program },
      charge_programs: {
        value: car.charge_programs.value.map((entry) =>
          entry.charge_program === program && limit ? { ...entry, max_soc: limit.value ?? 0 } : entry,
        ),
      },
    });
  }
  if (request.temperature_configure) {
    push({
      temperature_points: {
        // The command knows each zone under two names (frontLeft and FRONT_LEFT).
        value: request.temperature_configure.temperature_points.map(({ zone, temperature_in_celsius: value }) => ({
          zone: zone.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase(),
          temperature: { value, unit: 'CELSIUS' },
        })),
      },
    });
  }
}

function onCommand(ws, request) {
  log({ event: 'command', request, mode: config.command });
  if (config.command === 'silent') return;
  const report = (state, errors) => {
    sequence += 1;
    const status = { process_id: sequence, request_id: request.request_id, state, ...(errors ? { errors } : {}) };
    broadcast(
      {
        apptwin_command_status_updates_by_vin: {
          sequence_number: sequence,
          updates_by_vin: { [request.vin]: { vin: request.vin, updates_by_pid: { [sequence]: status } } },
        },
      },
      [ws],
    );
  };
  report('ENQUEUED');
  setTimeout(() => {
    if (ws.readyState !== ws.OPEN) return;
    if (config.command === 'fail') {
      report('FAILED', [{ code: '4100', message: 'verify: rejected by the car' }]);
      return;
    }
    applyCommand(request);
    report('FINISHED');
  }, 500);
}

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

function control(pathname, body) {
  const input = body ? JSON.parse(body) : {};
  if (pathname === '/__verify/state') return { config, connections: wss.clients.size, vin: VIN, car };
  if (pathname === '/__verify/push') return { sent: push(input) };
  if (pathname === '/__verify/drop') {
    const dropped = wss.clients.size;
    for (const client of wss.clients) client.terminate();
    log({ event: 'drop', dropped });
    return { dropped };
  }
  if (pathname === '/__verify/set') {
    for (const [key, value] of Object.entries(input)) {
      if (!CHOICES[key]?.includes(value)) {
        throw new Error(CHOICES[key] ? `${key} takes ${CHOICES[key].join(', ')}` : `unknown key ${key}; possible: ${Object.keys(CHOICES).join(', ')}`);
      }
    }
    Object.assign(config, input);
    log({ event: 'set', ...input });
    return config;
  }
  throw new Error(`unknown control path ${pathname}`);
}

const server = http.createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://cloud');
  const body = await readBody(request);
  let result;
  if (pathname.startsWith('/__verify/')) {
    try {
      result = { status: 200, body: control(pathname, body) };
    } catch (error) {
      result = { status: 400, body: { error: error.message } };
    }
  } else {
    result = answer(request.method, pathname, request.headers, body);
    log({ event: 'http', method: request.method, path: pathname, status: result.status });
  }
  const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? null);
  response.writeHead(result.status, { 'content-type': 'application/json', ...result.headers }).end(text);
});

server.on('upgrade', (request, socket, head) => {
  const authorized = tokens.has(request.headers.authorization);
  const status = config.ws !== 'ok' ? Number(config.ws) : authorized ? 101 : 401;
  log({ event: 'handshake', status });
  if (status !== 101) {
    socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.on('message', (data) => {
      const message = toPlainObject(ClientMessage.decode(data));
      if (message.commandRequest) onCommand(ws, message.commandRequest);
      else log({ event: 'client-message', type: message.msg ?? Object.keys(message)[0] });
    });
    ws.on('close', (code) => log({ event: 'closed', code }));
    broadcast({ assigned_vehicles: { vins: vehicles().map((entry) => entry.vin) } }, [ws]);
    if (vehicles().length > 0) broadcast(statusUpdate(VIN, car, true), [ws]);
    log({ event: 'full-update' });
  });
});

setInterval(() => {
  if (config.heartbeat === 'on' && wss.clients.size > 0) broadcast({ assigned_vehicles: { vins: vehicles().map((entry) => entry.vin) } });
}, HEARTBEAT_MS);

server.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(runDir, 'cloud.port'), String(server.address().port)));
