'use strict';

const { ApiError, RateLimitedError, TemporaryError } = require('./errors');

/**
 * true bei Fehlern, die nichts über die Abfrage selbst sagen: Netzwerk, Drosselung
 * und Serverfehler (HTTP 5xx). Ein späterer Versuch kann gelingen.
 */
function isTemporary(error) {
  return (
    error instanceof TemporaryError ||
    error instanceof RateLimitedError ||
    (error instanceof ApiError && error.status >= 500)
  );
}

/**
 * Merkt sich das letzte Ergebnis von Abfragen, deren Antwort sich selten ändert
 * (Fahrzeugliste, Fähigkeiten eines Fahrzeugs). Antwortet der Server vorübergehend
 * nicht, gilt der zuletzt bekannte Stand weiter. Mit einer Ablage bleibt er über
 * einen Neustart erhalten.
 */
class LastKnown {
  /**
   * @param {object} [options]
   * @param {{load: () => Promise<object|null>, save: (data: object) => Promise<void>}} [options.store]
   *        Ablage für den Stand; die Werte müssen sich als JSON speichern lassen
   * @param {{warn?: (message: string) => void}} [options.logger]
   */
  constructor({ store = null, logger = null } = {}) {
    this._store = store;
    this._logger = logger;
    /** @type {Map<string, {time: number, value: any}>} */
    this._entries = new Map();
    /** @type {Map<string, symbol>} verworfene Werte; jedes Verwerfen bekommt ein eigenes Kennzeichen */
    this._outdated = new Map();
    this._failing = new Set();
    this._pending = new Map();
    this._loading = null;
    this._saving = Promise.resolve();
  }

  /**
   * Liefert den Wert zu `key`. Ist der bekannte Wert älter als `maxAgeMs` oder
   * verworfen, holt `fetch(bisherigerWert)` einen neuen. Scheitert das
   * vorübergehend, gilt der bisherige Wert weiter; ohne bisherigen Wert und bei
   * allen anderen Fehlern wird der Fehler weitergereicht.
   *
   * @param {string} key
   * @param {(previous: any) => Promise<any>} fetch
   * @param {object} [options]
   * @param {number} [options.maxAgeMs] so lange gilt ein Wert ohne neuen Abruf
   * @param {(value: any) => boolean} [options.accept] `false` für einen bekannten Wert, der
   *        dem Aufrufer nicht reicht; er wird dann auch vor Ablauf von `maxAgeMs` neu geholt
   * @param {string} [options.label] Bezeichnung für die Warnung, etwa 'die Fahrzeugliste'
   * @returns {Promise<{value: any, time: number, stale: boolean}>} `time` ist der Zeitpunkt
   *          des Abrufs; `stale` heißt, der neue Abruf ist gescheitert
   */
  async get(key, fetch, { maxAgeMs = 0, accept = () => true, label = key } = {}) {
    await this._load();
    const known = this._entries.get(key);
    if (known && !this._outdated.has(key) && accept(known.value)) {
      const age = Date.now() - known.time;
      if (age >= 0 && age < maxAgeMs) return { value: known.value, time: known.time, stale: false };
    }
    // Gleichzeitige Abfragen desselben Werts teilen sich einen Abruf, sofern der Wert seit
    // dessen Beginn nicht verworfen wurde.
    let pending = this._pending.get(key);
    if (!pending || pending.outdated !== this._outdated.get(key)) {
      pending = { outdated: this._outdated.get(key), result: null };
      this._pending.set(key, pending);
      const own = pending;
      own.result = this._refresh(key, fetch, known, label, own).finally(() => {
        if (this._pending.get(key) === own) this._pending.delete(key);
      });
    }
    return pending.result;
  }

  /** Verwirft einen Wert: Die nächste Abfrage holt ihn neu. Als Rückfall bleibt er erhalten. */
  invalidate(key) {
    this._outdated.set(key, Symbol(key));
  }

  async _refresh(key, fetch, known, label, own) {
    let value;
    try {
      value = await fetch(known?.value);
    } catch (error) {
      if (!known || !isTemporary(error)) throw error;
      // Je Störung nur einmal melden, nicht bei jeder Abfrage.
      if (!this._failing.has(key)) {
        this._failing.add(key);
        this._logger?.warn?.(`${error.message}. Für ${label} gilt der zuletzt bekannte Stand.`);
      }
      return { value: known.value, time: known.time, stale: true };
    }
    const entry = { time: Date.now(), value };
    // Ein später begonnener Abruf hat Vorrang.
    if (this._pending.get(key) !== own) return { value, time: entry.time, stale: false };
    this._entries.set(key, entry);
    // Wurde der Wert während des Abrufs verworfen, kann die Antwort schon überholt sein.
    if (this._outdated.get(key) === own.outdated) this._outdated.delete(key);
    this._failing.delete(key);
    await this._save();
    return { value, time: entry.time, stale: false };
  }

  /** Liest die Ablage einmal ein. Eine unlesbare Ablage zählt als leer. */
  _load() {
    if (!this._loading) {
      this._loading = (async () => {
        if (!this._store) return;
        try {
          const stored = await this._store.load();
          for (const [key, entry] of Object.entries(stored?.entries ?? {})) {
            if (Number.isFinite(entry?.time) && entry.value !== undefined) {
              this._entries.set(key, { time: entry.time, value: entry.value });
            }
          }
        } catch {
          this._logger?.warn?.('Der gespeicherte Stand von Fahrzeugliste und Fähigkeiten ist nicht lesbar und wird neu abgerufen.');
        }
      })();
    }
    return this._loading;
  }

  _save() {
    if (!this._store) return Promise.resolve();
    const entries = Object.fromEntries(this._entries);
    // Nacheinander schreiben, damit sich zwei Speichervorgänge nicht überholen.
    this._saving = this._saving
      .then(() => this._store.save({ entries }))
      .catch((error) => this._logger?.warn?.(`Der Stand von Fahrzeugliste und Fähigkeiten ließ sich nicht speichern: ${error.message}`));
    return this._saving;
  }
}

module.exports = { LastKnown, isTemporary };
