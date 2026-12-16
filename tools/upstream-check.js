#!/usr/bin/env node
'use strict';

/**
 * Vergleicht den festgehaltenen Stand von mbapi2020 (proto/source.json) mit einem
 * neueren und meldet, was davon für dieses Projekt zu übernehmen ist.
 *
 * Aufruf: node tools/upstream-check.js <Pfad zu mbapi2020> [--ref=<Tag|Commit|Zweig>]
 *           [--base=<Tag|Commit>] [--out=<Verzeichnis>] [--json]
 *
 *   --ref   Zielstand; ohne Angabe das neueste stabile Release (Tags wie v1.2.3, keine Betas)
 *   --base  Ausgangsstand; ohne Angabe der Commit aus proto/source.json
 *   --out   schreibt den Bericht (report.md, report.json), die Unterschiede der zu
 *           prüfenden Dateien (changes.diff) und dieselben je Commit (commits/) dorthin
 *   --json  gibt den Bericht als JSON aus statt als Text
 *
 * Das Skript liest nur: Weder der Klon noch dieses Projekt werden verändert. Welche
 * Datei von mbapi2020 welche Datei hier betrifft, steht in tools/upstream-map.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const upstream = require('./upstream');
const { buildSchema } = require('./update-proto');

const PROJECT_DIR = path.join(__dirname, '..');
const CONSTANTS_FILE = `${upstream.COMPONENT_DIR}/const.py`;

const CATEGORIES = ['schema', 'constants', 'logic', 'unknown', 'ignore'];
// Diese Kategorien verlangen eine Übernahme oder zumindest eine Prüfung.
const RELEVANT_CATEGORIES = new Set(['schema', 'constants', 'logic', 'unknown']);
const CATEGORY_LABELS = {
  schema: 'Schema',
  constants: 'Konstanten',
  logic: 'Logik',
  unknown: 'nicht zugeordnet',
  ignore: 'ignoriert',
};
const STATUS_LABELS = { added: 'neu', modified: 'geändert', deleted: 'gelöscht' };
const UNKNOWN_NOTE = 'keine Regel in tools/upstream-map.json; bitte prüfen und dort eintragen';
const MAX_DETAILS_PER_TYPE = 30;

/* ---------- Zuordnung der Dateien ---------- */

/** Wandelt ein Muster mit `*`, `**` und `{a,b}` in einen regulären Ausdruck für den ganzen Pfad. */
function globToRegExp(pattern) {
  let expression = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        expression += '.*';
        index += 1;
      } else {
        expression += '[^/]*';
      }
    } else if (ch === '{') {
      const end = pattern.indexOf('}', index);
      if (end === -1) throw new Error(`Muster "${pattern}": schließende Klammer fehlt`);
      const alternatives = pattern
        .slice(index + 1, end)
        .split(',')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      expression += `(?:${alternatives.join('|')})`;
      index = end;
    } else {
      expression += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${expression}$`);
}

/** Bereitet die Zuordnung aus tools/upstream-map.json für `classify` vor. */
function compileMap(map) {
  const rules = map.rules.map((rule) => {
    if (!CATEGORIES.includes(rule.category) || rule.category === 'unknown') {
      throw new Error(`Regel "${rule.pattern}": unbekannte Kategorie "${rule.category}"`);
    }
    return { ...rule, targets: rule.targets || [], note: rule.note || '', expression: globToRegExp(rule.pattern) };
  });
  return { rules, constants: map.constants || [] };
}

function loadMap(file = path.join(__dirname, 'upstream-map.json')) {
  return compileMap(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** Kategorie, betroffene Dateien dieses Projekts und Hinweis zu einer Datei von mbapi2020. */
function classify(filePath, rules) {
  const rule = rules.find((candidate) => candidate.expression.test(filePath));
  if (!rule) return { category: 'unknown', targets: [], note: UNKNOWN_NOTE };
  return { category: rule.category, targets: rule.targets, note: rule.note };
}

/* ---------- Konstanten ---------- */

const PY_ASSIGNMENT = /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(.+?)\s*$/;
const PY_STRING = /^(["'])((?:(?!\1)[^\\])*)\1\s*(?:#.*)?$/;
const PY_NUMBER = /^(-?\d+(?:\.\d+)?)\s*(?:#.*)?$/;
const PY_BOOLEAN = /^(True|False)\s*(?:#.*)?$/;

/**
 * Liest die einfachen Konstanten einer Python-Datei: Zuweisungen in einer Zeile mit
 * einer Zeichenkette, Zahl oder einem Wahrheitswert. Alles andere (zusammengesetzte
 * Zeichenketten, Listen, Aufrufe) wird übergangen.
 */
function parsePythonConstants(source) {
  const constants = {};
  for (const line of source.split('\n')) {
    const assignment = PY_ASSIGNMENT.exec(line);
    if (!assignment) continue;
    const [, name, value] = assignment;
    const text = PY_STRING.exec(value);
    const number = PY_NUMBER.exec(value);
    const boolean = PY_BOOLEAN.exec(value);
    if (text) constants[name] = text[2];
    else if (number) constants[name] = Number(number[1]);
    else if (boolean) constants[name] = boolean[1] === 'True';
  }
  return constants;
}

function valueAt(object, keys) {
  let value = object;
  for (const key of keys) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/**
 * Vergleicht die Werte von mbapi2020 mit denen dieses Projekts. Geliefert werden nur
 * Abweichungen; fehlt ein Wert auf einer Seite, ist er dort `undefined`.
 */
function compareConstants(pairs, upstreamConstants, ourConstants) {
  const differences = [];
  for (const pair of pairs) {
    const upstreamValue = upstreamConstants[pair.upstream];
    const ourValue = valueAt(ourConstants, pair.ours);
    if (upstreamValue === undefined || upstreamValue !== ourValue) {
      differences.push({ upstream: pair.upstream, ours: pair.ours.join('.'), upstreamValue, ourValue });
    }
  }
  return differences;
}

/* ---------- Schema ---------- */

function describeField(field) {
  const type = field.keyType ? `map<${field.keyType}, ${field.type}>` : field.type;
  return `${field.rule ? `${field.rule} ` : ''}${type} = ${field.id}`;
}

/** Bringt ein Schema-Bundle in die Form `Name → { kind, members }`. */
function flattenSchema(node, prefix = '', types = new Map()) {
  for (const [name, entry] of Object.entries(node.nested || {})) {
    const fullName = prefix ? `${prefix}.${name}` : name;
    if (entry.fields) {
      const members = {};
      for (const [fieldName, field] of Object.entries(entry.fields)) members[fieldName] = describeField(field);
      for (const [oneofName, oneof] of Object.entries(entry.oneofs || {})) {
        members[`oneof ${oneofName}`] = (oneof.oneof || []).join(', ');
      }
      types.set(fullName, { kind: 'message', members });
    } else if (entry.values) {
      const members = {};
      for (const [valueName, number] of Object.entries(entry.values)) members[valueName] = `= ${number}`;
      types.set(fullName, { kind: 'enum', members });
    } else if (entry.methods) {
      const members = {};
      for (const [methodName, method] of Object.entries(entry.methods)) {
        members[methodName] = `${method.requestType} → ${method.responseType}`;
      }
      types.set(fullName, { kind: 'service', members });
    }
    flattenSchema(entry, fullName, types);
  }
  return types;
}

/**
 * Unterschiede zwischen zwei Schema-Bundles (Form von proto/mercedes.json): neue,
 * entfallene und geänderte Nachrichtentypen, Enums und Dienste mit ihren Feldern.
 */
function diffSchema(before, after) {
  const oldTypes = flattenSchema(before);
  const newTypes = flattenSchema(after);
  const changes = [];
  for (const name of [...new Set([...oldTypes.keys(), ...newTypes.keys()])].sort()) {
    const oldType = oldTypes.get(name);
    const newType = newTypes.get(name);
    if (!oldType) {
      const details = Object.entries(newType.members).map(([member, text]) => `+ ${member}: ${text}`);
      changes.push({ name, kind: newType.kind, change: 'added', details });
    } else if (!newType) {
      changes.push({ name, kind: oldType.kind, change: 'removed', details: [] });
    } else {
      const details = [];
      for (const member of [...new Set([...Object.keys(oldType.members), ...Object.keys(newType.members)])]) {
        const oldText = oldType.members[member];
        const newText = newType.members[member];
        if (oldText === undefined) details.push(`+ ${member}: ${newText}`);
        else if (newText === undefined) details.push(`- ${member}: ${oldText}`);
        else if (oldText !== newText) details.push(`~ ${member}: ${oldText} → ${newText}`);
      }
      if (oldType.kind !== newType.kind) details.unshift(`~ Art: ${oldType.kind} → ${newType.kind}`);
      if (details.length > 0) changes.push({ name, kind: newType.kind, change: 'changed', details });
    }
  }
  return changes;
}

/* ---------- Abgleich ---------- */

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function describeCommit(checkout, ref, commit) {
  return { ref, commit, tag: upstream.tagAt(checkout, commit) };
}

function compareStates(checkout, base, target) {
  if (base === target) return 'current';
  if (upstream.isAncestor(checkout, base, target)) return 'behind';
  if (upstream.isAncestor(checkout, target, base)) return 'ahead';
  return 'diverged';
}

/**
 * Führt den Abgleich aus und liefert den Bericht als Objekt.
 *
 * `state` nennt das Verhältnis der beiden Stände: `current` (gleich), `behind` (das
 * Ziel ist neuer), `ahead` (der Ausgangsstand ist neuer) oder `diverged` (verschiedene
 * Zweige). `relevant` ist true, wenn sich etwas geändert hat, das dieses Projekt
 * betrifft: eine Datei der Kategorien Schema, Konstanten, Logik oder ohne Zuordnung,
 * oder ein Schema, das vom eingecheckten Bundle abweicht.
 *
 * Schema, Konstanten und Zuordnung dieses Projekts lassen sich für Tests übergeben.
 */
function check({ checkout, ref = null, base = null, projectDir = PROJECT_DIR, map, ourSchema, ourConstants } = {}) {
  if (!checkout) throw new Error('Der Pfad zum Klon von mbapi2020 fehlt');
  const compiledMap = map ? compileMap(map) : loadMap();

  let baseRef = base;
  if (!baseRef) {
    const source = readJson(path.join(projectDir, 'proto', 'source.json'));
    if (!source.commit) {
      throw new Error('proto/source.json nennt keinen Commit; bitte den Ausgangsstand mit --base angeben');
    }
    baseRef = source.commit;
  }
  const baseCommit = upstream.resolveCommit(checkout, baseRef);

  const targetRef = ref || upstream.latestStableTag(checkout);
  if (!targetRef) {
    throw new Error('Im Klon gibt es kein stabiles Release (Tag wie v1.2.3); bitte den Zielstand mit --ref angeben');
  }
  const targetCommit = upstream.resolveCommit(checkout, targetRef);

  const state = compareStates(checkout, baseCommit, targetCommit);
  const hasChanges = state === 'behind' || state === 'diverged';

  const files = hasChanges
    ? upstream
        .changedFiles(checkout, baseCommit, targetCommit)
        .map((file) => ({ ...file, ...classify(file.path, compiledMap.rules) }))
    : [];
  const categoryOf = new Map(files.map((file) => [file.path, file.category]));

  const commits = hasChanges
    ? upstream.listCommits(checkout, baseCommit, targetCommit).map((commit) => {
        // Dateien, die am Zielstand wieder so sind wie am Ausgangsstand, zählen nicht.
        const categories = CATEGORIES.filter((category) =>
          commit.files.some((file) => categoryOf.get(file) === category),
        );
        return {
          commit: commit.commit,
          date: commit.date,
          subject: commit.subject,
          categories,
          relevant: categories.some((category) => RELEVANT_CATEGORIES.has(category)),
        };
      })
    : [];

  const summary = Object.fromEntries(
    CATEGORIES.map((category) => [category, files.filter((file) => file.category === category).length]),
  );

  // Ist der Ausgangsstand neuer als das Ziel, entsprechen Schema und Konstanten dem Ausgangsstand.
  const compareAt = state === 'ahead' ? baseCommit : targetCommit;
  const schemaChanges = diffSchema(
    ourSchema || readJson(path.join(projectDir, 'proto', 'mercedes.json')),
    buildSchema(upstream.readProtoSources(checkout, compareAt)),
  );
  const constantsSource = upstream.readFile(checkout, compareAt, CONSTANTS_FILE);
  const constantDifferences = compareConstants(
    compiledMap.constants,
    constantsSource === null ? {} : parsePythonConstants(constantsSource),
    ourConstants || require(path.join(projectDir, 'lib', 'constants')),
  );

  return {
    source: upstream.SOURCE_URL,
    base: describeCommit(checkout, baseRef, baseCommit),
    target: describeCommit(checkout, targetRef, targetCommit),
    state,
    relevant: files.some((file) => RELEVANT_CATEGORIES.has(file.category)) || schemaChanges.length > 0,
    summary,
    files,
    commits,
    schema: { changes: schemaChanges },
    constants: { differences: constantDifferences },
  };
}

/** Pfade, deren Unterschiede Zeile für Zeile durchzusehen sind (ohne das Schema, das neu erzeugt wird). */
function pathsToReview(report) {
  return report.files
    .filter((file) => RELEVANT_CATEGORIES.has(file.category) && file.category !== 'schema')
    .map((file) => file.path);
}

/* ---------- Ausgabe ---------- */

const shortCommit = (commit) => commit.slice(0, 7);
const describeState = ({ tag, commit }) => (tag ? `${tag} (${shortCommit(commit)})` : shortCommit(commit));

// Texte aus mbapi2020 (Commit-Meldungen, Werte) stehen im Bericht als Code. So bleiben
// sie wörtlich: Ein "#123" oder "@name" darin wird auf GitHub weder zu einem Verweis
// auf ein Issue dieses Projekts noch zu einer Erwähnung.
const code = (text) => `\`${String(text).replace(/`/g, "'")}\``;
const tableCell = (text) => text.replace(/\|/g, '\\|');
const formatValue = (value) => (value === undefined ? 'fehlt' : tableCell(code(JSON.stringify(value))));

function formatLines(file) {
  if (file.additions === null) return 'binär';
  return `+${file.additions}/−${file.deletions}`;
}

function describeResult(report) {
  if (report.state === 'current') return 'Kein neuer Stand: Der Ausgangsstand ist der Zielstand.';
  if (report.state === 'ahead') return 'Der Ausgangsstand ist neuer als der Zielstand; es gibt nichts zu übernehmen.';
  const relevantCommits = report.commits.filter((commit) => commit.relevant).length;
  const counted = `${report.commits.length} neue Commits, davon ${relevantCommits} mit Dateien, die dieses Projekt betreffen.`;
  const diverged =
    report.state === 'diverged'
      ? ' Achtung: Ausgangs- und Zielstand liegen auf verschiedenen Zweigen; verglichen wird ihr Inhalt.'
      : '';
  return `${counted}${diverged}`;
}

/** Der Bericht als Text (Markdown). */
function renderReport(report) {
  const lines = [
    '# Abgleich mit mbapi2020',
    '',
    `- Ausgangsstand: ${describeState(report.base)}`,
    `- Zielstand: ${describeState(report.target)}`,
    `- Ergebnis: ${describeResult(report)}`,
    `- Übernahme: ${report.relevant ? 'zu prüfen' : 'nichts zu übernehmen'}`,
  ];

  const relevantFiles = report.files.filter((file) => RELEVANT_CATEGORIES.has(file.category));
  if (relevantFiles.length > 0) {
    lines.push('', '## Dateien, die dieses Projekt betreffen', '');
    lines.push('| Datei in mbapi2020 | Art | Änderung | betrifft hier | Hinweis |', '|---|---|---|---|---|');
    for (const category of CATEGORIES) {
      for (const file of relevantFiles.filter((candidate) => candidate.category === category)) {
        const name = file.path.startsWith(`${upstream.COMPONENT_DIR}/`)
          ? file.path.slice(upstream.COMPONENT_DIR.length + 1)
          : file.path;
        lines.push(
          `| \`${name}\` | ${CATEGORY_LABELS[file.category]} | ${STATUS_LABELS[file.status]}, ${formatLines(file)} | ${
            file.targets.map((target) => `\`${target}\``).join(', ') || '–'
          } | ${file.note} |`,
        );
      }
    }
  }

  if (report.schema.changes.length > 0) {
    lines.push('', '## Schema: Unterschiede zum eingecheckten Bundle', '');
    const labels = { added: 'neu', removed: 'entfallen', changed: 'geändert' };
    for (const change of report.schema.changes) {
      lines.push(`- \`${change.name}\` (${change.kind}, ${labels[change.change]})`);
      for (const detail of change.details.slice(0, MAX_DETAILS_PER_TYPE)) lines.push(`  - \`${detail}\``);
      if (change.details.length > MAX_DETAILS_PER_TYPE) {
        lines.push(`  - … und ${change.details.length - MAX_DETAILS_PER_TYPE} weitere`);
      }
    }
  }

  if (report.constants.differences.length > 0) {
    lines.push('', '## Konstanten: Abweichungen von lib/constants.js', '');
    lines.push('| mbapi2020 | Wert dort | hier | Wert hier |', '|---|---|---|---|');
    for (const difference of report.constants.differences) {
      lines.push(
        `| \`${difference.upstream}\` | ${formatValue(difference.upstreamValue)} | \`${difference.ours}\` | ${formatValue(
          difference.ourValue,
        )} |`,
      );
    }
  }

  if (report.commits.length > 0) {
    lines.push('', '## Commits', '');
    for (const commit of report.commits) {
      const categories = commit.categories
        .filter((category) => RELEVANT_CATEGORIES.has(category))
        .map((category) => CATEGORY_LABELS[category]);
      const marker = categories.length > 0 ? ` **[${categories.join(', ')}]**` : '';
      lines.push(`- ${commit.date} \`${shortCommit(commit.commit)}\` ${code(commit.subject)}${marker}`);
    }
  }

  const ignored = report.files.filter((file) => file.category === 'ignore');
  if (ignored.length > 0) {
    lines.push('', `## Ignoriert (${ignored.length} Dateien)`, '');
    const byNote = new Map();
    for (const file of ignored) byNote.set(file.note, (byNote.get(file.note) || 0) + 1);
    for (const [note, count] of byNote) lines.push(`- ${count} × ${note}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Schreibt den Bericht und die Unterlagen zum Durchsehen in ein Verzeichnis:
 *   report.md, report.json  der Bericht als Text und maschinenlesbar
 *   changes.diff            Unterschiede der zu prüfenden Dateien zwischen beiden Ständen
 *   commits/NN-<hash>.diff  dieselben Änderungen je Commit, älteste zuerst
 */
function writeOutput(report, checkout, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'report.md'), renderReport(report));
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

  const paths = pathsToReview(report);
  fs.writeFileSync(
    path.join(outDir, 'changes.diff'),
    upstream.diffText(checkout, report.base.commit, report.target.commit, paths),
  );

  const commitsDir = path.join(outDir, 'commits');
  fs.rmSync(commitsDir, { recursive: true, force: true });
  const relevantCommits = report.commits.filter((commit) => commit.relevant).reverse();
  let number = 0;
  for (const commit of relevantCommits) {
    const diff = upstream.commitDiff(checkout, commit.commit, paths);
    if (!diff) continue;
    number += 1;
    fs.mkdirSync(commitsDir, { recursive: true });
    const name = `${String(number).padStart(2, '0')}-${shortCommit(commit.commit)}.diff`;
    fs.writeFileSync(path.join(commitsDir, name), diff);
  }
}

function main() {
  const { positionals, options } = upstream.parseCommandLine();
  const [checkout] = positionals;
  if (!checkout) {
    console.error(
      'Aufruf: node tools/upstream-check.js <Pfad zu mbapi2020> [--ref=<Tag|Commit|Zweig>] [--base=<Tag|Commit>] [--out=<Verzeichnis>] [--json]',
    );
    process.exit(2);
  }
  for (const name of ['ref', 'base', 'out']) {
    if (options[name] === true) throw new Error(`--${name} braucht einen Wert, z. B. --${name}=…`);
  }

  const report = check({ checkout, ref: options.ref, base: options.base });
  if (options.out) writeOutput(report, checkout, path.resolve(options.out));
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Fehler: ${error.message}`);
    if (process.env.DEBUG) console.error(error);
    process.exit(1);
  }
}

module.exports = {
  globToRegExp,
  compileMap,
  loadMap,
  classify,
  parsePythonConstants,
  compareConstants,
  diffSchema,
  check,
  pathsToReview,
  renderReport,
  writeOutput,
};
