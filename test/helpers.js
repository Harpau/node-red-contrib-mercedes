'use strict';

const http = require('node:http');
const { WebSocketServer } = require('ws');

/**
 * Ersatz für `fetch`: `handler(url, init)` liefert `{status, headers, body}`.
 * `headers` darf ein Objekt oder eine Liste von [Name, Wert]-Paaren sein.
 * Alle Aufrufe werden in `calls` mitgeschrieben.
 */
function createFetchMock(handler) {
  const calls = [];
  const fetchMock = async (url, init = {}) => {
    const call = {
      url: new URL(url),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body,
    };
    calls.push(call);
    const result = (await handler(call)) ?? { status: 404 };
    const headers = new Headers();
    const entries = Array.isArray(result.headers) ? result.headers : Object.entries(result.headers ?? {});
    for (const [name, value] of entries) headers.append(name, value);
    const body = result.body === undefined ? null : typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return new Response(body, { status: result.status ?? 200, headers });
  };
  fetchMock.calls = calls;
  return fetchMock;
}

const RESUME_PATH = '/as/AbC12/resume/as/authorization.ping';
const TOKEN_RESPONSE = { access_token: 'access-new', refresh_token: 'refresh-new', token_type: 'Bearer', expires_in: 7200 };

/**
 * Bildet den Login-Server nach. `overrides` ersetzt einzelne Schritte,
 * Schlüssel ist "<METHODE> <Pfad>".
 */
function createLoginServer(overrides = {}) {
  const routes = {
    'GET /as/authorization.oauth2': () => ({
      status: 302,
      headers: [
        ['location', `/ciam/auth/login?app-id=one&resume=${encodeURIComponent(RESUME_PATH)}`],
        ['set-cookie', 'PF=session-cookie; Path=/; Secure; HttpOnly'],
      ],
    }),
    'GET /ciam/auth/login': () => ({ status: 200, body: '<html></html>' }),
    'POST /ciam/auth/ua': () => ({ status: 200, body: {} }),
    'POST /ciam/auth/login/user': () => ({ status: 200, body: {} }),
    'POST /ciam/auth/login/pass': () => ({ status: 200, body: { result: 'RESUME2OIDCP', token: 'pre-login-token' } }),
    [`POST ${RESUME_PATH}`]: () => ({ status: 302, headers: { location: 'rismycar://login-callback?code=CODE123' } }),
    'POST /as/token.oauth2': () => ({ status: 200, body: TOKEN_RESPONSE }),
    'GET /v1/config': () => ({ status: 200, body: { forceUpdate: { status: 'OK' } } }),
    ...overrides,
  };
  return createFetchMock((call) => routes[`${call.method} ${call.url.pathname}`]?.(call));
}

/** Token-Ablage im Speicher. */
function createMemoryStore(initial = null) {
  const store = {
    data: initial,
    saves: 0,
    async load() {
      return store.data;
    },
    async save(data) {
      store.data = structuredClone(data);
      store.saves += 1;
    },
  };
  return store;
}

/** Gültiges Token für Tests. */
function createToken(overrides = {}) {
  return {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    token_type: 'Bearer',
    expires_in: 7200,
    expires_at: Math.floor(Date.now() / 1000) + 7200,
    ...overrides,
  };
}

/**
 * Lokaler WebSocket-Server. `onUpgrade(request)` entscheidet je Handshake:
 * eine Zahl lehnt mit diesem HTTP-Status ab, alles andere nimmt die Verbindung an.
 * `options` geht an den WebSocketServer.
 */
async function createSocketServer(onUpgrade = () => true, options = {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true, ...options });
  const state = { handshakes: [], connections: [], received: [] };

  server.on('upgrade', (request, socket, head) => {
    state.handshakes.push(request.headers);
    const decision = onUpgrade(request, state.handshakes.length);
    if (typeof decision === 'number') {
      socket.write(`HTTP/1.1 ${decision} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      state.connections.push(ws);
      ws.on('message', (data) => state.received.push(Buffer.from(data).toString('hex')));
      wss.emit('connection', ws, request);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    ...state,
    wss,
    url: `ws://127.0.0.1:${server.address().port}`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Wartet, bis `condition()` wahr ist, oder bricht nach `timeoutMs` ab. */
async function waitFor(condition, { timeoutMs = 2000, intervalMs = 5, label = 'Bedingung' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Zeitüberschreitung: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

module.exports = {
  createFetchMock,
  createLoginServer,
  createMemoryStore,
  createToken,
  createSocketServer,
  waitFor,
  RESUME_PATH,
  TOKEN_RESPONSE,
};
