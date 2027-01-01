# Send commands

The command node sends one command to the car for each incoming message, shows its progress in the status, and outputs the result once the car has confirmed it. If the car rejects it, the message ends in an error for a Catch node.

## Sub-features

- `command-payload` takes the value from `msg.payload`.
- `command-dialog` offers only the commands and values the car accepts.
- `command-configured` sends the command chosen in the dialog.
- `command-rejected` reports a rejection by the car to the status and the Catch node.
- `command-invalid` refuses a value outside the range without sending it.
- `command-queue` runs one command at a time and shows how many wait.

## How to get to it (user POV)

- The node **mercedes command** in the palette category `mercedes`, or the example `charge-limit`.
- Its dialog: **Command** and the fields that belong to it.
- A wire into its input, in the example from the inject nodes `80 %` and `100 %`.

## Driving it with control.js

Preconditions:

- `$V up --run command --example charge-limit && export VERIFY_RUN=command`
- `$V doctor` reports no `FAIL`, `$V editor open` succeeded.

- **Set the charge limit.** `$V editor inject '100 %'`. `$V editor status mercedes-command --expect done` succeeds, `$V editor debug --full` shows `command: "maxSoc"` and `state: "FINISHED"`. `$V cloud log command` shows one `charge_program_configure` with `max_soc` 100, and `$V cloud log push` shows the car reporting the new limit.
- **Queue.** `$V editor clear`, `$V editor inject '80 %'`, `$V editor inject '100 %'`. `$V editor debug --expect FINISHED` succeeds; when both are through, `$V cloud log command` has grown by two lines in the order of the clicks.
- **Rejection.** `$V cloud set command=fail`, `$V editor clear`, `$V editor inject '80 %'`. `$V editor status mercedes-command --expect 'rejected by the car'` succeeds and `$V editor debug` shows the node `Error` with `code: "FAILED"` and no `Result`. Return to `$V cloud set command=finish`.
- **Commands the car accepts.** `$V editor edit mercedes-command`. `$V browser text --css '#mercedes-command-capabilities'` prints `The vehicle accepts 7 of the 18 commands. Only these are offered.` `$V browser text --css '#node-input-command'` contains `Lock` and no `Close windows`. `$V browser screenshot command-dialog`.
- **Choose a command.** In the open dialog `$V browser select --css '#node-input-command' lock`, `$V editor done`, `$V editor deploy`, `$V editor inject '80 %'`, `$V editor status mercedes-command --expect done`. The last line of `$V cloud log command` contains `doors_lock`, and the last line of `$V cloud log push` contains `EXTERNAL_LOCKED`.
- **Invalid value.** `$V editor edit mercedes-command`, `$V browser select --css '#node-input-command' maxSoc`, `$V browser fill --css '#node-input-maxSoc' 95`, `$V editor done`, `$V editor deploy`, `$V editor inject '80 %'`. `$V editor status mercedes-command --expect 'Ungültige Ladegrenze'` succeeds and `$V cloud log command` has no new line.
- **Proof.** `$V browser screenshot command-done` after the lock command, together with the `cloud log command` line.

## Gotchas

- The status keeps the last result. `--expect done` right after a second inject can match the first one; compare the time in the status or count the lines of `cloud log command`.
- A value in the dialog wins over `msg.payload`.
- `command=silent` tests the missing confirmation. The node waits 120 s before it reports it, so pass `--timeout 130`.
- The fake car changes its own state for charge limit, charge program, lock, temperature and preconditioning. It only confirms the other commands.
- Seats, departure time, alarm, protection, sunroof, windows and battery conditioning are missing from its capabilities. Add them to `COMMAND_CAPABILITIES` in `scripts/cloud.js` to drive them.
