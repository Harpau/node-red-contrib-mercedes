'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LastKnown, isTemporary } = require('../lib/last-known');
const { ApiError, AuthError, RateLimitedError, TemporaryError } = require('../lib/errors');
const { createMemoryStore } = require('./helpers');

const HOUR = 3_600_000;
const serverError = () => new ApiError('Aufruf fehlgeschlagen (HTTP 502)', 502);

/** Abruf, dessen Ergebnis sich je Aufruf festlegen lässt; ein Error als Ergebnis wird geworfen. */
function createSource(...results) {
  const source = async (previous) => {
    source.previous.push(previous);
    const result = results.length > 1 ? results.shift() : results[0];
    if (result instanceof Error) throw result;
    return result;
  };
  source.previous = [];
  source.calls = () => source.previous.length;
  return source;
}

function createLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

test('vorübergehend sind Netzwerkfehler, Drosselung und Serverfehler, nicht aber Ablehnungen', () => {
  assert.equal(isTemporary(new TemporaryError('Verbindung fehlgeschlagen')), true);
  assert.equal(isTemporary(new RateLimitedError('HTTP 429', 60)), true);
  assert.equal(isTemporary(new ApiError('HTTP 502', 502)), true);
  assert.equal(isTemporary(new ApiError('HTTP 500', 500)), true);
  assert.equal(isTemporary(new ApiError('HTTP 401', 401)), false);
  assert.equal(isTemporary(new ApiError('HTTP 404', 404)), false);
  assert.equal(isTemporary(new AuthError('Anmeldung nötig')), false);
  assert.equal(isTemporary(new Error('Programmfehler')), false);
});

test('ein Wert gilt für die angegebene Zeit und wird danach neu abgerufen', async () => {
  const known = new LastKnown();
  const source = createSource('eins', 'zwei');

  const first = await known.get('wert', source, { maxAgeMs: HOUR });
  const second = await known.get('wert', source, { maxAgeMs: HOUR });
  assert.deepEqual([first.value, second.value], ['eins', 'eins']);
  assert.equal(first.stale, false);
  assert.ok(Math.abs(first.time - Date.now()) < 1000);
  assert.equal(source.calls(), 1);

  // Ohne Geltungsdauer wird jedes Mal neu abgerufen; der Abruf erfährt den bisherigen Wert.
  const third = await known.get('wert', source);
  assert.equal(third.value, 'zwei');
  assert.deepEqual(source.previous, [undefined, 'eins']);
});

test('scheitert der Abruf vorübergehend, gilt der zuletzt bekannte Stand', async () => {
  const logger = createLogger();
  const known = new LastKnown({ logger });
  const source = createSource('alt', serverError(), new TemporaryError('Verbindung fehlgeschlagen'), 'neu', serverError());
  const ask = () => known.get('wert', source, { label: 'die Fahrzeugliste' });

  const first = await ask();
  const second = await ask();
  const third = await ask();

  assert.deepEqual(second, { value: 'alt', time: first.time, stale: true });
  assert.deepEqual(third, { value: 'alt', time: first.time, stale: true });
  // Je Störung nur eine Warnung
  assert.deepEqual(logger.warnings, ['Aufruf fehlgeschlagen (HTTP 502). Für die Fahrzeugliste gilt der zuletzt bekannte Stand.']);

  // Antwortet der Server wieder, gilt der neue Wert; die nächste Störung wird wieder gemeldet.
  assert.deepEqual({ ...(await ask()), time: 0 }, { value: 'neu', time: 0, stale: false });
  assert.equal((await ask()).value, 'neu');
  assert.equal(logger.warnings.length, 2);
});

test('ohne bekannten Stand und bei anderen Fehlern wird der Fehler weitergereicht', async () => {
  const known = new LastKnown();

  await assert.rejects(known.get('wert', createSource(serverError())), /HTTP 502/);

  await known.get('wert', createSource('alt'));
  // Eine Ablehnung ist eine Auskunft und kein Anlass, den alten Stand zu verwenden.
  await assert.rejects(known.get('wert', createSource(new ApiError('HTTP 403', 403))), /HTTP 403/);
  await assert.rejects(known.get('wert', createSource(new Error('Programmfehler'))), /Programmfehler/);
  // Der alte Stand bleibt für die nächste Störung erhalten.
  assert.equal((await known.get('wert', createSource(serverError()))).value, 'alt');
});

test('ein verworfener Wert wird neu abgerufen und bleibt bis dahin der Rückfall', async () => {
  const known = new LastKnown();
  const source = createSource('alt', serverError(), 'neu');
  const ask = () => known.get('wert', source, { maxAgeMs: HOUR });

  await ask();
  known.invalidate('wert');

  assert.deepEqual([(await ask()).value, (await ask()).value, (await ask()).value], ['alt', 'neu', 'neu']);
  assert.equal(source.calls(), 3);
});

test('wird ein Wert während des Abrufs verworfen, gilt die Antwort nicht als frisch', async () => {
  const known = new LastKnown();
  let answerFirst;
  const source = createSource(new Promise((resolve) => (answerFirst = resolve)), 'neu');
  const ask = () => known.get('wert', source, { maxAgeMs: HOUR });

  const first = ask();
  await new Promise((resolve) => setImmediate(resolve));
  known.invalidate('wert');
  // Wer erst danach fragt, bekommt schon die neue Antwort, und sie bleibt die gültige.
  assert.equal((await ask()).value, 'neu');
  answerFirst('überholt');
  await first;
  assert.equal((await ask()).value, 'neu');
  assert.equal(source.calls(), 2);
});

test('mit einer Ablage bleibt der Stand über einen Neustart erhalten', async () => {
  const store = createMemoryStore();
  const before = new LastKnown({ store });
  const first = await before.get('fahrzeuge', createSource([{ vin: 'A' }]));
  await before.get('zahl', createSource(7));

  assert.deepEqual(store.data, { entries: { fahrzeuge: { time: first.time, value: [{ vin: 'A' }] }, zahl: store.data.entries.zahl } });

  // Neuer Prozess mit derselben Ablage: innerhalb der Geltungsdauer ohne Abruf, ...
  const fresh = new LastKnown({ store });
  const source = createSource(serverError());
  assert.deepEqual(await fresh.get('fahrzeuge', source, { maxAgeMs: HOUR }), { value: [{ vin: 'A' }], time: first.time, stale: false });
  assert.equal(source.calls(), 0);

  // ... danach mit Abruf, und bei einer Störung als Rückfall.
  const later = new LastKnown({ store });
  assert.deepEqual(await later.get('fahrzeuge', source), { value: [{ vin: 'A' }], time: first.time, stale: true });
  assert.equal(source.calls(), 1);
});

test('ein vor dem Einlesen der Ablage verworfener Wert gilt nicht als frisch', async () => {
  const store = createMemoryStore({ entries: { wert: { time: Date.now(), value: 'alt' } } });
  const known = new LastKnown({ store });
  known.invalidate('wert');

  assert.equal((await known.get('wert', createSource('neu'), { maxAgeMs: HOUR })).value, 'neu');
});

test('eine unlesbare oder fremde Ablage zählt als leer, ein Schreibfehler stört nicht', async () => {
  const logger = createLogger();
  const broken = {
    load: async () => {
      throw new Error('beschädigt');
    },
    save: async () => {
      throw new Error('Platte voll');
    },
  };
  const known = new LastKnown({ store: broken, logger });

  assert.equal((await known.get('wert', createSource('neu'))).value, 'neu');
  assert.equal(logger.warnings.length, 2);
  assert.match(logger.warnings[0], /nicht lesbar/);
  assert.match(logger.warnings[1], /Platte voll/);
  await assert.rejects(new LastKnown({ store: broken }).get('wert', createSource(serverError())), /HTTP 502/);

  // Einträge ohne Zeitpunkt oder Wert werden übergangen.
  const odd = new LastKnown({ store: createMemoryStore({ entries: { a: { value: 1 }, b: { time: 5 }, c: null } }) });
  await assert.rejects(odd.get('a', createSource(serverError())), /HTTP 502/);
  await assert.rejects(odd.get('b', createSource(serverError())), /HTTP 502/);
  await assert.rejects(odd.get('c', createSource(serverError())), /HTTP 502/);
});

test('gleichzeitige Abfragen desselben Werts teilen sich einen Abruf', async () => {
  const known = new LastKnown();
  let calls = 0;
  const slow = async () => {
    const number = (calls += 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return number;
  };

  const results = await Promise.all([known.get('wert', slow), known.get('wert', slow), known.get('anderer', slow)]);

  assert.deepEqual(results.map((result) => result.value), [1, 1, 2]);
  // Danach ist der Weg für einen neuen Abruf wieder frei.
  assert.equal((await known.get('wert', slow)).value, 3);
});

test('ein Wert, der dem Aufrufer nicht reicht, wird vor Ablauf der Zeit neu abgerufen', async () => {
  const known = new LastKnown();
  const source = createSource({ part: true }, serverError(), { part: false });
  const accept = (value) => !value.part;

  await known.get('wert', source, { maxAgeMs: HOUR });
  // Ohne besondere Ansprüche gilt der bekannte Wert.
  assert.deepEqual((await known.get('wert', source, { maxAgeMs: HOUR })).value, { part: true });
  assert.equal(source.calls(), 1);

  // Scheitert der neue Abruf, bleibt er der Rückfall.
  const during = await known.get('wert', source, { maxAgeMs: HOUR, accept });
  assert.deepEqual([during.value, during.stale], [{ part: true }, true]);

  assert.deepEqual((await known.get('wert', source, { maxAgeMs: HOUR, accept })).value, { part: false });
  await known.get('wert', source, { maxAgeMs: HOUR, accept });
  assert.equal(source.calls(), 3);
});
