'use strict';

/**
 * Lesender Zugriff auf einen lokalen Git-Klon von mbapi2020.
 *
 * Gelesen wird immer aus einem Commit (`git show`), nie aus dem Arbeitsverzeichnis.
 * Der Klon bleibt unverändert und muss den gewünschten Stand nicht ausgecheckt haben.
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SOURCE_URL = 'https://github.com/ReneNulschDE/mbapi2020';
const COMPONENT_DIR = 'custom_components/mbapi2020';
const PROTO_DIR = `${COMPONENT_DIR}/proto`;

// Stabile Releases heißen v1.2.3; Vorabversionen tragen einen Zusatz wie -beta.1.
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

function run(checkout, args) {
  // core.quotePath=false: Pfade mit Sonderzeichen kommen unverändert zurück.
  return execFileSync('git', ['-C', path.resolve(checkout), '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function git(checkout, args) {
  try {
    return run(checkout, args);
  } catch (error) {
    const detail = String(error.stderr || error.message)
      .trim()
      .split('\n')[0];
    throw new Error(`git ${args[0]} ist fehlgeschlagen: ${detail}`);
  }
}

/** Zerlegt die Kommandozeile in Angaben ohne `--` und Optionen `--name[=wert]`. */
function parseCommandLine(argv = process.argv.slice(2)) {
  const positionals = [];
  const options = {};
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match) options[match[1]] = match[2] ?? true;
    else positionals.push(arg);
  }
  return { positionals, options };
}

function assertRepository(checkout) {
  try {
    run(checkout, ['rev-parse', '--git-dir']);
  } catch {
    throw new Error(`${checkout} ist kein Git-Klon von mbapi2020`);
  }
}

/** Löst einen Tag, Zweig oder (gekürzten) Commit in die volle Commit-Kennung auf. */
function resolveCommit(checkout, ref) {
  if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
    throw new Error(`Ungültige Angabe für einen Stand: "${ref}"`);
  }
  assertRepository(checkout);
  try {
    return run(checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(
      `Der Stand "${ref}" ist im Klon ${checkout} nicht bekannt. Ist der Klon vollständig und aktuell (git fetch --tags)?`,
    );
  }
}

function compareVersions(a, b) {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/** Wählt aus einer Liste von Tags das neueste stabile Release; ohne eines null. */
function pickLatestStableTag(tags) {
  let best = null;
  for (const tag of tags) {
    const match = STABLE_TAG.exec(tag);
    if (!match) continue;
    const version = match.slice(1).map(Number);
    if (!best || compareVersions(version, best.version) > 0) best = { tag, version };
  }
  return best ? best.tag : null;
}

function listTags(checkout) {
  return git(checkout, ['tag', '--list']).split('\n').filter(Boolean);
}

function latestStableTag(checkout) {
  return pickLatestStableTag(listTags(checkout));
}

/** Tag, der genau auf diesem Commit liegt; ein stabiles Release hat Vorrang. Ohne Tag null. */
function tagAt(checkout, commit) {
  const tags = git(checkout, ['tag', '--points-at', commit]).split('\n').filter(Boolean);
  return pickLatestStableTag(tags) || tags[0] || null;
}

/** true, wenn `ancestor` in der Geschichte von `descendant` liegt (oder derselbe Commit ist). */
function isAncestor(checkout, ancestor, descendant) {
  try {
    run(checkout, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw new Error(`git merge-base ist fehlgeschlagen: ${String(error.stderr || error.message).trim()}`);
  }
}

/**
 * Commits, die in `target` liegen, aber nicht in `base`, neueste zuerst, jeweils mit
 * den Dateien, die der Commit anfasst. Merge-Commits nennt Git ohne Dateien.
 */
function listCommits(checkout, base, target) {
  const output = git(checkout, [
    'log',
    '--no-renames',
    '--name-only',
    '--date=short',
    '--format=%x1e%H%x1f%ad%x1f%s',
    `${base}..${target}`,
  ]);
  return output
    .split('\x1e')
    .filter((record) => record.trim())
    .map((record) => {
      const [header, ...lines] = record.split('\n');
      const [commit, date, subject] = header.split('\x1f');
      return { commit, date, subject, files: lines.filter(Boolean) };
    });
}

const STATUS_NAMES = { A: 'added', M: 'modified', D: 'deleted', T: 'modified' };

/** Dateien, die sich zwischen zwei Ständen unterscheiden. Umbenennungen zählen als Löschen und Anlegen. */
function changedFiles(checkout, base, target) {
  const statusFields = git(checkout, ['diff', '--no-renames', '--name-status', '-z', base, target]).split('\0');
  const status = new Map();
  for (let index = 0; index + 1 < statusFields.length; index += 2) {
    status.set(statusFields[index + 1], STATUS_NAMES[statusFields[index][0]] || 'modified');
  }

  return git(checkout, ['diff', '--no-renames', '--numstat', '-z', base, target])
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [additions, deletions, ...rest] = record.split('\t');
      const filePath = rest.join('\t');
      return {
        path: filePath,
        status: status.get(filePath) || 'modified',
        // Binärdateien meldet Git mit "-"
        additions: additions === '-' ? null : Number(additions),
        deletions: deletions === '-' ? null : Number(deletions),
      };
    });
}

/** Unterschiede der genannten Dateien als Text; ohne Dateien ein leerer Text. */
function diffText(checkout, base, target, paths) {
  if (paths.length === 0) return '';
  return git(checkout, ['diff', '--no-renames', base, target, '--', ...paths]);
}

/**
 * Ein einzelner Commit mit Meldung und seinen Änderungen an den genannten Dateien.
 * Fasst der Commit keine davon an, ein leerer Text.
 */
function commitDiff(checkout, commit, paths) {
  if (paths.length === 0) return '';
  const diff = git(checkout, ['show', '--no-renames', '--format=', commit, '--', ...paths]);
  if (!diff.trim()) return '';
  const header = git(checkout, [
    'show',
    '--no-patch',
    '--date=short',
    '--format=Commit:  %H%nDatum:   %ad%nMeldung: %s%n%n%b',
    commit,
  ]);
  return `${header.trimEnd()}\n\n${diff}`;
}

/** Inhalt einer Datei an einem Commit; fehlt sie dort, null. */
function readFile(checkout, commit, filePath) {
  try {
    return run(checkout, ['show', `${commit}:${filePath}`]);
  } catch {
    return null;
  }
}

function listDirectory(checkout, commit, directory) {
  return git(checkout, ['ls-tree', '-z', '--name-only', commit, `${directory}/`])
    .split('\0')
    .filter(Boolean);
}

/** Die `*_pb2.py`-Dateien eines Commits als `{ name, source }`, nach Namen sortiert. */
function readProtoSources(checkout, commit) {
  const files = listDirectory(checkout, commit, PROTO_DIR)
    .filter((name) => name.endsWith('_pb2.py'))
    .sort();
  if (files.length === 0) {
    throw new Error(`Keine *_pb2.py-Dateien in ${PROTO_DIR} am Stand ${commit.slice(0, 7)} gefunden`);
  }
  return files.map((file) => ({ name: path.posix.basename(file), source: git(checkout, ['show', `${commit}:${file}`]) }));
}

module.exports = {
  SOURCE_URL,
  COMPONENT_DIR,
  PROTO_DIR,
  parseCommandLine,
  resolveCommit,
  pickLatestStableTag,
  latestStableTag,
  tagAt,
  isAncestor,
  listCommits,
  changedFiles,
  diffText,
  commitDiff,
  readFile,
  readProtoSources,
};
