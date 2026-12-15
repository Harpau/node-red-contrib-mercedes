#!/usr/bin/env node
'use strict';

/**
 * Listet die Fahrzeuge des Kontos auf.
 *
 * Aufruf: npm run vehicles [-- --full] [-- --raw]
 *   --full  VIN und Kennzeichen ungekürzt ausgeben
 *   --raw   Rohdaten der Fahrzeugübersicht als JSON ausgeben (enthält persönliche Daten)
 */

const { createClient, parseArgs, maskVin, run } = require('./common');

run(async () => {
  const args = parseArgs();
  const { client, hasToken } = await createClient({ verbose: Boolean(args.verbose) });
  if (!hasToken) {
    throw new Error('Kein Token gefunden. Bitte zuerst "npm run login" ausführen.');
  }

  if (args.raw) {
    console.log(JSON.stringify(await client.rest.getMasterData(), null, 2));
    return;
  }

  const vehicles = await client.getVehicles();
  if (vehicles.length === 0) {
    console.log('Dem Konto sind keine Fahrzeuge zugeordnet.');
    return;
  }
  console.log(`${vehicles.length} Fahrzeug(e):`);
  for (const vehicle of vehicles) {
    const vin = args.full ? vehicle.vin : maskVin(vehicle.vin);
    const plate = vehicle.licensePlate ? (args.full ? vehicle.licensePlate : '(Kennzeichen vorhanden)') : '(kein Kennzeichen)';
    const role = vehicle.isOwner === true ? 'Besitzer' : vehicle.isOwner === false ? 'Mitnutzer' : '';
    console.log(`  ${vin}  ${vehicle.model || '(Modell unbekannt)'}  ${plate}  ${role}`.trimEnd());
  }
});
