'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePythonBytes, extractSerializedFile } = require('../tools/python-bytes');

test('liest Hex-, Oktal- und einfache Escape-Sequenzen', () => {
  const { buffer } = parsePythonBytes(String.raw`b'\n\x0c\x63lient\t\\\'\"\101\0'`);
  assert.deepEqual([...buffer], [0x0a, 0x0c, 0x63, ...Buffer.from('lient'), 0x09, 0x5c, 0x27, 0x22, 0x41, 0x00]);
});

test('verkettet aufeinanderfolgende Literale mit beiden Anführungszeichen', () => {
  const { buffer } = parsePythonBytes(`b'ab'\n    b"c'd"\n)`);
  assert.equal(buffer.toString(), "abc'd");
});

test('behält den Backslash bei unbekannten Sequenzen', () => {
  const { buffer } = parsePythonBytes(String.raw`b'a\qb'`);
  assert.equal(buffer.toString(), String.raw`a\qb`);
});

test('meldet ein nicht abgeschlossenes Literal', () => {
  assert.throws(() => parsePythonBytes(`b'abc`), /nicht abgeschlossen/);
});

test('findet den Deskriptor im Quelltext einer _pb2.py-Datei', () => {
  const source = [
    'DESCRIPTOR = _descriptor_pool.Default().AddSerializedFile(',
    String.raw`    b'\n\x0bdemo.proto\x12\x05proto'`,
    ')',
  ].join('\n');
  const buffer = extractSerializedFile(source);
  assert.equal(buffer[0], 0x0a);
  assert.equal(buffer.subarray(2, 12).toString(), 'demo.proto');
});

test('meldet eine Datei ohne Deskriptor', () => {
  assert.throws(() => extractSerializedFile('print("hallo")'), /nicht gefunden/);
});
