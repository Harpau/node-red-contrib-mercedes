#!/usr/bin/env node
'use strict';

/**
 * Zeichnet die Live-Nachrichten geschwärzt in `recordings/<Zeit>.jsonl` auf
 * (eine Nachricht je Zeile). VINs werden ersetzt, Standortwerte entfernt.
 *
 * Aufruf: npm run record [-- --seconds=45]
 *   --seconds=N  Dauer der Aufzeichnung (Standard: 45)
 */

const fs = require('node:fs');
const path = require('node:path');
const { createClient, parseArgs, timestamp, run } = require('./common');
const { Redactor } = require('./redact');

run(async () => {
  const args = parseArgs();
  const { client, hasToken } = await createClient({ verbose: Boolean(args.verbose) });
  if (!hasToken) {
    throw new Error('Kein Token gefunden. Bitte zuerst "npm run login" ausführen.');
  }

  const vehicles = await client.getVehicles();
  const redactor = new Redactor(vehicles.map((vehicle) => vehicle.vin));

  const directory = path.join(process.cwd(), 'recordings');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const stream = fs.createWriteStream(file, { mode: 0o600 });

  let count = 0;
  client.on('message', ({ type, data }) => {
    const entry = { time: new Date().toISOString(), ...redactor.message(type, data) };
    stream.write(`${JSON.stringify(entry)}\n`);
    count += 1;
    console.log(`${timestamp()} ${type ?? 'unbekannter Nachrichtentyp'}${entry.data ? '' : ' (Inhalt nicht aufgezeichnet)'}`);
  });
  client.on('state', (state) => console.log(`${timestamp()} Zustand: ${state}`));
  client.on('error', (error) => console.log(`${timestamp()} Fehler: ${error.message}`));

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await client.disconnect();
    await new Promise((resolve) => stream.end(resolve));
    console.log(`${count} Nachricht(en) aufgezeichnet in ${file}`);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const seconds = Number(args.seconds) > 0 ? Number(args.seconds) : 45;
  setTimeout(stop, seconds * 1000);
  console.log(`${timestamp()} Aufzeichnung für ${seconds} s (Region: ${client.region}). Beenden mit Strg+C.`);
  client.connect();
});
