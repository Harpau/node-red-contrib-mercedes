# Sign in

A user imports an example, enters e-mail and password in the account node, and deploys. The nodes then sign in, show live data, and keep the sign-in across restarts. Rejected or missing credentials appear as a red node status.

## Sub-features

- `signin-import` imports an example from the package through the import dialog.
- `signin-ok` signs in with the credentials from the account dialog.
- `signin-rejected` reports a wrong password and does not retry it.
- `signin-2fa` reports an account with two-factor authentication.
- `signin-missing` reports an account without credentials.
- `signin-lookup` fills the VIN from the vehicles of the account.
- `signin-persist` reuses the stored token after a restart.

## How to get to it (user POV)

- **Import > Examples > @compeso/node-red-contrib-mercedes** in the editor menu, or `Ctrl+I`.
- The pencil next to **Account** in the dialog of any Mercedes node.
- The magnifier next to **VIN** in the dialog of the vehicle or command node.

## Driving it with control.js

Preconditions:

- `$V up --run signin --empty && export VERIFY_RUN=signin`
- `$V doctor` reports no `FAIL`, `$V editor open` succeeded.

- **Import the example.** `$V editor import vehicle-state`, then `$V editor tab 'Mercedes vehicle state'`. The canvas shows `Request state`, `mercedes vehicle` and `Vehicle`.
- **Open the account.** `$V editor edit mercedes-vehicle`, then `$V browser click --css '#node-input-btn-account-edit'`. `$V browser screenshot account` shows region `Europe` and empty fields for e-mail and password.
- **Enter a wrong password.** `$V browser fill --css '#node-config-input-email' driver@example.com`, `$V browser fill --css '#node-config-input-password' wrong-password`, `$V editor done` twice (account, vehicle), `$V editor deploy`. `$V editor status mercedes-vehicle --expect 'sign-in required'` also shows `HTTP 401`. `$V cloud log http` contains exactly one `POST /ciam/auth/login/pass`, and no more follow.
- **Correct it.** Open the account as above, `$V browser fill --css '#node-config-input-password' verify-password`, `$V editor done` twice, `$V editor deploy`. `$V editor status mercedes-vehicle --expect '62 % · 318 km'` succeeds and `$V cloud log handshake` shows one status 101.
- **Load the vehicles.** `$V editor edit mercedes-vehicle`, `$V browser click --css '#node-input-vin-lookup'`. `$V browser text --css '.ui-autocomplete'` prints `TESTVIN0000000001 – EQ Testmodell (S-EQ 123)`. Choose it with `$V browser click --css '.ui-autocomplete li'`, then `$V editor done` and `$V editor deploy`. The status stays green and `$V cloud log handshake` still shows one line: a deploy does not interrupt the connection.
- **Restart without a new login.** `$V cloud set login=otp`, `$V restart`, `$V editor open`, `$V editor tab 'Mercedes vehicle state'`. `$V editor status mercedes-vehicle --expect '62 %'` succeeds although a login would now fail, and `.verify/runs/signin/node-red/mercedes/mercedes-example-account.json` has mode `-rw-------`.
- **Two-factor account.** `$V down`, `$V up --empty`, `$V cloud set login=otp`, `$V editor open`, then import the example, enter the correct credentials and deploy. `$V editor status mercedes-vehicle --expect 'Zwei-Faktor'` succeeds.
- **Missing credentials.** `$V down`, `$V up --no-credentials`, `$V editor open`. `$V editor status mercedes-vehicle --expect 'No credentials configured'` succeeds and `$V cloud log handshake` is empty.
- **Proof.** `$V browser screenshot signed-in` after the successful sign-in and `$V browser screenshot rejected` after the wrong password.

## Gotchas

- The import opens the flow in a new tab in the background. Without `editor tab`, its nodes are not on the canvas.
- Two `editor done` are needed: the first closes the account dialog, the second the node dialog below it.
- The password field shows a placeholder for a stored password, never its value.
- `login=terms` covers changed terms of use and `login=down` a login server in trouble.
