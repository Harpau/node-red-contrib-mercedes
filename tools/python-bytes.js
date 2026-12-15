'use strict';

/**
 * Hilfsfunktionen, um die in den `*_pb2.py`-Dateien von mbapi2020 eingebetteten
 * Protobuf-Deskriptoren zu lesen. Die Dateien enthalten das Schema als
 * Python-Bytes-Literal im Aufruf `AddSerializedFile(b'...')`.
 */

const SIMPLE_ESCAPES = {
  '\\': 0x5c,
  "'": 0x27,
  '"': 0x22,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};

const isOctal = (ch) => ch >= '0' && ch <= '7';

/**
 * Liest ein einzelnes Python-Bytes-Literal ab `start` (Position des `b`).
 * @returns {{ bytes: number[], end: number }} Bytes und Position hinter dem Literal
 */
function readLiteral(source, start) {
  let pos = start;
  if (source[pos] !== 'b' && source[pos] !== 'B') {
    throw new Error(`Kein Bytes-Literal an Position ${start}`);
  }
  pos += 1;
  const quote = source[pos];
  if (quote !== "'" && quote !== '"') {
    throw new Error(`Kein Bytes-Literal an Position ${start}`);
  }
  if (source.startsWith(quote.repeat(3), pos)) {
    throw new Error('Dreifach-Anführungszeichen werden nicht unterstützt');
  }
  pos += 1;

  const bytes = [];
  for (;;) {
    if (pos >= source.length) {
      throw new Error('Bytes-Literal ist nicht abgeschlossen');
    }
    const ch = source[pos];
    if (ch === quote) {
      return { bytes, end: pos + 1 };
    }
    if (ch !== '\\') {
      const code = ch.charCodeAt(0);
      if (code > 0x7f) {
        throw new Error(`Nicht-ASCII-Zeichen im Bytes-Literal an Position ${pos}`);
      }
      bytes.push(code);
      pos += 1;
      continue;
    }

    const next = source[pos + 1];
    if (next === 'x') {
      const hex = source.slice(pos + 2, pos + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new Error(`Ungültige Hex-Sequenz an Position ${pos}`);
      }
      bytes.push(parseInt(hex, 16));
      pos += 4;
    } else if (isOctal(next)) {
      let digits = '';
      while (digits.length < 3 && isOctal(source[pos + 1 + digits.length])) {
        digits += source[pos + 1 + digits.length];
      }
      bytes.push(parseInt(digits, 8) & 0xff);
      pos += 1 + digits.length;
    } else if (next === '\n') {
      pos += 2; // Zeilenfortsetzung
    } else if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
      bytes.push(SIMPLE_ESCAPES[next]);
      pos += 2;
    } else {
      // Unbekannte Sequenz: Python behält den Backslash bei
      bytes.push(0x5c);
      pos += 1;
    }
  }
}

/**
 * Wandelt ein oder mehrere aufeinanderfolgende Python-Bytes-Literale in einen Buffer.
 * Aufeinanderfolgende Literale werden wie in Python verkettet.
 */
function parsePythonBytes(source, start = 0) {
  let pos = start;
  const bytes = [];
  let found = false;
  for (;;) {
    while (pos < source.length && /\s/.test(source[pos])) pos += 1;
    const isLiteral =
      (source[pos] === 'b' || source[pos] === 'B') && (source[pos + 1] === "'" || source[pos + 1] === '"');
    if (!isLiteral) break;
    const literal = readLiteral(source, pos);
    for (const byte of literal.bytes) bytes.push(byte);
    pos = literal.end;
    found = true;
  }
  if (!found) {
    throw new Error(`Kein Bytes-Literal an Position ${start}`);
  }
  return { buffer: Buffer.from(bytes), end: pos };
}

/**
 * Liefert den serialisierten FileDescriptorProto aus dem Quelltext einer `*_pb2.py`-Datei.
 */
function extractSerializedFile(source) {
  const marker = 'AddSerializedFile(';
  const index = source.indexOf(marker);
  if (index === -1) {
    throw new Error('AddSerializedFile(...) nicht gefunden');
  }
  return parsePythonBytes(source, index + marker.length).buffer;
}

module.exports = { parsePythonBytes, extractSerializedFile };
