# @compeso/node-red-contrib-mercedes

Node-RED-Nodes für Mercedes-Benz-Elektrofahrzeuge: Ladestand, Ladegrenze, Reichweite und
Ladedaten, dazu Verriegelung, Türen, Fenster und weitere Fahrzeugwerte, über die
Schnittstelle der Mercedes-Benz-App. Das Protokoll ist aus
[ReneNulschDE/mbapi2020](https://github.com/ReneNulschDE/mbapi2020) nach Node.js portiert.

**Stand:** Die Nodes lesen Fahrzeugdaten aus und senden Befehle für Laden, Klima,
Verriegeln und Schließen, Lichtsignal und Alarmanlage. Befehle, die eine PIN verlangen
(Entriegeln, Öffnen), gibt es nicht.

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
  Mercedes-me-Kontos. Alle Nodes eines Kontos teilen sich eine Verbindung. Das
  Zugangstoken liegt unter `mercedes/` im Benutzerverzeichnis von Node-RED, damit nicht
  jeder Neustart eine neue Anmeldung auslöst. Ein Deploy unterbricht die Verbindung nicht,
  solange Region, Zugangsdaten, Zeitzone und Pause gleich bleiben.
- **mercedes fahrzeug**: gibt den Fahrzeugzustand als `msg.payload` aus, wahlweise bei
  jeder Änderung eines Werts, bei jedem Update des Fahrzeugs oder nur auf Anfrage durch
  eine eingehende Nachricht. Ohne VIN verarbeitet der Node alle Fahrzeuge des Kontos.
  Nach einem Deploy sendet er den bekannten Stand einmal von sich aus, außer im Modus
  „nur auf Anfrage".
  Der Status unter dem Node zeigt Ladestand und Reichweite oder, dass und warum die
  Verbindung ausgefallen ist. Der Standort des Fahrzeugs gehört nur dann zur Ausgabe, auch
  zu `msg.attributes`, wenn er im Node eingeschaltet ist.
- **mercedes befehl**: sendet bei jeder eingehenden Nachricht einen Befehl an das
  Fahrzeug und gibt das Ergebnis aus, sobald das Fahrzeug ihn bestätigt hat. Der Wert
  steht im Node oder kommt aus `msg.payload`. Scheitert der Befehl, meldet der Node einen
  Fehler, den ein Catch-Node abfangen kann, und nennt den Grund im Status. Der Dialog
  fragt beim Fahrzeug ab, welche Befehle es annimmt, und bietet nur diese zur Auswahl an.
- **mercedes verbindung**: gibt den Zustand der Verbindung aus, wenn er sich ändert, und
  auf Anfrage. So kann ein Flow zum Beispiel benachrichtigen, wenn die Anmeldung fehlt oder
  Mercedes die Verbindung sperrt, siehe [Verbindungszustand](#verbindungszustand).

Die Felder von `msg.payload` stehen unten unter [Fahrzeugzustand](#fahrzeugzustand) und
in der Hilfe des Nodes. Beispiel-Flows liegen im Editor unter
*Import → Beispiele → @compeso/node-red-contrib-mercedes*.

| Befehl | Wert | Hinweis |
|---|---|---|
| Ladegrenze setzen (`maxSoc`) | Prozentwert | gilt für das gewählte Ladeprogramm, sofern kein anderes genannt ist; kann das Fahrzeug die Grenze nicht je Programm setzen, wird ein Befehl mit Programm abgelehnt |
| Ladeprogramm wählen (`chargeProgram`) | `DEFAULT`, `HOME` oder `WORK` | ohne Ladegrenze bleibt die bisherige Grenze des Programms, dafür müssen Daten des Fahrzeugs vorliegen; auf Wunsch mit der Einstellung, ob das Ladekabel nach dem Laden automatisch entriegelt wird |
| Laden stoppen (`chargingStop`) | – | nur aus dem Protokollschema abgeleitet, an keinem Fahrzeug erprobt |
| Batterie vorkonditionieren, Vorkonditionierung beenden (`batteryConditioningStart`, `batteryConditioningStop`) | – | für das Schnellladen |
| Vorklimatisierung starten, stoppen (`preconditioningStart`, `preconditioningStop`) | – | |
| Temperatur setzen (`temperature`) | Grad Celsius, wahlweise je Zone | ohne Zone gilt der Wert für alle vorderen Zonen |
| Sitzheizung der Vorklimatisierung (`preconditioningSeats`) | an oder aus je Sitz | nicht genannte Sitze bleiben unverändert |
| Abfahrtszeit einstellen (`departureTime`) | Uhrzeit wie `07:30`, Minuten nach Mitternacht oder `off` | einmalige Abfahrtszeit; `0` ist Mitternacht, abgeschaltet wird mit `off` oder `false` |
| Verriegeln (`lock`) | – | |
| Fenster schließen, Schiebedach schließen (`windowsClose`, `sunroofClose`) | – | |
| Lichtsignal geben (`flashLights`) | Dauer in Sekunden, freiwillig | zum Auffinden des Fahrzeugs |
| Alarm auslösen, stoppen (`alarmStart`, `alarmStop`) | Dauer in Sekunden, freiwillig | |
| Innenraumschutz, Abschleppschutz schalten (`interiorProtection`, `towProtection`) | `true` oder `false` | Schutzfunktionen der Alarmanlage |

Welche Befehle und Werte ein Fahrzeug annimmt, nennt es selbst. Der Dialog des
Befehls-Nodes fragt das zur eingetragenen VIN ab und bietet nur diese Befehle, Programme
und Temperaturzonen an; dafür muss das Konto übernommen (deployt) sein. Unabhängig davon
prüfen die Nodes jeden Befehl vor dem Senden. Bei der Ladegrenze gilt der Bereich, den das
Fahrzeug für den Befehl nennt, der gesendet wird; ohne Angabe sind es 50 bis 100 % in
Zehnerschritten, bei Fahrzeugen mit dem Befehl `charging_configure` 0 bis 100 % in
Einerschritten. Meldet das Fahrzeug eine eigene untere oder obere Grenze für die Ladegrenze,
engt sie den Bereich ein; die Schritte bleiben dieselben. Diese Regel ist an mbapi2020
angelehnt und an einem Fahrzeug mit `charging_configure` nicht erprobt. Auf die Bestätigung
wird bis zu zwei Minuten gewartet; bleibt sie aus, kann der Befehl trotzdem noch ausgeführt
werden.

Je Fahrzeug läuft immer nur ein Befehl. Weitere warten und folgen in der Reihenfolge, in der
sie eingetroffen sind, auch aus anderen Befehls-Nodes desselben Kontos und auch dann, wenn
ein früherer scheitert. Soll ein Befehl nur nach dem Erfolg eines anderen gesendet werden,
hängt man seinen Node an den Ausgang des ersten. Höchstens zehn Befehle warten je Fahrzeug,
jeder bis zu fünf Minuten; darüber hinaus meldet der Node einen Fehler und sendet den Befehl
nicht. Ein Deploy, der den Befehls-Node ersetzt, verwirft seine noch nicht gesendeten
Befehle und nennt sie im Protokoll.

Diese Angaben und die Fahrzeugliste fragen die Nodes bei Mercedes ab und merken sie sich.
Beantwortet Mercedes eine dieser Abfragen vorübergehend nicht, etwa mit HTTP 502, gilt der
zuletzt bekannte Stand weiter, auch nach einem Neustart von Node-RED: Er liegt neben dem
Token unter `mercedes/` im Benutzerverzeichnis. Befehle funktionieren dann wie gewohnt,
das Protokoll nennt die Störung einmal, und der Dialog zeigt, von wann seine Auswahl
stammt. Nur solange noch kein Stand bekannt ist, scheitert ein Befehl in dieser Lage; er
wird dann nicht gesendet.

Lehnt Mercedes die Zugangsdaten ab, sendet der Konto-Node sie bis zum nächsten Deploy
nicht erneut, damit wiederholte Fehlversuche das Konto nicht sperren. Dasselbe gilt, wenn
die Antwort auf das Passwort unklar ist. Ist die Anmeldeseite dagegen nur vorübergehend
nicht erreichbar, etwa während einer Wartung, versucht er es nach fünf Minuten wieder.

### Verbindungszustand

`msg.payload` des Nodes **mercedes verbindung** enthält:

| Feld | Bedeutung |
|---|---|
| `state` | `connected`, `error` (letzter Verbindungsversuch gescheitert), `blocked` (HTTP 429), `auth-required` (Anmeldung fehlt oder wurde abgelehnt); auf Anfrage auch `connecting`, solange nach dem Start noch kein Ergebnis feststeht |
| `ok` | `true`, solange die Verbindung funktioniert; die regelmäßigen Pausen zählen dazu |
| `error` | Grund der Störung als Text, sonst `null` |
| `nextAttemptAt` | nächster Verbindungsversuch bei einer Störung, sonst `null` |

`msg.previous` nennt den zuvor gemeldeten Zustand und ist bei der ersten Meldung nach einem
Start oder Deploy `null`. `error` und `blocked` meldet der Node erst, wenn sie länger als
die eingestellte Zeit bestehen (Standard: 60 Sekunden), denn kurze Aussetzer behebt die
Verbindung meist selbst. Eine fehlende Anmeldung und das Ende einer gemeldeten Störung
kommen sofort.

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
npm run command -- lock         # verriegelt das Fahrzeug
```

Optionen werden nach `--` übergeben, zum Beispiel `npm run listen -- --seconds=120 --raw`.

| Skript | Optionen |
|---|---|
| `login` | `--region="North America"` (Standard: `Europe`; außerdem `Asia-Pacific`) |
| `vehicles` | `--full` zeigt VIN und Kennzeichen ungekürzt, `--raw` gibt die Rohdaten aus |
| `listen` | `--seconds=N`, `--json` (Fahrzeugzustand als JSON), `--raw` (vollständige Nachrichten), `--full`, `--verbose` |
| `record` | `--seconds=N` (Standard: 45) |
| `command` | `status`, `max-soc <Prozent> [--program=HOME]`, `charge-program <Programm> [--max-soc=80] [--auto-unlock=on]`, `precond-start`, `precond-stop`, `temperature <Grad> [--zone=frontLeft]`, `seats --front-left=on --rear-left=off`, `departure <Uhrzeit oder off>`, `lock`, `windows-close`, `sunroof-close`, `flash [--seconds=5]`, `alarm-start [--seconds=30]`, `alarm-stop`, `interior-protection <on oder off>`, `tow-protection <on oder off>`, `battery-conditioning-start`, `battery-conditioning-stop`, `charging-stop`; `--vin=<VIN>` bei mehreren Fahrzeugen, `--yes` sendet ohne Rückfrage |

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
  sich auch mbapi2020. Meldet das Fahrzeug, dass es seine eigene Datenverbindung verloren
  hat, zählt die Zündung als aus, weil es das Ausschalten dann nicht mehr melden kann
  (aus mbapi2020 übernommen, an einem Fahrzeug nicht erprobt).
- Auf einer offenen, stillen Verbindung sendet die Bibliothek alle 32 Sekunden einen Ping.
  Bleibt einer bis zum nächsten unbeantwortet, baut sie die Verbindung neu auf. Das setzt
  voraus, dass der Server zuvor schon einen Ping beantwortet hat; ob Mercedes das tut, ist
  nicht erprobt.
- In Node-RED übersteht die Verbindung einen Deploy, auch einen vollständigen: Der neu
  angelegte Konto-Node führt sie weiter. Neu verbunden wird, wenn sich Region,
  Zugangsdaten, Zeitzone oder Pause geändert haben, nach einem Verbindungsfehler und nach
  einer abgelehnten Anmeldung. Eine Sperre (HTTP 429) und ihre Pause laufen über einen
  Deploy weiter; erst ein Neustart von Node-RED versucht es vorher wieder.
- Sie endet, wenn Node-RED beendet wird oder die Flows angehalten werden, und 30 Sekunden
  nachdem der letzte Node entfernt wurde, der das Konto verwendet.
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
| `rangeKm` | elektrische Reichweite in Kilometern |
| `chargingActive` | `true`, während geladen wird |
| `chargingStatus` | z. B. `CHARGING`, `END_OF_CHARGE`, `CHARGE_CABLE_UNPLUGGED` |
| `chargingPowerKw` | Ladeleistung in kW |
| `endOfCharge` | voraussichtliches Ladeende als ISO-Zeitpunkt |
| `minutesRemaining` | Minuten bis zum Ladeende |
| `rangeAtEndOfChargeKm` | Reichweite in Kilometern, die das Fahrzeug für das Ladeende vorhersagt |
| `pluggedIn` | `true`, wenn ein Ladekabel steckt |
| `cableLocked` | `true`, wenn das Ladekabel am Fahrzeug verriegelt ist |
| `chargingPowerLimitKw` | Begrenzung der Ladeleistung in kW; ohne Begrenzung `null` |
| `chargingRestrictions` | Gründe einer begrenzten Ladeleistung als Liste, z. B. `ECO_CHARGING_ACTIVE`; ohne Begrenzung leer |
| `chargingError` | Ladefehler, z. B. `AUTHORIZATION_FAILED` oder `REPLUG_CHARGING_CABLE`; ohne Fehler `null` |
| `batteryConditioningActive` | `true`, während die Batterie für das Laden oder die Fahrt geheizt oder gekühlt wird |
| `selectedChargeProgram` | z. B. `DEFAULT`, `HOME`, `WORK` |
| `odometerKm` | Kilometerstand in Kilometern |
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
| `preconditioningError` | Fehler der Vorklimatisierung, z. B. `OPEN_WINDOWS_DOORS` oder `ENERGY_BUDGET_LOW`; ohne Fehler `null` |
| `targetTemperature` | Zieltemperatur der Klimatisierung in Grad Celsius je Zone, etwa `{ "frontLeft": 22, "frontRight": 21.5 }`; enthält nur die Zonen, die das Fahrzeug meldet |
| `preconditioningSeats` | Sitzheizung bei der Vorklimatisierung je Sitz (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`): `true` oder `false` |
| `departureTime`, `departureTimeMode` | eingestellte Abfahrtszeit wie `07:30`, ohne eingeschaltete Abfahrtszeit `null`; ihr Modus, z. B. `INACTIVE`, `ADHOC_ACTIVE` oder `WEEKLYSET_ACTIVE` |
| `alarmArmed`, `alarmActive` | Alarmanlage scharf; Alarm gerade ausgelöst |
| `lastAlarm`, `lastAlarmReason` | Zeitpunkt und Auslöser des letzten Alarms, z. B. `DOOR_REAR_LEFT` |
| `interiorProtectionSelected`, `interiorProtectionActive` | Innenraumschutz gewählt; `Active` ist `true`, solange er überwacht |
| `towProtectionSelected`, `towProtectionActive` | dasselbe für den Abschleppschutz |
| `tirePressure` | Reifendruck in bar je Reifen (`frontLeft`, `frontRight`, `rearLeft`, `rearRight`) |
| `tireWarning` | `true`, wenn eine Reifenwarnung anliegt |
| `warnings` | `brakeFluid`, `brakeLiningWear` und `washWater`: jeweils `true`, wenn die Warnung anliegt |
| `starterBattery` | Zustand der Starterbatterie: `GREEN`, `YELLOW` oder `RED` |
| `awake` | `true`, solange das Fahrzeug eine Datenverbindung hält; `false` im Ruhezustand |
| `trip` | Fahrtdaten seit Start (`sinceStart`) und seit dem Zurücksetzen (`sinceReset`): `distanceKm`, `drivenMinutes`, `averageSpeedKmh`, `consumptionKwhPer100Km` |
| `serviceDays`, `serviceKm` | Tage und Kilometer bis zum nächsten Service |
| `position` | Standort mit `latitude`, `longitude` und `heading`; nur auf Wunsch, siehe unten |

Alle Werte sind metrisch, gleich welche Einheiten in der Mercedes-App eingestellt sind:
Kilometer, km/h, bar, kWh je 100 km und Grad Celsius. Bei Geschwindigkeit, Verbrauch und
Temperatur ist das mit anderen Einheiten als den metrischen nicht an einem Fahrzeug erprobt.

Der Standort ist standardmäßig nicht enthalten. Im Fahrzeug-Node schaltet ihn die Option
„Standort des Fahrzeugs ausgeben" ein, in der Bibliothek `client.getEvState(vin, { position: true })`.

Außerdem liefert das Ereignis `state` (alle Attribute, abrufbar mit `state.get('odo')`
oder `state.value('odo')`), `changedKeys` (geänderte Attribute) und `fullUpdate`.
`client.getEvState(vin)` gibt den aktuellen Stand jederzeit zurück.

Ein Attribut hat die Form `{ value, status, timestamp, unit, displayValue }`. Die Einheit
gehört zum Anzeigetext, nicht zum Wert: Zeigt die App Meilen an, steht ein Kilometerstand von
8514 km als `value: 8514`, `unit: 'MILES'` und `displayValue: '5290'` da. Reifendruck kommt
als `value` in Kilopascal.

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

`executeCommand` nimmt den Namen eines Befehls aus der Tabelle oben und seine Werte:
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

An einem echten Fahrzeug erprobt (Dezember 2026, Head-Unit NTG7) sind Ladegrenze,
Ladeprogramm, Vorklimatisierung, Verriegeln, Schiebedach schließen, Lichtsignal,
Temperatur, Abfahrtszeit sowie Innenraum- und Abschleppschutz: Das Fahrzeug bestätigte sie
nach 1 bis 13 Sekunden und meldete den geänderten Wert meist schon vor der Bestätigung.

Zwei Befehle lehnte dieses Fahrzeug ab, ohne dass die Ursache geklärt ist: „Fenster
schließen" bei geschlossenen Fenstern (Code 6903) und die Sitzheizung der
Vorklimatisierung (Code 4051). Das Fahrzeug nennt für die Sitze die Einschränkung „nur
Fahrersitz oder alle Sitze", und während des Versuchs lief die Vorklimatisierung.

Nicht an einem Fahrzeug erprobt sind „Alarm auslösen" und „Alarm stoppen", die
Entriegelung des Ladekabels, „Laden stoppen" und die Batterie-Vorkonditionierung, ebenso
andere Fahrzeuge und die Befehlsvarianten für ältere Head-Units; sie sind nur gegen einen
nachgebildeten Server getestet. Die Befehle der Alarmanlage und „Laden stoppen" setzt
mbapi2020 nicht um; sie folgen allein dem Protokollschema.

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
| [lib/units.js](lib/units.js) | Einheiten der gemeldeten Werte: metrischer Wert und Anzeigeeinheit |
| [lib/commands.js](lib/commands.js) | Befehle an das Fahrzeug, Prüfung gegen dessen Fähigkeiten, Auswertung der Bestätigung, Abfrage der unterstützten Befehle |
| [lib/last-known.js](lib/last-known.js) | Zuletzt bekannter Stand von Fahrzeugliste und Fähigkeiten als Rückfall bei Störungen |
| [lib/client.js](lib/client.js) | `MercedesClient`, der Einstiegspunkt |
| [nodes/mercedes-account.js](nodes/mercedes-account.js) | Konfigurations-Node: Konto, gemeinsame Verbindung, Ablage für Token und zuletzt bekannten Stand |
| [nodes/mercedes-vehicle.js](nodes/mercedes-vehicle.js) | Fahrzeug-Node: Ausgabe bei Änderung, bei jedem Update oder auf Anfrage |
| [nodes/mercedes-command.js](nodes/mercedes-command.js) | Befehls-Node: sendet einen Befehl je eingehender Nachricht |
| `nodes/locales/` | Beschriftungen und Hilfetexte auf Deutsch und Englisch |
| [proto/mercedes.json](proto/mercedes.json) | Schema-Bundle, erzeugt aus mbapi2020 |

## Abgleich mit mbapi2020

mbapi2020 wird häufig an Änderungen der App angepasst. Bis zu welchem Commit und Release
dieses Projekt den Stand von mbapi2020 übernommen hat, steht in
[proto/source.json](proto/source.json). Was seither dazugekommen ist und dieses Projekt
betrifft, zeigt der Abgleich gegen einen lokalen Git-Klon von mbapi2020:

```bash
npm run upstream-check -- /pfad/zu/mbapi2020
```

Er liest nur und vergleicht mit dem neuesten stabilen Release: geänderte Dateien mit den
Dateien, die sie hier berühren, Unterschiede im Schema und abweichende Konstanten. Das
Schema lässt sich aus dem Klon neu erzeugen; das setzt zugleich den Stand in
`proto/source.json` weiter:

```bash
npm run update-proto -- /pfad/zu/mbapi2020 --ref=v0.46.1
```

Auf GitHub erledigt das jeden Montag der Workflow „Abgleich mit mbapi2020"
([.github/workflows/upstream-sync.yml](.github/workflows/upstream-sync.yml)): Gibt es
etwas zu übernehmen, bereitet er einen Entwurfs-PR mit dem neuen Schema und dem Bericht
vor. Ist ein Claude-Zugang hinterlegt, überträgt Claude dabei auch Konstanten und Logik.

Ablauf und Regeln der Übernahme beschreibt [docs/upstream-sync.md](docs/upstream-sync.md),
die Zuordnung der Dateien [tools/upstream-map.json](tools/upstream-map.json).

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
geschlossene Zustand. Zieltemperaturen, Sitzheizung, Abfahrtszeit, Innenraum- und
Abschleppschutz und die Kabelverriegelung sind mit echten Daten geprüft. Nur anhand des
Schemas und der Logik von mbapi2020 nachgebildet sind die Listen der Ladebuchsen und
Ladeklappen neuerer Modelle, die vorhergesagte Reichweite, die Begrenzung der
Ladeleistung, die Batterie-Vorkonditionierung und der Plattrollwarner.

## Lizenz und Herkunft

MIT, siehe [LICENSE](LICENSE). Protokollablauf und Protobuf-Schema stammen aus
[mbapi2020](https://github.com/ReneNulschDE/mbapi2020) (MIT, © Rene Nulsch); der
Lizenztext steht in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
