'use strict';

const crypto = require('node:crypto');
const {
  LOGIN_BASE_URL,
  LOGIN_CLIENT_ID,
  LOGIN_REDIRECT_URI,
  LOGIN_SCOPE,
  BROWSER_USER_AGENT,
  BROWSER_INFO,
} = require('./constants');
const { AuthError, TwoFactorError, LegalTermsError, RateLimitedError, TemporaryError } = require('./errors');
const { CookieJar, request, parseJson } = require('./http');

const AUTH_REJECTED_STATUS = new Set([400, 401, 403]);
const GATEWAY_ERROR_STATUS = new Set([502, 503, 504]);
const LOGIN_MAX_ATTEMPTS = 3;
const LOGIN_RETRY_DELAY_MS = 5_000;
const CONFIG_PREFLIGHT_TIMEOUT_MS = 20_000;
const TOKEN_EXPIRY_MARGIN_SECONDS = 60;
const AUTO_LOGIN_MIN_INTERVAL_MS = 5 * 60 * 1000;
// Länger warten Erneuerung und Neuanmeldung auch dann nicht, wenn der Server es verlangt.
const MAX_RETRY_AFTER_SECONDS = 6 * 60 * 60;

const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const BROWSER_LANGUAGE = 'de-DE,de;q=0.9';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Erzeugt Verifier und Challenge für PKCE (RFC 7636, Methode S256). */
function createPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** Fasst eine Fehlerantwort kurz zusammen, ohne den ganzen Antworttext zu übernehmen. */
function describeError(body) {
  const json = parseJson(body);
  if (!json || typeof json !== 'object') return '';
  const parts = [];
  for (const key of ['error', 'error_description', 'code', 'errors', 'message']) {
    if (json[key] !== undefined && json[key] !== null) {
      const value = typeof json[key] === 'string' ? json[key] : JSON.stringify(json[key]);
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(', ').slice(0, 300);
}

/** Drosselung mit genannter Wartezeit (HTTP 429 mit Retry-After): {error, until}, sonst null. */
function throttleFrom(error) {
  if (!(error instanceof RateLimitedError) || !(error.retryAfterSeconds > 0)) return null;
  return { error, until: Date.now() + Math.min(error.retryAfterSeconds, MAX_RETRY_AFTER_SECONDS) * 1000 };
}

/** Bricht ohne neue Anfrage ab, solange die genannte Wartezeit läuft. */
function assertNotThrottled(throttle) {
  const seconds = Math.ceil(((throttle?.until ?? 0) - Date.now()) / 1000);
  if (seconds > 0) throw new RateLimitedError(throttle.error.message, seconds);
}

/** Wandelt einen Fehlerstatus in die passende Fehlerklasse. */
function errorForStatus(step, response) {
  const detail = describeError(response.body);
  const suffix = detail ? ` (${detail})` : '';
  if (response.status === 429) {
    const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
    return new RateLimitedError(
      `${step}: Mercedes drosselt die Anfragen (HTTP 429)${suffix}`,
      Number.isFinite(retryAfter) ? retryAfter : null,
    );
  }
  if (AUTH_REJECTED_STATUS.has(response.status)) {
    return new AuthError(`${step} wurde abgelehnt (HTTP ${response.status})${suffix}`);
  }
  return new TemporaryError(`${step} fehlgeschlagen (HTTP ${response.status})${suffix}`);
}

/**
 * Anmeldung am Mercedes-Benz-Konto und Verwaltung des Zugangstokens.
 *
 * Der Login bildet den Ablauf der App nach: OAuth2 mit PKCE gegen
 * id.mercedes-benz.com, Benutzername und Passwort in getrennten Schritten.
 * Konten mit Zwei-Faktor-Anmeldung werden nicht unterstützt.
 */
class Auth {
  /**
   * @param {object} options
   * @param {import('./app-profile').AppProfile} options.profile
   * @param {{load: Function, save: Function}} [options.tokenStore] Ablage für Token und Geräte-ID
   * @param {() => Promise<{email: string, password: string}>} [options.credentials]
   *        Liefert die Zugangsdaten für eine automatische Neuanmeldung
   * @param {boolean} [options.acceptLegalTerms=false] Geänderte Nutzungsbedingungen beim Login
   *        automatisch bestätigen. Standardmäßig bricht der Login stattdessen ab.
   */
  constructor({
    profile,
    tokenStore = null,
    credentials = null,
    acceptLegalTerms = false,
    sessionId = crypto.randomUUID(),
    fetchImpl = globalThis.fetch,
    logger = null,
    retryDelayMs = LOGIN_RETRY_DELAY_MS,
  }) {
    this._profile = profile;
    this._tokenStore = tokenStore;
    this._credentials = credentials;
    this._acceptLegalTerms = acceptLegalTerms;
    this._sessionId = sessionId;
    this._fetch = fetchImpl;
    this._logger = logger;
    this._retryDelayMs = retryDelayMs;

    this._token = null;
    this._deviceGuid = null;
    this._loaded = null;
    this._renewing = null;
    this._relogin = null;
    this._refreshRejected = null;
    this._loginRejected = null;
    this._lastAutoLogin = 0;
    /** Vorübergehender Fehler der letzten automatischen Neuanmeldung oder null */
    this._autoLoginError = null;
    /** Drosselung der Erneuerung und der automatischen Neuanmeldung, siehe throttleFrom */
    this._refreshThrottle = null;
    this._loginThrottle = null;
    /** Zuletzt gespeichertes Access-Token; weicht es vom aktuellen ab, steht das Speichern noch aus. */
    this._savedAccessToken = null;
  }

  /** Aktuelles Token (oder null). Enthält Geheimnisse – nicht protokollieren. */
  get token() {
    return this._token;
  }

  get hasToken() {
    return Boolean(this._token);
  }

  get canRelogin() {
    return typeof this._credentials === 'function';
  }

  /** true, wenn Mercedes die Zugangsdaten abgelehnt hat und sie nicht erneut gesendet werden. */
  get loginRejected() {
    return this._loginRejected !== null;
  }

  /** Lädt Token und Geräte-ID aus der Ablage. Wird bei Bedarf automatisch aufgerufen. */
  async load() {
    if (!this._loaded) {
      this._loaded = (async () => {
        const stored = this._tokenStore ? await this._tokenStore.load() : null;
        this._deviceGuid = stored?.deviceGuid || crypto.randomUUID();
        if (stored?.token?.access_token) this._token = stored.token;
        this._savedAccessToken = this._token?.access_token ?? null;
      })().catch((error) => {
        // Der nächste Zugriff liest die Ablage erneut; der Fehler kann vorübergehend sein.
        this._loaded = null;
        throw error;
      });
    }
    return this._loaded;
  }

  /**
   * Meldet mit E-Mail und Passwort an und speichert das Token.
   * @returns {Promise<object>} Token-Informationen
   */
  async login(email, password) {
    if (!email || !password) {
      throw new AuthError('Für die Anmeldung werden E-Mail und Passwort benötigt.');
    }
    await this.load();
    this._logger?.info?.('Anmeldung bei Mercedes-Benz gestartet');

    const jar = new CookieJar();
    jar.setGlobal('CIAM.DEVICE', this._deviceGuid);
    const pkce = createPkce();

    const resume = await this._startAuthorization(jar, pkce.challenge);
    await this._sendBrowserInfo(jar);
    await this._loginStep(jar, '/ciam/auth/login/user', { username: email }, 'Übermittlung des Benutzernamens');

    const passwordData = {
      username: email,
      password,
      rememberMe: false,
      rid: crypto.randomBytes(24).toString('base64url'),
    };
    let result = await this._loginStep(jar, '/ciam/auth/login/pass', passwordData, 'Anmeldung mit Passwort');

    if (result?.passkeyDemoEnabled) {
      // Das Konto bekommt die Einrichtung eines Passkeys angeboten; ablehnen und weiter.
      result = await this._loginStep(
        jar,
        '/ciam/auth/disablePasskeyDemo',
        { ...passwordData, disablePasskeyDemo: true },
        'Überspringen des Passkey-Angebots',
      );
    }

    if (result?.result === 'GOTO_LOGIN_OTP') {
      throw new TwoFactorError(
        'Das Konto verlangt eine Zwei-Faktor-Anmeldung. Die wird nicht unterstützt; bitte ein Konto ohne 2FA verwenden.',
      );
    }
    if (result?.result === 'GOTO_LOGIN_LEGAL_TEXTS') {
      if (!this._acceptLegalTerms) {
        throw new LegalTermsError(
          'Mercedes verlangt die Bestätigung geänderter Nutzungsbedingungen. Bitte einmal in der Mercedes-Benz-App anmelden und dort bestätigen.',
        );
      }
      result = await this._loginStep(
        jar,
        '/ciam/auth/toas/saveLoginConsent',
        { texts: {}, homeCountry: result.homeCountry ?? '', consentCountry: result.consentCountry ?? '' },
        'Bestätigung der Nutzungsbedingungen',
      );
      if (result?.result !== 'RESUME2OIDCP') {
        throw new LegalTermsError('Die Nutzungsbedingungen konnten bei der Anmeldung nicht bestätigt werden.');
      }
    }
    if (result?.result !== 'RESUME2OIDCP' || !result.token) {
      throw new AuthError(`Unerwartetes Ergebnis der Anmeldung: ${result?.result ?? 'keine Antwort'}`);
    }

    const code = await this._resumeAuthorization(jar, resume, result.token);
    const token = await this._exchangeCode(jar, code, pkce.verifier);
    this._refreshRejected = null;
    this._loginRejected = null;
    this._refreshThrottle = null;
    this._loginThrottle = null;
    await this._storeToken(token);
    this._logger?.info?.('Anmeldung erfolgreich');
    return this._token;
  }

  /**
   * Meldet mit den hinterlegten Zugangsdaten neu an (z. B. nach einer Sperre).
   *
   * Hat Mercedes die Zugangsdaten einmal abgelehnt, werden sie nicht erneut gesendet:
   * Wiederholte Fehlversuche könnten das Konto sperren. Erst ein ausdrücklicher
   * Aufruf von `login()` oder ein neues Auth-Objekt versucht es wieder. Gleichzeitige Aufrufe
   * teilen sich eine Anmeldung, damit das Passwort nur einmal gesendet wird.
   */
  relogin() {
    this._relogin ??= this._loginAgain().finally(() => {
      this._relogin = null;
    });
    return this._relogin;
  }

  async _loginAgain() {
    if (!this.canRelogin) {
      throw new AuthError('Für eine automatische Neuanmeldung sind keine Zugangsdaten hinterlegt.');
    }
    if (this._loginRejected) throw this._loginRejected;
    assertNotThrottled(this._loginThrottle);
    const { email, password } = await this._credentials();
    try {
      return await this.login(email, password);
    } catch (error) {
      if (error instanceof AuthError) this._loginRejected = error;
      this._loginThrottle = throttleFrom(error);
      throw error;
    }
  }

  /**
   * Liefert ein gültiges Access-Token. Ein abgelaufenes Token wird erneuert; schlägt
   * das fehl und sind Zugangsdaten hinterlegt, wird neu angemeldet.
   */
  async getAccessToken() {
    await this.load();
    if (this._token && !this._isExpired(this._token)) {
      if (this._savedAccessToken !== this._token.access_token) {
        // Das letzte Speichern ist gescheitert, etwa an einem vollen Datenträger.
        await this._saveToken().catch((error) => {
          this._logger?.debug?.(`Das Token ließ sich nicht speichern: ${error.message}`);
        });
      }
      return this._token.access_token;
    }
    if (!this._renewing) {
      this._renewing = this._renew().finally(() => {
        this._renewing = null;
      });
    }
    return this._renewing;
  }

  /** Markiert das Access-Token als abgelaufen, sodass es beim nächsten Zugriff erneuert wird. */
  expireAccessToken() {
    if (this._token) this._token = { ...this._token, expires_at: 0 };
  }

  /** Erneuert das Token mit dem Refresh-Token. */
  async refresh() {
    await this.load();
    const refreshToken = this._token?.refresh_token;
    if (!refreshToken) {
      throw new AuthError('Kein Refresh-Token vorhanden – bitte neu anmelden.');
    }
    if (this._refreshRejected) throw this._refreshRejected;
    assertNotThrottled(this._refreshThrottle);

    // Die App fragt vor der Erneuerung die Konfiguration ab; das wird nachgebildet.
    await this._profile.refresh({ force: true });
    const preflight = await request(`${this._profile.restUrl}/v1/config`, {
      headers: this._profile.oauthHeaders(this._sessionId),
      timeoutMs: CONFIG_PREFLIGHT_TIMEOUT_MS,
      fetchImpl: this._fetch,
    });
    if (preflight.status >= 400) {
      const error = errorForStatus('Konfigurationsabfrage', preflight);
      this._refreshThrottle = throttleFrom(error);
      throw error;
    }

    const response = await request(`${LOGIN_BASE_URL}/as/token.oauth2`, {
      method: 'POST',
      headers: {
        ...this._profile.oauthHeaders(this._sessionId),
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Device-Id': this._deviceGuid,
        'X-Request-Id': crypto.randomUUID(),
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
      fetchImpl: this._fetch,
    });
    // Inzwischen kann eine neue Anmeldung das Token ersetzt haben, etwa nach einer Sperre. Dann
    // gilt diese Antwort, ob Erfolg oder Ablehnung, nur noch dem alten.
    if (this._token?.refresh_token !== refreshToken) return this._token;
    if (response.status >= 400) {
      const error = errorForStatus('Erneuerung des Tokens', response);
      if (error instanceof AuthError) this._refreshRejected = error;
      this._refreshThrottle = throttleFrom(error);
      throw error;
    }

    const token = parseJson(response.body);
    if (!token?.access_token) {
      throw new TemporaryError('Erneuerung des Tokens lieferte keine gültige Antwort.');
    }
    if (!token.refresh_token) token.refresh_token = refreshToken;
    await this._storeToken(token);
    return this._token;
  }

  async _renew() {
    let rejected = null;
    if (this._token?.refresh_token) {
      try {
        return (await this.refresh()).access_token;
      } catch (error) {
        if (!(error instanceof AuthError)) throw error;
        rejected = error;
      }
    }

    if (!this.canRelogin) {
      throw rejected ?? new AuthError('Kein Token vorhanden – bitte zuerst anmelden.');
    }
    if (this._loginRejected) throw this._loginRejected;
    assertNotThrottled(this._loginThrottle);
    const waitMs = this._lastAutoLogin + AUTO_LOGIN_MIN_INTERVAL_MS - Date.now();
    if (waitMs > 0) {
      const waitSeconds = Math.ceil(waitMs / 1000);
      const waitMinutes = Math.ceil(waitSeconds / 60);
      // Nach einer Störung ist die Anmeldung weder falsch noch abgelehnt, nur noch nicht wieder dran.
      if (this._autoLoginError) {
        throw new TemporaryError(this._autoLoginError.message, {
          retryAfterSeconds: waitSeconds,
          cause: this._autoLoginError,
        });
      }
      throw new AuthError(
        `Automatische Neuanmeldung wird frühestens in ${waitMinutes} Min. erneut versucht.`,
        rejected ? { cause: rejected } : undefined,
      );
    }
    this._lastAutoLogin = Date.now();
    this._logger?.info?.('Token ungültig oder nicht vorhanden – automatische Neuanmeldung');
    this._autoLoginError = null;
    try {
      return (await this.relogin()).access_token;
    } catch (error) {
      if (!(error instanceof AuthError)) this._autoLoginError = error;
      throw error;
    }
  }

  _isExpired(token) {
    return (token.expires_at ?? 0) - nowSeconds() < TOKEN_EXPIRY_MARGIN_SECONDS;
  }

  async _storeToken(raw) {
    this._token = {
      access_token: raw.access_token,
      refresh_token: raw.refresh_token,
      token_type: raw.token_type,
      expires_in: raw.expires_in,
      expires_at: nowSeconds() + (Number(raw.expires_in) || 0),
    };
    await this._saveToken();
  }

  async _saveToken() {
    const token = this._token;
    if (this._tokenStore) {
      await this._tokenStore.save({ region: this._profile.region, deviceGuid: this._deviceGuid, token });
    }
    this._savedAccessToken = token.access_token;
  }

  _browserHeaders({ accept = 'application/json, text/plain, */*', referer = true } = {}) {
    const headers = {
      accept,
      'content-type': 'application/json',
      origin: LOGIN_BASE_URL,
      'accept-language': BROWSER_LANGUAGE,
      'user-agent': BROWSER_USER_AGENT,
    };
    if (referer) headers.referer = `${LOGIN_BASE_URL}/ciam/auth/login`;
    return headers;
  }

  /** Führt eine Login-Anfrage aus und wiederholt sie bei Gateway-Fehlern (502/503/504). */
  async _loginRequest(step, url, options) {
    for (let attempt = 1; ; attempt += 1) {
      const response = await request(url, { ...options, fetchImpl: this._fetch });
      if (!GATEWAY_ERROR_STATUS.has(response.status) || attempt >= LOGIN_MAX_ATTEMPTS) return response;
      this._logger?.warn?.(
        `${step}: HTTP ${response.status}, Wiederholung ${attempt}/${LOGIN_MAX_ATTEMPTS - 1}`,
      );
      await sleep(this._retryDelayMs * attempt);
    }
  }

  /**
   * Schritt 1: Autorisierung starten und den `resume`-Pfad aus der Ziel-URL lesen. Bis hierher
   * sind keine Zugangsdaten unterwegs. Eine unerwartete Antwort, etwa eine Wartungsseite, sagt
   * also nichts über sie aus und gilt als vorübergehend, damit `relogin` es später erneut versucht.
   */
  async _startAuthorization(jar, challenge) {
    const params = new URLSearchParams({
      client_id: LOGIN_CLIENT_ID,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: LOGIN_REDIRECT_URI,
      response_type: 'code',
      scope: LOGIN_SCOPE,
    });
    const step = 'Start der Anmeldung';
    const response = await this._loginRequest(step, `${LOGIN_BASE_URL}/as/authorization.oauth2?${params}`, {
      headers: { 'user-agent': BROWSER_USER_AGENT, accept: HTML_ACCEPT, 'accept-language': BROWSER_LANGUAGE },
      jar,
      followRedirects: true,
    });
    if (response.status >= 400) {
      const error = errorForStatus(step, response);
      throw error instanceof AuthError ? new TemporaryError(error.message) : error;
    }

    const resume = new URL(response.url).searchParams.get('resume');
    if (!resume) {
      throw new TemporaryError(
        `${step}: Mercedes antwortet nicht mit der Anmeldeseite (kein resume-Parameter), möglicherweise wegen einer Wartung.`,
      );
    }
    return resume;
  }

  /** Schritt 2: Browser-Kennung melden. Ein Fehler ist hier nicht kritisch. */
  async _sendBrowserInfo(jar) {
    const response = await request(`${LOGIN_BASE_URL}/ciam/auth/ua`, {
      method: 'POST',
      headers: this._browserHeaders({ accept: '*/*', referer: false }),
      body: JSON.stringify(BROWSER_INFO),
      jar,
      fetchImpl: this._fetch,
    });
    if (response.status >= 400) {
      this._logger?.warn?.(`Übermittlung der Browser-Kennung fehlgeschlagen (HTTP ${response.status})`);
    }
  }

  /** Sendet einen JSON-Schritt des Logins und liefert die JSON-Antwort. */
  async _loginStep(jar, path, data, step) {
    const response = await this._loginRequest(step, `${LOGIN_BASE_URL}${path}`, {
      method: 'POST',
      headers: this._browserHeaders(),
      body: JSON.stringify(data),
      jar,
    });
    if (response.status >= 400) throw errorForStatus(step, response);
    return parseJson(response.body);
  }

  /** Schritt 5: Autorisierung fortsetzen; der Code steckt in der Weiterleitung zur App. */
  async _resumeAuthorization(jar, resume, loginToken) {
    const step = 'Abschluss der Anmeldung';
    const response = await request(new URL(resume, LOGIN_BASE_URL).href, {
      method: 'POST',
      headers: {
        ...this._browserHeaders({ accept: HTML_ACCEPT }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: loginToken }).toString(),
      jar,
      fetchImpl: this._fetch,
    });
    // Das Passwort ist hier schon angenommen; Drosselung und Serverfehler sind vorübergehend.
    if (response.status === 429 || response.status >= 500) throw errorForStatus(step, response);
    if (!response.location || !response.location.startsWith('rismycar://')) {
      throw new AuthError(`${step}: unerwartete Antwort (HTTP ${response.status}).`);
    }
    const code = new URL(response.location).searchParams.get('code');
    if (!code) {
      throw new AuthError(`${step}: Die Weiterleitung enthält keinen Autorisierungscode.`);
    }
    return code;
  }

  /** Schritt 6: Autorisierungscode gegen Access- und Refresh-Token tauschen. */
  async _exchangeCode(jar, code, verifier) {
    const response = await request(`${LOGIN_BASE_URL}/as/token.oauth2`, {
      method: 'POST',
      headers: {
        ...this._profile.oauthHeaders(this._sessionId),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: LOGIN_CLIENT_ID,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: LOGIN_REDIRECT_URI,
      }).toString(),
      jar,
      fetchImpl: this._fetch,
    });
    if (response.status >= 400) throw errorForStatus('Abruf des Tokens', response);
    const token = parseJson(response.body);
    if (!token?.access_token) {
      throw new AuthError('Abruf des Tokens lieferte keine gültige Antwort.');
    }
    return token;
  }
}

module.exports = { Auth, createPkce };
