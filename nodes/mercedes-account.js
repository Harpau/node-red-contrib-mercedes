'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { MercedesClient, FileTokenStore, LastKnown, AuthError, REGIONS } = require('../lib');

// So lange gilt die Fahrzeugliste ohne neue Abfrage.
const VEHICLE_MAX_AGE_MS = 5 * 60_000;
const MIN_RECONNECT_SECONDS = 30;
const DEFAULT_RECONNECT_SECONDS = 60;
// Ohne Fahrzeug- und Befehls-Nodes wird die Verbindung erst nach dieser Zeit beendet. Ein
// Deploy schließt geänderte Nodes und legt sie neu an; dabei soll sie bestehen bleiben.
const UNUSED_DISCONNECT_MS = 30_000;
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
    const hasCredentials = Boolean(email && password);
    const userHash = email ? sha256(email.toLowerCase()) : null;

    let timeZone = (config.timeZone || '').trim() || undefined;
    if (timeZone && !isValidTimeZone(timeZone)) {
      node.warn(RED._('mercedes-account.errors.invalid-timezone', { timeZone }));
      timeZone = undefined;
    }
    const reconnectSeconds = Math.max(
      MIN_RECONNECT_SECONDS,
      Number(config.reconnectDelay) || DEFAULT_RECONNECT_SECONDS,
    );

    // Das Token liegt im Benutzerverzeichnis von Node-RED, damit nicht jeder
    // Neustart und jedes Deploy eine neue Anmeldung bei Mercedes auslöst.
    const directory = path.join(RED.settings.userDir || process.cwd(), 'mercedes');
    const fileName = fileNameFor(node.id);
    const file = new FileTokenStore(path.join(directory, `${fileName}.json`));
    const tokenStore = {
      async load() {
        const stored = await file.load();
        if (!stored) return null;
        // Ein Token gehört zu einem Konto und einer Region. Wurde eines davon
        // geändert, bleibt nur die Geräte-ID erhalten.
        const otherUser = userHash && stored.user && stored.user !== userHash;
        if (otherUser || stored.region !== node.region) return { deviceGuid: stored.deviceGuid };
        return stored;
      },
      save: (data) => file.save({ ...data, user: userHash }),
    };

    const logger = {
      debug: (message) => node.debug(message),
      info: (message) => node.log(message),
      warn: (message) => node.warn(message),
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
          return stored && stored.user === userHash && stored.region === node.region ? stored : null;
        },
        save: (data) => knownFile.save({ ...data, user: userHash, region: node.region }),
      },
      logger,
    });

    node.client = createClient({
      region: node.region,
      tokenStore,
      credentials: hasCredentials ? async () => ({ email, password }) : null,
      timeZone,
      logger,
      lastKnown,
      socket: { reconnectDelayMs: reconnectSeconds * 1000 },
    });

    /**
     * Verbindungszustand für die Statusanzeige der Nodes. `error` nennt den Grund, aus dem
     * der letzte Verbindungsversuch gescheitert ist.
     */
    node.connection = { state: 'stopped', error: null, nextAttemptAt: null };
    const subscribers = new Set();
    let unusedTimer = null;
    let closed = false;
    const notify = (method, argument) => {
      for (const subscriber of subscribers) {
        try {
          subscriber[method]?.(argument);
        } catch (error) {
          node.error(error);
        }
      }
    };

    let lastLogged = null;
    node.client.on('state', (state, info) => {
      node.connection = {
        state,
        // Der Fehler bleibt stehen, bis wieder eine Verbindung besteht oder sie beendet wird.
        error: state === 'connected' || state === 'stopped' ? null : node.connection.error,
        nextAttemptAt: info?.nextAttemptAt ?? null,
      };
      if (state === 'connected') lastLogged = null;
      notify('connection', node.connection);
    });
    node.client.on('error', (error) => {
      let message = error.message;
      if (error instanceof AuthError && !hasCredentials && !node.client.auth.hasToken) {
        message = RED._('mercedes-account.errors.no-credentials');
      }
      // Bei bestehender Verbindung ist noch nichts ausgefallen: Entweder läuft sie weiter,
      // oder sie wird neu aufgebaut. Erst wenn das scheitert, gilt sie als gestört.
      if (node.connection.state !== 'connected') node.connection = { ...node.connection, error: message };
      // Dieselbe Meldung nur einmal protokollieren, solange sie sich wiederholt.
      if (message !== lastLogged) {
        lastLogged = message;
        if (error instanceof AuthError) node.error(message);
        else node.warn(message);
      }
      notify('connection', node.connection);
    });
    node.client.on('blocked', ({ relogin }) => {
      node.warn(RED._('mercedes-account.errors.blocked', { relogin }));
    });
    node.client.on('vehicle', (event) => notify('vehicle', event));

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
      if (subscribers.size === 1) node.client.connect();
      listener.connection?.(node.connection);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size > 0 || closed) return;
        clearTimeout(unusedTimer);
        unusedTimer = setTimeout(() => {
          node.client.disconnect().catch((error) => node.warn(error.message));
        }, unusedDisconnectMs);
        // Der Timer allein soll Node-RED nicht am Beenden hindern.
        unusedTimer.unref();
      };
    };

    /**
     * Fahrzeuge des Kontos für die Auswahl im Editor und für Befehle ohne eingetragene
     * VIN. Antwortet Mercedes vorübergehend nicht, gilt die zuletzt bekannte Liste.
     */
    node.getVehicles = async () => {
      const { value } = await lastKnown.get(
        'vehicles',
        async () => (await node.client.getVehicles()).map(({ vin, model, licensePlate }) => ({ vin, model, licensePlate })),
        { maxAgeMs: VEHICLE_MAX_AGE_MS, label: 'die Fahrzeugliste' },
      );
      return value;
    };

    node.on('close', function (removed, done) {
      closed = true;
      clearTimeout(unusedTimer);
      subscribers.clear();
      Promise.resolve()
        .then(() => node.client.disconnect())
        // Wird der Node gelöscht, verschwinden auch sein Token und der gemerkte Stand.
        .then(() => (removed ? Promise.all([file.clear(), knownFile.clear()]) : undefined))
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
