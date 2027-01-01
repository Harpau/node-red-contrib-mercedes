# Referenz

*[English version](reference.md)*

Alle Felder, Befehle und Zustände der Nodes im Einzelnen, dazu das Verhalten der Verbindung.
Einstieg und Installation stehen in der [README](README.de.md).

- [Fahrzeugzustand](#fahrzeugzustand)
- [Befehle](#befehle)
- [Verbindungszustand](#verbindungszustand)
- [Verhalten der Live-Verbindung](#verhalten-der-live-verbindung)
- [Erprobter Umfang](#erprobter-umfang)

## Fahrzeugzustand

Der Node **mercedes fahrzeug** gibt den Zustand wahlweise bei jeder Änderung eines Werts, bei
jedem Update des Fahrzeugs oder nur auf Anfrage durch eine eingehende Nachricht aus. Die
Anfrage funktioniert in jeder Einstellung. Nach einem Deploy sendet er den bekannten Stand
einmal von sich aus, außer im Modus „nur auf Anfrage". Ohne VIN verarbeitet er alle
Fahrzeuge des Kontos und sendet je Fahrzeug eine Nachricht.

`msg.topic` ist die VIN, sofern die eingehende Nachricht kein eigenes Topic hat. `msg.changed`
nennt die Felder, die sich seit der letzten Nachricht geändert haben; auf Anfrage fehlt es.
`msg.payload` enthält die folgenden Felder. Was das Fahrzeug nicht oder nicht gültig meldet,
ist `null`.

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
| `vin` | Fahrzeug-Identifizierungsnummer |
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
Kilometer, km/h, bar, kWh je 100 km und Grad Celsius. An einem Fahrzeug erprobt ist das mit
Meilen, bar und Fahrenheit als Einstellung der App.

Der Standort ist standardmäßig nicht enthalten. Im Fahrzeug-Node schaltet ihn die Option
„Standort des Fahrzeugs ausgeben" ein.

### Alle Attribute

Mit der Option „Alle Attribute als msg.attributes mitsenden" gibt der Node zusätzlich alles
aus, was das Fahrzeug meldet. Der Standort ist auch hier nur dabei, wenn er eingeschaltet ist.
Ein Attribut hat die Form `{ value, status, timestamp, unit, displayValue }`. Die Einheit
gehört zum Anzeigetext, nicht zum Wert: Zeigt die App Meilen an, steht ein Kilometerstand von
8514 km als `value: 8514`, `unit: 'MILES'` und `displayValue: '5290'` da. Reifendruck kommt
als `value` in Kilopascal.

Fahrzeuge melden ihre Daten in einem von zwei Formaten: ältere über `vepUpdates`,
neuere über `vehicle_status_updates`. Beide werden auf dieselbe Form gebracht; die
Attributnamen folgen dem älteren Format (`chargingPower`, `selectedChargeProgram`).
Teilupdates werden mit dem bisherigen Stand zusammengeführt. Der Server sendet nach
einem Neuaufbau der Verbindung nur Änderungen, der Stand bleibt deshalb im Speicher.

Ältere Modelle melden das Ladeende als Uhrzeit in Ortszeit. Läuft Node-RED in
einer anderen Zeitzone als das Fahrzeug (etwa in einem Container mit UTC), gehört die
Zeitzone des Fahrzeugs in den Konto-Node, zum Beispiel `Europe/Berlin`.

## Befehle

Der Node **mercedes befehl** sendet bei jeder eingehenden Nachricht einen Befehl. Welcher das
ist, steht im Node oder kommt mit der Auswahl „aus msg.command" aus der Nachricht. Dasselbe
gilt für den Wert: Was im Node eingetragen ist, hat Vorrang vor `msg.payload`. Bei „aus
msg.command" hat der Dialog keine Felder für Werte; der Wert kommt dann immer aus der Nachricht.

| `msg.command` | Bedeutung | `msg.payload` | Hinweis |
|---|---|---|---|
| `maxSoc` | Ladegrenze setzen | `80` oder `{"value": 80, "program": "HOME"}` | gilt für das gewählte Ladeprogramm, sofern kein anderes genannt ist; kann das Fahrzeug die Grenze nicht je Programm setzen, wird ein Befehl mit Programm abgelehnt |
| `chargeProgram` | Ladeprogramm wählen | `"HOME"` oder `{"program": "HOME", "maxSoc": 80, "autoUnlock": true}` | möglich sind `DEFAULT`, `HOME` und `WORK`; ohne `maxSoc` bleibt die bisherige Grenze des Programms, dafür müssen Daten des Fahrzeugs vorliegen; `autoUnlock` legt fest, ob das Ladekabel nach dem Laden automatisch entriegelt wird |
| `chargingStop` | Laden stoppen | – | nur aus dem Protokollschema abgeleitet, an keinem Fahrzeug erprobt |
| `batteryConditioningStart`, `batteryConditioningStop` | Batterie vorkonditionieren, Vorkonditionierung beenden | – | für das Schnellladen |
| `preconditioningStart`, `preconditioningStop` | Vorklimatisierung starten, stoppen | – | |
| `temperature` | Temperatur setzen, in Grad Celsius | `21` oder `{"frontLeft": 21, "rearCenter": 20}` | ohne Zone gilt der Wert für alle vorderen Zonen |
| `preconditioningSeats` | Sitzheizung der Vorklimatisierung | `{"frontLeft": true, "rearLeft": false}` | nicht genannte Sitze bleiben unverändert |
| `departureTime` | einmalige Abfahrtszeit einstellen | `"07:30"`, `450` oder `"off"` | eine Zahl sind Minuten nach Mitternacht, `0` ist also Mitternacht; abgeschaltet wird mit `"off"` oder `false` |
| `lock` | Verriegeln | – | |
| `windowsClose`, `sunroofClose` | Fenster schließen, Schiebedach schließen | – | |
| `flashLights` | Lichtsignal geben | `{"duration": 5}`, freiwillig | Dauer in Sekunden; zum Auffinden des Fahrzeugs |
| `alarmStart`, `alarmStop` | Alarm auslösen, stoppen | `{"duration": 30}`, freiwillig | Dauer in Sekunden, nur beim Auslösen |
| `interiorProtection`, `towProtection` | Innenraumschutz, Abschleppschutz schalten | `true` oder `false` | Schutzfunktionen der Alarmanlage |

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
ein früherer scheitert. Ein Node ohne VIN muss unter Umständen erst die Fahrzeugliste abfragen;
so lange kann ihn ein Befehl aus einem Node mit VIN überholen. Soll ein Befehl nur nach dem Erfolg eines anderen gesendet werden,
hängt man seinen Node an den Ausgang des ersten. Höchstens zehn Befehle warten je Fahrzeug,
jeder bis zu fünf Minuten; darüber hinaus meldet der Node einen Fehler und sendet den Befehl
nicht. Ein Deploy, der den Befehls-Node ersetzt, verwirft seine noch nicht gesendeten
Befehle und nennt sie im Protokoll.

Die Fahrzeugliste und die Befehle, die ein Fahrzeug annimmt, fragen die Nodes bei Mercedes ab
und merken sie sich.
Beantwortet Mercedes eine dieser Abfragen vorübergehend nicht, etwa mit HTTP 502, gilt der
zuletzt bekannte Stand weiter, auch nach einem Neustart von Node-RED: Er liegt neben dem
Token unter `mercedes/` im Benutzerverzeichnis. Befehle funktionieren dann wie gewohnt,
das Protokoll nennt die Störung einmal, und der Dialog zeigt, von wann seine Auswahl
stammt. Nur solange noch kein Stand bekannt ist, scheitert ein Befehl in dieser Lage; er
wird dann nicht gesendet.

## Verbindungszustand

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

### Anmeldung

Alle Nodes eines Kontos teilen sich eine Verbindung. Das Zugangstoken liegt unter `mercedes/`
im Benutzerverzeichnis von Node-RED, damit nicht jeder Neustart eine neue Anmeldung auslöst.
Wird der Konto-Node gelöscht, verschwindet es mit ihm.

Lehnt Mercedes die Zugangsdaten ab, sendet der Konto-Node sie bis zum nächsten Deploy
nicht erneut, damit wiederholte Fehlversuche das Konto nicht sperren. Dasselbe gilt, wenn
die Antwort auf das Passwort unklar ist. Ist die Anmeldeseite dagegen nur vorübergehend
nicht erreichbar, etwa während einer Wartung, versucht er es nach fünf Minuten wieder.

## Erprobter Umfang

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
