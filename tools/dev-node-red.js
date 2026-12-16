#!/usr/bin/env node
'use strict';

/**
 * Startet eine lokale Node-RED-Testinstanz mit den Nodes dieses Projekts.
 *
 * Aufruf: npm run dev        → http://127.0.0.1:18801
 *         PORT=18802 npm run dev
 *
 * Das Benutzerverzeichnis `.node-red-dev/` wird beim ersten Start angelegt und ist
 * von Git ausgenommen, weil dort Flows, Zugangsdaten und Token der Testinstanz
 * liegen. Das Paket wird per `npm install` als Verknüpfung eingebunden, so wie es
 * auch in einer echten Installation geladen wird.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const userDir = path.join(root, '.node-red-dev');
// Name dieses Pakets, auch mit npm-Bereich (@bereich/name)
const packageName = require('../package.json').name;

const SETTINGS = `// Einstellungen der lokalen Testinstanz, erzeugt von tools/dev-node-red.js
module.exports = {
  uiPort: Number(process.env.PORT) || 18801,
  uiHost: '127.0.0.1',
  userDir: __dirname,
  flowFile: 'flows.json',
  credentialSecret: 'nur-fuer-die-lokale-entwicklung',
  logging: { console: { level: 'info', metrics: false, audit: false } },
  editorTheme: { tours: false, projects: { enabled: false } },
};
`;

const PACKAGE = {
  name: 'mercedes-node-red-dev',
  private: true,
  description: 'Benutzerverzeichnis der lokalen Node-RED-Testinstanz',
  dependencies: { [packageName]: 'file:..' },
};

function writeIfMissing(file, content) {
  const target = path.join(userDir, file);
  if (!fs.existsSync(target)) fs.writeFileSync(target, content);
}

fs.mkdirSync(userDir, { recursive: true });
writeIfMissing('settings.js', SETTINGS);
writeIfMissing('package.json', `${JSON.stringify(PACKAGE, null, 2)}\n`);
writeIfMissing('flows.json', fs.readFileSync(path.join(root, 'examples', 'vehicle-state.json'), 'utf8'));

// Nach einer Umbenennung des Pakets zeigt die Verknüpfung noch auf den alten Namen.
const packageFile = path.join(userDir, 'package.json');
const userPackage = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
if (userPackage.dependencies?.[packageName] !== 'file:..') {
  const others = Object.entries(userPackage.dependencies ?? {}).filter(([, source]) => source !== 'file:..');
  userPackage.dependencies = { ...Object.fromEntries(others), [packageName]: 'file:..' };
  fs.writeFileSync(packageFile, `${JSON.stringify(userPackage, null, 2)}\n`);
}

if (!fs.existsSync(path.join(userDir, 'node_modules', ...packageName.split('/')))) {
  const result = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: userDir, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const child = spawn(
  process.execPath,
  [require.resolve('node-red/red.js'), '--settings', path.join(userDir, 'settings.js')],
  { stdio: 'inherit' },
);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code) => process.exit(code ?? 0));
