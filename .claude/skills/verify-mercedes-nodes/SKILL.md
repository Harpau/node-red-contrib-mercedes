---
name: verify-mercedes-nodes
description: "Drive the Mercedes Node-RED nodes of this repo (vehicle, command, connection, account) the way a user does: in a real Node-RED editor in headless Chrome, signed in to a local fake Mercedes cloud. Also covers the package upload in the palette manager and the command line tools in tools/. Use to prove a change in nodes/, lib/, proto/, examples/ or tools/ in the running app, to reproduce a bug, or to take screenshots of the editor. Never contacts Mercedes."
---

# Verify the Mercedes nodes

The user-facing surface is the Node-RED editor: palette, dialogs, node status, debug sidebar. Secondary surfaces are the package installation and `tools/*.js`.

`scripts/control.js` starts a disposable Node-RED with this checkout linked in, plus a fake Mercedes cloud with one car, plus headless Chrome. Everything from the login to protobuf runs unmodified over real HTTP and WebSocket. Only the addresses in `lib/constants.js` are redirected.

Three instances are off limits, because they can hold a real account and too many connections make Mercedes block it (HTTP 429):

- `npm run dev` and port 18801 (`.node-red-dev/`)
- any Node-RED on port 1880
- `npm run login|vehicles|listen|record|command` in the checkout, which use the real `.mercedes-token.json`. Use `control.js cli` instead.

All commands below run from the repo root. `control.js` without arguments prints the full usage.

```bash
V=.claude/skills/verify-mercedes-nodes/scripts/control.js
```

## Launch

```bash
npm ci        # only if node_modules/ is missing
$V setup      # only if .verify/tools/ is missing; fetches playwright-core from npm
$V up         # about 5 s
```

`up` returns when Node-RED answers, the example flow is deployed, and its nodes have signed in and connected. It prints the URLs and paths. It always starts from an empty user directory. Options:

| Option | Effect |
|---|---|
| `--example charge-limit` or `connection-state` | deploys another file from `examples/`; default is `vehicle-state` |
| `--no-credentials` | same flow without e-mail and password |
| `--empty` | package loaded, no flow |
| `--bare` | package not installed, for the upload journey |
| `--lang de` | German editor and runtime |
| `--run <name>` | separate instance; add it to every command or set `VERIFY_RUN` |

Runs with different names work side by side; ports are picked freely. `up` refuses a name that is already running.

After editing `lib/`, `nodes/` or `proto/`, run `$V restart`, then `$V editor open`. Node-RED keeps the old code until then.

## Doctor

```bash
$V doctor
```

Read-only; run it first and whenever something looks off. It checks that the processes and ports belong to this run, that Node-RED loaded all four node sets in the checkout's version, that no source file is newer than the process, that the redirect to the fake cloud is active, and that no connection tried to leave the machine. Any `FAIL` line means exit code 1: fix that before you trust a result.

## Drive

Read [features/README.md](features/README.md), then follow the file for the feature you changed. The building blocks:

```bash
$V editor open                                       # load the editor first
$V editor status mercedes-vehicle --expect '62 %'    # waits up to 15 s, exit 1 if it never shows
$V editor inject 'Request state'                     # button of an inject node
$V editor debug --full                               # newest message with all nested values
$V editor edit mercedes-vehicle                      # open the dialog
$V browser select --css '#node-input-output' update  # dialog fields are #node-input-<field>
$V editor done                                       # confirm the topmost dialog
$V editor deploy
$V cloud push '{"soc":{"value":79}}'                 # the car changes
$V cloud set command=fail                            # the car or Mercedes misbehaves
$V cloud log command                                 # what the car actually received
```

- Name a node by id, type or name. Ids come from `examples/*.json`.
- Account dialogs use `#node-config-input-<field>` instead of `#node-input-<field>`.
- `cloud push` takes attribute names of `proto.VehicleStatusUpdate` and rejects unknown names and enum values.
- `browser` also takes `--role <role> --name <text>` and `--label <text>`.

## Evidence

Everything goes to `.verify/evidence/<run>/`, which git ignores:

- `transcript.log`: every `control.js` command with output and exit code, written automatically
- `<name>.png` and `<name>.aria.txt`: from `$V browser screenshot <name>` and `$V browser snapshot <name>`
- `cloud.jsonl`, `node-red.log`, `network.jsonl`: added by `down`

Logs of several instances under one run name accumulate in the same files. Pick an unused `--run` name for a proof you hand over.

A proof meets these standards:

- It uses the path of the user: dialog, Deploy, inject button. `up` seeds its flow through the admin API, so a change to dialogs, defaults or the example import needs the journey in `features/sign-in.md`.
- It shows the action and the resulting state, not only the final screen.
- It checks the other end too. For a command that is `cloud log command` and the change of the car; for the connection it is `cloud log handshake`.
- It names the limits. The fake cloud implements this repo's understanding of the protocol. It cannot prove that Mercedes or a real car behaves that way; say so when a change touches the protocol.
- `npm test` is separate and does not replace any of this.

## Cleanup

```bash
$V down
```

Stops only the processes this run started (matched by pid and start time), deletes `.verify/runs/<run>/` and keeps the evidence. Run it after failed attempts as well. Use one `down` per `--run` name; `ls .verify/runs` shows what is left. Do not kill `node` or Chrome by name: the user's own Node-RED and browser would go too.

## Helpers

- `scripts/control.js`: the only entry point.
- `scripts/cloud.js`: fake cloud and car, started by `up`. Extend it when a feature needs a capability, attribute or answer that is missing.
- `scripts/preload.js`: loaded into Node-RED and the command line tools. Redirects the addresses and refuses every non-local TCP connection.

Chrome is taken from its usual place on macOS and Linux; set `VERIFY_CHROME` for another binary.
