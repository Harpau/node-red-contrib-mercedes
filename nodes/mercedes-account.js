'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { MercedesClient, FileTokenStore, LastKnown, AuthError, REGIONS } = require('../lib');

// So lange gilt die Fahrzeugliste ohne neue Abfrage.
const VEHICLE_MAX_AGE_MS = 5 * 60_000;
const MIN_RECONNECT_SECONDS = 30;
const DEFAULT_RECONNECT_SECONDS = 60;
// Ohne Fahrzeug- und Befehls-Nodes wird die Verbindung erst nach dieser Zeit beendet. Ein
// Deploy schließt Nodes und legt sie neu an; dabei soll sie bestehen bleiben.
const UNUSED_DISCONNECT_MS = 30_000;
// In diesen Zuständen führt ein neu angelegter Konto-Node die Verbindung seines Vorgängers weiter.
const REUSABLE_STATES = new Set(['connected', 'connecting', 'waiting']);
// IDs, die Node-RED vergibt, bestehen nur aus diesen Zeichen.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// In Tests wird hier ein Client mit nachgebildetem Server eingesetzt.
let createClient = (options) => new MercedesClient(options);
let unusedDisconnectMs = UNUSED_DISCONNECT_MS;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Dateiname zu einer Node-ID. Ein importierter Flow kann beliebige IDs mitbringen; eine wie
 * `../flows` darf nicht aus dem Ordner herausführen und wird deshalb durch ihren Hash ersetzt.
 */
const fileNameFor = (id) => (SAFE_ID.test(id) ? id : `id-${sha256(String(id))}`);

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

module.exports = function (RED) {
  /** Verbindungen geschlossener Konto-Nodes, die auf ihren Nachfolger warten; Schlüssel ist die Node-ID. */
  const parked = new Map();
  /** Mercedes-Konto (Region und Benutzer) je Konto-Node, dem dessen Dateien gerade gehören. */
  const current = new Map();

  /**
   * Verbindung zu einem Konto mit allem, was zu ihr gehört. Sie ist vom Konto-Node getrennt,
   * weil sie ihn überlebt: Ein Deploy schließt den Node und legt ihn neu an, und der neue
   * übernimmt die Verbindung, wenn sich das Konto nicht geändert hat.
   */
  function createSession({ id, region, email, password, timeZone, reconnectSeconds }, fingerprint) {
    const hasCredentials = Boolean(email && password);
    const userHash = email ? sha256(email.toLowerCase()) : null;

    // Das Token liegt im Benutzerverzeichnis von Node-RED, damit nicht jeder
    // Neustart eine neue Anmeldung bei Mercedes auslöst.
    const directory = path.join(RED.settings.userDir || process.cwd(), 'mercedes');
    const fileName = fileNameFor(id);
    const file = new FileTokenStore(path.join(directory, `${fileName}.json`));
    // Ist der Konto-Node gelöscht oder auf ein anderes Konto umgestellt, darf eine noch laufende
    // Abfrage nichts mehr ablegen. Bei demselben Konto schon: Ein eben erneuertes Token ginge
    // sonst verloren, und das alte gilt dann nicht mehr.
    const owner = `${region}:${userHash}`;
    const isCurrent = () => current.get(id) === owner;
    const tokenStore = {
      async load() {
        let stored;
        try {
          stored = await file.load();
        } catch (error) {
          if (error.code !== 'CORRUPT') throw error;
          // Etwa nach einem Stromausfall: neu anmelden, statt dauerhaft daran zu scheitern.
          session.node.warn(RED._('mercedes-account.errors.token-unreadable'));
          return null;
        }
        if (!stored) return null;
        // Ein Token gehört zu einem Konto und einer Region. Wurde eines davon
        // geändert, bleibt nur die Geräte-ID erhalten.
        const otherUser = userHash && stored.user && stored.user !== userHash;
        if (otherUser || stored.region !== region) return { deviceGuid: stored.deviceGuid };
        return stored;
      },
      save: async (data) => {
        if (isCurrent()) await file.save({ ...data, user: userHash });
      },
    };

    const session = {
      fingerprint,
      /** Konto-Node, dem die Verbindung gerade gehört; über ihn laufen die Meldungen im Protokoll. */
      node: null,
      subscribers: new Set(),
      /**
       * Verbindungszustand für die Statusanzeige der Nodes. `error` nennt den Grund, aus dem
       * der letzte Verbindungsversuch gescheitert ist.
       */
      connection: { state: 'stopped', error: null, nextAttemptAt: null },
    };

    const logger = {
      debug: (message) => session.node.debug(message),
      info: (message) => session.node.log(message),
      warn: (message) => session.node.warn(message),
    };

    // Fahrzeugliste und Fähigkeiten der Fahrzeuge ändern sich selten. Ihr letzter Stand
    // liegt neben dem Token, damit Befehle und Dialoge auch dann funktionieren, wenn
    // Mercedes diese Abfragen vorübergehend nicht beantwortet, selbst nach einem Neustart.
    const knownFile = new FileTokenStore(path.join(directory, `${fileName}.known.json`));
    const lastKnown = new LastKnown({
      store: {
        // Wie das Token gehört der Stand zu einem Konto und einer Region.
        async load() {
          const stored = await knownFile.load();
          return stored && stored.user === userHash && stored.region === region ? stored : null;
        },
        save: async (data) => {
          if (isCurrent()) await knownFile.save({ ...data, user: userHash, region });
        },
      },
      logger,
    });

    const client = createClient({
      region,
      tokenStore,
      credentials: hasCredentials ? async () => ({ email, password }) : null,
      timeZone,
      logger,
      lastKnown,
      socket: { reconnectDelayMs: reconnectSeconds * 1000 },
    });

    const notify = (method, argument) => {
      for (const subscriber of session.subscribers) {
        try {
          subscriber[method]?.(argument);
        } catch (error) {
          session.node.error(error);
        }
      }
    };

    let lastLogged = null;
    client.on('state', (state, info) => {
      session.connection = {
        state,
        // Der Fehler bleibt stehen, bis wieder eine Verbindung besteht oder sie beendet wird.
        error: state === 'connected' || state === 'stopped' ? null : session.connection.error,
        nextAttemptAt: info?.nextAttemptAt ?? null,
      };
      if (state === 'connected') lastLogged = null;
      notify('connection', session.connection);
    });
    client.on('error', (error) => {
      let message = error.message;
      if (error instanceof AuthError && !hasCredentials && !client.auth.hasToken) {
        message = RED._('mercedes-account.errors.no-credentials');
      }
      // Bei bestehender Verbindung ist noch nichts ausgefallen: Entweder läuft sie weiter,
      // oder sie wird neu aufgebaut. Erst wenn das scheitert, gilt sie als gestört.
      if (session.connection.state !== 'connected') session.connection = { ...session.connection, error: message };
      // Dieselbe Meldung nur einmal protokollieren, solange sie sich wiederholt.
      if (message !== lastLogged) {
        lastLogged = message;
        if (error instanceof AuthError) session.node.error(message);
        else session.node.warn(message);
      }
      notify('connection', session.connection);
    });
    client.on('blocked', ({ relogin }) => {
      // Ein früherer Fehler erklärt die Sperre nicht, nur eine gescheiterte Neuanmeldung.
      if (relogin !== 'failed') session.connection = { ...session.connection, error: null };
      session.node.warn(RED._('mercedes-account.errors.blocked', { relogin }));
    });
    client.on('vehicle', (event) => notify('vehicle', event));

    session.client = client;
    session.lastKnown = lastKnown;
    session.disconnect = () => client.disconnect().catch((error) => session.node.warn(error.message));
    // Wird der Konto-Node gelöscht, verschwinden auch sein Token und der gemerkte Stand.
    session.clearFiles = () => {
      current.delete(id);
      return Promise.all([file.clear(), knownFile.clear()]);
    };
    current.set(id, owner);
    return session;
  }

  /**
   * Ob ein neuer Konto-Node die Verbindung weiterführen darf. Nach einem Fehler oder einer
   * abgelehnten Anmeldung soll ein Deploy es wie bisher sofort neu versuchen. Eine Sperre
   * (HTTP 429) läuft dagegen weiter, denn neue Verbindungsversuche würden sie verlängern.
   */
  function canContinue({ connection, client }) {
    if (client.auth.loginRejected) return false;
    if (connection.state === 'blocked') return true;
    return REUSABLE_STATES.has(connection.state) && !connection.error;
  }

  /** Hält die Verbindung eines geschlossenen Konto-Nodes offen, bis sein Nachfolger sie abholt. */
  function park(id, session) {
    const release = () => {
      clearTimeout(timer);
      RED.events.off('runtime-event', onRuntimeEvent);
      parked.delete(id);
    };
    const end = () => {
      release();
      session.disconnect();
    };
    // Beim Beenden von Node-RED und beim Anhalten der Flows kommt kein Nachfolger. Dasselbe
    // Ereignis meldet jeden Deploy, dann aber mit `deploy: true`.
    const onRuntimeEvent = (event) => {
      if (event?.id === 'runtime-state' && event.payload?.state === 'stop' && !event.payload.deploy) end();
    };
    const timer = setTimeout(end, unusedDisconnectMs);
    // Der Timer allein soll Node-RED nicht am Beenden hindern.
    timer.unref();
    RED.events.on('runtime-event', onRuntimeEvent);
    parked.set(id, { session, release });
  }

  /** Holt eine wartende Verbindung ab. @returns die Verbindung oder null */
  function unpark(id) {
    const entry = parked.get(id);
    if (!entry) return null;
    entry.release();
    return entry.session;
  }

  /**
   * Konfigurations-Node für ein Mercedes-Benz-Konto. Hält eine gemeinsame
   * Verbindung für alle Fahrzeug-Nodes, die ihn verwenden.
   */
  function AccountNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.region = REGIONS.includes(config.region) ? config.region : 'Europe';
    const email = (node.credentials?.email || '').trim();
    const password = node.credentials?.password || '';

    let timeZone = (config.timeZone || '').trim() || undefined;
    if (timeZone && !isValidTimeZone(timeZone)) {
      node.warn(RED._('mercedes-account.errors.invalid-timezone', { timeZone }));
      timeZone = undefined;
    }
    const reconnectSeconds = Math.max(
      MIN_RECONNECT_SECONDS,
      Number(config.reconnectDelay) || DEFAULT_RECONNECT_SECONDS,
    );

    // Alles, was die Verbindung ausmacht. Der Name des Nodes gehört nicht dazu.
    const settings = { id: node.id, region: node.region, email, password, timeZone, reconnectSeconds };
    const fingerprint = sha256(JSON.stringify(settings));

    let session = unpark(node.id);
    // Eine Verbindung, die sich nicht weiterführen lässt, endet, bevor die neue beginnt.
    let previousEnded = null;
    if (session && !(session.fingerprint === fingerprint && canContinue(session))) {
      previousEnded = session.disconnect();
      session = null;
    }
    const continued = session !== null;
    session ??= createSession(settings, fingerprint);

    const subscribers = new Set();
    session.node = node;
    session.subscribers = subscribers;
    node.client = session.client;
    Object.defineProperty(node, 'connection', { enumerable: true, get: () => session.connection });

    let closed = false;
    let unusedTimer = null;
    const disconnectIfUnused = () => {
      clearTimeout(unusedTimer);
      unusedTimer = setTimeout(session.disconnect, unusedDisconnectMs);
      unusedTimer.unref();
    };
    // Kommt nach einem Deploy kein Node mehr hinzu, der das Konto verwendet, endet die Verbindung.
    if (continued) disconnectIfUnused();

    const connect = () => {
      if (!closed && subscribers.size > 0) session.client.connect();
    };

    /**
     * Meldet einen Fahrzeug-Node an. `listener.vehicle(event)` erhält jedes
     * Fahrzeug-Update, `listener.connection(info)` jeden Zustandswechsel.
     * Der erste Abonnent startet die Verbindung. Meldet sich der letzte ab und kommt bald
     * kein neuer hinzu, endet sie wieder.
     * @returns {() => void} Funktion zum Abmelden
     */
    node.subscribe = (listener) => {
      clearTimeout(unusedTimer);
      subscribers.add(listener);
      if (previousEnded) previousEnded.then(connect);
      else connect();
      listener.connection?.(session.connection);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0 && !closed) disconnectIfUnused();
      };
    };

    /**
     * Fahrzeuge des Kontos für die Auswahl im Editor und für Befehle ohne eingetragene
     * VIN. Antwortet Mercedes vorübergehend nicht, gilt die zuletzt bekannte Liste.
     */
    node.getVehicles = async () => {
      const { value } = await session.lastKnown.get(
        'vehicles',
        async () => (await session.client.getVehicles()).map(({ vin, model, licensePlate }) => ({ vin, model, licensePlate })),
        { maxAgeMs: VEHICLE_MAX_AGE_MS, label: 'die Fahrzeugliste' },
      );
      return value;
    };

    node.on('close', function (removed, done) {
      closed = true;
      clearTimeout(unusedTimer);
      subscribers.clear();
      if (!removed && canContinue(session)) {
        park(node.id, session);
        done();
        return;
      }
      session
        .disconnect()
        .then(() => (removed ? session.clearFiles() : undefined))
        .catch((error) => node.warn(error.message))
        .then(() => done());
    });
  }

  RED.nodes.registerType('mercedes-account', AccountNode, {
    credentials: {
      email: { type: 'text' },
      password: { type: 'password' },
    },
  });

  // Fahrzeugliste für die Auswahl im Editor des Fahrzeug-Nodes
  RED.httpAdmin.get(
    '/mercedes/accounts/:id/vehicles',
    RED.auth.needsPermission('mercedes-account.read'),
    async (req, res) => {
      const node = RED.nodes.getNode(req.params.id);
      if (!node || node.type !== 'mercedes-account') {
        res.status(404).json({ error: 'not-deployed' });
        return;
      }
      try {
        res.json(await node.getVehicles());
      } catch (error) {
        res.status(502).json({ error: error.message });
      }
    },
  );

  // Befehle, die ein Fahrzeug annimmt, für die Auswahl im Editor des Befehls-Nodes.
  // Die VIN steht im Rumpf der Anfrage, damit sie in keiner Adresse auftaucht.
  RED.httpAdmin.post(
    '/mercedes/accounts/:id/commands',
    RED.auth.needsPermission('mercedes-account.read'),
    async (req, res) => {
      const node = RED.nodes.getNode(req.params.id);
      if (!node || node.type !== 'mercedes-account') {
        res.status(404).json({ error: 'not-deployed' });
        return;
      }
      try {
        const vehicles = await node.getVehicles();
        let vin = String(req.body?.vin ?? '').trim().toUpperCase();
        if (!vin) {
          // Ohne VIN gilt das Fahrzeug des Kontos, sofern es nur eines gibt.
          if (vehicles.length !== 1) {
            res.status(400).json({ error: vehicles.length === 0 ? 'no-vehicle' : 'vin-required' });
            return;
          }
          vin = vehicles[0].vin;
        } else if (!vehicles.some((vehicle) => vehicle.vin === vin)) {
          res.status(400).json({ error: 'unknown-vin' });
          return;
        }
        res.json({ vin, ...(await node.client.describeCommands(vin)) });
      } catch (error) {
        res.status(502).json({ error: error.message });
      }
    },
  );
};

/** Nur für Tests: ersetzt die Erzeugung des Clients. Ohne Argument gilt wieder der Standard. */
module.exports.setClientFactory = (factory) => {
  createClient = factory ?? ((options) => new MercedesClient(options));
};

/** Nur für Tests: ändert die Zeit bis zum Ende einer ungenutzten Verbindung. */
module.exports.setUnusedDisconnectDelay = (delayMs = UNUSED_DISCONNECT_MS) => {
  unusedDisconnectMs = delayMs;
};
