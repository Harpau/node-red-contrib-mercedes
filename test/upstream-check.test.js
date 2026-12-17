'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const protobuf = require('protobufjs');
const descriptor = require('protobufjs/ext/descriptor');

const upstream = require('../tools/upstream');
const { buildSchema, serializeSchema, countTypes } = require('../tools/update-proto');
const {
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
} = require('../tools/upstream-check');

const PROJECT_DIR = path.join(__dirname, '..');
const COMPONENT = 'custom_components/mbapi2020';

/* ---------- Zuordnung ---------- */

test('Muster: * bleibt im Verzeichnis, ** geht darüber hinaus, {a,b} nennt Alternativen', () => {
  assert.ok(globToRegExp('a/*.py').test('a/x.py'));
  assert.ok(!globToRegExp('a/*.py').test('a/b/x.py'));
  assert.ok(globToRegExp('a/**').test('a/b/x.py'));
  assert.ok(globToRegExp('a/{x,y}.py').test('a/y.py'));
  assert.ok(!globToRegExp('a/{x,y}.py').test('a/z.py'));
  // Der Punkt steht für sich selbst, nicht für ein beliebiges Zeichen.
  assert.ok(!globToRegExp('a.py').test('axpy'));
  assert.throws(() => globToRegExp('a/{x,y.py'), /Klammer fehlt/);
});

test('die Zuordnung ordnet die Dateien von mbapi2020 den erwarteten Kategorien zu', () => {
  const { rules } = loadMap();
  const categoryOf = (file) => classify(file, rules).category;

  assert.equal(categoryOf(`${COMPONENT}/proto/vehicle_events_pb2.py`), 'schema');
  assert.equal(categoryOf(`${COMPONENT}/const.py`), 'constants');
  assert.deepEqual(classify(`${COMPONENT}/oauth.py`, rules).targets, ['lib/auth.js']);
  // __init__.py richtet Home Assistant ein, stellt aber auch die Fahrzeugliste zusammen.
  for (const name of ['app_version', 'websocket', 'ws_pause', 'webapi', 'client', '__init__', 'car', 'vsu_helper', 'vsu_enums', 'errors', 'helper']) {
    assert.equal(categoryOf(`${COMPONENT}/${name}.py`), 'logic', name);
  }
  for (const file of [
    `${COMPONENT}/sensor.py`,
    `${COMPONENT}/coordinator.py`,
    `${COMPONENT}/config_flow.py`,
    `${COMPONENT}/services.yaml`,
    `${COMPONENT}/manifest.json`,
    `${COMPONENT}/translations/de.json`,
    `${COMPONENT}/china_captcha.py`,
    'tests/test_client.py',
    'README.md',
    '.github/workflows/publish.yaml',
  ]) {
    assert.equal(categoryOf(file), 'ignore', file);
  }
});

test('eine Datei ohne Regel gilt als nicht zugeordnet und damit als zu prüfen', () => {
  const { rules } = loadMap();
  assert.equal(classify(`${COMPONENT}/neues_modul.py`, rules).category, 'unknown');
  assert.equal(classify(`${COMPONENT}/unterordner/datei.py`, rules).category, 'unknown');
  assert.equal(classify('neuer_ordner/datei.txt', rules).category, 'unknown');
});

test('die Zuordnung nennt nur Dateien und Konstanten, die es in diesem Projekt gibt', () => {
  const { rules, constants } = loadMap();
  for (const rule of rules) {
    for (const target of rule.targets) {
      assert.ok(fs.existsSync(path.join(PROJECT_DIR, target)), `${rule.pattern} → ${target}`);
    }
  }
  const ours = require('../lib/constants');
  const upstreamValues = Object.fromEntries(constants.map((pair) => [pair.upstream, 'x']));
  for (const difference of compareConstants(constants, upstreamValues, ours)) {
    assert.notEqual(difference.ourValue, undefined, difference.ours);
  }
});

test('eine Regel mit unbekannter Kategorie wird abgelehnt', () => {
  assert.throws(() => compileMap({ rules: [{ pattern: '*', category: 'egal' }] }), /unbekannte Kategorie/);
  assert.throws(() => compileMap({ rules: [{ pattern: '*', category: 'unknown' }] }), /unbekannte Kategorie/);
});

/* ---------- Konstanten ---------- */

test('liest einfache Python-Konstanten und übergeht zusammengesetzte Werte', () => {
  const constants = parsePythonConstants(
    [
      'RIS_SDK_VERSION = "4.20.1"',
      "REGION = 'Europe'  # Kommentar",
      'DEFAULT_SOCKET_MIN_RETRY = 15',
      'USE_PROXY = False',
      'SYSTEM_PROXY: str | None = None if not USE_PROXY else "http://localhost:9090"',
      'TYPED: str = "wert"',
      'USER_AGENT = (',
      '    f"app {RIS_SDK_VERSION}"',
      ')',
      'LOGGER = logging.getLogger(__package__)',
      'kleingeschrieben = "nein"',
      '    EINGERUECKT = "nein"',
    ].join('\n'),
  );
  assert.deepEqual(constants, {
    RIS_SDK_VERSION: '4.20.1',
    REGION: 'Europe',
    DEFAULT_SOCKET_MIN_RETRY: 15,
    USE_PROXY: false,
    TYPED: 'wert',
  });
});

test('meldet abweichende und fehlende Konstanten, gleiche nicht', () => {
  const pairs = [
    { upstream: 'SAME', ours: ['SAME'] },
    { upstream: 'CHANGED', ours: ['REGIONS', 'Europe', 'version'] },
    { upstream: 'GONE', ours: ['GONE'] },
    { upstream: 'NOT_HERE', ours: ['REGIONS', 'Mars', 'version'] },
  ];
  const differences = compareConstants(
    pairs,
    { SAME: 'a', CHANGED: '2.0', NOT_HERE: 'x' },
    { SAME: 'a', GONE: 'b', REGIONS: { Europe: { version: '1.0' } } },
  );
  assert.deepEqual(differences, [
    { upstream: 'CHANGED', ours: 'REGIONS.Europe.version', upstreamValue: '2.0', ourValue: '1.0' },
    { upstream: 'GONE', ours: 'GONE', upstreamValue: undefined, ourValue: 'b' },
    { upstream: 'NOT_HERE', ours: 'REGIONS.Mars.version', upstreamValue: 'x', ourValue: undefined },
  ]);
});

/* ---------- Releases ---------- */

test('das neueste stabile Release wird nach Zahlen gewählt, Betas zählen nicht', () => {
  const tags = ['v0.9.0', 'v0.46.1', 'v0.46.0', 'v0.47.0-beta.1', 'v0.100.0-rc1', 'irgendwas', 'v0.46.1.1'];
  assert.equal(upstream.pickLatestStableTag(tags), 'v0.46.1');
  assert.equal(upstream.pickLatestStableTag([...tags, 'v0.100.0']), 'v0.100.0');
  assert.equal(upstream.pickLatestStableTag(['v1.0.0-beta.1']), null);
});

test('die Kommandozeile trennt Angaben und Optionen', () => {
  assert.deepEqual(upstream.parseCommandLine(['pfad', '--ref=v1.2.3', '--json']), {
    positionals: ['pfad'],
    options: { ref: 'v1.2.3', json: true },
  });
});

/* ---------- Schema ---------- */

const SCHEMA_V1 = {
  nested: {
    proto: {
      nested: {
        Demo: { fields: { name: { type: 'string', id: 1 }, mode: { type: 'Mode', id: 2 } } },
        Mode: { values: { OFF: 0, ON: 1 } },
        Old: { fields: { value: { type: 'int32', id: 1 } } },
      },
    },
  },
};
const SCHEMA_V2 = {
  nested: {
    proto: {
      nested: {
        Demo: {
          fields: {
            name: { type: 'bytes', id: 1 },
            mode: { type: 'Mode', id: 2 },
            tags: { rule: 'repeated', type: 'string', id: 3 },
          },
        },
        Mode: { values: { OFF: 0, ON: 1, AUTO: 2 } },
        Fresh: { fields: { id: { type: 'int64', id: 1 } } },
      },
    },
  },
};

test('der Schema-Vergleich nennt neue, entfallene und geänderte Typen mit ihren Feldern', () => {
  assert.deepEqual(diffSchema(SCHEMA_V1, SCHEMA_V1), []);
  assert.deepEqual(diffSchema(SCHEMA_V1, SCHEMA_V2), [
    {
      name: 'proto.Demo',
      kind: 'message',
      change: 'changed',
      details: ['~ name: string = 1 → bytes = 1', '+ tags: repeated string = 3'],
    },
    { name: 'proto.Fresh', kind: 'message', change: 'added', details: ['+ id: int64 = 1'] },
    { name: 'proto.Mode', kind: 'enum', change: 'changed', details: ['+ AUTO: = 2'] },
    { name: 'proto.Old', kind: 'message', change: 'removed', details: [] },
  ]);
});

test('Texte aus mbapi2020 stehen im Bericht wörtlich als Code', () => {
  const text = renderReport({
    base: { commit: 'a'.repeat(40), tag: 'v1.0.0' },
    target: { commit: 'b'.repeat(40), tag: null },
    state: 'behind',
    relevant: true,
    files: [],
    commits: [
      {
        commit: 'c'.repeat(40),
        date: '2026-01-01',
        subject: 'fix: `x` for @someone (#12)',
        categories: ['logic'],
        relevant: true,
      },
    ],
    schema: { changes: [] },
    constants: { differences: [{ upstream: 'A', ours: 'A', upstreamValue: 'a|b @x', ourValue: undefined }] },
  });
  // Als Code löst "#12" keinen Verweis und "@someone" keine Erwähnung aus.
  assert.match(text, /- 2026-01-01 `ccccccc` `fix: 'x' for @someone \(#12\)` \*\*\[Logik\]\*\*/);
  assert.match(text, /\| `A` \| `"a\\\|b @x"` \| `A` \| fehlt \|/);
  assert.match(text, /- Zielstand: bbbbbbb\n/);
});

test('das eingecheckte Schema-Bundle hat die Form, die update-proto schreibt', () => {
  const text = fs.readFileSync(path.join(PROJECT_DIR, 'proto', 'mercedes.json'), 'utf8');
  assert.equal(serializeSchema(JSON.parse(text)), text);
});

/* ---------- Abgleich gegen einen nachgebildeten Klon ---------- */

/** Quelltext einer `*_pb2.py`-Datei mit dem Deskriptor des Schemas, wie ihn mbapi2020 ausliefert. */
function pb2Source(schema) {
  const file = protobuf.Root.fromJSON(schema).toDescriptor('proto3').file[0];
  const bytes = descriptor.FileDescriptorProto.encode(file).finish();
  const literal = [...bytes].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('');
  return `DESCRIPTOR = _descriptor_pool.Default().AddSerializedFile(b'${literal}')\n`;
}

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

/**
 * Legt einen kleinen Git-Klon an, der wie mbapi2020 aufgebaut ist:
 *   v1.0.0         Ausgangsstand
 *   v1.1.0-beta.1  Anmeldung und ein Sensor geändert
 *   v1.1.0         Konstante, Schema und ein neues Modul
 *   v1.2.0         nur eine Übersetzung
 */
function createUpstreamClone() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercedes-upstream-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, stdio: 'pipe' });
  const write = (file, content) => {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const commit = (message, date, tag) => {
    git('add', '--all');
    git('commit', '--quiet', '--message', message, '--date', `${date}T12:00:00Z`);
    git('tag', tag);
  };

  git('init', '--quiet', '--initial-branch=main');
  write('README.md', 'Demo\n');
  write(`${COMPONENT}/const.py`, 'RIS_SDK_VERSION = "1.0"\nREST_API_BASE = "https://example.invalid"\n');
  write(`${COMPONENT}/oauth.py`, 'def login():\n    return 1\n');
  write(`${COMPONENT}/sensor.py`, 'SENSORS = []\n');
  write(`${COMPONENT}/translations/de.json`, '{}\n');
  write(`${COMPONENT}/proto/demo_pb2.py`, pb2Source(SCHEMA_V1));
  commit('Erste Version', '2026-01-01', 'v1.0.0');

  write(`${COMPONENT}/oauth.py`, 'def login():\n    return 2\n');
  write(`${COMPONENT}/sensor.py`, 'SENSORS = ["soc"]\n');
  commit('fix: Anmeldung', '2026-01-02', 'v1.1.0-beta.1');

  write(`${COMPONENT}/const.py`, 'RIS_SDK_VERSION = "2.0"\nREST_API_BASE = "https://example.invalid"\n');
  write(`${COMPONENT}/neues_modul.py`, 'WERT = 1\n');
  write(`${COMPONENT}/proto/demo_pb2.py`, pb2Source(SCHEMA_V2));
  commit('feat: neues Modul', '2026-01-03', 'v1.1.0');

  write(`${COMPONENT}/translations/de.json`, '{"a": "b"}\n');
  commit('Übersetzung', '2026-01-04', 'v1.2.0');

  return { dir, head: () => String(git('rev-parse', 'HEAD')).trim(), status: () => String(git('status', '--porcelain')) };
}

const clone = createUpstreamClone();
test.after(() => fs.rmSync(clone.dir, { recursive: true, force: true }));

const TEST_MAP = {
  rules: [
    { pattern: `${COMPONENT}/proto/*_pb2.py`, category: 'schema', targets: ['proto/mercedes.json'] },
    { pattern: `${COMPONENT}/const.py`, category: 'constants', targets: ['lib/constants.js'] },
    { pattern: `${COMPONENT}/oauth.py`, category: 'logic', targets: ['lib/auth.js'], note: 'Anmeldung' },
    { pattern: `${COMPONENT}/sensor.py`, category: 'ignore', note: 'Entitäten' },
    { pattern: `${COMPONENT}/translations/**`, category: 'ignore', note: 'Übersetzungen' },
    { pattern: '*', category: 'ignore', note: 'Projektdateien' },
  ],
  constants: [
    { upstream: 'RIS_SDK_VERSION', ours: ['RIS_SDK_VERSION'] },
    { upstream: 'REST_API_BASE', ours: ['REGIONS', 'Europe', 'restUrl'] },
  ],
};
const OUR_CONSTANTS_V1 = { RIS_SDK_VERSION: '1.0', REGIONS: { Europe: { restUrl: 'https://example.invalid' } } };
const OUR_CONSTANTS_V2 = { ...OUR_CONSTANTS_V1, RIS_SDK_VERSION: '2.0' };

const runCheck = (options) => check({ checkout: clone.dir, map: TEST_MAP, ...options });

test('die Schema-Dateien eines Commits ergeben das Bundle', () => {
  const commit = upstream.resolveCommit(clone.dir, 'v1.0.0');
  const schema = buildSchema(upstream.readProtoSources(clone.dir, commit));
  assert.deepEqual(schema, SCHEMA_V1);
  assert.equal(countTypes(schema), 2);
});

test('ein neueres Release: Dateien werden zugeordnet, Schema und Konstanten verglichen', () => {
  const report = runCheck({ base: 'v1.0.0', ref: 'v1.1.0', ourSchema: SCHEMA_V1, ourConstants: OUR_CONSTANTS_V1 });

  assert.equal(report.state, 'behind');
  assert.equal(report.relevant, true);
  assert.equal(report.base.tag, 'v1.0.0');
  assert.equal(report.target.tag, 'v1.1.0');
  assert.match(report.target.commit, /^[0-9a-f]{40}$/);

  const byPath = Object.fromEntries(report.files.map((file) => [file.path.slice(COMPONENT.length + 1), file]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(byPath).map(([name, file]) => [name, [file.category, file.status]])),
    {
      'const.py': ['constants', 'modified'],
      'neues_modul.py': ['unknown', 'added'],
      'oauth.py': ['logic', 'modified'],
      'proto/demo_pb2.py': ['schema', 'modified'],
      'sensor.py': ['ignore', 'modified'],
    },
  );
  assert.deepEqual(byPath['oauth.py'].targets, ['lib/auth.js']);
  assert.deepEqual([byPath['oauth.py'].additions, byPath['oauth.py'].deletions], [1, 1]);
  assert.deepEqual(report.summary, { schema: 1, constants: 1, logic: 1, unknown: 1, ignore: 1 });

  assert.deepEqual(
    report.commits.map((commit) => [commit.subject, commit.date, commit.relevant, commit.categories]),
    [
      ['feat: neues Modul', '2026-01-03', true, ['schema', 'constants', 'unknown']],
      ['fix: Anmeldung', '2026-01-02', true, ['logic', 'ignore']],
    ],
  );

  assert.deepEqual(
    report.schema.changes.map((change) => [change.name, change.change]),
    [
      ['proto.Demo', 'changed'],
      ['proto.Fresh', 'added'],
      ['proto.Mode', 'changed'],
      ['proto.Old', 'removed'],
    ],
  );
  assert.deepEqual(report.constants.differences, [
    { upstream: 'RIS_SDK_VERSION', ours: 'RIS_SDK_VERSION', upstreamValue: '2.0', ourValue: '1.0' },
  ]);

  assert.deepEqual(pathsToReview(report).sort(), [
    `${COMPONENT}/const.py`,
    `${COMPONENT}/neues_modul.py`,
    `${COMPONENT}/oauth.py`,
  ]);
  const diff = upstream.diffText(clone.dir, report.base.commit, report.target.commit, pathsToReview(report));
  assert.match(diff, /\+    return 2/);
  assert.doesNotMatch(diff, /SENSORS/);

  const text = renderReport(report);
  assert.match(text, /Ausgangsstand: v1\.0\.0 \([0-9a-f]{7}\)/);
  assert.match(text, /2 neue Commits, davon 2 mit Dateien, die dieses Projekt betreffen/);
  assert.match(text, /Übernahme: zu prüfen/);
  assert.match(text, /\| `oauth\.py` \| Logik \| geändert, \+1\/−1 \| `lib\/auth\.js` \| Anmeldung \|/);
  assert.match(text, /\| `neues_modul\.py` \| nicht zugeordnet \| neu, \+1\/−0 \|/);
  assert.match(text, /`proto\.Fresh` \(message, neu\)/);
  assert.match(text, /\| `RIS_SDK_VERSION` \| `"2\.0"` \| `RIS_SDK_VERSION` \| `"1\.0"` \|/);
  assert.match(text, /`fix: Anmeldung` \*\*\[Logik\]\*\*/);
  assert.match(text, /## Ignoriert \(1 Dateien\)/);
});

test('die Unterlagen enthalten den Bericht, die Unterschiede und die Änderungen je Commit', () => {
  const report = runCheck({ base: 'v1.0.0', ref: 'v1.1.0', ourSchema: SCHEMA_V1, ourConstants: OUR_CONSTANTS_V1 });
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercedes-report-'));
  try {
    writeOutput(report, clone.dir, outDir);
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['changes.diff', 'commits', 'report.json', 'report.md']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8')).target.tag, 'v1.1.0');
    assert.equal(fs.readFileSync(path.join(outDir, 'report.md'), 'utf8'), renderReport(report));

    // Älteste zuerst; je Commit nur die zu prüfenden Dateien, also weder Schema noch Ignoriertes.
    const commits = fs.readdirSync(path.join(outDir, 'commits')).sort();
    assert.equal(commits.length, 2);
    assert.match(commits[0], /^01-[0-9a-f]{7}\.diff$/);
    const first = fs.readFileSync(path.join(outDir, 'commits', commits[0]), 'utf8');
    assert.match(first, /^Commit: {2}[0-9a-f]{40}\nDatum: {3}2026-01-02\nMeldung: fix: Anmeldung\n/);
    assert.match(first, /\+    return 2/);
    assert.doesNotMatch(first, /SENSORS/);
    const second = fs.readFileSync(path.join(outDir, 'commits', commits[1]), 'utf8');
    assert.match(second, /Meldung: feat: neues Modul/);
    assert.match(second, /\+RIS_SDK_VERSION = "2\.0"/);
    assert.match(second, /neues_modul\.py/);
    assert.doesNotMatch(second, /demo_pb2/);

    // Ein zweiter Lauf ohne betroffene Commits räumt die alten Dateien weg.
    const quiet = runCheck({ base: 'v1.1.0', ourSchema: SCHEMA_V2, ourConstants: OUR_CONSTANTS_V2 });
    writeOutput(quiet, clone.dir, outDir);
    assert.equal(fs.existsSync(path.join(outDir, 'commits')), false);
    assert.equal(fs.readFileSync(path.join(outDir, 'changes.diff'), 'utf8'), '');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('ohne Angabe gilt das neueste stabile Release; nur Ignoriertes verlangt keine Übernahme', () => {
  const report = runCheck({ base: 'v1.1.0', ourSchema: SCHEMA_V2, ourConstants: OUR_CONSTANTS_V2 });
  assert.equal(report.target.ref, 'v1.2.0');
  assert.equal(report.state, 'behind');
  assert.equal(report.relevant, false);
  assert.deepEqual(report.summary, { schema: 0, constants: 0, logic: 0, unknown: 0, ignore: 1 });
  assert.deepEqual(report.commits.map((commit) => commit.relevant), [false]);
  assert.deepEqual(report.schema.changes, []);
  assert.deepEqual(report.constants.differences, []);
  assert.deepEqual(pathsToReview(report), []);
  assert.match(renderReport(report), /Übernahme: nichts zu übernehmen/);
});

test('der Ausgangsstand kommt aus proto/source.json', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercedes-project-'));
  try {
    fs.mkdirSync(path.join(projectDir, 'proto'));
    const commit = upstream.resolveCommit(clone.dir, 'v1.2.0');
    fs.writeFileSync(path.join(projectDir, 'proto', 'source.json'), JSON.stringify({ commit }));
    const report = runCheck({ projectDir, ourSchema: SCHEMA_V2, ourConstants: OUR_CONSTANTS_V2 });
    assert.equal(report.state, 'current');
    assert.equal(report.relevant, false);
    assert.deepEqual([report.files, report.commits], [[], []]);
    assert.match(renderReport(report), /Kein neuer Stand/);

    fs.writeFileSync(path.join(projectDir, 'proto', 'source.json'), JSON.stringify({ version: '1.2.0' }));
    assert.throws(() => runCheck({ projectDir, ourSchema: SCHEMA_V2, ourConstants: OUR_CONSTANTS_V2 }), /nennt keinen Commit/);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('ein Schema, das vom Ausgangsstand abweicht, fällt auch ohne neuen Stand auf', () => {
  const report = runCheck({ base: 'v1.2.0', ourSchema: SCHEMA_V1, ourConstants: OUR_CONSTANTS_V2 });
  assert.equal(report.state, 'current');
  assert.equal(report.relevant, true);
  assert.equal(report.schema.changes.length, 4);
});

test('ein Ausgangsstand, der neuer ist als das Ziel, verlangt nichts', () => {
  const report = runCheck({ base: 'v1.2.0', ref: 'v1.0.0', ourSchema: SCHEMA_V2, ourConstants: OUR_CONSTANTS_V2 });
  assert.equal(report.state, 'ahead');
  assert.equal(report.relevant, false);
  assert.deepEqual(report.files, []);
  assert.match(renderReport(report), /nichts zu übernehmen/);
});

test('unbekannte und ungültige Stände werden mit verständlicher Meldung abgelehnt', () => {
  assert.throws(() => runCheck({ base: 'v9.9.9' }), /nicht bekannt/);
  assert.throws(() => runCheck({ base: 'v1.0.0', ref: '--upload-pack=x' }), /Ungültige Angabe/);
  assert.throws(() => check({ checkout: os.tmpdir(), base: 'v1.0.0', map: TEST_MAP }), /kein Git-Klon/);
});

test('der Abgleich lässt den Klon unverändert', () => {
  const before = clone.head();
  runCheck({ base: 'v1.0.0', ref: 'v1.1.0', ourSchema: SCHEMA_V1, ourConstants: OUR_CONSTANTS_V1 });
  assert.equal(clone.head(), before);
  assert.equal(clone.status(), '');
});
