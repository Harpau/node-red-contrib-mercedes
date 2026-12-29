# @compeso/node-red-contrib-mercedes

Node-RED nodes for Mercedes-Benz electric vehicles. Read state of charge, range, charging data,
locks, doors, windows and many other values live from the car. Set the charge limit, start
preconditioning, lock the car and more.

*[Deutsche Fassung dieser Seite](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/README.de.md)*

![Example flow with the vehicle, command and connection nodes](https://raw.githubusercontent.com/Harpau/node-red-contrib-mercedes/main/docs/images/example-flow.png)

## Before you start

- **Unofficial interface.** The nodes use the interface of the Mercedes-Benz app. It is not
  documented and can change at any time, and Mercedes-Benz may block accounts that use it. Use at
  your own risk. This project is not affiliated with Mercedes-Benz AG.
- **No two-factor authentication.** Accounts with 2FA do not work. The best choice is a separate
  Mercedes me account without 2FA that is invited to the vehicle as an additional user.
- **No commands that need a PIN.** Unlocking the car or opening windows is not possible.

## Installation

You need Node-RED 4.0 or later and Node.js 20 or later. The installation has been tested with
Node-RED 4.1 and 5.0.

In the Node-RED editor, open **Manage palette** in the menu, go to the **Install** tab, search for
`mercedes` and install `@compeso/node-red-contrib-mercedes`.

Or install it with npm in your Node-RED user directory (usually `~/.node-red`) and restart
Node-RED:

```bash
npm install @compeso/node-red-contrib-mercedes
```

After an **update**, always restart Node-RED. Until then the old version keeps running.

## Quick start

1. Choose **Import → Examples → @compeso/node-red-contrib-mercedes → vehicle-state** in the
   editor menu.
2. Open the *mercedes vehicle* node, click the pencil next to **Account** and enter region, e-mail
   and password of your Mercedes me account.
3. Deploy. As soon as the car has sent data, the node shows state of charge and range in its
   status, and the values appear in the debug sidebar.

The examples `charge-limit` and `connection-state` show the other two nodes.

## Nodes

| Node | What it does |
|---|---|
| **mercedes vehicle** | Outputs the vehicle state when a value changes, on every update, or only on request by an incoming message. |
| **mercedes command** | Sends a command to the car for every incoming message and outputs the result once the car has confirmed it. Errors can be handled with a Catch node. |
| **mercedes connection** | Reports when the connection fails, is blocked or needs a new sign-in, and when it works again. |
| **mercedes-account** | Configuration node with the credentials. All nodes of an account share one connection. A deploy does not interrupt it as long as the settings of the account stay the same. |

The nodes, their dialogs and their help texts are available in English and German.

## Vehicle state

`msg.payload` of the vehicle node is an object with more than 50 values. An excerpt:

```json
{
  "vin": "TESTVIN0000000001",
  "soc": 62,
  "maxSoc": 80,
  "rangeKm": 318,
  "chargingActive": true,
  "chargingStatus": "CHARGING",
  "chargingPowerKw": 10.8,
  "endOfCharge": "2026-12-29T22:50:00.000Z",
  "minutesRemaining": 93,
  "pluggedIn": true,
  "odometerKm": 12345,
  "locked": true,
  "windowsClosed": true,
  "secured": true,
  "tirePressure": {
    "frontLeft": 2.5,
    "frontRight": 2.5,
    "rearLeft": 2.7,
    "rearRight": 2.7
  }
}
```

- Values the car does not report are `null`.
- All values are metric, whichever units are set in the Mercedes app.
- The position of the car is only included if you enable it in the node.

All fields are listed in the node help and in the
[reference](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/reference.md#vehicle-state).

## Commands

<img src="https://raw.githubusercontent.com/Harpau/node-red-contrib-mercedes/main/docs/images/command-dialog.png" alt="Dialog of the command node" width="420">

The dialog asks the car which commands it accepts and offers only those. The value is entered in
the node or taken from `msg.payload`. With the choice *from msg.command*, one node can send any
command:

```js
msg.command = 'maxSoc';
msg.payload = 80;
return msg;
```

| `msg.command` | Meaning | `msg.payload` |
|---|---|---|
| `maxSoc` | set the charge limit | `80` or `{"value": 80, "program": "HOME"}` |
| `chargeProgram` | select a charge program | `"HOME"` or `{"program": "HOME", "maxSoc": 80}` |
| `chargingStop` | stop charging | – |
| `batteryConditioningStart`, `batteryConditioningStop` | precondition the battery for fast charging | – |
| `preconditioningStart`, `preconditioningStop` | precondition the cabin | – |
| `temperature` | set the temperature in °C | `21` or `{"frontLeft": 21, "frontRight": 20}` |
| `preconditioningSeats` | seat heating during preconditioning | `{"frontLeft": true}` |
| `departureTime` | set a one-off departure time | `"07:30"` or `"off"` |
| `lock` | lock the car | – |
| `windowsClose`, `sunroofClose` | close the windows or the sunroof | – |
| `flashLights` | flash the lights | `{"duration": 5}`, optional |
| `alarmStart`, `alarmStop` | trigger or stop the alarm | `{"duration": 30}`, optional |
| `interiorProtection`, `towProtection` | switch interior or tow-away protection | `true` or `false` |

Only one command runs per car at a time; further ones wait in a queue. Details are in the
[reference](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/reference.md#commands).

## If something does not work

| Node status | Cause and remedy |
|---|---|
| `waiting for data` | The car has not sent anything yet. This can take a while if it is asleep. |
| `sign-in required` | The credentials are missing or were rejected. Check them in the account node, including 2FA, and deploy. The node does not retry rejected credentials by itself, so that the account does not get locked. |
| `blocked (HTTP 429)` | Mercedes temporarily rejects the connection, usually after many connections. The node signs in again by itself; if that does not help, it tries again after about six hours. Do not restart Node-RED repeatedly; that can prolong the block. |
| `connection error` | The reason follows in the status. The node keeps trying by itself. |

Found a bug? Please open an [issue](https://github.com/Harpau/node-red-contrib-mercedes/issues). Do
not post your VIN, credentials or position there.

## What has been tested

The nodes have been tested with one car (head unit NTG7, region Europe). It confirmed charge
limit, charge program, preconditioning, locking, closing the sunroof, flashing the lights,
temperature, departure time, interior and tow-away protection. It rejected closing windows that
were already closed, and the seat heating. Stopping a charge, preconditioning the battery and the
alarm commands have not been tested on a car. Reports about other models and regions are welcome.

## More information

- [Reference](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/reference.md): all
  fields, commands, connection states and the behaviour of the connection
- [Use as a library without Node-RED](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/library.md)
  (in German)
- [Development, command line tools and tests](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/docs/development.md)
  (in German)

## License and origin

MIT, see [LICENSE](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/LICENSE). The
protocol and its schema are ported from [mbapi2020](https://github.com/ReneNulschDE/mbapi2020)
(MIT, © Rene Nulsch); its license text is in
[THIRD-PARTY-NOTICES.md](https://github.com/Harpau/node-red-contrib-mercedes/blob/main/THIRD-PARTY-NOTICES.md).
