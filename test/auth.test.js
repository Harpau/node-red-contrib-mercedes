'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Auth, createPkce } = require('../lib/auth');
const { AppProfile } = require('../lib/app-profile');
const { AuthError, TwoFactorError, LegalTermsError, TemporaryError, RateLimitedError } = require('../lib/errors');
const { createLoginServer, createMemoryStore, createToken, RESUME_PATH, TOKEN_RESPONSE } = require('./helpers');

function createAuth(fetchImpl, options = {}) {
  const profile = new AppProfile('Europe', { fetchImpl });
  return new Auth({ profile, fetchImpl, retryDelayMs: 1, ...options });
}

const find = (fetchImpl, method, pathname) =>
  fetchImpl.calls.filter((call) => call.method === method && call.url.pathname === pathname);

test('createPkce liefert eine zum Verifier passende Challenge', () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
});

test('login durchläuft alle Schritte und speichert das Token', async () => {
  const fetchImpl = createLoginServer();
  const tokenStore = createMemoryStore();
  const auth = createAuth(fetchImpl, { tokenStore });

  const token = await auth.login('user@example.com', 'geheim');

  assert.equal(token.access_token, 'access-new');
  assert.ok(token.expires_at > Date.now() / 1000 + 7000);
  assert.equal(tokenStore.data.token.refresh_token, 'refresh-new');
  assert.equal(tokenStore.data.region, 'Europe');
  assert.match(tokenStore.data.deviceGuid, /^[0-9a-f-]{36}$/);

  // PKCE: Die Challenge aus Schritt 1 gehört zum Verifier aus dem Token-Tausch.
  const [authorize] = find(fetchImpl, 'GET', '/as/authorization.oauth2');
  const [exchange] = find(fetchImpl, 'POST', '/as/token.oauth2');
  const form = new URLSearchParams(exchange.body);
  assert.equal(
    authorize.url.searchParams.get('code_challenge'),
    crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
  );
  assert.equal(authorize.url.searchParams.get('redirect_uri'), 'rismycar://login-callback');
  assert.equal(form.get('code'), 'CODE123');
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(exchange.headers['x-applicationname'], 'mycar-store-ece');

  // Geräte-Cookie von Anfang an, Sitzungs-Cookie ab der ersten Antwort.
  assert.equal(authorize.headers.cookie, `CIAM.DEVICE=${tokenStore.data.deviceGuid}`);
  const [passwordStep] = find(fetchImpl, 'POST', '/ciam/auth/login/pass');
  assert.match(passwordStep.headers.cookie, /PF=session-cookie/);
  const passwordBody = JSON.parse(passwordStep.body);
  assert.equal(passwordBody.username, 'user@example.com');
  assert.equal(passwordBody.password, 'geheim');
  assert.equal(passwordBody.rememberMe, false);
  assert.ok(passwordBody.rid.length >= 32);

  const [resume] = find(fetchImpl, 'POST', RESUME_PATH);
  assert.equal(resume.body, 'token=pre-login-token');
  assert.equal(resume.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('login verwendet die gespeicherte Geräte-ID weiter', async () => {
  const fetchImpl = createLoginServer();
  const tokenStore = createMemoryStore({ deviceGuid: 'known-device-guid', token: null });
  const auth = createAuth(fetchImpl, { tokenStore });

  await auth.login('user@example.com', 'geheim');

  assert.equal(find(fetchImpl, 'GET', '/as/authorization.oauth2')[0].headers.cookie, 'CIAM.DEVICE=known-device-guid');
  assert.equal(tokenStore.data.deviceGuid, 'known-device-guid');
});

test('login meldet Zwei-Faktor-Konten verständlich', async () => {
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/pass': () => ({ status: 200, body: { result: 'GOTO_LOGIN_OTP' } }),
  });
  await assert.rejects(createAuth(fetchImpl).login('user@example.com', 'geheim'), TwoFactorError);
  assert.equal(find(fetchImpl, 'POST', '/as/token.oauth2').length, 0);
});

test('login bestätigt Nutzungsbedingungen nur auf ausdrücklichen Wunsch', async () => {
  const overrides = {
    'POST /ciam/auth/login/pass': () => ({
      status: 200,
      body: { result: 'GOTO_LOGIN_LEGAL_TEXTS', homeCountry: 'DE', consentCountry: 'DE' },
    }),
    'POST /ciam/auth/toas/saveLoginConsent': () => ({
      status: 200,
      body: { result: 'RESUME2OIDCP', token: 'pre-login-token' },
    }),
  };

  const refusing = createLoginServer(overrides);
  await assert.rejects(createAuth(refusing).login('user@example.com', 'geheim'), LegalTermsError);
  assert.equal(find(refusing, 'POST', '/ciam/auth/toas/saveLoginConsent').length, 0);

  const accepting = createLoginServer(overrides);
  const token = await createAuth(accepting, { acceptLegalTerms: true }).login('user@example.com', 'geheim');
  assert.equal(token.access_token, 'access-new');
  assert.deepEqual(JSON.parse(find(accepting, 'POST', '/ciam/auth/toas/saveLoginConsent')[0].body), {
    texts: {},
    homeCountry: 'DE',
    consentCountry: 'DE',
  });
});

test('login lehnt das Passkey-Angebot ab und fährt fort', async () => {
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/pass': () => ({ status: 200, body: { passkeyDemoEnabled: true } }),
    'POST /ciam/auth/disablePasskeyDemo': () => ({
      status: 200,
      body: { result: 'RESUME2OIDCP', token: 'pre-login-token' },
    }),
  });

  await createAuth(fetchImpl).login('user@example.com', 'geheim');

  const body = JSON.parse(find(fetchImpl, 'POST', '/ciam/auth/disablePasskeyDemo')[0].body);
  assert.equal(body.disablePasskeyDemo, true);
  assert.equal(body.password, 'geheim');
});

test('login meldet ein falsches Passwort als AuthError ohne Passwort im Text', async () => {
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/pass': () => ({ status: 401, body: { error: 'invalid_credentials' } }),
  });
  await assert.rejects(createAuth(fetchImpl).login('user@example.com', 'geheim'), (error) => {
    assert.ok(error instanceof AuthError);
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /geheim/);
    return true;
  });
});

test('login wiederholt einen Schritt bei Gateway-Fehlern', async () => {
  let attempts = 0;
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/user': () => {
      attempts += 1;
      return attempts < 3 ? { status: 503 } : { status: 200, body: {} };
    },
  });
  await createAuth(fetchImpl).login('user@example.com', 'geheim');
  assert.equal(attempts, 3);
});

test('login meldet eine Drosselung als RateLimitedError', async () => {
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/user': () => ({ status: 429, headers: { 'retry-after': '120' } }),
  });
  await assert.rejects(createAuth(fetchImpl).login('user@example.com', 'geheim'), (error) => {
    assert.ok(error instanceof RateLimitedError);
    assert.equal(error.retryAfterSeconds, 120);
    return true;
  });
});

test('Drosselung, Serverfehler und Netzwerkfehler gelten in jedem Schritt nicht als falsches Passwort', async () => {
  // mbapi2020 c93d5e7: Dort meldete der Login jede Störung als falsche Zugangsdaten.
  const legal = {
    'POST /ciam/auth/login/pass': () => ({
      status: 200,
      body: { result: 'GOTO_LOGIN_LEGAL_TEXTS', homeCountry: 'DE', consentCountry: 'DE' },
    }),
  };
  const cases = [
    ['Passwort, HTTP 500', TemporaryError, { 'POST /ciam/auth/login/pass': () => ({ status: 500 }) }],
    ['Passwort, HTTP 429', RateLimitedError, { 'POST /ciam/auth/login/pass': () => ({ status: 429 }) }],
    ['Nutzungsbedingungen, HTTP 429', RateLimitedError, { ...legal, 'POST /ciam/auth/toas/saveLoginConsent': () => ({ status: 429 }) }],
    ['Nutzungsbedingungen, HTTP 500', TemporaryError, { ...legal, 'POST /ciam/auth/toas/saveLoginConsent': () => ({ status: 500 }) }],
    ['Abschluss, HTTP 429', RateLimitedError, { [`POST ${RESUME_PATH}`]: () => ({ status: 429 }) }],
    ['Token, HTTP 429', RateLimitedError, { 'POST /as/token.oauth2': () => ({ status: 429 }) }],
    ['Token, HTTP 500', TemporaryError, { 'POST /as/token.oauth2': () => ({ status: 500 }) }],
    [
      'Netzwerkfehler',
      TemporaryError,
      {
        'POST /ciam/auth/login/pass': () => {
          throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        },
      },
    ],
  ];
  for (const [name, expected, overrides] of cases) {
    const fetchImpl = createLoginServer(overrides);
    const auth = createAuth(fetchImpl, {
      acceptLegalTerms: true,
      credentials: async () => ({ email: 'user@example.com', password: 'geheim' }),
    });
    await assert.rejects(auth.relogin(), (error) => {
      assert.ok(error instanceof expected, `${name}: ${error}`);
      assert.ok(!(error instanceof AuthError), name);
      return true;
    });
    // Die automatische Anmeldung bleibt möglich, weil die Zugangsdaten nicht abgelehnt wurden.
    assert.equal(auth._loginRejected, null, name);
  }
});

test('getAccessToken liefert ein gültiges Token ohne Netzwerkzugriff', async () => {
  const fetchImpl = createLoginServer();
  const auth = createAuth(fetchImpl, { tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken() }) });

  assert.equal(await auth.getAccessToken(), 'access-1');
  assert.equal(fetchImpl.calls.length, 0);
});

test('getAccessToken erneuert ein abgelaufenes Token genau einmal', async () => {
  const fetchImpl = createLoginServer({
    'POST /as/token.oauth2': () => ({ status: 200, body: { access_token: 'access-2', expires_in: 7200 } }),
  });
  const tokenStore = createMemoryStore({ deviceGuid: 'device-1', token: createToken({ expires_at: 0 }) });
  const auth = createAuth(fetchImpl, { tokenStore });

  const tokens = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()]);

  assert.deepEqual(tokens, ['access-2', 'access-2', 'access-2']);
  const refreshCalls = find(fetchImpl, 'POST', '/as/token.oauth2');
  assert.equal(refreshCalls.length, 1);
  const form = new URLSearchParams(refreshCalls[0].body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'refresh-1');
  assert.equal(refreshCalls[0].headers['x-device-id'], 'device-1');
  // Liefert der Server kein neues Refresh-Token, bleibt das alte erhalten.
  assert.equal(tokenStore.data.token.refresh_token, 'refresh-1');
  assert.equal(tokenStore.data.token.access_token, 'access-2');
  // Vor der Erneuerung wird wie in der App die Konfiguration abgefragt.
  assert.ok(find(fetchImpl, 'GET', '/v1/config').length >= 1);
});

test('ein abgelehntes Refresh-Token führt ohne Zugangsdaten zu AuthError und wird nicht erneut gesendet', async () => {
  const fetchImpl = createLoginServer({
    'POST /as/token.oauth2': () => ({ status: 400, body: { error: 'invalid_grant' } }),
  });
  const auth = createAuth(fetchImpl, {
    tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) }),
  });

  await assert.rejects(auth.getAccessToken(), (error) => {
    assert.ok(error instanceof AuthError);
    assert.match(error.message, /invalid_grant/);
    return true;
  });
  await assert.rejects(auth.getAccessToken(), AuthError);
  assert.equal(find(fetchImpl, 'POST', '/as/token.oauth2').length, 1);
});

test('ein abgelehntes Refresh-Token löst mit Zugangsdaten eine Neuanmeldung aus', async () => {
  const fetchImpl = createLoginServer({
    'POST /as/token.oauth2': (call) =>
      new URLSearchParams(call.body).get('grant_type') === 'refresh_token'
        ? { status: 400, body: { error: 'invalid_grant' } }
        : { status: 200, body: TOKEN_RESPONSE },
  });
  let asked = 0;
  const auth = createAuth(fetchImpl, {
    tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) }),
    credentials: async () => {
      asked += 1;
      return { email: 'user@example.com', password: 'geheim' };
    },
  });

  assert.equal(await auth.getAccessToken(), 'access-new');
  assert.equal(asked, 1);
});

test('abgelehnte Zugangsdaten werden nicht erneut gesendet', async () => {
  let passwordOk = false;
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/pass': () =>
      passwordOk
        ? { status: 200, body: { result: 'RESUME2OIDCP', token: 'pre-login-token' } }
        : { status: 401, body: { error: 'invalid_credentials' } },
  });
  let asked = 0;
  const auth = createAuth(fetchImpl, {
    credentials: async () => {
      asked += 1;
      return { email: 'user@example.com', password: 'falsch' };
    },
  });

  await assert.rejects(auth.getAccessToken(), /HTTP 401/);
  // Weder der nächste Zugriff noch eine Neuanmeldung nach einer Sperre versuchen es erneut.
  await assert.rejects(auth.getAccessToken(), /HTTP 401/);
  await assert.rejects(auth.relogin(), /HTTP 401/);
  assert.equal(asked, 1);
  assert.equal(find(fetchImpl, 'POST', '/ciam/auth/login/pass').length, 1);

  // Eine ausdrückliche Anmeldung hebt die Sperre wieder auf.
  passwordOk = true;
  await auth.login('user@example.com', 'richtig');
  assert.equal(await auth.getAccessToken(), 'access-new');
});

test('eine Störung beim Start der Anmeldung gilt nicht als abgelehnte Zugangsdaten', async () => {
  const disturbances = {
    Wartungsseite: { status: 200, body: '<html>Wartung</html>' },
    'HTTP 403': { status: 403, body: 'Forbidden' },
  };
  for (const [name, answer] of Object.entries(disturbances)) {
    let disturbed = true;
    const fetchImpl = createLoginServer({
      'GET /as/authorization.oauth2': () =>
        disturbed ? answer : { status: 302, headers: { location: `/ciam/auth/login?resume=${encodeURIComponent(RESUME_PATH)}` } },
    });
    const auth = createAuth(fetchImpl, { credentials: async () => ({ email: 'user@example.com', password: 'geheim' }) });

    await assert.rejects(auth.relogin(), TemporaryError, name);
    // Bis hierher wurde weder E-Mail noch Passwort gesendet.
    assert.equal(find(fetchImpl, 'POST', '/ciam/auth/login/user').length, 0, name);
    assert.equal(find(fetchImpl, 'POST', '/ciam/auth/login/pass').length, 0, name);

    // Nach der Störung gelingt die automatische Anmeldung ohne Neustart.
    disturbed = false;
    assert.equal((await auth.relogin()).access_token, 'access-new', name);
  }
});

test('ein Serverfehler nach angenommenem Passwort sperrt die automatische Anmeldung nicht', async () => {
  let disturbed = true;
  const fetchImpl = createLoginServer({
    [`POST ${RESUME_PATH}`]: () =>
      disturbed ? { status: 503 } : { status: 302, headers: { location: 'rismycar://login-callback?code=CODE123' } },
  });
  const auth = createAuth(fetchImpl, { credentials: async () => ({ email: 'user@example.com', password: 'geheim' }) });

  await assert.rejects(auth.relogin(), TemporaryError);
  disturbed = false;
  assert.equal((await auth.relogin()).access_token, 'access-new');
});

test('eine unklare Antwort auf das Passwort sperrt die automatische Anmeldung', async () => {
  // Ob das Passwort geprüft wurde, ist hier offen; es wird deshalb nicht noch einmal gesendet.
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/pass': () => ({ status: 200, body: '<html>Wartung</html>' }),
  });
  const auth = createAuth(fetchImpl, { credentials: async () => ({ email: 'user@example.com', password: 'geheim' }) });

  await assert.rejects(auth.relogin(), AuthError);
  await assert.rejects(auth.relogin(), AuthError);
  assert.equal(find(fetchImpl, 'POST', '/ciam/auth/login/pass').length, 1);
});

test('nach einem vorübergehenden Fehler wartet die automatische Neuanmeldung fünf Minuten', async () => {
  const fetchImpl = createLoginServer({ 'POST /ciam/auth/login/user': () => ({ status: 503 }) });
  let asked = 0;
  const auth = createAuth(fetchImpl, {
    credentials: async () => {
      asked += 1;
      return { email: 'user@example.com', password: 'geheim' };
    },
  });

  await assert.rejects(auth.getAccessToken(), TemporaryError);
  // Die Störung bleibt als solche erkennbar; eine fehlende Anmeldung wäre eine falsche Auskunft.
  await assert.rejects(auth.getAccessToken(), (error) => {
    assert.ok(error instanceof TemporaryError);
    assert.match(error.message, /HTTP 503/);
    assert.ok(error.retryAfterSeconds > 290 && error.retryAfterSeconds <= 300);
    return true;
  });
  assert.equal(asked, 1);
});

test('drosselt Mercedes die Erneuerung, folgt vor Ablauf der genannten Zeit keine weitere Anfrage', async () => {
  for (const step of ['GET /v1/config', 'POST /as/token.oauth2']) {
    const fetchImpl = createLoginServer({ [step]: () => ({ status: 429, headers: { 'retry-after': '3600' } }) });
    const auth = createAuth(fetchImpl, {
      tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) }),
    });

    await assert.rejects(auth.getAccessToken(), RateLimitedError, step);
    const calls = fetchImpl.calls.length;
    const throttled = (error) => error instanceof RateLimitedError && error.retryAfterSeconds > 3500;
    await assert.rejects(auth.getAccessToken(), throttled, step);
    assert.equal(fetchImpl.calls.length, calls, step);
  }
});

test('gleichzeitige Neuanmeldungen senden das Passwort nur einmal', async () => {
  const fetchImpl = createLoginServer();
  const auth = createAuth(fetchImpl, { credentials: async () => ({ email: 'user@example.com', password: 'geheim' }) });

  // Etwa nach einer Sperre des WebSockets, während eine Abfrage ein Token braucht
  const [, token] = await Promise.all([auth.relogin(), auth.getAccessToken()]);
  assert.equal(token, 'access-new');
  assert.equal(find(fetchImpl, 'POST', '/ciam/auth/login/pass').length, 1);
});

test('drosselt Mercedes die Anmeldung, hält auch eine Neuanmeldung nach einer Sperre die genannte Zeit ein', async () => {
  const fetchImpl = createLoginServer({
    'POST /ciam/auth/login/user': () => ({ status: 429, headers: { 'retry-after': '3600' } }),
  });
  const auth = createAuth(fetchImpl, { credentials: async () => ({ email: 'user@example.com', password: 'geheim' }) });

  await assert.rejects(auth.relogin(), RateLimitedError);
  const calls = fetchImpl.calls.length;
  const throttled = (error) => error instanceof RateLimitedError && error.retryAfterSeconds > 3500;
  await assert.rejects(auth.relogin(), throttled);
  await assert.rejects(auth.getAccessToken(), throttled);
  assert.equal(fetchImpl.calls.length, calls);
});

test('eine verspätete Antwort auf die Erneuerung berührt ein inzwischen neu angemeldetes Token nicht', async () => {
  let answer;
  const fetchImpl = createLoginServer({
    'POST /as/token.oauth2': (call) =>
      new URLSearchParams(call.body).get('grant_type') === 'refresh_token'
        ? new Promise((resolve) => (answer = resolve))
        : { status: 200, body: TOKEN_RESPONSE },
  });
  const auth = createAuth(fetchImpl, {
    tokenStore: createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) }),
  });

  const renewal = auth.getAccessToken();
  while (!answer) await new Promise((resolve) => setImmediate(resolve));
  await auth.login('user@example.com', 'geheim');
  answer({ status: 400, body: { error: 'invalid_grant' } });

  assert.equal(await renewal, 'access-new');
  assert.equal(auth._refreshRejected, null);
});

test('scheitert das Speichern oder Laden vorübergehend, holt der nächste Zugriff es nach', async () => {
  const fetchImpl = createLoginServer();
  const tokenStore = createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) });
  const { load, save } = tokenStore;
  const failOnce = (name, original) => {
    tokenStore[name] = async () => {
      tokenStore[name] = original;
      throw new Error(`${name} gescheitert`);
    };
  };
  failOnce('load', load);
  failOnce('save', save);
  const auth = createAuth(fetchImpl, { tokenStore });

  await assert.rejects(auth.getAccessToken(), /load gescheitert/);
  await assert.rejects(auth.getAccessToken(), /save gescheitert/);
  assert.equal(await auth.getAccessToken(), 'access-new');
  assert.equal(tokenStore.data.token.refresh_token, 'refresh-new');
});

test('ein Serverfehler bei der Erneuerung lässt das Token unangetastet', async () => {
  const fetchImpl = createLoginServer({ 'POST /as/token.oauth2': () => ({ status: 503 }) });
  const tokenStore = createMemoryStore({ deviceGuid: 'd', token: createToken({ expires_at: 0 }) });
  const auth = createAuth(fetchImpl, { tokenStore });

  await assert.rejects(auth.getAccessToken(), TemporaryError);
  assert.equal(tokenStore.saves, 0);

  // Der nächste Versuch geht wieder an den Server.
  await assert.rejects(auth.getAccessToken(), TemporaryError);
  assert.equal(find(fetchImpl, 'POST', '/as/token.oauth2').length, 2);
});

test('ohne Token und ohne Zugangsdaten verlangt getAccessToken eine Anmeldung', async () => {
  const auth = createAuth(createLoginServer());
  await assert.rejects(auth.getAccessToken(), /zuerst anmelden/);
});
