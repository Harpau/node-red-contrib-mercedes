# Verwendung als Bibliothek

Die Nodes bauen auf einer Bibliothek auf, die sich auch ohne Node-RED verwenden lässt. In
einem Checkout dieses Repositorys lautet die erste Zeile `require('./lib')`.

```js
const { MercedesClient, FileTokenStore } = require('@compeso/node-red-contrib-mercedes');

const client = new MercedesClient({
  region: 'Europe',
  tokenStore: new FileTokenStore('.mercedes-token.json'),
});

await client.init();
const vehicles = await client.getVehicles();

client.on('vehicle', ({ vin, ev, changedKeys }) => {
  console.log(vin, ev.soc, ev.maxSoc, ev.rangeKm, ev.chargingStatus);
});
client.connect();
```

## Fahrzeugzustand

Das Ereignis `vehicle` kommt nach jedem Update eines Fahrzeugs. `ev` enthält die Felder aus
der [Referenz](reference.de.md#fahrzeugzustand); was das Fahrzeug nicht oder nicht gültig
meldet, ist `null`. Den Standort liefert nur `client.getEvState(vin, { position: true })`.

Außerdem liefert das Ereignis `state` (alle Attribute, abrufbar mit `state.get('odo')`
oder `state.value('odo')`), `changedKeys` (geänderte Attribute) und `fullUpdate`.
`client.getEvState(vin)` gibt den aktuellen Stand jederzeit zurück.

Ältere Modelle melden das Ladeende als Uhrzeit in Ortszeit. Läuft das Programm in
einer anderen Zeitzone als das Fahrzeug (etwa in einem Container mit UTC), sollte die
Option `timeZone: 'Europe/Berlin'` an `MercedesClient` übergeben werden.

## Befehle

```js
const result = await client.executeCommand(vin, 'maxSoc', { value: 80 });
// { command: 'maxSoc', vin, requestId, state: 'FINISHED', ... }
```

`executeCommand` nimmt den Namen eines Befehls aus der
[Referenz](reference.de.md#befehle) und seine Werte:
`maxSoc` (`{value, program}`), `chargeProgram` (`{program, maxSoc, autoUnlock}`),
`temperature` (`{temperature}`), `preconditioningSeats` (`{seats}`), `departureTime`
(`{time}`), `flashLights` und `alarmStart` (`{duration}`), `interiorProtection` und
`towProtection` (`{enabled}`); die übrigen brauchen keine Werte. `COMMAND_NAMES` nennt
alle Namen. `getAvailableCommands(vin)` liefert die Befehle, die das Fahrzeug annimmt,
`describeCommands(vin)` zusätzlich die Werte, die es dafür nennt (Bereich der
Ladegrenze, Ladeprogramme, Temperaturzonen).

Was ein Fahrzeug annimmt, fragt die Bibliothek bei Mercedes ab; die Antwort gilt zehn
Minuten. Scheitert die nächste Abfrage vorübergehend (Netzwerk, HTTP 429 oder 5xx), gilt
der zuletzt bekannte Stand weiter; `describeCommands` meldet das mit `stale: true` und
nennt in `updatedAt` den Zeitpunkt der Abfrage. Über einen Neustart bleibt der Stand
erhalten, wenn `MercedesClient` eine Ablage bekommt:
`lastKnown: new LastKnown({ store })` mit `store.load()` und `store.save(data)`.

Die Live-Verbindung muss gestartet sein. Wartet sie gerade auf den nächsten Aufbau, wird
für den Befehl sofort verbunden. Das Ereignis `command` meldet den Fortschritt. Fehler
kommen als `CommandError` mit einem `code`: `UNSUPPORTED`, `INVALID`, `BUSY` (es warten zu
viele Befehle, oder dieser hat zu lange gewartet), `CANCELLED`, `NOT_CONNECTED`,
`NO_CAPABILITIES` (Abfrage bei Mercedes gestört und noch kein Stand bekannt), `NO_STATE`,
`TIMEOUT` oder `FAILED` (dann mit den Meldungen des Fahrzeugs in `errors`).

Läuft an ein Fahrzeug schon ein Befehl, wartet der nächste. Ein viertes Argument
`{ signal, onWaiting, onStart }` ist freiwillig: Mit dem `AbortSignal` lässt sich ein Befehl
abbrechen, solange er nicht gesendet ist, und die beiden Funktionen melden, dass er warten
muss und dass er an der Reihe ist.

## Abfrage ohne Live-Verbindung

`client.rest.getWidgetAttributes(vin)` liefert einen kleinen Datensatz per REST, ohne
WebSocket und damit ohne das 18-Stunden-Limit. Enthalten sind unter anderem `soc` und
`rangeelectric`, mit `{ android: true }` zusätzlich `chargingstatus`. Ladegrenze,
Ladeleistung und Ladeende fehlen dort.

## Zeiten der Live-Verbindung

Das [Verhalten der Live-Verbindung](reference.de.md#verhalten-der-live-verbindung) ist
dasselbe wie in Node-RED. Alle Zeiten lassen sich über die Option `socket` von
`MercedesClient` ändern, siehe `DEFAULTS` in [lib/socket.js](../lib/socket.js).
