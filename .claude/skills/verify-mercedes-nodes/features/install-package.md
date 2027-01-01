# Install the package

A user without npm access to the package installs it as a `.tgz` file in the palette manager of Node-RED. The nodes appear in the palette without a restart.

## Sub-features

- `install-upload` installs the built package with its dependencies.
- `install-contents` loads nodes, dialogs, examples and translations from the package, not from the checkout.

## How to get to it (user POV)

- **Manage palette** in the editor menu, or `Alt+Shift+P`, then the tab **Install** and the upload button with the arrow.

## Driving it with control.js

Preconditions:

- `$V up --run install --bare && export VERIFY_RUN=install`
- `$V doctor` reports `not installed (--bare)`, `$V editor open` succeeded.
- The npm registry is reachable. Node-RED fetches `protobufjs` and `ws` from it.

- **Build.** `npm pack --pack-destination .verify/evidence/install`. The directory holds `compeso-node-red-contrib-mercedes-<version>.tgz`.
- **Open the palette manager.** `$V browser press --css '#red-ui-workspace-chart' 'Alt+Shift+p'`, then `$V browser click --css '#red-ui-palette-editor-tabs li:nth-child(2)'`. The tab `Install` is active.
- **Choose the file.** `$V browser upload --css '#red-ui-palette-editor-upload-form input' .verify/evidence/install/*.tgz`. `$V browser screenshot upload` shows the file name next to `Upload`.
- **Upload.** `$V browser click --css '.red-ui-palette-editor-upload-buttons .primary'`, then `until $V doctor | grep -q '4/4 node sets'; do sleep 1; done`. `$V browser text --css '.red-ui-palette-node[data-palette-type^=mercedes]'` lists command, vehicle and connection.
- **Use it.** `$V browser click --css '#node-dialog-ok'` closes the settings. Then import and sign in as in [sign-in.md](./sign-in.md). `$V editor status mercedes-vehicle --expect '62 %'` succeeds.
- **Proof.** `$V browser screenshot installed`, and `$V doctor`, whose line `redirect` shows that the installed copy talks to the fake cloud.

## Gotchas

- `npm run package` writes to `dist/` and overwrites a package of the same version there. Use `npm pack` with the evidence directory.
- The list in the tab `Install` stays empty, because Chrome cannot reach the public catalogue here.
- The package only contains the paths under `files` in `package.json`. A file missing there breaks this journey and no other.
- An update over an older version needs a restart of Node-RED. This journey covers the first installation only.
