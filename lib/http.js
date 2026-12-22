'use strict';

const { TemporaryError } = require('./errors');

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/**
 * Kleiner Cookie-Speicher für den Login. Er kennt Domain, Ablaufzeit und Löschung;
 * Pfade werden nicht unterschieden, was für den Login-Ablauf ausreicht.
 */
class CookieJar {
  constructor() {
    this._global = new Map();
    this._byDomain = new Map();
  }

  /** Setzt ein Cookie, das an jeden Host gesendet wird (z. B. die Geräte-ID). */
  setGlobal(name, value) {
    this._global.set(name, value);
  }

  /** Übernimmt alle Set-Cookie-Header einer Antwort. */
  storeFromResponse(url, headers) {
    const host = new URL(url).hostname;
    const lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const line of lines) this._storeLine(host, line);
  }

  _storeLine(host, line) {
    const [pair, ...attributes] = line.split(';');
    const separator = pair.indexOf('=');
    if (separator < 1) return;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();

    let domain = host;
    let expired = false;
    for (const attribute of attributes) {
      const index = attribute.indexOf('=');
      const key = (index === -1 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
      const attributeValue = index === -1 ? '' : attribute.slice(index + 1).trim();
      if (key === 'domain' && attributeValue) {
        domain = attributeValue.replace(/^\./, '').toLowerCase();
      } else if (key === 'max-age') {
        const seconds = Number.parseInt(attributeValue, 10);
        if (Number.isFinite(seconds) && seconds <= 0) expired = true;
      } else if (key === 'expires') {
        const time = Date.parse(attributeValue);
        if (Number.isFinite(time) && time <= Date.now()) expired = true;
      }
    }

    // Ein Server darf Cookies nur für die eigene Domain oder eine übergeordnete setzen.
    if (domain !== host && !host.endsWith(`.${domain}`)) return;

    let cookies = this._byDomain.get(domain);
    if (!cookies) {
      cookies = new Map();
      this._byDomain.set(domain, cookies);
    }
    if (expired) cookies.delete(name);
    else cookies.set(name, value);
  }

  /** Liefert den Cookie-Header für eine URL oder null, wenn es keine Cookies gibt. */
  headerFor(url) {
    const host = new URL(url).hostname;
    const merged = new Map(this._global);
    for (const [domain, cookies] of this._byDomain) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        for (const [name, value] of cookies) merged.set(name, value);
      }
    }
    if (merged.size === 0) return null;
    return [...merged].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

/** Netzwerkfehler und Zeitüberschreitungen gelten als vorübergehend. */
function connectionError(problem, cause) {
  const reason = cause?.cause?.code || cause?.cause?.message || cause?.message || 'unbekannter Fehler';
  return new TemporaryError(`${problem}: ${reason}`, { cause });
}

/**
 * Führt eine HTTP-Anfrage aus und folgt Weiterleitungen selbst, damit Cookies auf
 * jedem Zwischenschritt übernommen werden. Eine Weiterleitung auf ein fremdes
 * Schema (z. B. `rismycar://`) wird nicht verfolgt, sondern als `location` geliefert.
 *
 * @returns {Promise<{status: number, url: string, headers: Headers, location: string|null, body: Buffer}>}
 */
async function request(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    jar = null,
    followRedirects = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  let currentUrl = url;
  let currentMethod = method.toUpperCase();
  let currentBody = body;
  let currentHeaders = { ...headers };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const requestHeaders = { ...currentHeaders };
    const cookie = jar ? jar.headerFor(currentUrl) : null;
    if (cookie) requestHeaders.cookie = cookie;

    let response;
    try {
      response = await fetchImpl(currentUrl, {
        method: currentMethod,
        headers: requestHeaders,
        body: currentBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw connectionError(`Verbindung zu ${new URL(currentUrl).host} fehlgeschlagen`, cause);
    }

    if (jar) jar.storeFromResponse(currentUrl, response.headers);

    const location = response.headers.get('location');
    const isRedirect = REDIRECT_STATUS.has(response.status) && Boolean(location);
    const nextUrl = isRedirect ? new URL(location, currentUrl) : null;
    const canFollow = followRedirects && nextUrl && /^https?:$/.test(nextUrl.protocol);

    if (!canFollow) {
      let buffer;
      try {
        buffer = Buffer.from(await response.arrayBuffer());
      } catch (cause) {
        // Die Verbindung kann auch abbrechen, während der Antworttext noch übertragen wird.
        throw connectionError(`Antwort von ${new URL(currentUrl).host} unvollständig`, cause);
      }
      return {
        status: response.status,
        url: currentUrl,
        headers: response.headers,
        location: isRedirect ? nextUrl.href : null,
        body: buffer,
      };
    }

    // Antwort verwerfen, damit die Verbindung wiederverwendet werden kann.
    await response.arrayBuffer().catch(() => {});

    const switchToGet =
      response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST');
    if (switchToGet) {
      currentMethod = 'GET';
      currentBody = undefined;
      currentHeaders = Object.fromEntries(
        Object.entries(currentHeaders).filter(([name]) => name.toLowerCase() !== 'content-type'),
      );
    }
    currentUrl = nextUrl.href;
  }

  throw new TemporaryError(`Zu viele Weiterleitungen ab ${new URL(url).host}`);
}

/** Liest einen Antworttext als JSON; liefert null, wenn er kein gültiges JSON ist. */
function parseJson(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

module.exports = { CookieJar, request, parseJson, DEFAULT_TIMEOUT_MS };
