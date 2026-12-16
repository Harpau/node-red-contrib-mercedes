#!/usr/bin/env node
'use strict';

/**
 * Sendet einen Befehl an das Fahrzeug.
 *
 * Aufruf:
 *   npm run command -- status                      zeigt, welche Befehle das Fahrzeug annimmt
 *   npm run command -- max-soc 80 [--program=HOME] setzt die Ladegrenze
 *   npm run command -- charge-program HOME [--max-soc=80]
 *   npm run command -- precond-start               startet die Vorklimatisierung
 *   npm run command -- precond-stop                stoppt die Vorklimatisierung
 *
 * Optionen:
 *   --vin=<VIN>  Fahrzeug, falls das Konto mehrere hat
 *   --yes        ohne Rückfrage senden
 */

const readline = require('node:readline/promises');
const { createClient, parseArgs, maskVin, timestamp, run } = require('./common');

const USAGE = 'Aufruf: npm run command -- <status | max-soc <Prozent> | charge-program <Programm> | precond-start | precond-stop>';

/** Übersetzt die Kommandozeile in Befehl, Parameter und eine Beschreibung für die Rückfrage. */
function parseCommand(positional, args) {
  const [action, value] = positional;
  switch (action) {
    case 'max-soc':
      return {
        name: 'maxSoc',
        params: { value: value === undefined ? undefined : Number(value), program: args.program },
        text: `Ladegrenze auf ${value} % setzen${args.program ? ` (Programm ${args.program})` : ''}`,
      };
    case 'charge-program':
      return {
        name: 'chargeProgram',
        params: { program: value, maxSoc: args['max-soc'] === undefined ? undefined : Number(args['max-soc']) },
        text: `Ladeprogramm ${value} wählen${args['max-soc'] ? ` (Ladegrenze ${args['max-soc']} %)` : ''}`,
      };
    case 'precond-start':
      return { name: 'preconditioningStart', params: {}, text: 'Vorklimatisierung starten' };
    case 'precond-stop':
      return { name: 'preconditioningStop', params: {}, text: 'Vorklimatisierung stoppen' };
    default:
      return null;
  }
}

async function confirm(question) {
  if (!process.stdin.isTTY) {
    throw new Error('Die Rückfrage braucht ein Terminal. Mit --yes wird ohne Rückfrage gesendet.');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(j|ja|y|yes)$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

run(async () => {
  const args = parseArgs();
  const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  const command = parseCommand(positional, args);
  if (!command && positional[0] !== 'status') throw new Error(USAGE);

  const { client, hasToken } = await createClient({ verbose: Boolean(args.verbose) });
  if (!hasToken) {
    throw new Error('Kein Token gefunden. Bitte zuerst "npm run login" ausführen.');
  }

  const vehicles = await client.getVehicles();
  const wanted = typeof args.vin === 'string' ? args.vin.toUpperCase() : null;
  const vehicle = wanted ? vehicles.find((entry) => entry.vin === wanted) : vehicles.length === 1 ? vehicles[0] : null;
  if (!vehicle) {
    throw new Error(
      wanted
        ? 'Die angegebene VIN gehört nicht zu diesem Konto.'
        : 'Das Konto hat nicht genau ein Fahrzeug. Bitte mit --vin=<VIN> wählen.',
    );
  }
  const label = `${maskVin(vehicle.vin)}${vehicle.model ? ` (${vehicle.model})` : ''}`;

  if (!command) {
    const available = await client.getAvailableCommands(vehicle.vin);
    console.log(`${label} nimmt diese Befehle an: ${available.join(', ') || 'keine'}`);
    return;
  }

  console.log(`Fahrzeug: ${label}`);
  console.log(`Befehl:   ${command.text}`);
  if (!args.yes && !(await confirm('Jetzt an das Fahrzeug senden? [j/N] '))) {
    console.log('Abgebrochen, es wurde nichts gesendet.');
    return;
  }

  const log = (text) => console.log(`${timestamp()} ${text}`);
  client.on('error', (error) => log(`Fehler: ${error.message}`));
  client.on('command', ({ state }) => log(`Status: ${state}`));
  client.connect();

  try {
    const result = await client.executeCommand(vehicle.vin, command.name, command.params);
    log(`Bestätigt (${result.state}).`);

    // Kurz warten, ob das Fahrzeug die Änderung schon meldet.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      client.once('vehicle', () => {
        clearTimeout(timer);
        setTimeout(resolve, 500);
      });
    });
    const ev = client.getEvState(vehicle.vin);
    if (ev) log(`Fahrzeug meldet: Ladegrenze ${ev.maxSoc ?? '–'} %, Programm ${ev.selectedChargeProgram ?? '–'}`);
  } finally {
    await client.disconnect();
  }
  process.exit(0);
});
