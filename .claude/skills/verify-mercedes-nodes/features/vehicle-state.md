# Vehicle state

The vehicle node shows state of charge and range below itself and outputs the state of the car as `msg.payload`: when a value changes, on every update, or only on request.

## Sub-features

- `state-status` shows charge, range and, while charging, the power below the node.
- `state-change` sends a message only if a value has changed, with the changed fields in `msg.changed`.
- `state-request` answers an incoming message in every output mode.
- `state-update` sends a message on every update from the car.
- `state-request-only` stays silent until asked.
- `state-position` adds the position only if enabled.
- `state-attributes` adds all raw values as `msg.attributes`.

## How to get to it (user POV)

- The node **mercedes vehicle** in the palette category `mercedes`, or the example `vehicle-state`.
- Its dialog: **Output**, **Add all attributes as msg.attributes**, **Include the vehicle position**.
- A wire into its input, in the example from the inject node `Request state`.

## Driving it with control.js

Preconditions:

- `$V up --run state && export VERIFY_RUN=state`
- `$V doctor` reports no `FAIL`, `$V editor open` succeeded.

- **Status.** `$V editor status mercedes-vehicle --expect '62 % · 318 km'`.
- **Change.** `$V cloud push '{"soc":{"value":63},"chargingactive":{"value":true},"chargingstatus":{"value":"CHARGINGSTATUS_CHARGING"},"charging_power":{"value":10.8}}'`. `$V editor status mercedes-vehicle --expect '63 % · 318 km · 10.8 kW'` and `$V editor debug --expect 'soc: 63'` succeed. `$V editor debug --full` lists `chargingStatus: "CHARGING"` and `chargingPowerKw: 10.8`, and no `position`.
- **No change, no message.** `$V editor clear`, `$V cloud push '{"soc":{"value":63}}'`, `$V cloud push '{"soc":{"value":64}}'`, `$V editor debug --expect 'soc: 64'`. The sidebar holds one message. The second push proves that the first one had arrived.
- **On request.** `$V editor clear`, `$V editor inject 'Request state'`, `$V editor debug --expect 'soc: 64'`.
- **Show the whole message.** `$V editor edit Vehicle`, `$V browser click --css '#dialog-form .red-ui-typedInput-type-select >> nth=0'`, `$V browser click --css '.red-ui-typedInput-options a[value="full"]'`, `$V editor done`.
- **Every update, position, attributes.** `$V editor edit mercedes-vehicle`, `$V browser select --css '#node-input-output' update`, `$V browser click --css '#node-input-position'`, `$V browser click --css '#node-input-attributes'`, `$V editor done`, `$V editor deploy`. Then `$V editor clear`, `$V cloud push '{"soc":{"value":64}}'`, `$V editor debug --expect 'attributes: object'`. `$V editor debug --full` shows `changed: array[0]`, `position` with latitude 48.5 and longitude 9.5, and raw attributes such as `positionLat`.
- **Only on request.** `$V editor edit mercedes-vehicle`, `$V browser select --css '#node-input-output' request`, `$V editor done`, `$V editor deploy`, `$V editor clear`, `$V cloud push '{"soc":{"value":65}}'`, `$V editor status mercedes-vehicle --expect '65 %'`. `$V editor debug` prints `(debug sidebar is empty)`. After `$V editor inject 'Request state'`, one message arrives.
- **Proof.** `$V browser screenshot charging` after the change, `$V browser screenshot request-only` at the end, and `$V cloud log push`.

## Gotchas

- The first message after `up` is sent before the editor is open and never reaches the debug sidebar.
- In the modes `change` and `update`, a deploy that restarts the vehicle node sends the known state once more. Run `editor clear` after the deploy.
- The collapsed line in the sidebar shows only the first five fields. Use `--full` for the others.
- `cloud push` with exit code 1 means that nobody was connected. The change is kept and arrives with the next connection.
- Values the fake car does not report are `null`. Push them if a check needs them.
