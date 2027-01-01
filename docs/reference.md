# Reference

*[Deutsche Fassung](reference.de.md)*

All fields, commands and states of the nodes in detail, and how the connection behaves.
Introduction and installation are in the [README](../README.md).

- [Vehicle state](#vehicle-state)
- [Commands](#commands)
- [Connection state](#connection-state)
- [Behaviour of the live connection](#behaviour-of-the-live-connection)
- [What has been tested](#what-has-been-tested)

## Vehicle state

The **mercedes vehicle** node outputs the state whenever a value changes, on every update from
the vehicle, or only on request by an incoming message. A request works in every mode. After a
deploy the node sends the known state once by itself, except in the mode "only on request".
Without a VIN it handles all vehicles of the account and sends one message per vehicle.

`msg.topic` is the VIN unless the incoming message has its own topic. `msg.changed` names the
fields that changed since the last message; it is missing in messages sent on request.
`msg.payload` contains the following fields. Values the vehicle does not report, or reports as
invalid, are `null`.

| Field | Meaning |
|---|---|
| `soc` | state of charge in percent |
| `maxSoc` | charge limit in percent, reported directly or taken from the selected charge program |
| `rangeKm` | electric range in kilometres |
| `chargingActive` | `true` while charging |
| `chargingStatus` | e.g. `CHARGING`, `END_OF_CHARGE`, `CHARGE_CABLE_UNPLUGGED` |
| `chargingPowerKw` | charging power in kW |
| `endOfCharge` | expected end of charging as an ISO timestamp |
| `minutesRemaining` | minutes until the end of charging |
| `rangeAtEndOfChargeKm` | range in kilometres the vehicle predicts for the end of charging |
| `pluggedIn` | `true` if a charging cable is connected |
| `cableLocked` | `true` if the charging cable is locked to the vehicle |
| `chargingPowerLimitKw` | limit of the charging power in kW; `null` without a limit |
| `chargingRestrictions` | list of reasons for a reduced charging power, e.g. `ECO_CHARGING_ACTIVE`; empty without a restriction |
| `chargingError` | charging error, e.g. `AUTHORIZATION_FAILED` or `REPLUG_CHARGING_CABLE`; `null` without an error |
| `batteryConditioningActive` | `true` while the battery is being heated or cooled for charging or driving |
| `selectedChargeProgram` | e.g. `DEFAULT`, `HOME`, `WORK` |
| `odometerKm` | odometer reading in kilometres |
| `ignition` | `LOCK`, `OFF`, `ACCESSORY`, `ON` or `START` |
| `vin` | vehicle identification number |
| `dataTimestamp` | time of the most recent value from the vehicle |
| `lastUpdate` | time the last message was received |

Locks and openings come as yes/no values for conditions in flows, and individually for each
door and window with the state names of the vehicle:

| Field | Meaning |
|---|---|
| `locked` | `true` if the vehicle is locked from outside or inside |
| `lockStatus` | `UNLOCKED`, `INTERNAL_LOCKED`, `EXTERNAL_LOCKED` or `SELECTIVE_UNLOCKED` |
| `locks` | lock state of each door (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`), the boot (`trunk`) and the fuel or charge flap (`chargeFlap`): `LOCKED` or `UNLOCKED` |
| `doorsClosed`, `doors` | all doors closed; state of each door: `OPEN` or `CLOSED` |
| `windowsClosed`, `windows` | all windows closed; state of each window, e.g. `COMPLETELY_CLOSED`, `COMPLETELY_OPENED`, `AIRING_POSITION` |
| `sunroofClosed`, `sunroof` | sunroof closed; its state, e.g. `CLOSED`, `COMPLETE_OPEN`, `LIFTING_OPEN` |
| `trunkClosed`, `hoodClosed` | boot and bonnet closed |
| `parkingBrakeEngaged` | `true` if the parking brake is engaged |
| `chargeFlapClosed` | `true` if the charge flap is closed |
| `secured` | `true` if the vehicle is locked and doors, windows and boot are closed; sunroof and bonnet count as well if the vehicle reports them |

Further values:

| Field | Meaning |
|---|---|
| `preconditioningActive` | `true` while preconditioning is running |
| `preconditioningError` | preconditioning error, e.g. `OPEN_WINDOWS_DOORS` or `ENERGY_BUDGET_LOW`; `null` without an error |
| `targetTemperature` | target temperature of the climate control in degrees Celsius per zone, e.g. `{ "frontLeft": 22, "frontRight": 21.5 }`; contains only the zones the vehicle reports |
| `preconditioningSeats` | seat heating during preconditioning per seat (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`): `true` or `false` |
| `departureTime`, `departureTimeMode` | departure time such as `07:30`, `null` if none is switched on; its mode, e.g. `INACTIVE`, `ADHOC_ACTIVE` or `WEEKLYSET_ACTIVE` |
| `alarmArmed`, `alarmActive` | alarm system armed; alarm currently triggered |
| `lastAlarm`, `lastAlarmReason` | time and cause of the last alarm, e.g. `DOOR_REAR_LEFT` |
| `interiorProtectionSelected`, `interiorProtectionActive` | interior protection selected; `Active` is `true` while it is monitoring |
| `towProtectionSelected`, `towProtectionActive` | the same for the tow-away protection |
| `tirePressure` | tyre pressure in bar per tyre (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`) |
| `tireWarning` | `true` if a tyre warning is present |
| `warnings` | `brakeFluid`, `brakeLiningWear` and `washWater`: each `true` if the warning is present |
| `starterBattery` | state of the starter battery: `GREEN`, `YELLOW` or `RED` |
| `awake` | `true` while the vehicle keeps a data connection; `false` while it sleeps |
| `trip` | trip data since start (`sinceStart`) and since reset (`sinceReset`): `distanceKm`, `drivenMinutes`, `averageSpeedKmh`, `consumptionKwhPer100Km` |
| `serviceDays`, `serviceKm` | days and kilometres until the next service |
| `position` | position with `latitude`, `longitude` and `heading`; only if enabled, see below |

All values are metric, whichever units are set in the Mercedes app: kilometres, km/h, bar,
kWh per 100 km and degrees Celsius. This has been tested on a vehicle with the app set to
miles, bar and Fahrenheit.

The position is not included by default. The option "Include the vehicle position" in the
vehicle node switches it on.

### All attributes

With the option "Add all attributes as msg.attributes" the node also outputs everything the
vehicle reports. Here, too, the position is included only if it is enabled. An attribute has the
form `{ value, status, timestamp, unit, displayValue }`. The unit belongs to the display text,
not to the value: if the app shows miles, an odometer reading of 8514 km arrives as
`value: 8514`, `unit: 'MILES'` and `displayValue: '5290'`. Tyre pressure arrives as a `value` in
kilopascals.

Vehicles report their data in one of two formats, older ones as `vepUpdates`, newer ones as
`vehicle_status_updates`. Both are converted to the same form; the attribute names follow the
older format (`chargingPower`, `selectedChargeProgram`). Partial updates are merged into the
known state. After a reconnect the server sends only changes, so the state is kept in memory.

Older models report the end of charging as a wall-clock time. If Node-RED runs in a different
time zone than the vehicle (for example in a container using UTC), enter the time zone of the
vehicle in the account node, e.g. `Europe/Berlin`.

## Commands

The **mercedes command** node sends one command per incoming message. The command is selected
in the node or, with the choice "from msg.command", taken from the message. The same goes for
the value: whatever is entered in the node takes precedence over `msg.payload`. With "from
msg.command" the dialog has no fields for values, so the value always comes from the message.

| `msg.command` | Meaning | `msg.payload` | Notes |
|---|---|---|---|
| `maxSoc` | set the charge limit | `80` or `{"value": 80, "program": "HOME"}` | applies to the selected charge program unless another one is given; if the vehicle cannot set the limit per program, a command with a program is rejected |
| `chargeProgram` | select a charge program | `"HOME"` or `{"program": "HOME", "maxSoc": 80, "autoUnlock": true}` | `DEFAULT`, `HOME` or `WORK`; without `maxSoc` the current limit of the program is kept, which requires data from the vehicle; `autoUnlock` controls whether the charging cable is unlocked automatically after charging |
| `chargingStop` | stop charging | – | derived from the protocol schema only, not tested on any vehicle |
| `batteryConditioningStart`, `batteryConditioningStop` | precondition the battery, end the preconditioning | – | for fast charging |
| `preconditioningStart`, `preconditioningStop` | start, stop preconditioning of the cabin | – | |
| `temperature` | set the temperature in degrees Celsius | `21` or `{"frontLeft": 21, "rearCenter": 20}` | without a zone the value applies to all front zones |
| `preconditioningSeats` | seat heating during preconditioning | `{"frontLeft": true, "rearLeft": false}` | seats not named stay unchanged |
| `departureTime` | set a one-off departure time | `"07:30"`, `450` or `"off"` | a number means minutes after midnight, so `0` is midnight; `"off"` or `false` switches it off |
| `lock` | lock the vehicle | – | |
| `windowsClose`, `sunroofClose` | close the windows, close the sunroof | – | |
| `flashLights` | flash the lights | `{"duration": 5}`, optional | duration in seconds; helps to find the vehicle |
| `alarmStart`, `alarmStop` | trigger, stop the alarm | `{"duration": 30}`, optional | duration in seconds, only when triggering |
| `interiorProtection`, `towProtection` | switch the interior or tow-away protection | `true` or `false` | protective functions of the alarm system |

The vehicle itself reports which commands and values it accepts. The dialog of the command node
asks for this using the VIN entered and offers only these commands, programs and temperature
zones; the account has to be deployed for this. Independently of that, the nodes check every
command before sending it. For the charge limit, the range the vehicle reports for the command
being sent applies. If it reports none, the range is 50 to 100 % in steps of ten, or 0 to 100 %
in steps of one for vehicles with the command `charging_configure`. If the vehicle reports its
own lower or upper bound for the charge limit, that narrows the range; the steps stay the same.
This rule follows mbapi2020 and has not been tested on a vehicle with `charging_configure`. The
node waits up to two minutes for the confirmation; without one, the command may still be
executed.

Only one command runs per vehicle at a time. Further commands wait and follow in the order in
which they arrived, including those from other command nodes of the same account, and even if an
earlier one fails. A node without a VIN may have to ask for the list of vehicles first; until
then, a command from a node with a VIN can overtake it. To send a command only after another one has succeeded, connect its node to
the output of the first. Up to ten commands wait per vehicle, each for up to five minutes; beyond
that the node reports an error and does not send the command. A deploy that replaces the command
node discards its commands that have not been sent yet and lists them in the log.

The nodes ask Mercedes for the list of vehicles and for the commands a vehicle accepts, and
remember the answers. If Mercedes temporarily does not answer one of these queries, for example
with HTTP 502, the last known state stays in effect, even after a restart of Node-RED: it is
stored next to the token in `mercedes/` in the user directory. Commands then work as usual, the
log mentions the disturbance once, and the dialog says how old its selection is. Only if there is
no known state yet does a command fail in this situation; it is not sent then.

## Connection state

`msg.payload` of the **mercedes connection** node contains:

| Field | Meaning |
|---|---|
| `state` | `connected`, `error` (the last connection attempt failed), `blocked` (HTTP 429), `auth-required` (sign-in missing or rejected); on request also `connecting` while there is no result yet after the start |
| `ok` | `true` while the connection works; this includes the regular pauses |
| `error` | reason for the disturbance as text (in German), otherwise `null` |
| `nextAttemptAt` | next connection attempt during a disturbance, otherwise `null` |

`msg.previous` names the state reported before and is `null` in the first report after a start or
deploy. The node reports `error` and `blocked` only once they have lasted longer than the
configured time (60 seconds by default), because the connection usually recovers from short
interruptions by itself. A missing sign-in and the end of a reported disturbance are reported
immediately.

## Behaviour of the live connection

- If no message arrives for 30 seconds, the connection is closed and opened again after
  60 seconds. While the ignition is on, it stays open. mbapi2020 behaves the same way. If the
  vehicle reports that it has lost its own data connection, the ignition counts as off, because
  the vehicle can no longer report that it was switched off (taken from mbapi2020, not tested on
  a vehicle).
- On an open but silent connection a ping is sent every 32 seconds. If one stays unanswered until
  the next, the connection is opened anew. This requires that the server has answered a ping
  before; whether Mercedes does so has not been tested.
- In Node-RED the connection survives a deploy, even a full one: the newly created account node
  continues it. It is opened anew if region, credentials, time zone or pause have changed, after
  a connection error and after a rejected sign-in. A block (HTTP 429) and its pause continue
  across a deploy; only a restart of Node-RED tries again earlier.
- It ends when Node-RED is stopped or the flows are halted, and 30 seconds after the last node
  using the account has been removed.
- Mercedes rejects connections with HTTP 429 once a session has connected in 18 different hours
  (UTC). With stored credentials the node then signs in again, which lifts the block in Europe. If
  the block persists or credentials are missing, it pauses for 6 hours and 5 minutes.
- The block has also been observed after about 20 separate connections within one hour (many
  calls of the command line tools in a row, plus seven commands). The cause is unknown. After a
  good eight hours without a connection attempt the block was gone.

### Sign-in

All nodes of an account share one connection. The access token is kept in `mercedes/` in the
Node-RED user directory, so that a restart does not trigger a new sign-in. It is deleted together
with the account node.

If Mercedes rejects the credentials, the account node does not send them again until the next
deploy, so that repeated failures do not lock the account. The same applies if the answer to the
password is unclear. If the sign-in page is only temporarily unavailable, for example during
maintenance, the node tries again after five minutes.

## What has been tested

Tested on a real vehicle (December 2026, head unit NTG7): charge limit, charge program,
preconditioning, locking, closing the sunroof, flashing the lights, temperature, departure time,
interior protection and tow-away protection. The vehicle confirmed them after 1 to 13 seconds and
usually reported the changed value even before the confirmation.

This vehicle rejected two commands for reasons that are not clear: closing the windows while they
were already closed (code 6903) and the seat heating during preconditioning (code 4051). For the
seats, the vehicle reports the restriction "driver seat only or all seats", and preconditioning
was running during the attempt.

Not tested on a vehicle: triggering and stopping the alarm, unlocking the charging cable, stopping
a charge and preconditioning the battery, as well as other vehicles and the command variants for
older head units; these have only been tested against a simulated server. mbapi2020 does not
implement the alarm commands and stopping a charge; they follow the protocol schema alone.
