#!/usr/bin/env node
'use strict';

/**
 * Erzeugt proto/mercedes.json aus den `*_pb2.py`-Dateien eines mbapi2020-Checkouts.
 *
 * Aufruf: node tools/update-proto.js <Pfad zu mbapi2020>
 *
 * mbapi2020 liefert nur die kompilierten Python-Dateien aus. Jede enthält aber den
 * vollständigen Schema-Deskriptor, aus dem sich ein protobufjs-Bundle bauen lässt.
 */

const fs = require('node:fs');
const path = require('node:path');
const protobuf = require('protobufjs');
const descriptor = require('protobufjs/ext/descriptor');
const { extractSerializedFile } = require('./python-bytes');

// gogo.proto definiert nur Erweiterungen für Code-Generatoren und wird nicht gebraucht.
const SKIPPED_FILES = new Set(['gogo.proto']);
const GOOGLE_PREFIX = 'google/protobuf/';

function loadDescriptors(protoDir) {
  const files = fs
    .readdirSync(protoDir)
    .filter((name) => name.endsWith('_pb2.py'))
    .sort();
  if (files.length === 0) {
    throw new Error(`Keine *_pb2.py-Dateien in ${protoDir} gefunden`);
  }
  return files
    .map((name) => {
      const source = fs.readFileSync(path.join(protoDir, name), 'utf8');
      return descriptor.FileDescriptorProto.decode(extractSerializedFile(source));
    })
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

function readSourceVersion(protoDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(protoDir, '..', 'manifest.json'), 'utf8'));
    return manifest.version || null;
  } catch {
    return null;
  }
}

function main() {
  const checkout = process.argv[2];
  if (!checkout) {
    console.error('Aufruf: node tools/update-proto.js <Pfad zu mbapi2020>');
    process.exit(2);
  }
  const protoDir = path.join(path.resolve(checkout), 'custom_components', 'mbapi2020', 'proto');
  const root = buildRoot(loadDescriptors(protoDir));

  for (const required of ['proto.PushMessage', 'proto.ClientMessage', 'proto.VehicleStatusUpdate']) {
    root.lookupType(required);
  }

  const outDir = path.join(__dirname, '..', 'proto');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'mercedes.json'), `${JSON.stringify(root.toJSON(), null, 1)}\n`);
  fs.writeFileSync(
    path.join(outDir, 'source.json'),
    `${JSON.stringify(
      {
        source: 'https://github.com/ReneNulschDE/mbapi2020',
        version: readSourceVersion(protoDir),
        generated: new Date().toISOString().slice(0, 10),
      },
      null,
      2,
    )}\n`,
  );

  const types = [];
  const collect = (namespace) => {
    for (const nested of namespace.nestedArray) {
      if (nested instanceof protobuf.Type) types.push(nested);
      if (nested.nestedArray) collect(nested);
    }
  };
  collect(root);
  console.log(`proto/mercedes.json geschrieben (${types.length} Nachrichtentypen).`);
}

main();
