'use strict';

const crypto = require('node:crypto');
const { RIS_OS_NAME, RIS_OS_VERSION, API_LOCALE, WIDGET_USECASE, WIDGET_ANDROID_PROFILE } = require('./constants');
const { ApiError, RateLimitedError, TemporaryError } = require('./errors');
const { request, parseJson } = require('./http');
const { decodeVehicleStatusUpdate, toPlainObject } = require('./proto');

/**
 * REST-Zugriff auf das App-Backend (Fahrzeugliste, Fähigkeiten, Widget-Daten).
 */
class RestClient {
  constructor({ profile, auth, sessionId = crypto.randomUUID().toUpperCase(), fetchImpl = globalThis.fetch }) {
    this._profile = profile;
    this._auth = auth;
    this._sessionId = sessionId;
    this._fetch = fetchImpl;
  }

  async _headers(osProfile) {
    await this._profile.refresh();
    const token = await this._auth.getAccessToken();
    const headers = {
      Authorization: `Bearer ${token}`,
      'X-SessionId': this._sessionId,
      'X-TrackingId': crypto.randomUUID().toUpperCase(),
      'ris-os-name': osProfile?.name ?? RIS_OS_NAME,
      'ris-os-version': osProfile?.version ?? RIS_OS_VERSION,
      'X-Locale': API_LOCALE,
      'Content-Type': 'application/json; charset=UTF-8',
    };
    return this._profile.applyRestHeaders(headers);
  }

  /**
   * Führt einen Aufruf aus und liefert den Antworttext als Buffer.
   * @param {string} url Vollständige URL oder Pfad relativ zum REST-Backend
   */
  async _request(url, { method = 'GET', body, osProfile } = {}) {
    const target = url.startsWith('http') ? url : `${this._profile.restUrl}${url}`;
    const response = await request(target, {
      method,
      headers: await this._headers(osProfile),
      body: body === undefined ? undefined : JSON.stringify(body),
      fetchImpl: this._fetch,
    });
    if (response.status < 400) return response.body;

    const path = new URL(target).pathname.replace(/\/vehicle\/[^/]+/, '/vehicle/…');
    const json = parseJson(response.body);
    const detail = json?.code !== undefined ? ` (Code ${JSON.stringify(json.code)})` : '';
    if (response.status === 429) {
      const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
      throw new RateLimitedError(
        `Mercedes drosselt die Anfragen an ${path} (HTTP 429)`,
        Number.isFinite(retryAfter) ? retryAfter : null,
      );
    }
    // Ein 401 heißt hier nicht, dass das Token ungültig ist: Manche Fahrzeuge
    // beantworten z. B. die Abfrage der Fähigkeiten grundsätzlich so.
    throw new ApiError(`Aufruf von ${path} fehlgeschlagen (HTTP ${response.status})${detail}`, response.status, json);
  }

  async _json(url, options) {
    return parseJson(await this._request(url, options));
  }

  /** App-Konfiguration des Backends. */
  getConfig() {
    return this._json('/v1/config');
  }

  /** Stammdaten des Kontos. */
  getUser() {
    return this._json('/v1/user');
  }

  /** Rohdaten der Fahrzeugübersicht (zugeordnete Fahrzeuge und Flotten). */
  getMasterData() {
    return this._json('/v2/vehicles');
  }

  /**
   * Fahrzeuge des Kontos in einheitlicher Form.
   * @returns {Promise<Array<{vin: string, licensePlate: string, model: string, isOwner: boolean|null, raw: object}>>}
   */
  async getVehicles() {
    const masterData = await this.getMasterData();
    // Eine Antwort ohne lesbaren Inhalt ist eine Störung, keine leere Fahrzeugliste.
    if (masterData === null || typeof masterData !== 'object') {
      throw new TemporaryError('Die Antwort auf die Abfrage der Fahrzeuge ist nicht lesbar');
    }
    const entries = [];
    for (const fleet of masterData?.fleets ?? []) entries.push(...(fleet.bookedVehicles ?? []));
    entries.push(...(masterData?.assignedVehicles ?? []));

    const seen = new Set();
    const vehicles = [];
    for (const entry of entries) {
      // Manche Fahrzeuge haben keinen eigenen VIN-Eintrag; dann gilt die FIN.
      const vin = entry.vin ?? entry.fin;
      if (!vin || seen.has(vin)) continue;
      seen.add(vin);
      vehicles.push({
        vin,
        licensePlate: (entry.licensePlate ?? '').trim(),
        model: entry.salesRelatedInformation?.baumuster?.baumusterDescription ?? '',
        isOwner: entry.isOwner ?? null,
        raw: entry,
      });
    }
    return vehicles;
  }

  /** Fähigkeiten eines Fahrzeugs (u. a. `features` und `vehicle`). */
  getCapabilities(vin) {
    return this._json(`/v1/vehicle/${encodeURIComponent(vin)}/capabilities`);
  }

  /** Verfügbare Fernbefehle eines Fahrzeugs. */
  getCommandCapabilities(vin) {
    return this._json(`/v1/vehicle/${encodeURIComponent(vin)}/capabilities/commands`);
  }

  /**
   * Fahrzeugdaten über den Widget-Endpunkt, ohne WebSocket. Der Umfang ist kleiner
   * als bei den Push-Daten und hängt vom gemeldeten Betriebssystem ab.
   * @param {string} vin
   * @param {{android?: boolean}} [options] Android-Profil statt iOS verwenden
   */
  async getWidgetAttributes(vin, { android = false } = {}) {
    const url = `${this._profile.widgetUrl}/v1/vehicle/${encodeURIComponent(vin)}/vehicleattributes?usecase=${WIDGET_USECASE}`;
    const data = await this._request(url, { osProfile: android ? WIDGET_ANDROID_PROFILE : undefined });
    return toPlainObject(decodeVehicleStatusUpdate(data));
  }
}

module.exports = { RestClient };
