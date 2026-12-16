#!/usr/bin/env node
'use strict';

/**
 * Sendet einen Befehl an das Fahrzeug.
 *
 * Aufruf:
 *   npm run command -- status                       zeigt, welche Befehle das Fahrzeug annimmt
 *   npm run command -- max-soc 80 [--program=HOME]  setzt die Ladegrenze
 *   npm run command -- charge-program HOME [--max-soc=80] [--auto-unlock=on|off]
 *   npm run command -- precond-start | precond-stop Vorklimatisierung
 *   npm run command -- temperature 21 [--zone=frontLeft]
 *   npm run command -- seats --front-left=on --rear-left=off
 *   npm run command -- departure 07:30 | off        Abfahrtszeit
 *   npm run command -- lock | windows-close | sunroof-close
 *   npm run command -- flash [--seconds=5]          Lichtsignal
 *   npm run command -- alarm-start [--seconds=30] | alarm-stop
 *   npm run command -- interior-protection on|off | tow-protection on|off
 *   npm run command -- battery-conditioning-start | battery-conditioning-stop | charging-stop
 *
 * Optionen:
 *   --vin=<VIN>  Fahrzeug, falls das Konto mehrere hat
 *   --yes        ohne Rückfrage senden
 */

const readline = require('node:readline/promises');
const { createClient, parseArgs, maskVin, timestamp, run } = require('./common');

const USAGE =
  'Aufruf: npm run command -- <status | max-soc <Prozent> | charge-program <Programm> | precond-start | precond-stop | ' +
  'temperature <Grad> | seats --front-left=on ... | departure <Uhrzeit|off> | lock | windows-close | sunroof-close | ' +
  'flash | alarm-start | alarm-stop | interior-protection <on|off> | tow-protection <on|off> | ' +
  'battery-conditioning-start | battery-conditioning-stop | charging-stop>';

// Befehle ohne Angaben: Aufruf → Name des Befehls und Text für die Rückfrage
const SIMPLE = {
  'precond-start': ['preconditioningStart', 'Vorklimatisierung starten'],
  'precond-stop': ['preconditioningStop', 'Vorklimatisierung stoppen'],
  lock: ['lock', 'Fahrzeug verriegeln'],
  'windows-close': ['windowsClose', 'Fenster schließen'],
  'sunroof-close': ['sunroofClose', 'Schiebedach schließen'],
  'alarm-stop': ['alarmStop', 'Alarm stoppen'],
  'battery-conditioning-start': ['batteryConditioningStart', 'Batterie vorkonditionieren'],
  'battery-conditioning-stop': ['batteryConditioningStop', 'Batterie-Vorkonditionierung beenden'],
  'charging-stop': ['chargingStop', 'Laden stoppen'],
};
const SEAT_OPTIONS = { 'front-left': 'frontLeft', 'front-right': 'frontRight', 'rear-left': 'rearLeft', 'rear-right': 'rearRight' };

/** Übersetzt die Kommandozeile in Befehl, Parameter und eine Beschreibung für die Rückfrage. */
function parseCommand(positional, args) {
  const [action, value] = positional;
  if (SIMPLE[action]) return { name: SIMPLE[action][0], params: {}, text: SIMPLE[action][1] };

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
        params: {
          program: value,
          maxSoc: args['max-soc'] === undefined ? undefined : Number(args['max-soc']),
          autoUnlock: args['auto-unlock'],
        },
        text:
          `Ladeprogramm ${value} wählen` +
          (args['max-soc'] ? ` (Ladegrenze ${args['max-soc']} %)` : '') +
          (args['auto-unlock'] ? ` (Ladekabel automatisch entriegeln: ${args['auto-unlock']})` : ''),
      };
    case 'temperature':
      return {
        name: 'temperature',
        params: { temperature: args.zone ? { [args.zone]: value } : value },
        text: `Temperatur auf ${value} °C setzen (${args.zone ?? 'vordere Zonen'})`,
      };
    case 'seats': {
      const seats = {};
      for (const [option, seat] of Object.entries(SEAT_OPTIONS)) if (args[option] !== undefined) seats[seat] = args[option];
      const list = Object.entries(seats).map(([seat, state]) => `${seat}: ${state}`).join(', ');
      return { name: 'preconditioningSeats', params: { seats }, text: `Sitzheizung der Vorklimatisierung einstellen (${list || 'keine Angabe'})` };
    }
    case 'departure':
      return {
        name: 'departureTime',
        params: { time: value },
        text: value === 'off' ? 'Abfahrtszeit abschalten' : `Abfahrtszeit auf ${value} Uhr stellen`,
      };
    case 'flash':
      return { name: 'flashLights', params: { duration: args.seconds }, text: `Lichtsignal geben${args.seconds ? ` (${args.seconds} s)` : ''}` };
    case 'alarm-start':
      return { name: 'alarmStart', params: { duration: args.seconds }, text: `Alarm auslösen${args.seconds ? ` (${args.seconds} s)` : ''}` };
    case 'interior-protection':
      return { name: 'interiorProtection', params: { enabled: value }, text: `Innenraumschutz schalten: ${value}` };
    case 'tow-protection':
      return { name: 'towProtection', params: { enabled: value }, text: `Abschleppschutz schalten: ${value}` };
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
  // Das Fahrzeug meldet einen geänderten Wert meist schon vor der Bestätigung.
  let reported = false;
  client.connect();

  try {
    // Der vollständige Zustand kommt gleich nach dem Verbindungsaufbau; erst danach zählen Änderungen.
    client.on('vehicle', ({ fullUpdate }) => {
      if (!fullUpdate) reported = true;
    });
    const result = await client.executeCommand(vehicle.vin, command.name, command.params);
    log(`Bestätigt (${result.state}).`);

    // Hat das Fahrzeug noch nichts gemeldet, kurz darauf warten.
    if (!reported) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 15_000);
        client.once('vehicle', () => {
          clearTimeout(timer);
          setTimeout(resolve, 500);
        });
      });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const ev = client.getEvState(vehicle.vin);
    const yesNo = (value) => (value === null ? '–' : value ? 'ja' : 'nein');
    if (ev) {
      log(
        `Fahrzeug meldet: Ladegrenze ${ev.maxSoc ?? '–'} %, Programm ${ev.selectedChargeProgram ?? '–'}, ` +
          `verriegelt ${yesNo(ev.locked)}, gesichert ${yesNo(ev.secured)}, Vorklimatisierung läuft ${yesNo(ev.preconditioningActive)}`,
      );
      const temperatures = Object.entries(ev.targetTemperature).map(([zone, degrees]) => `${zone} ${degrees} °C`);
      const departure = ev.departureTime ?? (ev.departureTimeMode === 'INACTIVE' ? 'aus' : '–');
      log(
        `Temperatur ${temperatures.join(', ') || '–'}, Abfahrtszeit ${departure}, ` +
          `Innenraumschutz gewählt ${yesNo(ev.interiorProtectionSelected)}, Abschleppschutz gewählt ${yesNo(ev.towProtectionSelected)}`,
      );
    }
  } finally {
    await client.disconnect();
  }
  process.exit(0);
});
