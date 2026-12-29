# @compeso/node-red-contrib-mercedes

*[English version](../README.md)*

Node-RED-Nodes für Mercedes-Benz-Elektrofahrzeuge. Sie lesen Ladestand, Reichweite, Ladedaten,
Verriegelung, Türen, Fenster und viele weitere Werte live aus dem Fahrzeug. Außerdem setzen sie
die Ladegrenze, starten die Vorklimatisierung, verriegeln das Fahrzeug und mehr.

![Beispiel-Flow mit Fahrzeug-, Befehls- und Verbindungs-Node](images/example-flow.png)

## Wichtige Hinweise

- **Inoffizielle Schnittstelle.** Die Nodes nutzen die Schnittstelle der Mercedes-Benz-App. Sie
  ist nicht dokumentiert und kann sich jederzeit ändern, und Mercedes-Benz kann Konten sperren,
  die sie verwenden. Die Nutzung erfolgt auf eigenes Risiko. Dieses Projekt steht in keiner
  Verbindung zur Mercedes-Benz AG.
- **Keine Zwei-Faktor-Anmeldung.** Konten mit 2FA funktionieren nicht. Empfohlen ist ein eigenes
  Mercedes-me-Konto ohne 2FA, das als Mitnutzer zum Fahrzeug eingeladen ist.
- **Keine Befehle, die eine PIN verlangen.** Entriegeln oder Fenster öffnen ist nicht möglich.

## Installation

Voraussetzungen sind Node-RED ab 4.0 und Node.js ab 20. Erprobt ist die Installation mit
Node-RED 4.1 und 5.0.

Im Editor von Node-RED im Menü **Palette verwalten** öffnen, zum Reiter **Installation** wechseln,
nach `mercedes` suchen und `@compeso/node-red-contrib-mercedes` installieren.

Oder mit npm im Benutzerverzeichnis von Node-RED (meist `~/.node-red`) installieren und Node-RED
neu starten:

```bash
npm install @compeso/node-red-contrib-mercedes
```

Nach einem **Update** muss Node-RED immer neu gestartet werden. Bis dahin läuft die alte Version
weiter.

## Schnellstart

1. Im Menü des Editors **Import → Beispiele → @compeso/node-red-contrib-mercedes → vehicle-state**
   wählen.
2. Den Node *mercedes fahrzeug* öffnen, neben **Konto** auf den Stift klicken und Region, E-Mail
   und Passwort des Mercedes-me-Kontos eintragen.
3. Deployen. Sobald das Fahrzeug Daten gesendet hat, zeigt der Node im Status Ladestand und
   Reichweite, und die Werte erscheinen in der Debug-Seitenleiste.

Die Beispiele `charge-limit` und `connection-state` zeigen die beiden anderen Nodes. Ihre Texte
sind englisch.

## Nodes

| Node | Aufgabe |
|---|---|
| **mercedes fahrzeug** | Gibt den Fahrzeugzustand aus, wenn sich ein Wert ändert, bei jedem Update oder nur auf Anfrage durch eine eingehende Nachricht. |
| **mercedes befehl** | Sendet bei jeder eingehenden Nachricht einen Befehl an das Fahrzeug und gibt das Ergebnis aus, sobald es ihn bestätigt hat. Fehler lassen sich mit einem Catch-Node abfangen. |
| **mercedes verbindung** | Meldet, wenn die Verbindung ausfällt, gesperrt ist oder eine neue Anmeldung braucht, und wenn sie wieder funktioniert. |
| **mercedes-account** | Konfigurations-Node mit den Zugangsdaten. Alle Nodes eines Kontos teilen sich eine Verbindung. Ein Deploy unterbricht sie nicht, solange die Einstellungen des Kontos gleich bleiben. |

Die Nodes, ihre Dialoge und ihre Hilfetexte gibt es auf Deutsch und Englisch.

## Fahrzeugzustand

`msg.payload` des Fahrzeug-Nodes ist ein Objekt mit mehr als 50 Werten. Ein Ausschnitt:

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

- Was das Fahrzeug nicht meldet, ist `null`.
- Alle Werte sind metrisch, gleich welche Einheiten in der Mercedes-App eingestellt sind.
- Der Standort des Fahrzeugs ist nur enthalten, wenn er im Node eingeschaltet ist.

Alle Felder stehen in der Hilfe des Nodes und in der [Referenz](reference.de.md#fahrzeugzustand).

## Befehle

Der Dialog des Befehls-Nodes fragt beim Fahrzeug ab, welche Befehle es annimmt, und bietet nur
diese an. Der Wert steht im Node oder kommt aus `msg.payload`. Mit der Auswahl *aus msg.command*
sendet ein einziger Node jeden Befehl:

```js
msg.command = 'maxSoc';
msg.payload = 80;
return msg;
```

| `msg.command` | Bedeutung | `msg.payload` |
|---|---|---|
| `maxSoc` | Ladegrenze setzen | `80` oder `{"value": 80, "program": "HOME"}` |
| `chargeProgram` | Ladeprogramm wählen | `"HOME"` oder `{"program": "HOME", "maxSoc": 80}` |
| `chargingStop` | Laden stoppen | – |
| `batteryConditioningStart`, `batteryConditioningStop` | Batterie für das Schnellladen vorkonditionieren | – |
| `preconditioningStart`, `preconditioningStop` | Innenraum vorklimatisieren | – |
| `temperature` | Temperatur in °C setzen | `21` oder `{"frontLeft": 21, "frontRight": 20}` |
| `preconditioningSeats` | Sitzheizung bei der Vorklimatisierung | `{"frontLeft": true}` |
| `departureTime` | einmalige Abfahrtszeit einstellen | `"07:30"` oder `"off"` |
| `lock` | Fahrzeug verriegeln | – |
| `windowsClose`, `sunroofClose` | Fenster oder Schiebedach schließen | – |
| `flashLights` | Lichtsignal geben | `{"duration": 5}`, freiwillig |
| `alarmStart`, `alarmStop` | Alarm auslösen oder stoppen | `{"duration": 30}`, freiwillig |
| `interiorProtection`, `towProtection` | Innenraum- oder Abschleppschutz schalten | `true` oder `false` |

Je Fahrzeug läuft immer nur ein Befehl, weitere warten in einer Schlange. Einzelheiten stehen in
der [Referenz](reference.de.md#befehle).

## Wenn etwas nicht funktioniert

| Status am Node | Ursache und Abhilfe |
|---|---|
| `warte auf Daten` | Das Fahrzeug hat noch nichts gesendet. Im Ruhezustand kann das eine Weile dauern. |
| `Anmeldung nötig` | Die Zugangsdaten fehlen oder wurden abgelehnt. Im Konto-Node prüfen, auch auf 2FA, und deployen. Abgelehnte Zugangsdaten sendet der Node nicht von sich aus erneut, damit das Konto nicht gesperrt wird. |
| `gesperrt (HTTP 429)` | Mercedes lehnt die Verbindung vorübergehend ab, meist nach vielen Verbindungen. Der Node meldet sich selbst neu an; hilft das nicht, versucht er es nach etwa sechs Stunden wieder. Node-RED nicht mehrmals neu starten, das kann die Sperre verlängern. |
| `Verbindungsfehler` | Der Grund steht dahinter im Status. Der Node versucht es von selbst weiter. |

Fehler gefunden? Dann gern ein [Issue](https://github.com/Harpau/node-red-contrib-mercedes/issues)
anlegen, aber bitte ohne VIN, Zugangsdaten oder Standort.

## Erprobter Umfang

Die Nodes sind mit einem Fahrzeug erprobt (Head-Unit NTG7, Region Europa). Es bestätigte
Ladegrenze, Ladeprogramm, Vorklimatisierung, Verriegeln, Schiebedach schließen, Lichtsignal,
Temperatur, Abfahrtszeit sowie Innenraum- und Abschleppschutz. Abgelehnt hat es das Schließen
bereits geschlossener Fenster und die Sitzheizung. Laden stoppen, die Vorkonditionierung der
Batterie und die Alarmbefehle sind an keinem Fahrzeug erprobt. Berichte zu anderen Modellen und
Regionen sind willkommen.

## Weitere Informationen

- [Referenz](reference.de.md): alle Felder, Befehle, Verbindungszustände und das Verhalten der
  Verbindung
- [Verwendung als Bibliothek ohne Node-RED](library.md)
- [Entwicklung, Kommandozeile und Tests](development.md)

## Lizenz und Herkunft

MIT, siehe [LICENSE](../LICENSE). Protokollablauf und Protobuf-Schema stammen aus
[mbapi2020](https://github.com/ReneNulschDE/mbapi2020) (MIT, © Rene Nulsch); der Lizenztext steht
in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).
