# Verification map of the Mercedes nodes

This directory is the maintained source for verifying the user-facing behavior of this package. Read the index before driving, then use the matching feature file as the recipe.

## Baseline preconditions

- Commands run from the repo root with `V=.claude/skills/verify-mercedes-nodes/scripts/control.js`.
- Each feature file names its `up` command. Run `$V doctor` and then `$V editor open` after it.
- The fake account is `driver@example.com` with password `verify-password`. Every other combination is rejected with HTTP 401.
- The car `TESTVIN0000000001` starts at 62 %, 318 km, charge limit 80 %, unlocked, closed, not plugged in, 22 °C.
- The fake cloud starts with `login=ok ws=ok rest=ok vehicles=1 command=finish heartbeat=on`.
- Never drive an instance that this run did not start.

## Driving conventions

- Start every feature file from a fresh `up`. Within a file the steps build on each other in order.
- Use `--expect` instead of a pause. It fails with exit code 1 and prints what was shown.
- `editor debug --expect` looks at all messages in the sidebar. Run `editor clear` first if an older message could match.
- Labels are those of the default language `en-US`. Error texts from `lib/` are German in every language.

## Proof and skip reporting

- Capture the user action and the resulting state. `transcript.log` records the commands; add a screenshot of the end state.
- For commands and connection changes, add the matching `cloud log` lines.
- Name the sub-feature id with every artifact you cite.
- Report a path you could not reach with the command you tried and its output. Do not report it as verified through another path.

## Feature entry contract

Each feature file has an H1, one paragraph, and exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with control.js`, `Gotchas`. Name only user paths, stable handles, required state, commands and observable results.

## Features

- [Sign in](./sign-in.md): import an example, enter the account, load the vehicles; wrong password, 2FA and missing credentials.
- [Vehicle state](./vehicle-state.md): node status, messages on change, on update and on request, position and raw attributes.
- [Send commands](./send-commands.md): command node with values from the message or the dialog, rejection by the car, commands offered by the dialog.
- [Connection state](./connection-state.md): blocked, disturbed and restored connection, and the reporting delay.
- [Install the package](./install-package.md): upload of the `.tgz` in the palette manager.
- [Command line tools](./command-line-tools.md): `login`, `vehicles`, `listen` and `command` from `tools/`.

Not mapped yet: several vehicles in one account (`cloud set vehicles=2`; only the first one reports data), the long pause after repeated HTTP 429, regions other than Europe, `tools/record.js`, and use as a library.
