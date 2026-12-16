# @compeso/node-red-contrib-mercedes

Node-RED-Nodes für Mercedes-Benz-Elektrofahrzeuge: Ladestand, Ladegrenze, Reichweite und
Ladedaten, dazu Verriegelung, Türen, Fenster und weitere Fahrzeugwerte, über die
Schnittstelle der Mercedes-Benz-App. Das Protokoll ist aus
[ReneNulschDE/mbapi2020](https://github.com/ReneNulschDE/mbapi2020) nach Node.js portiert.

**Stand:** Die Nodes lesen Fahrzeugdaten aus und senden vier Befehle: Ladegrenze setzen,
Ladeprogramm wählen, Vorklimatisierung starten und stoppen.

## Wichtige Hinweise

- Die Schnittstelle ist inoffiziell und nicht dokumentiert. Sie kann sich jederzeit
  ändern, und Mercedes-Benz kann Konten sperren. Die Nutzung erfolgt auf eigenes Risiko.
- Konten mit Zwei-Faktor-Anmeldung funktionieren nicht. Empfohlen ist ein eigenes
  Mercedes-me-Konto ohne 2FA, das als Mitnutzer zum Fahrzeug eingeladen ist.
- Dieses Projekt steht in keiner Verbindung zur Mercedes-Benz AG.

## Verwendung in Node-RED

### Installation

Voraussetzungen: Node-RED ab 4.0 und Node.js ab 20. Erprobt ist die Installation mit
Node-RED 4.1 und 5.0.

**Über die Palettenverwaltung.** In Node-RED im Menü „Palette verwalten" öffnen, zum Reiter
„Installation" wechseln, nach `@compeso/node-red-contrib-mercedes` suchen und installieren.

**Per npm.** Im Benutzerverzeichnis von Node-RED (meist `~/.node-red`) installieren und
Node-RED neu starten:

```bash
npm install @compeso/node-red-contrib-mercedes
```

**Aus einer Paketdatei.** Ohne Zugriff auf die Node-RED Library lässt sich das Paket als
`.tgz`-Datei einspielen:

1. Paketdatei erzeugen: `npm run package` legt sie unter `dist/` ab.
2. In der Palettenverwaltung im Reiter „Installation" die Schaltfläche mit dem Pfeil nach
   oben („Upload Modul tgz-Datei") anklicken, die Datei auswählen und hochladen.

Node-RED lädt dabei die beiden Abhängigkeiten `protobufjs` und `ws` von npm nach, der
Rechner braucht dafür Internetzugang. Ein Neustart ist nicht nötig.

Für die Entwicklung lässt sich ein lokaler Checkout einbinden:
`npm install /pfad/zu/node-red-contrib-mercedes`.

### Nodes

- **mercedes-account** (Konfigurations-Node): Region, E-Mail und Passwort des
  Mercedes-me-Kontos. Alle Fahrzeug-Nodes eines Kontos teilen sich eine Verbindung. Das
  Zugangstoken liegt unter `mercedes/` im Benutzerverzeichnis von Node-RED, damit nicht
  jeder Neustart eine neue Anmeldung auslöst.
- **mercedes fahrzeug**: gibt den Fahrzeugzustand als `msg.payload` aus, wahlweise bei
  jeder Änderung eines Werts, bei jedem Update des Fahrzeugs oder nur auf Anfrage durch
  eine eingehende Nachricht. Ohne VIN verarbeitet der Node alle Fahrzeuge des Kontos.
  Der Status unter dem Node zeigt Ladestand und Reichweite. Der Standort des Fahrzeugs
  gehört nur dann zur Ausgabe, wenn er im Node eingeschaltet ist.

- **mercedes befehl**: sendet bei jeder eingehenden Nachricht einen Befehl an das
  Fahrzeug und gibt das Ergebnis aus, sobald das Fahrzeug ihn bestätigt hat. Der Wert
  steht im Node oder kommt aus `msg.payload`. Scheitert der Befehl, meldet der Node einen
  Fehler, den ein Catch-Node abfangen kann.

Die Felder von `msg.payload` stehen unten unter [Fahrzeugzustand](#fahrzeugzustand) und
in der Hilfe des Nodes. Beispiel-Flows liegen im Editor unter
*Import → Beispiele → @compeso/node-red-contrib-mercedes*.

| Befehl | Wert | Hinweis |
|---|---|---|
| Ladegrenze setzen (`maxSoc`) | Prozentwert | gilt für das gewählte Ladeprogramm, sofern kein anderes genannt ist |
| Ladeprogramm wählen (`chargeProgram`) | `DEFAULT`, `HOME` oder `WORK` | ohne Ladegrenze bleibt die bisherige Grenze des Programms |
| Vorklimatisierung starten (`preconditioningStart`) | – | |
| Vorklimatisierung stoppen (`preconditioningStop`) | – | |

Welche Befehle und Werte ein Fahrzeug annimmt, nennt es selbst; die Nodes prüfen das vor
dem Senden. Bei der Ladegrenze sind es meist 50 bis 100 % in Zehnerschritten. Je
Fahrzeug läuft immer nur ein Befehl. Auf die Bestätigung wird bis zu zwei Minuten
gewartet; bleibt sie aus, kann der Befehl trotzdem noch ausgeführt werden.

Lehnt Mercedes die Zugangsdaten ab, sendet der Konto-Node sie bis zum nächsten Deploy
nicht erneut, damit wiederholte Fehlversuche das Konto nicht sperren.

### Testinstanz für die Entwicklung

```bash
npm run dev
```

startet ein eigenes Node-RED mit diesen Nodes auf http://127.0.0.1:18801. Flows,
Zugangsdaten und Token dieser Instanz liegen in `.node-red-dev/` und sind von Git
ausgenommen.

## Ausprobieren auf der Kommandozeile

```bash
npm install
npm run login      # fragt E-Mail und Passwort ab, speichert nur das Token
npm run vehicles   # listet die Fahrzeuge des Kontos
npm run listen     # zeigt die Live-Daten, Ende mit Strg+C
npm run record     # zeichnet 45 s geschwärzt nach recordings/ auf
npm run command -- status       # zeigt, welche Befehle das Fahrzeug annimmt
npm run command -- max-soc 80   # setzt die Ladegrenze, mit Rückfrage vor dem Senden
```

Optionen werden nach `--` übergeben, zum Beispiel `npm run listen -- --seconds=120 --raw`.

| Skript | Optionen |
|---|---|
| `login` | `--region="North America"` (Standard: `Europe`; außerdem `Asia-Pacific`) |
| `vehicles` | `--full` zeigt VIN und Kennzeichen ungekürzt, `--raw` gibt die Rohdaten aus |
| `listen` | `--seconds=N`, `--json` (Fahrzeugzustand als JSON), `--raw` (vollständige Nachrichten), `--full`, `--verbose` |
| `record` | `--seconds=N` (Standard: 45) |
| `command` | `status`, `max-soc <Prozent> [--program=HOME]`, `charge-program <Programm> [--max-soc=80]`, `precond-start`, `precond-stop`; `--vin=<VIN>` bei mehreren Fahrzeugen, `--yes` sendet ohne Rückfrage |

Mitschnitte dienen als Vorlage für Testdaten. VINs werden durch Platzhalter ersetzt,
Standortwerte entfernt und Nachrichten mit Kontodaten weggelassen. Kilometerstand,
Zeitstempel und ähnliche Fahrzeugwerte bleiben enthalten.

Das Token liegt in `.mercedes-token.json` im aktuellen Verzeichnis (nur für den Besitzer
lesbar, von Git ausgenommen). Es wird automatisch erneuert. Sind die Umgebungsvariablen
`MERCEDES_EMAIL` und `MERCEDES_PASSWORD` gesetzt, meldet sich die Bibliothek bei Bedarf
selbst neu an; das ist für `listen` nützlich, falls Mercedes die Verbindung sperrt.

## Verhalten der Live-Verbindung

- Kommt 30 Sekunden lang keine Nachricht, wird die Verbindung getrennt und nach
  60 Sekunden wieder aufgebaut. Bei eingeschalteter Zündung bleibt sie offen. So verhält
  sich auch mbapi2020.
- Mercedes lehnt Verbindungen mit HTTP 429 ab, sobald eine Sitzung in 18 verschiedenen
  Stunden (UTC) Verbindungen aufgebaut hat. Mit hinterlegten Zugangsdaten meldet sich die
  Bibliothek dann neu an, was die Sperre in Europa aufhebt. Bleibt die Sperre bestehen
  oder fehlen Zugangsdaten, pausiert sie 6 Stunden und 5 Minuten.
- Beobachtet wurde die Sperre außerdem nach rund 20 einzelnen Verbindungen innerhalb einer
  Stunde (viele Aufrufe der Kommandozeilen-Werkzeuge hintereinander, dazu sieben Befehle).
  Die Ursache ist nicht geklärt. Nach gut acht Stunden ohne Verbindungsversuch war die
  Sperre aufgehoben.
- Alle Zeiten lassen sich über die Option `socket` von `MercedesClient` ändern, siehe
  `DEFAULTS` in [lib/socket.js](lib/socket.js).

## Verwendung als Bibliothek

```js
const { MercedesClient, FileTokenStore } = require('./lib');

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

### Fahrzeugzustand

Das Ereignis `vehicle` kommt nach jedem Update eines Fahrzeugs. `ev` enthält die
wichtigsten Werte; was das Fahrzeug nicht oder nicht gültig meldet, ist `null`.

| Feld | Bedeutung |
|---|---|
| `soc` | Ladestand in Prozent |
| `maxSoc` | Ladegrenze in Prozent; direkt gemeldet oder aus dem gewählten Ladeprogramm |
| `rangeKm` | elektrische Reichweite in Kilometern (Meilen werden umgerechnet) |
| `chargingActive` | `true`, während geladen wird |
| `chargingStatus` | z. B. `CHARGING`, `END_OF_CHARGE`, `CHARGE_CABLE_UNPLUGGED` |
| `chargingPowerKw` | Ladeleistung in kW |
| `endOfCharge` | voraussichtliches Ladeende als ISO-Zeitpunkt |
| `minutesRemaining` | Minuten bis zum Ladeende |
| `pluggedIn` | `true`, wenn ein Ladekabel steckt |
| `selectedChargeProgram` | z. B. `DEFAULT`, `HOME`, `WORK` |
| `odometerKm` | Kilometerstand |
| `ignition` | `LOCK`, `OFF`, `ACCESSORY`, `ON` oder `START` |
| `dataTimestamp` | Zeitpunkt des jüngsten Werts vom Fahrzeug |
| `lastUpdate` | Zeitpunkt der letzten empfangenen Nachricht |

Verriegelung und Öffnungen gibt es als Ja/Nein-Werte für Abfragen in Flows und zusätzlich
einzeln je Tür und Fenster mit den Zustandsnamen des Fahrzeugs:

| Feld | Bedeutung |
|---|---|
| `locked` | `true`, wenn das Fahrzeug von außen oder innen verriegelt ist |
| `lockStatus` | `UNLOCKED`, `INTERNAL_LOCKED`, `EXTERNAL_LOCKED` oder `SELECTIVE_UNLOCKED` |
| `locks` | Verriegelung je Tür (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`), des Kofferraums (`trunk`) und der Tank- oder Ladeklappe (`chargeFlap`): `LOCKED` oder `UNLOCKED` |
| `doorsClosed`, `doors` | alle Türen geschlossen; Zustand je Tür: `OPEN` oder `CLOSED` |
| `windowsClosed`, `windows` | alle Fenster geschlossen; Zustand je Fenster, z. B. `COMPLETELY_CLOSED`, `COMPLETELY_OPENED`, `AIRING_POSITION` |
| `sunroofClosed`, `sunroof` | Schiebedach geschlossen; sein Zustand, z. B. `CLOSED`, `COMPLETE_OPEN`, `LIFTING_OPEN` |
| `trunkClosed`, `hoodClosed` | Kofferraum und Motorhaube geschlossen |
| `parkingBrakeEngaged` | `true`, wenn die Feststellbremse angezogen ist |
| `chargeFlapClosed` | `true`, wenn die Ladeklappe geschlossen ist |
| `secured` | `true`, wenn das Fahrzeug verriegelt ist und Türen, Fenster und Kofferraum geschlossen sind; Schiebedach und Motorhaube zählen mit, sofern das Fahrzeug sie meldet |

Weitere Werte:

| Feld | Bedeutung |
|---|---|
| `preconditioningActive` | `true`, während die Vorklimatisierung läuft |
| `alarmArmed`, `alarmActive` | Alarmanlage scharf; Alarm gerade ausgelöst |
| `lastAlarm`, `lastAlarmReason` | Zeitpunkt und Auslöser des letzten Alarms, z. B. `DOOR_REAR_LEFT` |
| `tirePressure` | Reifendruck in bar je Reifen (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`) |
| `tireWarning` | `true`, wenn eine Reifenwarnung anliegt |
| `warnings` | `brakeFluid`, `brakeLiningWear` und `washWater`: jeweils `true`, wenn die Warnung anliegt |
| `starterBattery` | Zustand der Starterbatterie: `GREEN`, `YELLOW` oder `RED` |
| `awake` | `true`, solange das Fahrzeug eine Datenverbindung hält; `false` im Ruhezustand |
| `trip` | Fahrtdaten seit Start (`sinceStart`) und seit dem Zurücksetzen (`sinceReset`): `distanceKm`, `drivenMinutes`, `averageSpeedKmh`, `consumptionKwhPer100Km` |
| `serviceDays` | Tage bis zum nächsten Service |
| `position` | Standort mit `latitude`, `longitude` und `heading`; nur auf Wunsch, siehe unten |

Der Standort ist standardmäßig nicht enthalten. Im Fahrzeug-Node schaltet ihn die Option
„Standort des Fahrzeugs ausgeben" ein, in der Bibliothek `client.getEvState(vin, { position: true })`.

Außerdem liefert das Ereignis `state` (alle Attribute, abrufbar mit `state.get('odo')`
oder `state.value('odo')`), `changedKeys` (geänderte Attribute) und `fullUpdate`.
`client.getEvState(vin)` gibt den aktuellen Stand jederzeit zurück.

Fahrzeuge melden ihre Daten in einem von zwei Formaten: ältere über `vepUpdates`,
neuere über `vehicle_status_updates`. Beide werden auf dieselbe Form gebracht; die
Attributnamen folgen dem älteren Format (`chargingPower`, `selectedChargeProgram`).
Teilupdates werden mit dem bisherigen Stand zusammengeführt. Der Server sendet nach
einem Neuaufbau der Verbindung nur Änderungen, der Stand bleibt deshalb im Speicher.

Ältere Modelle melden das Ladeende als Uhrzeit in Ortszeit. Läuft das Programm in
einer anderen Zeitzone als das Fahrzeug (etwa in einem Container mit UTC), sollte die
Option `timeZone: 'Europe/Berlin'` an `MercedesClient` übergeben werden.

### Befehle

```js
const result = await client.executeCommand(vin, 'maxSoc', { value: 80 });
// { command: 'maxSoc', vin, requestId, state: 'FINISHED', ... }
```

`executeCommand` kennt `maxSoc` (`{value, program}`), `chargeProgram` (`{program, maxSoc}`),
`preconditioningStart` und `preconditioningStop`; `getAvailableCommands(vin)` nennt die
Befehle, die das Fahrzeug annimmt. Die Live-Verbindung muss gestartet sein. Wartet sie
gerade auf den nächsten Aufbau, wird für den Befehl sofort verbunden. Das Ereignis
`command` meldet den Fortschritt. Fehler kommen als `CommandError` mit einem `code`:
`UNSUPPORTED`, `INVALID`, `BUSY`, `NOT_CONNECTED`, `NO_STATE`, `TIMEOUT` oder `FAILED`
(dann mit den Meldungen des Fahrzeugs in `errors`).

Alle vier Befehle sind an einem echten Fahrzeug erprobt (Dezember 2026, Head-Unit NTG7):
Das Fahrzeug bestätigte sie nach 1 bis 13 Sekunden und meldete den geänderten Wert meist
schon vor der Bestätigung. Andere Fahrzeuge und die Befehlsvarianten für ältere
Head-Units sind nur gegen einen nachgebildeten Server getestet.

### Abfrage ohne Live-Verbindung

`client.rest.getWidgetAttributes(vin)` liefert einen kleinen Datensatz per REST, ohne
WebSocket und damit ohne das 18-Stunden-Limit. Enthalten sind unter anderem `soc` und
`rangeelectric`, mit `{ android: true }` zusätzlich `chargingstatus`. Ladegrenze,
Ladeleistung und Ladeende fehlen dort.

## Aufbau

| Datei | Aufgabe |
|---|---|
| [lib/constants.js](lib/constants.js) | App-Kennung, Versionen und Adressen je Region; bei App-Updates hier nachziehen |
| [lib/auth.js](lib/auth.js) | Login (OAuth2 mit PKCE), Token-Erneuerung, automatische Neuanmeldung |
| [lib/rest.js](lib/rest.js) | Fahrzeugliste, Fähigkeiten, Widget-Daten |
| [lib/socket.js](lib/socket.js) | WebSocket: Dekodierung, Bestätigungen, Wiederverbindung, Sperren |
| [lib/proto.js](lib/proto.js) | Protobuf-Schema und Bestätigungsregeln |
| [lib/vehicle-state.js](lib/vehicle-state.js) | Zusammenführen der Updates, einheitlicher Fahrzeugzustand |
| [lib/vehicle-details.js](lib/vehicle-details.js) | Verriegelung, Türen, Fenster, Reifen, Warnungen und Fahrtdaten für den Fahrzeugzustand |
| [lib/commands.js](lib/commands.js) | Befehle an das Fahrzeug, Prüfung gegen dessen Fähigkeiten, Auswertung der Bestätigung |
| [lib/client.js](lib/client.js) | `MercedesClient`, der Einstiegspunkt |
| [nodes/mercedes-account.js](nodes/mercedes-account.js) | Konfigurations-Node: Konto, gemeinsame Verbindung, Token-Ablage |
| [nodes/mercedes-vehicle.js](nodes/mercedes-vehicle.js) | Fahrzeug-Node: Ausgabe bei Änderung, bei jedem Update oder auf Anfrage |
| [nodes/mercedes-command.js](nodes/mercedes-command.js) | Befehls-Node: sendet einen Befehl je eingehender Nachricht |
| `nodes/locales/` | Beschriftungen und Hilfetexte auf Deutsch und Englisch |
| [proto/mercedes.json](proto/mercedes.json) | Schema-Bundle, erzeugt aus mbapi2020 |

## Schema aktualisieren

mbapi2020 wird häufig an Änderungen der App angepasst. Das Schema lässt sich aus einem
lokalen Checkout neu erzeugen:

```bash
npm run update-proto -- /pfad/zu/mbapi2020
```

Der zugrunde liegende Stand steht in [proto/source.json](proto/source.json).

## Tests

```bash
npm test
```

Die Tests laufen ohne Netzwerkzugriff: Login und REST gegen einen nachgebildeten Server,
der WebSocket gegen einen lokalen Test-Server, die Nodes in der Node-RED-Laufzeit. Die Testdaten für den Fahrzeugzustand
folgen der Form echter Mitschnitte (geparktes Fahrzeug, Laden an Wechselstrom, Zustand nach
Ladeende). Laden an Gleichstrom und der vorhergesagte Endzeitpunkt neuerer Modelle sind
bisher nur anhand des Schemas und der Logik von mbapi2020 nachgebildet. Dasselbe gilt für
Verriegelung, Türen, Fenster und die weiteren Werte im älteren Datenformat sowie für
geöffnete Türen und Fenster; mit echten Daten geprüft ist hier der verriegelte,
geschlossene Zustand.

## Lizenz und Herkunft

MIT, siehe [LICENSE](LICENSE). Protokollablauf und Protobuf-Schema stammen aus
[mbapi2020](https://github.com/ReneNulschDE/mbapi2020) (MIT, © Rene Nulsch); der
Lizenztext steht in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
