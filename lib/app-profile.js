'use strict';

const crypto = require('node:crypto');
const { REGIONS, RIS_OS_NAME, RIS_OS_VERSION, RIS_SDK_VERSION, APP_USER_AGENT, DEFAULT_LOCALE } = require('./constants');
const { request, parseJson } = require('./http');

const VERSION_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const VERSION_REQUEST_TIMEOUT_MS = 10_000;
const UPDATE_REQUIRED_STATUSES = new Set(['FORCE', 'INFORM_ALWAYS']);

/**
 * Kennt die App-Kennung einer Region (Name, Version, User-Agent) und hält die
 * App-Version aktuell: Meldet der Server über `/v1/config`, dass die Version zu
 * alt ist, wird die aktuelle Version im App Store nachgeschlagen.
 */
class AppProfile {
  constructor(region, { fetchImpl = globalThis.fetch, logger = null } = {}) {
    const settings = REGIONS[region];
    if (!settings) {
      throw new Error(`Unbekannte Region "${region}". Möglich: ${Object.keys(REGIONS).join(', ')}`);
    }
    this.region = region;
    this.settings = settings;
    this.applicationVersion = settings.applicationVersion;
    this._fetch = fetchImpl;
    this._logger = logger;
    this._lastCheck = 0;
    this._pending = null;
  }

  get applicationName() {
    return this.settings.applicationName;
  }

  get restUrl() {
    return this.settings.restUrl;
  }

  get websocketUrl() {
    return this.settings.websocketUrl;
  }

  get widgetUrl() {
    return this.settings.widgetUrl;
  }

  oauthUserAgent() {
    return this.settings.oauthUserAgent(this.applicationVersion);
  }

  websocketUserAgent() {
    return this.settings.websocketUserAgent(this.applicationVersion);
  }

  /** Kopfzeilen für Login- und Konfigurationsaufrufe. */
  oauthHeaders(sessionId) {
    return {
      'Ris-Os-Name': RIS_OS_NAME,
      'Ris-Os-Version': RIS_OS_VERSION,
      'Ris-Sdk-Version': RIS_SDK_VERSION,
      'Ris-Application-Version': this.applicationVersion,
      'X-Applicationname': this.applicationName,
      'X-Locale': DEFAULT_LOCALE,
      'X-Trackingid': crypto.randomUUID(),
      'X-Sessionid': sessionId,
      'User-Agent': this.oauthUserAgent(),
      'Content-Type': 'application/json',
      'Accept-Language': DEFAULT_LOCALE,
    };
  }

  /** Ergänzt die app-spezifischen Kopfzeilen für REST-Aufrufe. */
  applyRestHeaders(headers) {
    headers['X-ApplicationName'] = this.applicationName;
    headers['ris-application-version'] = this.applicationVersion;
    headers['ris-sdk-version'] = RIS_SDK_VERSION;
    headers['User-Agent'] = APP_USER_AGENT;
    return headers;
  }

  /** Ergänzt die app-spezifischen Kopfzeilen für den WebSocket-Handshake. */
  applyWebsocketHeaders(headers) {
    headers['X-ApplicationName'] = this.applicationName;
    headers['ris-application-version'] = this.applicationVersion;
    headers['ris-sdk-version'] = RIS_SDK_VERSION;
    headers['User-Agent'] = this.websocketUserAgent();
    return Object.assign(headers, this.settings.websocketHeaders);
  }

  /**
   * Prüft höchstens alle sechs Stunden (oder sofort mit `force`), ob der Server
   * eine neuere App-Version verlangt. Fehler werden nur protokolliert.
   * @returns {Promise<boolean>} true, wenn die Version geändert wurde
   */
  async refresh({ force = false } = {}) {
    if (!force && Date.now() - this._lastCheck < VERSION_CHECK_INTERVAL_MS) return false;
    if (!this._pending) {
      this._pending = this._refresh().finally(() => {
        this._pending = null;
      });
    }
    return this._pending;
  }

  async _refresh() {
    const config = await this._fetchConfig();
    this._lastCheck = Date.now();
    const forceUpdate = config && typeof config === 'object' ? config.forceUpdate : null;
    if (!forceUpdate || !UPDATE_REQUIRED_STATUSES.has(forceUpdate.status)) return false;

    const version = await this._lookupAppStoreVersion(forceUpdate.storeUrl);
    if (!version) {
      this._logger?.warn?.(
        `Mercedes verlangt eine neuere App-Version (Status ${forceUpdate.status}), sie ließ sich aber nicht ermitteln.`,
      );
      return false;
    }
    if (version === this.applicationVersion) return false;

    this._logger?.info?.(`App-Version von ${this.applicationVersion} auf ${version} aktualisiert.`);
    this.applicationVersion = version;
    return true;
  }

  async _fetchConfig() {
    try {
      const response = await request(`${this.restUrl}/v1/config`, {
        headers: this.oauthHeaders(crypto.randomUUID()),
        timeoutMs: VERSION_REQUEST_TIMEOUT_MS,
        fetchImpl: this._fetch,
      });
      if (response.status >= 400) {
        this._logger?.debug?.(`App-Versionsprüfung übersprungen, /v1/config antwortet mit HTTP ${response.status}`);
        return null;
      }
      return parseJson(response.body);
    } catch (error) {
      this._logger?.debug?.(`App-Versionsprüfung fehlgeschlagen: ${error.message}`);
      return null;
    }
  }

  async _lookupAppStoreVersion(storeUrl) {
    const match = typeof storeUrl === 'string' ? /\/id(\d+)/.exec(storeUrl) : null;
    if (!match) return null;
    const params = new URLSearchParams({ id: match[1], country: this.settings.appStoreCountry });
    try {
      const response = await request(`https://itunes.apple.com/lookup?${params}`, {
        timeoutMs: VERSION_REQUEST_TIMEOUT_MS,
        fetchImpl: this._fetch,
      });
      if (response.status >= 400) return null;
      const version = parseJson(response.body)?.results?.[0]?.version;
      return typeof version === 'string' ? version : null;
    } catch {
      return null;
    }
  }
}

module.exports = { AppProfile };
