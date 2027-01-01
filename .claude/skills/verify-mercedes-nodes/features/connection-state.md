# Connection state

The connection node shows whether the connection to Mercedes works, and reports a flow when it fails, is blocked or needs a new sign-in, and when it works again.

## Sub-features

- `connection-ok` shows a working connection, including its regular pauses.
- `connection-request` answers an incoming message with the current state.
- `connection-blocked` shows a block by Mercedes (HTTP 429) and the next attempt.
- `connection-delay` withholds a short disturbance from the flow.
- `connection-report` reports a disturbance and its end.
- `connection-signin` reports missing credentials at once.

## How to get to it (user POV)

- The node **mercedes connection** in the palette category `mercedes`, or the example `connection-state`.
- Its dialog: **Delay**, the seconds before a disturbance is reported.
- A wire into its input, in the example from the inject node `Request state`.

## Driving it with control.js

Preconditions:

- `$V up --run connection --example connection-state && export VERIFY_RUN=connection`
- `$V doctor` reports no `FAIL`, `$V editor open` succeeded.

- **Connected.** `$V editor status mercedes-connection --expect connected`.
- **Blocked.** `$V cloud set ws=429`, `$V cloud drop`, `$V editor status mercedes-connection --expect 'blocked (HTTP 429)' --timeout 30`. `$V cloud log handshake` ends with status 429.
- **Ask for the state.** `$V editor inject 'Request state'`, `$V editor debug --expect 'state: "blocked"'`. The message comes from the debug node `Blocked` and names `nextAttemptAt`. Apart from this answer the flow got no message from the connection node, because the disturbance is shorter than the delay of 60 s.
- **Recover.** `$V cloud set ws=ok`, `$V editor status mercedes-connection --expect connected --timeout 60`. `$V editor debug` still shows no message about it.
- **Report without delay.** `$V editor edit mercedes-connection`, `$V browser fill --css '#node-input-delay' 0`, `$V editor done`, `$V editor deploy`, `$V editor clear`. `$V cloud set ws=503`, `$V cloud drop`, `$V editor debug --expect 'state: "error"' --timeout 30`. Then `$V cloud set ws=ok`, `$V editor debug --expect 'state: "connected"' --timeout 60`.
- **Missing sign-in.** `$V down`, `$V up --example connection-state --no-credentials`, `$V editor open`. `$V editor status mercedes-connection --expect 'sign-in required'` succeeds.
- **Proof.** `$V browser screenshot blocked` while blocked, `$V browser screenshot recovered` after the last message, and `$V cloud log handshake`.

## Gotchas

- The client waits 10 s after a cut connection and about 40 s after a rejected one. These are the real timings; do not shorten them in `lib/` for a test.
- `cloud set ws=…` only affects new connections. `cloud drop` cuts the current one.
- `heartbeat=off` shows the normal pause: the connection closes after 30 s and returns 60 s later, and the status stays `connected`.
- The line `Mercedes rejects the connection …` in the sidebar is a warning of the account node, not a message of the connection node.
