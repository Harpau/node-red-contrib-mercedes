'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { RIS_OS_NAME, RIS_OS_VERSION, API_LOCALE } = require('./constants');
const { AuthError } = require('./errors');
const { decodePushMessage, buildAcknowledgement } = require('./proto');

const STATE = Object.freeze({
  STOPPED: 'stopped',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  WAITING: 'waiting',
  BLOCKED: 'blocked',
  AUTH_REQUIRED: 'auth-required',
});

const DEFAULTS = Object.freeze({
  // Ohne neue Nachricht wird die Verbindung nach dieser Zeit geschlossen ...
  idleTimeoutMs: 30_000,
  // ... und nach dieser Pause wieder aufgebaut (so macht es auch das Referenzprojekt).
  reconnectDelayMs: 60_000,
  pingIntervalMs: 32_000,
  handshakeTimeoutMs: 30_000,
  closeTimeoutMs: 2_000,
  // Netzwerkfehler: 10 s, 20 s, 40 s ... höchstens 120 s
  retryBaseMs: 10_000,
  retryMaxMs: 120_000,
  // Abgelehnter Handshake: 10 s × n², höchstens 30 min
  rejectedRetryBaseMs: 10_000,
  rejectedRetryMaxMs: 30 * 60_000,
  // Sperre (HTTP 429): so viele Handshakes werden noch versucht, dann folgt die lange Pause.
  blockedRetryLimit: 3,
  // Eine Pause von mindestens 6 h ohne Handshake hebt die Sperre auf.
  blockedPauseMs: 6 * 60 * 60_000 + 5 * 60_000,
  maxReloginAttempts: 3,
  authRetryMs: 5 * 60_000,
});

/**
 * WebSocket-Verbindung zum Mercedes-Benz-Backend.
 *
 * Dekodiert die Protobuf-Nachrichten, bestätigt sie und baut die Verbindung nach
 * Leerlauf, Fehlern und Sperren selbstständig wieder auf.
 *
 * Ereignisse:
 *  - `message` ({type, message, raw}): dekodierte Nachricht des Servers
 *  - `state` (state, info): Zustandswechsel, `info.nextAttemptAt` nennt den nächsten Versuch
 *  - `open`, `close` ({code, reason})
 *  - `blocked` ({status, relogin}): der Server lehnt den Handshake mit HTTP 429 ab
 *  - `error` (Error): Fehler, die die Verbindung nicht dauerhaft beenden
 */
class MercedesSocket extends EventEmitter {
  /**
   * @param {object} options
   * @param {import('./app-profile').AppProfile} options.profile
   * @param {import('./auth').Auth} options.auth
   * @param {() => boolean} [options.keepAlive] Liefert true, solange die Verbindung trotz
   *        Leerlauf offen bleiben soll (z. B. bei eingeschalteter Zündung)
   */
  constructor({
    profile,
    auth,
    sessionId = crypto.randomUUID().toUpperCase(),
    url = profile.websocketUrl,
    keepAlive = () => false,
    logger = null,
    WebSocketImpl = WebSocket,
    ...timing
  }) {
    super();
    this._profile = profile;
    this._auth = auth;
    this._sessionId = sessionId;
    this._url = url;
    this._keepAlive = keepAlive;
    this._logger = logger;
    this._WebSocket = WebSocketImpl;
    this._options = { ...DEFAULTS, ...timing };

    this._running = false;
    this._generation = 0;
    this._ws = null;
    this._opened = false;
    this._closeReason = null;
    this._timers = {};
    this._retryCount = 0;
    this._blockedCount = 0;
    this._reloginAttempts = 0;
    this._holdUntil = 0;
    this._awaitingPong = false;
    // Ob der Server Pings beantwortet, zeigt erst sein erster Pong.
    this._answersPings = false;

    this.state = STATE.STOPPED;
    this.nextAttemptAt = null;
  }

  get isConnected() {
    return this.state === STATE.CONNECTED;
  }

  /** Startet die Verbindung; sie wird ab jetzt selbstständig gehalten. */
  start() {
    if (this._running) return;
    this._running = true;
    this._connectSafely();
  }

  /** Startet einen Verbindungsversuch; ein unerwarteter Fehler führt zu einem neuen Versuch. */
  _connectSafely() {
    this._connect().catch((error) => {
      this._emitError(error);
      if (this._ws) this._discard(this._ws);
      this._retryCount += 1;
      this._scheduleNetworkRetry();
    });
  }

  /** Beendet die Verbindung und alle geplanten Wiederholungen. */
  async stop() {
    this._running = false;
    this._generation += 1;
    this._clearTimers();
    const ws = this._ws;
    this._ws = null;
    this._setState(STATE.STOPPED);
    if (!ws) return;

    ws.removeAllListeners();
    ws.on('error', () => {});
    if (ws.readyState !== WebSocket.OPEN) {
      ws.terminate();
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, this._options.closeTimeoutMs);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.close(1000, 'Client shutdown');
    });
  }

  /**
   * Hält die Verbindung für die angegebene Zeit auch ohne eingehende Nachrichten
   * offen, etwa solange die Bestätigung eines Befehls aussteht.
   */
  hold(durationMs) {
    this._holdUntil = Math.max(this._holdUntil, Date.now() + durationMs);
  }

  /** Hebt `hold` wieder auf; ab jetzt gilt die normale Leerlauf-Abschaltung. */
  release() {
    this._holdUntil = 0;
  }

  /**
   * Stellt sicher, dass die Verbindung offen ist. Wartet sie gerade auf den
   * nächsten Aufbau, wird sofort verbunden. Bei einer Sperre oder fehlender
   * Anmeldung wird nicht verbunden, sondern ein Fehler geworfen.
   */
  async ensureConnected(timeoutMs = 20_000) {
    // Während die Verbindung noch schließt, gilt sie weiter als verbunden; senden lässt sich nichts mehr.
    let closing = this.isConnected;
    if (closing && this._ws?.readyState === WebSocket.OPEN) return;
    const failure = (state) => {
      if (state === STATE.STOPPED) return 'Die Verbindung ist nicht gestartet.';
      if (state === STATE.AUTH_REQUIRED) return 'Keine Verbindung: Die Anmeldung fehlt oder wurde abgelehnt.';
      if (state === STATE.BLOCKED) {
        const until = this.nextAttemptAt ? ` bis ${this.nextAttemptAt.toLocaleTimeString('de-DE')}` : '';
        return `Keine Verbindung: Mercedes hat sie gesperrt${until}.`;
      }
      return null;
    };
    const initial = failure(this.state);
    if (initial) throw new Error(initial);

    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('open', onOpen);
        this.off('state', onState);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const connectNow = () => {
        // Warten mehrere Befehle, hat der erste den Versuch schon gestartet.
        if (this.state !== STATE.WAITING) return;
        this._clearTimer('reconnect');
        this._connectSafely();
      };
      const onState = (state) => {
        if (closing && state === STATE.WAITING) {
          closing = false;
          connectNow();
          return;
        }
        const message = failure(state);
        if (!message) return;
        cleanup();
        reject(new Error(message));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Zeitüberschreitung beim Aufbau der Verbindung.'));
      }, timeoutMs);
      this.on('open', onOpen);
      this.on('state', onState);

      connectNow();
    });
  }

  /** Sendet eine kodierte ClientMessage. */
  send(data) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      throw new Error('Die WebSocket-Verbindung ist nicht geöffnet.');
    }
    this._ws.send(data);
  }

  async _handshakeHeaders() {
    await this._profile.refresh();
    const token = await this._auth.getAccessToken();
    return this._profile.applyWebsocketHeaders({
      Authorization: token,
      'APP-SESSION-ID': this._sessionId,
      'OUTPUT-FORMAT': 'PROTO',
      'X-SessionId': this._sessionId,
      'X-TrackingId': crypto.randomUUID().toUpperCase(),
      'ris-os-name': RIS_OS_NAME,
      'ris-os-version': RIS_OS_VERSION,
      'X-Locale': API_LOCALE,
    });
  }

  async _connect() {
    if (!this._running || this._ws) return;
    const generation = this._generation;
    this._setState(STATE.CONNECTING);

    let headers;
    try {
      headers = await this._handshakeHeaders();
    } catch (error) {
      if (!this._isCurrent(generation)) return;
      this._emitError(error);
      if (error instanceof AuthError) {
        this._schedule(this._options.authRetryMs, STATE.AUTH_REQUIRED);
      } else {
        this._retryCount += 1;
        this._scheduleNetworkRetry(error.retryAfterSeconds);
      }
      return;
    }
    if (!this._isCurrent(generation) || this._ws) return;

    const ws = new this._WebSocket(this._url, {
      headers,
      perMessageDeflate: this._profile.settings.websocketCompression,
      handshakeTimeout: this._options.handshakeTimeoutMs,
    });
    this._ws = ws;
    this._opened = false;
    this._closeReason = null;

    ws.on('open', () => this._onOpen(ws));
    ws.on('message', (data, isBinary) => this._onMessage(ws, data, isBinary));
    ws.on('pong', () => this._onPong(ws));
    ws.on('unexpected-response', (req, res) => {
      this._onRejected(ws, res).catch((error) => {
        this._emitError(error);
        this._scheduleRejectedRetry();
      });
    });
    ws.on('error', (error) => this._onError(ws, error));
    ws.on('close', (code, reason) => this._onClose(ws, code, reason));
  }

  _isCurrent(generation) {
    return this._running && generation === this._generation;
  }

  _onOpen(ws) {
    if (ws !== this._ws) return;
    this._opened = true;
    this._awaitingPong = false;
    this._reloginAttempts = 0;
    this._blockedCount = 0;
    this._setState(STATE.CONNECTED);
    this.emit('open');
    this._armIdleTimer();
    this._armPingTimer();
  }

  _onMessage(ws, data, isBinary) {
    if (ws !== this._ws) return;
    this._awaitingPong = false;
    if (!isBinary) return;
    this._retryCount = 0;
    this._armIdleTimer();
    this._armPingTimer();

    let decoded;
    try {
      decoded = decodePushMessage(data);
    } catch (error) {
      this._emitError(new Error(`Nachricht konnte nicht dekodiert werden: ${error.message}`, { cause: error }));
      return;
    }

    try {
      this.emit('message', { type: decoded.type, message: decoded.message, raw: data });
    } catch (error) {
      // Ein Fehler in einem Listener darf die Bestätigung nicht verhindern.
      this._emitError(error);
    }

    try {
      const acknowledgement = buildAcknowledgement(decoded.type, decoded.message);
      if (acknowledgement && ws.readyState === WebSocket.OPEN) ws.send(acknowledgement);
    } catch (error) {
      this._emitError(new Error(`Bestätigung für ${decoded.type} fehlgeschlagen: ${error.message}`, { cause: error }));
    }
  }

  _onPong(ws) {
    if (ws !== this._ws) return;
    this._awaitingPong = false;
    this._answersPings = true;
  }

  /** Der Server hat den Handshake mit einem HTTP-Status abgelehnt. */
  async _onRejected(ws, res) {
    if (ws !== this._ws) return;
    const status = res.statusCode;
    res.resume();
    this._discard(ws);
    const generation = this._generation;
    this._retryCount += 1;

    if (status !== 429) {
      // 401/403: Das Token wird beim nächsten Versuch erneuert.
      if (status === 401 || status === 403) this._auth.expireAccessToken();
      this._emitError(new Error(`Der Server hat die WebSocket-Verbindung abgelehnt (HTTP ${status}).`));
      this._scheduleRejectedRetry();
      return;
    }

    this._blockedCount += 1;
    let relogin = 'none';
    if (this._auth.canRelogin && this._reloginAttempts < this._options.maxReloginAttempts) {
      // In Europa, Nordamerika und Asien-Pazifik hebt eine neue Anmeldung die Sperre auf.
      try {
        await this._auth.relogin();
        // Wurde inzwischen neu gestartet, zählt das Ergebnis nicht für die neue Verbindung.
        if (!this._isCurrent(generation)) return;
        relogin = 'ok';
        this._reloginAttempts = this._options.maxReloginAttempts;
      } catch (error) {
        if (!this._isCurrent(generation)) return;
        relogin = 'failed';
        this._reloginAttempts += 1;
        this._emitError(error);
      }
    }
    this.emit('blocked', { status, relogin });

    if (this._blockedCount > this._options.blockedRetryLimit) {
      this._blockedCount = 0;
      this._reloginAttempts = 0;
      this._retryCount = 0;
      this._schedule(this._options.blockedPauseMs, STATE.BLOCKED);
    } else {
      this._scheduleRejectedRetry(STATE.BLOCKED);
    }
  }

  _onError(ws, error) {
    if (ws !== this._ws) return;
    this._emitError(error);
  }

  _onClose(ws, code, reason) {
    if (ws !== this._ws) return;
    this._ws = null;
    this._clearTimers();
    const wasOpen = this._opened;
    const closeReason = this._closeReason;
    this._opened = false;
    this._closeReason = null;
    if (wasOpen) this.emit('close', { code, reason: reason?.toString() ?? '' });
    if (!this._running) return;

    if (closeReason === 'idle') {
      this._schedule(this._options.reconnectDelayMs, STATE.WAITING);
    } else {
      this._retryCount += 1;
      this._scheduleNetworkRetry();
    }
  }

  /** Trennt eine Verbindung, ohne dass ihre späteren Ereignisse noch etwas auslösen. */
  _discard(ws) {
    if (this._ws === ws) this._ws = null;
    this._clearTimers();
    ws.removeAllListeners();
    ws.on('error', () => {});
    ws.terminate();
  }

  _armIdleTimer() {
    this._setTimer('idle', this._options.idleTimeoutMs, () => {
      if (this._keepAlive() || Date.now() < this._holdUntil) {
        this._armIdleTimer();
        return;
      }
      this._closeForIdle();
    });
  }

  /**
   * Sendet Pings, solange keine Nachrichten kommen. Bleibt ein Ping bis zum nächsten
   * unbeantwortet, ist die Verbindung tot (z. B. nach einem Netzwechsel) und wird neu
   * aufgebaut; sonst bliebe sie bei eingeschalteter Zündung unbemerkt offen. Das gilt nur für
   * einen Server, der schon einmal geantwortet hat: Ob Mercedes Pings beantwortet, ist nicht
   * dokumentiert, und eine gesunde Verbindung darf daran nicht scheitern.
   */
  _armPingTimer() {
    this._setTimer('ping', this._options.pingIntervalMs, () => {
      const ws = this._ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (this._awaitingPong && this._answersPings) {
          this._emitError(new Error('Die WebSocket-Verbindung antwortet nicht mehr und wird neu aufgebaut.'));
          // Das Ereignis `close` plant den nächsten Versuch.
          ws.terminate();
          return;
        }
        try {
          this._awaitingPong = true;
          ws.ping();
        } catch (error) {
          this._emitError(error);
        }
      }
      this._armPingTimer();
    });
  }

  _closeForIdle() {
    const ws = this._ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    this._closeReason = 'idle';
    this._clearTimer('ping');
    ws.close(1000, 'idle');
    // Antwortet der Server nicht auf das Schließen, wird die Verbindung hart getrennt.
    this._setTimer('close', this._options.closeTimeoutMs, () => ws.terminate());
  }

  /** @param {number|null} [retryAfterSeconds] Wartezeit, die der Fehler mindestens verlangt */
  _scheduleNetworkRetry(retryAfterSeconds = null) {
    const exponent = Math.max(0, this._retryCount - 1);
    const delay = Math.min(this._options.retryBaseMs * 2 ** Math.min(exponent, 20), this._options.retryMaxMs);
    const required = Math.min((retryAfterSeconds ?? 0) * 1000, this._options.blockedPauseMs);
    this._schedule(Math.max(delay, required), STATE.WAITING);
  }

  _scheduleRejectedRetry(state = STATE.WAITING) {
    const count = Math.max(1, this._retryCount);
    const delay = Math.min(this._options.rejectedRetryBaseMs * count * count, this._options.rejectedRetryMaxMs);
    this._schedule(delay, state);
  }

  _schedule(delayMs, state) {
    if (!this._running) return;
    this.nextAttemptAt = new Date(Date.now() + delayMs);
    // Erst der Timer, dann die Meldung: Ein Listener darf ihn durch einen sofortigen Versuch ersetzen.
    this._setTimer('reconnect', delayMs, () => {
      this.nextAttemptAt = null;
      this._connectSafely();
    });
    this._setState(state, { nextAttemptAt: this.nextAttemptAt });
  }

  _setTimer(name, delayMs, callback) {
    this._clearTimer(name);
    this._timers[name] = setTimeout(() => {
      delete this._timers[name];
      callback();
    }, delayMs);
  }

  _clearTimer(name) {
    if (this._timers[name]) {
      clearTimeout(this._timers[name]);
      delete this._timers[name];
    }
  }

  _clearTimers() {
    for (const name of Object.keys(this._timers)) this._clearTimer(name);
  }

  _setState(state, info = {}) {
    if (state !== STATE.WAITING && state !== STATE.BLOCKED && state !== STATE.AUTH_REQUIRED) {
      this.nextAttemptAt = null;
    }
    this.state = state;
    this.emit('state', state, info);
  }

  _emitError(error) {
    this._logger?.debug?.(`WebSocket: ${error.message}`);
    // Ohne Listener würde EventEmitter bei `error` eine Ausnahme werfen.
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }
}

module.exports = { MercedesSocket, STATE, DEFAULTS };
