#!/usr/bin/env node
'use strict';

/**
 * Öffnet die Live-Verbindung und zeigt die eingehenden Nachrichten.
 *
 * Aufruf: npm run listen [-- --seconds=120] [-- --json] [-- --raw] [-- --full] [-- --verbose]
 *   --seconds=N  nach N Sekunden beenden (sonst mit Strg+C)
 *   --json       den normalisierten Fahrzeugzustand als JSON ausgeben
 *   --raw        jede Nachricht vollständig als JSON ausgeben
 *   --full       VINs ungekürzt ausgeben
 */

const { createClient, parseArgs, maskVin, timestamp, run } = require('./common');

/** Fasst den Stand eines Fahrzeugs in einer Zeile zusammen. */
function describe(ev) {
  const show = (value, unit = '') => (value === null ? '–' : `${value}${unit}`);
  const parts = [
    `SOC ${show(ev.soc, ' %')} (max. ${show(ev.maxSoc, ' %')})`,
    `Reichweite ${show(ev.rangeKm, ' km')}`,
    `Status ${show(ev.chargingStatus)}`,
    ev.pluggedIn === null ? 'Kabel unbekannt' : ev.pluggedIn ? 'Kabel steckt' : 'kein Kabel',
  ];
  if (ev.chargingActive) parts.push(`lädt mit ${show(ev.chargingPowerKw, ' kW')}`);
  if (ev.endOfCharge) {
    const time = new Date(ev.endOfCharge).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
    parts.push(`Ladeende ${time} (noch ${ev.minutesRemaining} min)`);
  }
  if (ev.locked !== null) parts.push(ev.locked ? 'verriegelt' : 'entriegelt');
  const open = [
    ['Türen', ev.doorsClosed],
    ['Fenster', ev.windowsClosed],
    ['Schiebedach', ev.sunroofClosed],
    ['Kofferraum', ev.trunkClosed],
    ['Motorhaube', ev.hoodClosed],
  ]
    .filter(([, closed]) => closed === false)
    .map(([name]) => name);
  if (open.length > 0) parts.push(`offen: ${open.join(', ')}`);
  else if (ev.secured) parts.push('alles zu');
  return parts.join(', ');
}

run(async () => {
  const args = parseArgs();
  const { client, hasToken } = await createClient({ verbose: Boolean(args.verbose) });
  if (!hasToken) {
    throw new Error('Kein Token gefunden. Bitte zuerst "npm run login" ausführen.');
  }
  const vin = (value) => (args.full ? value : maskVin(value));
  const log = (text) => console.log(`${timestamp()} ${text}`);

  client.on('state', (state, info) => {
    const next = info?.nextAttemptAt ? ` (nächster Versuch ${info.nextAttemptAt.toLocaleTimeString('de-DE')})` : '';
    log(`Zustand: ${state}${next}`);
  });
  client.on('blocked', ({ relogin }) => {
    log(`Mercedes lehnt die Verbindung mit HTTP 429 ab (Neuanmeldung: ${relogin}).`);
  });
  client.on('error', (error) => log(`Fehler: ${error.message}`));

  client.on('message', ({ type, data }) => {
    if (args.raw) log(`${type}\n${JSON.stringify(data, null, 2)}`);
    else if (type === 'assigned_vehicles') log(`assigned_vehicles: ${(data.vins ?? []).map(vin).join(', ')}`);
    else if (type !== 'vepUpdates' && type !== 'vehicle_status_updates') log(type ?? 'unbekannter Nachrichtentyp');
  });

  client.on('vehicle', ({ ev, state, changedKeys, fullUpdate }) => {
    const kind = fullUpdate ? 'vollständig' : `Teilupdate: ${changedKeys.join(', ') || 'keine Änderung'}`;
    log(`${vin(ev.vin)} [${state.format === 'vep' ? 'vepUpdates' : 'vehicle_status_updates'}, ${kind}]`);
    if (args.json) console.log(JSON.stringify({ ...ev, vin: vin(ev.vin) }, null, 2));
    else log(`  ${describe(ev)}`);
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await client.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const seconds = Number(args.seconds);
  if (Number.isFinite(seconds) && seconds > 0) setTimeout(stop, seconds * 1000);

  log(`Verbinde (Region: ${client.region}). Beenden mit Strg+C.`);
  client.connect();
});
