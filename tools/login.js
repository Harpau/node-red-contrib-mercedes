#!/usr/bin/env node
'use strict';

/**
 * Meldet am Mercedes-Benz-Konto an und speichert das Token in `.mercedes-token.json`.
 *
 * Aufruf: npm run login [-- --region="North America"]
 *
 * E-Mail und Passwort werden abgefragt; das Passwort wird nicht gespeichert.
 */

const readline = require('node:readline/promises');
const { createClient, parseArgs, run } = require('./common');

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Fragt einen Wert ab, ohne die Eingabe anzuzeigen. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error('Die Passwort-Abfrage braucht ein Terminal. Alternativ MERCEDES_PASSWORD setzen.'));
      return;
    }
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const finish = (callback) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
      callback();
    };
    function onData(chunk) {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish(() => resolve(value));
          return;
        }
        if (char === '\u0003') {
          finish(() => reject(new Error('Abgebrochen.')));
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    }
    stdin.on('data', onData);
  });
}

run(async () => {
  const args = parseArgs();
  const { client, tokenFile } = await createClient({ region: args.region, verbose: Boolean(args.verbose) });

  console.log(`Anmeldung am Mercedes-Benz-Konto (Region: ${client.region})`);
  console.log('Hinweis: Konten mit Zwei-Faktor-Anmeldung funktionieren nicht.\n');

  const email = process.env.MERCEDES_EMAIL || (await ask('E-Mail: '));
  const password = process.env.MERCEDES_PASSWORD || (await askHidden('Passwort (Eingabe wird nicht angezeigt): '));

  await client.login(email, password);

  const validUntil = new Date(client.auth.token.expires_at * 1000).toLocaleTimeString('de-DE');
  console.log(`\nAnmeldung erfolgreich. Das Token liegt in ${tokenFile} (gültig bis ${validUntil}, wird automatisch erneuert).`);
});
