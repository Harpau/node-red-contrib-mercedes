'use strict';

const path = require('node:path');
const { MercedesClient, FileTokenStore, REGIONS } = require('../lib');

const TOKEN_FILE = process.env.MERCEDES_TOKEN_FILE || path.join(process.cwd(), '.mercedes-token.json');

/** Zerlegt `--name` und `--name=wert` aus der Kommandozeile. */
function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match) args[match[1]] = match[2] ?? true;
  }
  return args;
}

/** Kürzt eine VIN für die Ausgabe, z. B. `W1K…1234`. */
function maskVin(vin) {
  if (typeof vin !== 'string' || vin.length < 8) return '…';
  return `${vin.slice(0, 3)}…${vin.slice(-4)}`;
}

function timestamp() {
  return new Date().toLocaleTimeString('de-DE');
}

function createLogger(verbose) {
  const print = (level) => (message) => console.error(`${timestamp()} [${level}] ${message}`);
  return {
    debug: verbose ? print('debug') : () => {},
    info: print('info'),
    warn: print('warn'),
    error: print('error'),
  };
}

/**
 * Erstellt einen Client mit der Token-Datei im aktuellen Verzeichnis.
 * Sind MERCEDES_EMAIL und MERCEDES_PASSWORD gesetzt, kann sich der Client bei
 * abgelaufenem Token oder einer Sperre selbst neu anmelden.
 */
async function createClient({ region, verbose = false } = {}) {
  const tokenStore = new FileTokenStore(TOKEN_FILE);
  const stored = await tokenStore.load();
  const resolvedRegion = region || process.env.MERCEDES_REGION || stored?.region || 'Europe';
  if (!REGIONS.includes(resolvedRegion)) {
    throw new Error(`Unbekannte Region "${resolvedRegion}". Möglich: ${REGIONS.join(', ')}`);
  }

  const { MERCEDES_EMAIL: email, MERCEDES_PASSWORD: password } = process.env;
  const client = new MercedesClient({
    region: resolvedRegion,
    tokenStore,
    credentials: email && password ? async () => ({ email, password }) : null,
    logger: createLogger(verbose),
  });
  const hasToken = await client.init();
  return { client, hasToken, tokenFile: TOKEN_FILE };
}

/** Führt ein Skript aus und beendet den Prozess bei einem Fehler mit verständlicher Meldung. */
function run(main) {
  main().catch((error) => {
    console.error(`Fehler: ${error.message}`);
    if (process.env.DEBUG) console.error(error);
    process.exit(1);
  });
}

module.exports = { TOKEN_FILE, parseArgs, maskVin, timestamp, createLogger, createClient, run };
