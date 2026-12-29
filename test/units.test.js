'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { toMetric, toCelsius } = require('../lib/units');

const metric = (value, unit, displayValue = null) => Math.round(toMetric({ value, unit, displayValue }) * 100) / 100;

test('ein metrischer Wert bleibt, auch wenn der Anzeigetext eine andere Einheit hat', () => {
  assert.equal(metric(50, 'M_PER_HOUR', '31'), 50);
  assert.equal(metric(20, 'KWH_PER_100MI', '32.2'), 20);
  assert.equal(metric(20, 'KM_PER_KWH', '5.0'), 20);
  assert.equal(metric(20, 'M_PER_KWH', '3.1'), 20);
  assert.equal(metric(20, 'MPGE', '105'), 20);
  // Einheiten ohne Umrechnung
  assert.equal(metric(43.3, 'KM_PER_HOUR', '43'), 43.3);
  assert.equal(metric(34.3, 'KWH_PER_100KM', '34.3'), 34.3);
  assert.equal(metric(34.3, null, '34.3'), 34.3);
});

test('zeigt der Anzeigetext den Wert selbst, kommt er in der Anzeigeeinheit', () => {
  assert.equal(metric(31.07, 'M_PER_HOUR', '31'), 50);
  assert.equal(metric(32.19, 'KWH_PER_100MI', '32,2'), 20);
  assert.equal(metric(5, 'KM_PER_KWH', '5.0'), 20);
  assert.equal(metric(3.107, 'M_PER_KWH', '3.1'), 20);
  assert.equal(metric(104.7, 'MPGE', '105'), 20);
});

test('ohne eindeutigen Anzeigetext gilt der Wert als metrisch', () => {
  for (const text of [null, undefined, '', '--', 'HI', '3-1']) assert.equal(metric(50, 'M_PER_HOUR', text), 50);
  // Beide Deutungen passen zum gerundeten Text: 0,9 km/h und 0,9 mph erscheinen als 1.
  assert.equal(metric(0.9, 'M_PER_HOUR', '1'), 0.9);
  assert.equal(metric(0, 'KM_PER_KWH', '0'), 0);
});

test('Zieltemperaturen: nur Werte, die in Celsius unmöglich sind, werden umgerechnet', () => {
  assert.equal(toCelsius(22, 'CELSIUS'), 22);
  assert.equal(toCelsius(22, undefined), 22);
  // 0 steht für LO und 30 für HI.
  for (const degrees of [0, 15.5, 22, 30]) assert.equal(toCelsius(degrees, 'FAHRENHEIT'), degrees);
  assert.equal(Math.round(toCelsius(60, 'FAHRENHEIT') * 10) / 10, 15.6);
  assert.equal(toCelsius(86, 'FAHRENHEIT'), 30);
});
