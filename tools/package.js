#!/usr/bin/env node
'use strict';

/**
 * Baut das Installationspaket (.tgz) für die Palettenverwaltung von Node-RED.
 *
 * Aufruf: npm run package   → dist/<name>-<version>.tgz
 *
 * Die Datei lässt sich in Node-RED unter "Palette verwalten → Installieren" über
 * die Upload-Schaltfläche einspielen. Sie enthält dieselben Dateien, die auch
 * `npm publish` veröffentlichen würde. `dist/` ist von Git ausgenommen.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

const result = spawnSync('npm', ['pack', '--pack-destination', dist, '--json'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
if (result.status !== 0) {
  process.stderr.write(result.stderr || 'npm pack ist fehlgeschlagen.\n');
  process.exit(result.status ?? 1);
}

const [info] = JSON.parse(result.stdout);
// npm legt Pakete mit Bereichsnamen (@bereich/name) als bereich-name-<version>.tgz ab.
const filename = info.filename.replace(/^@/, '').replace('/', '-');
console.log(`Paket: ${path.join('dist', filename)} (${info.files.length} Dateien, ${Math.round(info.size / 1024)} kB)`);
