#!/usr/bin/env node
'use strict';

const USAGE = `control.js: drives the Mercedes nodes in a disposable Node-RED against a local fake cloud

  setup                          install the browser driver once (needs the npm registry)
  up [options]                   start fake cloud, Node-RED and headless Chrome
       --example <name>          vehicle-state (default), charge-limit or connection-state
       --no-credentials          deploy the example without e-mail and password
       --empty                   start without a flow
       --bare                    start without this package and without a flow
       --lang <en-US|de>         language of editor and runtime (default en-US)
  doctor                         read-only check whether the run is worth driving
  restart                        restart Node-RED only, e.g. after editing lib/ or nodes/
  down                           stop what this run started; evidence stays

  cloud state                    settings of the fake cloud and the state of the car
  cloud set <key=value> ...      login=ok|otp|terms|down  ws=ok|429|503  rest=ok|503
                                 vehicles=1|0|2  command=finish|fail|silent  heartbeat=on|off
  cloud push '<json>'            change the car, e.g. '{"soc":{"value":79}}'
  cloud drop                     cut the WebSocket
  cloud log [event]              requests and messages the cloud received

  editor open                    load the Node-RED editor
  editor import <example>        Import > Examples > this package > <example>
  editor tab <label>             switch to a flow tab, e.g. after an import
  editor edit <node>             double-click a node (id, type or name)
  editor done                    Update/Add/Done in the topmost dialog
  editor deploy                  Deploy and wait until it is through
  editor inject <node>           press the button of an inject node
  editor status <node> [--expect <text>] [--timeout <s>]
  editor debug [--expect <text>] [--timeout <s>] [--full]
                                 messages in the debug sidebar; --full shows all of the newest
  editor clear                   clear the debug sidebar

  browser click|text  <target>
  browser fill|select|press|upload <target> <value>
  browser screenshot <name>      -> evidence/<run>/<name>.png
  browser snapshot <name>        -> evidence/<run>/<name>.aria.txt
       <target> is --css <selector>, --label <text> or --role <role> --name <text>

  cli <vehicles|listen|command|login> [args]   run tools/<script>.js against the fake cloud

  --run <name> on any command (or VERIFY_RUN) keeps parallel runs apart; default "default".`;

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const PLAYWRIGHT = 'playwright-core@1.66.0';
const REPO = path.resolve(__dirname, '../../../..');
const PACKAGE = require(path.join(REPO, 'package.json'));
const BASE = path.join(REPO, '.verify');
const TOOLS = path.join(BASE, 'tools');
const ACCOUNT = { email: 'driver@example.com', password: 'verify-password' };
const EXAMPLES = ['vehicle-state', 'charge-limit', 'connection-state'];
const FLAGS = new Set(['no-credentials', 'empty', 'bare', 'full']);

// --- arguments -------------------------------------------------------------------------

const argv = process.argv.slice(2);
const options = {};
const words = [];
// Everything after `cli` belongs to the script, except a leading --run.
for (let i = 0; i < argv.length; i += 1) {
  const match = /^--([a-z-]+)$/.exec(argv[i]);
  if (words[0] === 'cli' || !match) words.push(argv[i]);
  else if (FLAGS.has(match[1])) options[match[1]] = true;
  else options[match[1]] = argv[(i += 1)];
}
const RUN = options.run ?? process.env.VERIFY_RUN ?? 'default';
if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(RUN)) fail(`--run takes letters, digits, "-" and "_", not "${RUN}".`);
const runDir = path.join(BASE, 'runs', RUN);
const evidence = path.join(BASE, 'evidence', RUN);
const inRun = (...parts) => path.join(runDir, ...parts);
const userDir = inRun('node-red');
const netLog = inRun('network.jsonl');

// --- helpers ---------------------------------------------------------------------------

function fail(message) {
  console.error(`verify: ${message}`);
  process.exit(1);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, seconds, what) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${seconds} s waiting for ${what}${last ? ` (last: ${last})` : ''}`);
    await sleep(150);
  }
}
const readRun = () => (fs.existsSync(inRun('run.json')) ? JSON.parse(fs.readFileSync(inRun('run.json'), 'utf8')) : null);
const saveRun = (run) => fs.writeFileSync(inRun('run.json'), `${JSON.stringify(run, null, 2)}\n`);
const needRun = () => readRun() ?? fail(`run "${RUN}" is not up. Start it with: control.js up`);
const readLines = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

const startTime = (pid) =>
  spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout.trim();
/**
 * A process is ours while pid and start time match; a pid alone can be reused. The command
 * line does not help, because Node-RED overwrites it with its process title.
 */
const isOurs = (entry) => Boolean(entry?.started) && startTime(entry.pid) === entry.started;

function startProcess(name, command, args, env = {}) {
  const out = fs.openSync(inRun(`${name}.log`), 'a');
  const child = spawn(command, args, { cwd: runDir, detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...env } });
  child.on('error', (error) => fs.appendFileSync(inRun(`${name}.log`), `${error.message}\n`));
  child.unref();
  return { pid: child.pid, started: startTime(child.pid) };
}

async function stopProcess(entry) {
  if (!isOurs(entry)) return;
  process.kill(entry.pid, 'SIGTERM');
  try {
    await until(() => !isOurs(entry), 8, `process ${entry.pid} to exit`);
  } catch {
    if (isOurs(entry)) process.kill(entry.pid, 'SIGKILL');
    await until(() => !isOurs(entry), 3, `process ${entry.pid} to be killed`);
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function getJson(url, init) {
  const response = await fetch(url, { ...init, headers: { accept: 'application/json', ...init?.headers }, signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const cloudCall = (run, name, body = {}) =>
  fetch(`${run.cloud}/__verify/${name}`, { method: 'POST', body: JSON.stringify(body) }).then(async (response) => {
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  });

// --- run -------------------------------------------------------------------------------

function findChrome() {
  const candidates = [
    process.env.VERIFY_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((file) => file && fs.existsSync(file)) ?? fail('no Chrome found. Set VERIFY_CHROME to a Chrome or Chromium binary.');
}

function setup() {
  if (!fs.existsSync(path.join(REPO, 'node_modules/node-red'))) fail('node_modules is missing. Run "npm ci" in the repo first.');
  fs.mkdirSync(TOOLS, { recursive: true });
  fs.writeFileSync(path.join(BASE, '.gitignore'), '*\n');
  const result = spawnSync('npm', ['install', '--prefix', TOOLS, '--no-audit', '--no-fund', '--ignore-scripts', PLAYWRIGHT], { stdio: 'inherit' });
  if (result.status !== 0) fail('installing the browser driver failed.');
  console.log(`ready: ${PLAYWRIGHT} in ${TOOLS}, browser ${findChrome()}`);
}

const nodeRedEnv = (run) => ({ VERIFY_CLOUD_URL: run.cloud, VERIFY_NET_LOG: netLog });

async function startNodeRed(run) {
  run.nodeRedStarted = Date.now();
  run.processes.nodeRed = startProcess(
    'node-red',
    process.execPath,
    ['-r', path.join(__dirname, 'preload.js'), path.join(REPO, 'node_modules/node-red/red.js'), '--settings', path.join(userDir, 'settings.js')],
    nodeRedEnv(run),
  );
  saveRun(run);
  await until(() => getJson(`${run.url}/settings`), 40, `Node-RED (see ${inRun('node-red.log')})`);
}

/** Deploys an example through the same admin API call the editor's Deploy button makes. */
async function deployExample(run, name, withCredentials) {
  const flow = JSON.parse(fs.readFileSync(path.join(REPO, 'examples', `${name}.json`), 'utf8'));
  if (withCredentials) for (const node of flow) if (node.type === 'mercedes-account') node.credentials = ACCOUNT;
  await getJson(`${run.url}/flows`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'node-red-deployment-type': 'full' },
    body: JSON.stringify(flow),
  });
}

async function up() {
  const old = readRun();
  if (old && Object.values(old.processes).some(isOurs)) fail(`run "${RUN}" is already up at ${old.url}. Use it, stop it with "down", or pick another --run.`);
  const example = options.example ?? 'vehicle-state';
  if (!EXAMPLES.includes(example)) fail(`--example takes ${EXAMPLES.join(', ')}.`);
  const lang = options.lang ?? 'en-US';
  if (!['en-US', 'de'].includes(lang)) fail('--lang takes en-US or de.');
  if (!fs.existsSync(path.join(TOOLS, 'node_modules/playwright-core'))) fail('the browser driver is missing. Run: control.js setup');
  const chrome = findChrome();

  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(userDir, 'node_modules'), { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(netLog, '');

  const dependencies = {};
  if (!options.bare) {
    // Linked like "npm run dev" does it, so a change in the checkout only needs "restart".
    const link = path.join(userDir, 'node_modules', ...PACKAGE.name.split('/'));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(REPO, link, 'dir');
    dependencies[PACKAGE.name] = `file:${REPO}`;
  }
  fs.writeFileSync(path.join(userDir, 'package.json'), `${JSON.stringify({ name: 'verify-run', private: true, dependencies }, null, 2)}\n`);

  const port = await freePort();
  const settings = {
    uiPort: port,
    uiHost: '127.0.0.1',
    userDir,
    flowFile: 'flows.json',
    credentialSecret: 'verify-only',
    lang,
    telemetry: { enabled: false, updateNotification: false },
    logging: { console: { level: 'debug', metrics: false, audit: false } },
    editorTheme: { tours: false, projects: { enabled: false } },
  };
  fs.writeFileSync(path.join(userDir, 'settings.js'), `module.exports = ${JSON.stringify(settings, null, 2)};\n`);

  const run = { run: RUN, url: `http://127.0.0.1:${port}`, lang, bare: Boolean(options.bare), processes: {} };
  try {
    run.processes.cloud = startProcess('cloud', process.execPath, [path.join(__dirname, 'cloud.js'), runDir]);
    saveRun(run);
    run.cloud = `http://127.0.0.1:${await until(() => fs.existsSync(inRun('cloud.port')) && fs.readFileSync(inRun('cloud.port'), 'utf8'), 10, `the fake cloud (see ${inRun('cloud.log')})`)}`;
    await startNodeRed(run);

    const profile = inRun('chrome');
    run.processes.chrome = startProcess('chrome', chrome, [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      `--accept-lang=${lang}`,
      '--window-size=1440,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      // Only the instances of this run are reachable from the browser.
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      'about:blank',
    ]);
    saveRun(run);
    const portFile = path.join(profile, 'DevToolsActivePort');
    run.cdp = `http://127.0.0.1:${await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0], 20, `Chrome (see ${inRun('chrome.log')})`)}`;
    saveRun(run);

    if (!options.bare && !options.empty) {
      const withCredentials = !options['no-credentials'];
      await deployExample(run, example, withCredentials);
      if (withCredentials) await until(async () => (await cloudCall(run, 'state')).connections > 0, 20, 'the nodes to sign in and connect');
      run.example = example;
      saveRun(run);
    }
  } catch (error) {
    console.error(`verify: ${error.message}`);
    await down();
    process.exit(1);
  }
  console.log(`run "${RUN}" is up
  editor    ${run.url}
  cloud     ${run.cloud}
  account   ${ACCOUNT.email} / ${ACCOUNT.password} (fake)
  flow      ${run.example ?? 'none'}
  user dir  ${userDir}
  evidence  ${evidence}`);
}

async function restart() {
  const run = needRun();
  await stopProcess(run.processes.nodeRed);
  await startNodeRed(run);
  console.log(`Node-RED restarted at ${run.url}`);
}

async function down() {
  const run = readRun();
  if (!run) {
    console.log(`run "${RUN}" is not up`);
    return;
  }
  for (const name of ['chrome', 'nodeRed', 'cloud']) await stopProcess(run.processes[name]);
  // Appended, because a journey can use the same run name for several instances.
  for (const file of ['node-red.log', 'cloud.jsonl', 'network.jsonl']) {
    if (fs.existsSync(inRun(file))) fs.appendFileSync(path.join(evidence, file), fs.readFileSync(inRun(file)));
  }
  const left = Object.entries(run.processes).filter(([, entry]) => isOurs(entry));
  if (left.length > 0) fail(`still running: ${left.map(([name, { pid }]) => `${name} (${pid})`).join(', ')}`);
  fs.rmSync(runDir, { recursive: true, force: true });
  console.log(`run "${RUN}" is down, evidence in ${evidence}`);
}

function newestSource() {
  let newest = 0;
  for (const dir of ['lib', 'nodes', 'proto']) {
    for (const file of fs.readdirSync(path.join(REPO, dir), { recursive: true })) newest = Math.max(newest, fs.statSync(path.join(REPO, dir, file)).mtimeMs);
  }
  return newest;
}

async function doctor() {
  const run = needRun();
  let healthy = true;
  const report = (ok, name, detail) => {
    healthy &&= ok;
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(12)} ${detail}`);
  };
  for (const [name, entry] of Object.entries(run.processes)) report(isOurs(entry), name, `pid ${entry.pid}`);
  for (const [name, url] of [['editor port', run.url], ['cloud port', run.cloud]]) {
    const owner = spawnSync('lsof', ['-nP', '-t', `-iTCP:${new URL(url).port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim();
    report(Object.values(run.processes).some(({ pid }) => pid === Number(owner)), name, `${url} owned by pid ${owner || 'nobody'}`);
  }
  try {
    const { version } = await getJson(`${run.url}/settings`);
    const ours = (await getJson(`${run.url}/nodes`)).filter((set) => set.module === PACKAGE.name);
    const broken = ours.filter((set) => set.err || !set.enabled);
    const expected = Object.keys(PACKAGE['node-red'].nodes).length;
    if (run.bare && ours.length === 0) report(true, 'package', `not installed (--bare), Node-RED ${version}`);
    else {
      report(
        ours.length === expected && broken.length === 0 && ours[0].version === PACKAGE.version,
        'package',
        `${ours.length}/${expected} node sets of ${PACKAGE.name} ${ours[0]?.version ?? '-'} (checkout ${PACKAGE.version}), Node-RED ${version}`,
      );
      if (!run.bare) report(newestSource() < run.nodeRedStarted, 'code', newestSource() < run.nodeRedStarted ? 'loaded after the last change' : 'changed after the start; run: control.js restart');
      const redirected = readLines(netLog).some((line) => line.event === 'redirected' && line.pid === run.processes.nodeRed.pid);
      report(redirected, 'redirect', redirected ? 'lib/constants.js points at the fake cloud' : 'lib/constants.js was not redirected');
    }
  } catch (error) {
    report(false, 'node-red', error.message);
  }
  const refused = readLines(netLog).filter((line) => line.event === 'refused');
  report(refused.length === 0, 'network', refused.length === 0 ? 'no connection left this machine' : `refused: ${[...new Set(refused.map((line) => line.host))].join(', ')}`);
  try {
    const { config, connections } = await cloudCall(run, 'state');
    const settings = Object.entries(config).map((entry) => entry.join('=')).join(' ');
    console.log(`info  cloud        ${connections} live connection(s), ${settings}`);
  } catch (error) {
    report(false, 'cloud', error.message);
  }
  try {
    await getJson(`${run.cdp}/json/version`);
    report(true, 'browser', run.cdp);
  } catch (error) {
    report(false, 'browser', error.message);
  }
  if (!healthy) process.exitCode = 1;
}

// --- fake cloud ------------------------------------------------------------------------

async function cloud([action, ...rest]) {
  const run = needRun();
  if (action === 'state') console.log(JSON.stringify(await cloudCall(run, 'state'), null, 2));
  else if (action === 'set') console.log(JSON.stringify(await cloudCall(run, 'set', Object.fromEntries(rest.map((pair) => pair.split('='))))));
  else if (action === 'push') {
    const { sent } = await cloudCall(run, 'push', JSON.parse(rest[0]));
    console.log(`pushed to ${sent} connection(s)`);
    if (sent === 0) fail('nobody is connected; the change arrives with the next connection.');
  } else if (action === 'drop') console.log(JSON.stringify(await cloudCall(run, 'drop')));
  else if (action === 'log') {
    for (const line of readLines(inRun('cloud.jsonl'))) if (!rest[0] || line.event === rest[0]) console.log(JSON.stringify(line));
  } else fail('cloud takes state, set, push, drop or log.');
}

// --- browser ---------------------------------------------------------------------------

async function openPage(run) {
  const { chromium } = require(path.join(TOOLS, 'node_modules/playwright-core'));
  const browser = await chromium.connectOverCDP(run.cdp);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(10_000);
  return page;
}

/** Id of a node on the canvas, given as id, type or name. Reads the editor, changes nothing. */
async function nodeId(page, reference) {
  const ids = await page.evaluate((wanted) => {
    const found = [];
    window.RED.nodes.eachNode((node) => {
      if ([node.id, node.type, node.name].includes(wanted)) found.push(node.id);
    });
    return found;
  }, reference);
  if (ids.length !== 1) throw new Error(`${ids.length} nodes match "${reference}"${ids.length > 1 ? `: ${ids.join(', ')}` : ''}`);
  return ids[0];
}
async function onCanvas(page, reference, part = '') {
  const id = await nodeId(page, reference);
  // Node ids can contain characters that #id selectors do not accept.
  const node = page.locator(`[id="${id}"]`);
  if ((await node.count()) === 0) {
    const tab = await page.evaluate((wanted) => window.RED.nodes.workspace(window.RED.nodes.node(wanted).z)?.label, id);
    throw new Error(`"${reference}" is on the tab "${tab}". Run: control.js editor tab '${tab}'`);
  }
  return part ? node.locator(part) : node;
}

async function loadEditor(page, url) {
  await page.goto(url);
  await page.locator('#red-ui-header-button-deploy').waitFor();
  await page.locator('.red-ui-loading-progress').waitFor({ state: 'detached' });
  // Messages only reach the debug sidebar once the editor is connected.
  await page.waitForFunction(() => window.RED?.nodes && document.querySelector('.red-ui-palette-node'));
}

const expectText = (read, seconds) =>
  until(async () => {
    const text = await read();
    return text.includes(options.expect) ? { text } : false;
  }, seconds, `"${options.expect}"`).catch(async (error) => {
    throw new Error(`${error.message}; shown: ${(await read()) || '(nothing)'}`);
  });

async function editor([action, reference]) {
  const run = needRun();
  const page = await openPage(run);
  const timeout = Number(options.timeout ?? 15);
  if (action === 'open') {
    await loadEditor(page, run.url);
    console.log(`editor open: ${await page.title()} ${page.url()}`);
    return;
  }
  if (!page.url().startsWith(run.url)) throw new Error('the editor is not loaded. Run: control.js editor open');

  if (action === 'import') {
    await page.locator('#red-ui-workspace-chart').press('Control+i');
    const dialog = page.getByRole('dialog').filter({ has: page.locator('#red-ui-clipboard-dialog-import-tabs') });
    await dialog.locator('#red-ui-tab-red-ui-clipboard-dialog-import-tab-examples').click();
    await dialog.locator('.red-ui-treeList-label', { hasText: PACKAGE.name }).click();
    await dialog.locator('.red-ui-treeList-label', { hasText: reference }).click();
    await dialog.locator('#red-ui-clipboard-dialog-ok').click();
    await dialog.waitFor({ state: 'hidden' });
    console.log(`imported ${reference}`);
  } else if (action === 'tab') {
    const tab = page.locator('#red-ui-workspace-tabs li', { hasText: reference });
    await tab.click();
    await page.locator('#red-ui-workspace-tabs li.active', { hasText: reference }).waitFor();
    console.log(`tab ${reference}`);
  } else if (action === 'edit') {
    await (await onCanvas(page, reference)).locator('.red-ui-flow-node').dblclick();
    await page.locator('#node-dialog-ok').waitFor();
    console.log(`dialog of ${reference} open`);
  } else if (action === 'done') {
    // The editor shows one dialog at a time and names the stack in its breadcrumbs.
    const title = async () => (await page.locator('.red-ui-tray-breadcrumbs').allInnerTexts()).join();
    const before = await title();
    await page.locator('#node-config-dialog-ok:visible, #node-dialog-ok:visible').click();
    await until(async () => (await title()) !== before, 5, 'the dialog to close');
    console.log('dialog closed');
  } else if (action === 'deploy') {
    const response = page.waitForResponse((entry) => entry.url().endsWith('/flows') && entry.request().method() === 'POST');
    await page.locator('#red-ui-header-button-deploy').click();
    const status = (await response).status();
    await page.locator('#red-ui-header-button-deploy.disabled').waitFor();
    console.log(`deployed (HTTP ${status})`);
  } else if (action === 'inject') {
    await (await onCanvas(page, reference)).locator('.red-ui-flow-node-button-button').click({ force: true });
    console.log(`pressed ${reference}`);
  } else if (action === 'status') {
    const label = await onCanvas(page, reference, '.red-ui-flow-node-status-label');
    const read = async () => (await label.textContent()) ?? '';
    if (options.expect !== undefined) await expectText(read, timeout);
    console.log(`status of ${reference}: ${await read()}`);
  } else if (action === 'debug' || action === 'clear') {
    await page.locator('#red-ui-workspace-chart').press('Control+g');
    await page.keyboard.press('d');
    if (action === 'clear') {
      await page.locator('#red-ui-sidebar-debug-clear').click();
      console.log('debug sidebar cleared');
      return;
    }
    const messages = page.locator('.red-ui-debug-msg');
    const read = async () => (await messages.allInnerTexts()).map((text) => text.replace(/\s*\n\s*/g, ' ').trim()).join('\n');
    if (options.expect !== undefined) await expectText(read, timeout);
    if (options.full) {
      const newest = messages.last();
      // Opening one level can reveal further collapsed ones.
      const collapsed = newest.locator('.red-ui-debug-msg-row.collapsed > .red-ui-debug-msg-expandable:visible, .red-ui-debug-msg-element.collapsed > .red-ui-debug-msg-expandable:visible');
      for (let opened = 0; opened < 300 && (await collapsed.count()) > 0; opened += 1) await collapsed.first().click();
      console.log((await newest.innerText()).replace(/\n+/g, '\n'));
      return;
    }
    console.log((await read()) || '(debug sidebar is empty)');
  } else throw new Error('editor takes open, import, tab, edit, done, deploy, inject, status, debug or clear.');
}

async function browser([action, ...rest]) {
  const run = needRun();
  const page = await openPage(run);
  if (action === 'screenshot' || action === 'snapshot') {
    if (!/^[\w-]+$/.test(rest[0] ?? '')) throw new Error(`${action} needs a file name of letters, digits, "-" and "_".`);
    const file = path.join(evidence, `${rest[0]}.${action === 'screenshot' ? 'png' : 'aria.txt'}`);
    if (action === 'screenshot') await page.screenshot({ path: file });
    else fs.writeFileSync(file, `${page.url()}\n${await page.locator('body').ariaSnapshot()}\n`);
    console.log(file);
    return;
  }
  const target = options.css
    ? page.locator(options.css)
    : options.label
      ? page.getByLabel(options.label)
      : options.role
        ? page.getByRole(options.role, { name: options.name })
        : null;
  if (!target) throw new Error('name a target with --css, --label or --role/--name.');
  const element = target.filter({ visible: true });
  if (action === 'click') await element.click();
  else if (action === 'fill') await element.fill(rest[0]);
  else if (action === 'select') await element.selectOption(rest[0]);
  else if (action === 'press') await element.press(rest[0]);
  // File inputs are hidden behind a button.
  else if (action === 'upload') await target.setInputFiles(path.resolve(rest[0]));
  else if (action === 'text') console.log((await element.allInnerTexts()).join('\n'));
  else throw new Error('browser takes click, fill, select, press, upload, text, screenshot or snapshot.');
  if (action !== 'text') console.log(`${action}: done`);
}

// --- command line tools ----------------------------------------------------------------

function cli([script, ...args]) {
  const run = needRun();
  if (!['vehicles', 'listen', 'command', 'login'].includes(script)) fail('cli takes vehicles, listen, command or login.');
  // Own working directory and token file: the checkout can hold a real .mercedes-token.json.
  const cwd = inRun('cli');
  fs.mkdirSync(cwd, { recursive: true });
  const result = spawnSync(process.execPath, ['-r', path.join(__dirname, 'preload.js'), path.join(REPO, 'tools', `${script}.js`), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 150_000,
    env: {
      ...process.env,
      ...nodeRedEnv(run),
      MERCEDES_TOKEN_FILE: path.join(cwd, '.mercedes-token.json'),
      MERCEDES_REGION: 'Europe',
      MERCEDES_EMAIL: ACCOUNT.email,
      MERCEDES_PASSWORD: ACCOUNT.password,
    },
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  console.log(`exit code ${result.status}`);
  process.exitCode = result.status ?? 1;
}

// --- main ------------------------------------------------------------------------------

/** Every command and its output ends up in the evidence as transcript.log. */
function record() {
  const parts = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    // With "control.js … | head" the reader may leave early; the command still has to finish.
    stream.on('error', () => {});
    stream.write = (chunk, ...rest) => {
      parts.push(String(chunk));
      return write(chunk, ...rest);
    };
  }
  process.on('exit', (code) => {
    if (!fs.existsSync(evidence)) return;
    const shown = argv.map((arg) => (/^[\w./=@:-]+$/.test(arg) ? arg : `'${arg}'`)).join(' ');
    fs.appendFileSync(path.join(evidence, 'transcript.log'), `\n[${new Date().toISOString()}] $ control.js ${shown}\n${parts.join('')}[exit ${code}]\n`);
  });
}

const [name, ...rest] = words;
const commands = { setup, up, doctor, restart, down, cloud, editor, browser, cli };
if (!Object.hasOwn(commands, name ?? '')) {
  console.log(USAGE);
  process.exit(name === undefined || name === 'help' ? 0 : 1);
}
record();
Promise.resolve(commands[name](rest)).then(
  // The connection to the browser would keep the process alive; Chrome itself stays up.
  () => process.exit(),
  (error) => fail(error.message.split('\n').slice(0, 12).join('\n')),
);
