# Command line tools

Developers use the scripts in `tools/` to sign in, list vehicles, watch live data and send commands without Node-RED. They exist only in the checkout, not in the package.

## Sub-features

- `cli-login` signs in and stores the token.
- `cli-vehicles` lists the vehicles with a masked VIN.
- `cli-listen` prints the live data.
- `cli-status` lists the commands the car accepts.
- `cli-command` sends a command and prints what the car reports.

## How to get to it (user POV)

- `npm run login`, `npm run vehicles`, `npm run listen`, `npm run command -- <command>`.

## Driving it with control.js

Preconditions:

- `$V up --run cli && export VERIFY_RUN=cli`
- `$V doctor` reports no `FAIL`. The editor is not needed.

- **Without a token.** `$V cli vehicles` ends with exit code 1 and `Kein Token gefunden`.
- **Sign in.** `$V cli login` prints `Anmeldung erfolgreich` and a token path below `.verify/runs/cli/`.
- **List the vehicles.** `$V cli vehicles` prints `TES…0001  EQ Testmodell`. With `--full` it prints the whole VIN.
- **Accepted commands.** `$V cli command status` lists `maxSoc, chargeProgram, preconditioningStart, preconditioningStop, temperature, lock, flashLights`.
- **Send a command.** `$V cli command max-soc 90 --yes` prints `Bestätigt (FINISHED).` and `Ladegrenze 90 %`. `$V cloud log command` shows `max_soc` 90.
- **Invalid value.** `$V cli command max-soc 95 --yes` ends with exit code 1 and `Ungültige Ladegrenze "95"`. `$V cloud log command` has no new line.
- **Watch.** `$V cli listen --seconds=3` prints `SOC 62 % (max. 90 %)` and ends with exit code 0.
- **Proof.** `transcript.log` holds all commands with output and exit codes.

## Gotchas

- Never run the `npm run` commands themselves: they use the real token in the checkout and, for `command`, the real car.
- `control.js cli` passes e-mail and password as environment variables. The hidden password prompt and the question `Jetzt an das Fahrzeug senden? [j/N]` need a terminal and are not covered. Without `--yes`, `command` ends with exit code 1.
- The output is German.
