# Entwicklung

Alles auf dieser Seite setzt einen Checkout dieses Repositorys voraus. Im veröffentlichten
Paket sind die Werkzeuge unter `tools/` nicht enthalten.

## Testinstanz

```bash
npm run dev
```

startet ein eigenes Node-RED mit diesen Nodes auf http://127.0.0.1:18801. Flows,
Zugangsdaten und Token dieser Instanz liegen in `.node-red-dev/` und sind von Git
ausgenommen.

Um den Checkout in ein vorhandenes Node-RED einzubinden, im Benutzerverzeichnis von Node-RED
`npm install /pfad/zu/node-red-contrib-mercedes` ausführen.

## Kommandozeile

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

## Aufbau

| Datei | Aufgabe |
|---|---|
| [lib/constants.js](../lib/constants.js) | App-Kennung, Versionen und Adressen je Region; bei App-Updates hier nachziehen |
| [lib/auth.js](../lib/auth.js) | Login (OAuth2 mit PKCE), Token-Erneuerung, automatische Neuanmeldung |
| [lib/rest.js](../lib/rest.js) | Fahrzeugliste, Fähigkeiten, Widget-Daten |
| [lib/socket.js](../lib/socket.js) | WebSocket: Dekodierung, Bestätigungen, Wiederverbindung, Sperren |
| [lib/proto.js](../lib/proto.js) | Protobuf-Schema und Bestätigungsregeln |
| [lib/vehicle-state.js](../lib/vehicle-state.js) | Zusammenführen der Updates, einheitlicher Fahrzeugzustand |
| [lib/vehicle-details.js](../lib/vehicle-details.js) | Verriegelung, Türen, Fenster, Reifen, Warnungen und Fahrtdaten für den Fahrzeugzustand |
| [lib/units.js](../lib/units.js) | Einheiten der gemeldeten Werte: metrischer Wert und Anzeigeeinheit |
| [lib/commands.js](../lib/commands.js) | Befehle an das Fahrzeug, Prüfung gegen dessen Fähigkeiten, Auswertung der Bestätigung, Abfrage der unterstützten Befehle |
| [lib/last-known.js](../lib/last-known.js) | Zuletzt bekannter Stand von Fahrzeugliste und Fähigkeiten als Rückfall bei Störungen |
| [lib/client.js](../lib/client.js) | `MercedesClient`, der Einstiegspunkt |
| [nodes/mercedes-account.js](../nodes/mercedes-account.js) | Konfigurations-Node: Konto, gemeinsame Verbindung, Ablage für Token und zuletzt bekannten Stand |
| [nodes/mercedes-vehicle.js](../nodes/mercedes-vehicle.js) | Fahrzeug-Node: Ausgabe bei Änderung, bei jedem Update oder auf Anfrage |
| [nodes/mercedes-command.js](../nodes/mercedes-command.js) | Befehls-Node: sendet einen Befehl je eingehender Nachricht |
| [nodes/mercedes-connection.js](../nodes/mercedes-connection.js) | Verbindungs-Node: meldet den Zustand der Verbindung |
| `nodes/locales/` | Beschriftungen und Hilfetexte auf Deutsch und Englisch |
| [proto/mercedes.json](../proto/mercedes.json) | Schema-Bundle, erzeugt aus mbapi2020 |

## Abgleich mit mbapi2020

mbapi2020 wird häufig an Änderungen der App angepasst. Bis zu welchem Commit und Release
dieses Projekt den Stand von mbapi2020 übernommen hat, steht in
[proto/source.json](../proto/source.json). Was seither dazugekommen ist und dieses Projekt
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
([.github/workflows/upstream-sync.yml](../.github/workflows/upstream-sync.yml)): Gibt es
etwas zu übernehmen, bereitet er einen Entwurfs-PR mit dem neuen Schema und dem Bericht
vor. Ist ein Claude-Zugang hinterlegt, überträgt Claude dabei auch Konstanten und Logik.

Ablauf und Regeln der Übernahme beschreibt [docs/upstream-sync.md](upstream-sync.md),
die Zuordnung der Dateien [tools/upstream-map.json](../tools/upstream-map.json).

## Tests

```bash
npm test
```

Die Tests laufen ohne Netzwerkzugriff: Login und REST gegen einen nachgebildeten Server,
der WebSocket gegen einen lokalen Test-Server, die Nodes in der Node-RED-Laufzeit. Die
Testdaten für den Fahrzeugzustand folgen der Form echter Mitschnitte (geparktes Fahrzeug,
Laden an Wechselstrom, Zustand nach Ladeende). Laden an Gleichstrom und der vorhergesagte
Endzeitpunkt neuerer Modelle sind bisher nur anhand des Schemas und der Logik von mbapi2020 nachgebildet. Dasselbe gilt für
Verriegelung, Türen, Fenster und die weiteren Werte im älteren Datenformat sowie für
geöffnete Türen und Fenster; mit echten Daten geprüft ist hier der verriegelte,
geschlossene Zustand. Zieltemperaturen, Sitzheizung, Abfahrtszeit, Innenraum- und
Abschleppschutz und die Kabelverriegelung sind mit echten Daten geprüft. Nur anhand des
Schemas und der Logik von mbapi2020 nachgebildet sind die Listen der Ladebuchsen und
Ladeklappen neuerer Modelle, die vorhergesagte Reichweite, die Begrenzung der
Ladeleistung, die Batterie-Vorkonditionierung und der Plattrollwarner.

## Installationspaket

```bash
npm run package
```

legt das Paket als `.tgz`-Datei unter `dist/` ab. Es enthält dieselben Dateien, die auch
`npm publish` veröffentlichen würde. Installieren lässt es sich in der Palettenverwaltung von
Node-RED: im Reiter „Installation" die Schaltfläche mit dem Pfeil nach oben („Upload Modul
tgz-Datei") anklicken, die Datei auswählen und hochladen. Node-RED lädt dabei die beiden
Abhängigkeiten `protobufjs` und `ws` von npm nach, der Rechner braucht dafür Internetzugang.
Nach einem Update ist ein Neustart von Node-RED nötig, nach einer ersten Installation nicht.

## README und Referenz

Die [README](../README.md) erscheint auf npm und in der Node-RED Library. Deshalb ist sie
englisch, kurz und nur für Anwender gedacht. Verweise auf `docs/` und Bilder stehen darin mit
vollständiger Adresse, und Sprungmarken innerhalb der Seite fehlen: Die Library erzeugt keine
Sprungziele. Die deutsche Fassung ist [README.de.md](README.de.md). Beide verweisen für
Einzelheiten auf die Referenz, [englisch](reference.md) und [deutsch](reference.de.md).
Ändert sich das Verhalten der Nodes, sind immer beide Sprachen anzupassen.
