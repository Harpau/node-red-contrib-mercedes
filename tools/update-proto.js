#!/usr/bin/env node
'use strict';

/**
 * Erzeugt proto/mercedes.json aus den `*_pb2.py`-Dateien eines mbapi2020-Klons.
 *
 * Aufruf: node tools/update-proto.js <Pfad zu mbapi2020> [--ref=<Tag|Commit|Zweig>]
 *
 * Ohne `--ref` gilt der ausgecheckte Commit (HEAD) des Klons. Gelesen wird aus dem
 * Commit, nicht aus dem Arbeitsverzeichnis; so nennt proto/source.json genau den
 * Stand, aus dem das Schema stammt.
 *
 * mbapi2020 liefert nur die kompilierten Python-Dateien aus. Jede enthält aber den
 * vollständigen Schema-Deskriptor, aus dem sich ein protobufjs-Bundle bauen lässt.
 */

const fs = require('node:fs');
const path = require('node:path');
const protobuf = require('protobufjs');
const descriptor = require('protobufjs/ext/descriptor');
const { extractSerializedFile } = require('./python-bytes');
const { SOURCE_URL, parseCommandLine, resolveCommit, tagAt, readProtoSources } = require('./upstream');

// gogo.proto definiert nur Erweiterungen für Code-Generatoren und wird nicht gebraucht.
const SKIPPED_FILES = new Set(['gogo.proto']);
const GOOGLE_PREFIX = 'google/protobuf/';
const REQUIRED_TYPES = ['proto.PushMessage', 'proto.ClientMessage', 'proto.VehicleStatusUpdate'];

/** Liest die Schema-Deskriptoren aus den Quelltexten der `*_pb2.py`-Dateien (`{ name, source }`). */
function decodeDescriptors(sources) {
  return sources
    .map(({ source }) => descriptor.FileDescriptorProto.decode(extractSerializedFile(source)))
    .filter((file) => !SKIPPED_FILES.has(file.name));
}

function buildRoot(fileDescriptors) {
  const googleFiles = new Set();
  for (const file of fileDescriptors) {
    for (const dependency of file.dependency) {
      if (dependency.startsWith(GOOGLE_PREFIX)) googleFiles.add(dependency);
    }
    file.dependency = file.dependency.filter(
      (dependency) => !SKIPPED_FILES.has(dependency) && !dependency.startsWith(GOOGLE_PREFIX),
    );
  }

  // Die Standardtypen von Google (Timestamp, Wrapper, Struct) bringt protobufjs selbst mit.
  // Sie müssen vor dem Auflösen der Typverweise im selben Deskriptor-Satz liegen.
  const googleRoot = new protobuf.Root();
  for (const name of [...googleFiles].sort()) {
    const definition = protobuf.common.get(name);
    if (!definition) {
      throw new Error(`protobufjs kennt die Standarddatei ${name} nicht`);
    }
    googleRoot.addJSON(definition.nested);
  }
  googleRoot.resolveAll();
  const googleDescriptors = googleRoot.toDescriptor('proto3').file;

  // keepCase: Feldnamen bleiben wie im Schema (z. B. sequence_number), damit sie
  // mit den Namen im Referenzprojekt übereinstimmen.
  return protobuf.Root.fromDescriptor({ file: [...googleDescriptors, ...fileDescriptors] }, { keepCase: true });
}

/** Baut das Schema-Bundle aus den Quelltexten der `*_pb2.py`-Dateien, in der Form von proto/mercedes.json. */
function buildSchema(sources) {
  const root = buildRoot(decodeDescriptors(sources));
  return JSON.parse(JSON.stringify(root.toJSON()));
}

/** Schreibt das Bundle so, wie es im Repository liegt. */
function serializeSchema(schema) {
  return `${JSON.stringify(schema, null, 1)}\n`;
}

function countTypes(schema) {
  let count = 0;
  const collect = (node) => {
    for (const nested of Object.values(node.nested || {})) {
      if (nested.fields) count += 1;
      collect(nested);
    }
  };
  collect(schema);
  return count;
}

function main() {
  const { positionals, options } = parseCommandLine();
  const [checkout] = positionals;
  if (!checkout) {
    console.error('Aufruf: node tools/update-proto.js <Pfad zu mbapi2020> [--ref=<Tag|Commit|Zweig>]');
    process.exit(2);
  }
  const commit = resolveCommit(checkout, options.ref === undefined ? 'HEAD' : options.ref);
  const schema = buildSchema(readProtoSources(checkout, commit));

  const root = protobuf.Root.fromJSON(schema);
  for (const required of REQUIRED_TYPES) {
    root.lookupType(required);
  }

  const outDir = path.join(__dirname, '..', 'proto');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'mercedes.json'), serializeSchema(schema));
  const tag = tagAt(checkout, commit);
  fs.writeFileSync(
    path.join(outDir, 'source.json'),
    `${JSON.stringify(
      {
        source: SOURCE_URL,
        // Bis zu diesem Commit ist mbapi2020 gesichtet und übernommen (siehe docs/upstream-sync.md).
        commit,
        tag,
        generated: new Date().toISOString().slice(0, 10),
      },
      null,
      2,
    )}\n`,
  );

  console.log(
    `proto/mercedes.json geschrieben (${countTypes(schema)} Nachrichtentypen), Stand ${tag || commit.slice(0, 7)}.`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Fehler: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { buildSchema, serializeSchema, countTypes };
