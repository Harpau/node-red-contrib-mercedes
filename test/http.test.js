'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { CookieJar, request } = require('../lib/http');
const { TemporaryError } = require('../lib/errors');
const { createFetchMock } = require('./helpers');

function headersWithCookies(...lines) {
  const headers = new Headers();
  for (const line of lines) headers.append('set-cookie', line);
  return headers;
}

test('CookieJar sendet Cookies nur an die passende Domain', () => {
  const jar = new CookieJar();
  jar.storeFromResponse('https://id.example.com/a', headersWithCookies('SID=abc; Path=/; Secure', 'X=1; Domain=.example.com'));

  assert.equal(jar.headerFor('https://id.example.com/b'), 'SID=abc; X=1');
  assert.equal(jar.headerFor('https://api.example.com/'), 'X=1');
  assert.equal(jar.headerFor('https://other.test/'), null);
});

test('CookieJar löscht abgelaufene Cookies und lehnt fremde Domains ab', () => {
  const jar = new CookieJar();
  jar.storeFromResponse('https://id.example.com/', headersWithCookies('SID=abc', 'EVIL=1; Domain=other.test'));
  assert.equal(jar.headerFor('https://id.example.com/'), 'SID=abc');
  assert.equal(jar.headerFor('https://other.test/'), null);

  jar.storeFromResponse('https://id.example.com/', headersWithCookies('SID=; Max-Age=0'));
  assert.equal(jar.headerFor('https://id.example.com/'), null);
});

test('CookieJar sendet globale Cookies an jeden Host', () => {
  const jar = new CookieJar();
  jar.setGlobal('CIAM.DEVICE', 'guid');
  assert.equal(jar.headerFor('https://anything.test/'), 'CIAM.DEVICE=guid');
});

test('request folgt Weiterleitungen und übernimmt Cookies der Zwischenschritte', async () => {
  const fetchImpl = createFetchMock(({ url }) => {
    if (url.pathname === '/start') {
      return { status: 302, headers: [['location', '/next?resume=%2Fas%2Fabc'], ['set-cookie', 'PF=1; Path=/']] };
    }
    return { status: 200, body: 'ok' };
  });
  const jar = new CookieJar();

  const response = await request('https://id.example.com/start', { jar, followRedirects: true, fetchImpl });

  assert.equal(response.status, 200);
  assert.equal(response.url, 'https://id.example.com/next?resume=%2Fas%2Fabc');
  assert.equal(response.body.toString(), 'ok');
  assert.equal(fetchImpl.calls[1].headers.cookie, 'PF=1');
});

test('request folgt keiner Weiterleitung auf ein App-Schema', async () => {
  const fetchImpl = createFetchMock(() => ({
    status: 302,
    headers: { location: 'rismycar://login-callback?code=CODE' },
  }));

  const response = await request('https://id.example.com/resume', { followRedirects: true, fetchImpl });

  assert.equal(response.status, 302);
  assert.equal(response.location, 'rismycar://login-callback?code=CODE');
  assert.equal(fetchImpl.calls.length, 1);
});

test('request wandelt POST bei 302 in GET um', async () => {
  const fetchImpl = createFetchMock(({ url }) =>
    url.pathname === '/post' ? { status: 302, headers: { location: '/done' } } : { status: 200 },
  );

  await request('https://id.example.com/post', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    followRedirects: true,
    fetchImpl,
  });

  assert.equal(fetchImpl.calls[1].method, 'GET');
  assert.equal(fetchImpl.calls[1].body, undefined);
  assert.equal(fetchImpl.calls[1].headers['content-type'], undefined);
});

test('request meldet Netzwerkfehler als TemporaryError', async () => {
  const fetchImpl = async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  };
  await assert.rejects(request('https://id.example.com/', { fetchImpl }), (error) => {
    assert.ok(error instanceof TemporaryError);
    assert.match(error.message, /id\.example\.com.*ECONNREFUSED/);
    return true;
  });
});

test('bricht die Antwort mitten im Text ab, gilt das als vorübergehend', async (t) => {
  // Der Server kündigt mehr an, als er sendet: Einmal trennt er, einmal schweigt er.
  const server = http.createServer((incoming, response) => {
    response.writeHead(200, { 'content-length': 1000 });
    response.write('{"a":');
    if (incoming.url === '/abbruch') setTimeout(() => response.destroy(), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [path, timeoutMs] of [['/abbruch', 5_000], ['/schweigen', 100]]) {
    await assert.rejects(request(`${base}${path}`, { timeoutMs }), (error) => {
      assert.ok(error instanceof TemporaryError, `${path}: ${error.name}`);
      assert.match(error.message, /Antwort von 127\.0\.0\.1:\d+ unvollständig/);
      return true;
    });
  }
});
