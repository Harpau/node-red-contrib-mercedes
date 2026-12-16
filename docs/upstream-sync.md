# Abgleich mit mbapi2020

Protokollablauf und Schema dieses Projekts stammen aus
[mbapi2020](https://github.com/ReneNulschDE/mbapi2020), einer Home-Assistant-Integration
in Python. Mercedes ändert die inoffizielle App-API häufig, und mbapi2020 zieht meist
innerhalb weniger Tage nach. Dieses Dokument beschreibt, wie solche Änderungen gefunden
und hierher übernommen werden. Es gilt für jeden, der den Abgleich macht, ob Mensch oder
Claude.

## Ausgangsstand

[proto/source.json](../proto/source.json) nennt den Commit von mbapi2020, bis zu dem
alles gesichtet und übernommen ist, und das Release, das auf diesem Commit liegt. Die
Datei schreibt nur `npm run update-proto`; von Hand wird sie nicht geändert.

## Stand prüfen

Gebraucht wird ein vollständiger Git-Klon von mbapi2020 außerhalb dieses Projekts:

```bash
git clone https://github.com/ReneNulschDE/mbapi2020.git ../mbapi2020
```

Später genügt es, den Klon zu aktualisieren:

```bash
git -C ../mbapi2020 fetch --tags origin
```

Der Abgleich selbst:

```bash
npm run upstream-check -- ../mbapi2020
```

Das Skript liest nur. Es vergleicht den Ausgangsstand mit dem neuesten stabilen Release
(Tags wie `v0.46.1`, keine Betas) und meldet:

- die geänderten Dateien, die dieses Projekt betreffen, mit den Dateien, die sie hier
  berühren,
- Unterschiede zwischen dem Schema des Zielstands und [proto/mercedes.json](../proto/mercedes.json),
- Konstanten, deren Wert von [lib/constants.js](../lib/constants.js) abweicht,
- die neuen Commits, markiert nach der Art der betroffenen Dateien.

| Option | Bedeutung |
|---|---|
| `--ref=<Tag, Commit oder Zweig>` | anderer Zielstand, etwa `--ref=origin/master` für eine dringende Korrektur vor dem Release |
| `--base=<Tag oder Commit>` | anderer Ausgangsstand als der aus `proto/source.json` |
| `--out=<Verzeichnis>` | schreibt `report.md`, `report.json` und `changes.diff` (Unterschiede der zu prüfenden Dateien ohne das Schema) |
| `--json` | Ausgabe als JSON; `relevant` sagt, ob etwas zu übernehmen ist |

Welche Datei von mbapi2020 welche Datei hier betrifft, steht in
[tools/upstream-map.json](../tools/upstream-map.json). Eine Datei ohne Regel gilt als
„nicht zugeordnet" und damit als zu prüfen; sie bekommt beim Abgleich eine Regel.

## Was übernommen wird

| Art | Vorgehen |
|---|---|
| Schema | Immer neu erzeugen. Danach prüfen, ob neue oder geänderte Felder und Enum-Werte den Fahrzeugzustand, die Befehle oder die Bestätigungen betreffen. |
| Konstanten | Werte für Europa, Nordamerika und Asien-Pazifik übernehmen. |
| Logik | Fehlerbehebungen und Anpassungen an das Protokoll übertragen, soweit es das Verhalten hier gibt. |
| nicht zugeordnet | Ansehen, einordnen und eine Regel in `tools/upstream-map.json` ergänzen. |

Nicht übernommen wird:

- **Neue Funktionen** (neue Endpunkte, Befehle oder Auswertungen). Sie sind eine
  Entscheidung des Maintainers und werden nur als mögliche Erweiterung genannt.
- **China.** Der Login braucht dort ein Captcha und lässt sich nicht automatisieren.
- **Befehle, die eine PIN verlangen** (Entriegeln, Öffnen).
- **Alles, was nur Home Assistant betrifft:** Entitäten, Dienste, Konfigurationsdialog,
  Reparaturhinweise, Übersetzungen.

## Regeln für die Übernahme

1. **Verhalten übertragen, nicht Code übersetzen.** Der Aufbau hier ist ein anderer als in
   mbapi2020. Erst die entsprechende Stelle suchen (die Zuordnung nennt die Datei), dann
   prüfen, ob das Verhalten dort fehlt, anders gelöst oder schon vorhanden ist.
2. **Jede übernommene Änderung bekommt einen Test.** Die Tests laufen ohne Netzwerk, gegen
   nachgebildete Server; `npm test` muss am Ende fehlerfrei durchlaufen.
3. **Keine Anfragen an Mercedes.** Live-Tests am Fahrzeug macht der Maintainer, gebündelt
   über eine Verbindung, weil Mercedes viele Verbindungen mit HTTP 429 sperrt.
4. **Stil wie im umgebenden Code:** Kommentare und Meldungen auf Deutsch, Bezeichner auf
   Englisch, keine neuen Abhängigkeiten.
5. **README mitführen,** wo sich das beschriebene Verhalten ändert. Was nur anhand von
   mbapi2020 nachgebildet und nicht an einem Fahrzeug erprobt ist, wird dort so benannt.
6. **Im Zweifel nicht übernehmen,** sondern als offene Frage beschreiben.
7. **Nicht anfassen:** die Versionsnummer in `package.json`, `.github/` und alles, was eine
   Veröffentlichung auslöst. Keine VIN, keine Token, keine Mitschnitte ins Repository.

## Ablauf eines Abgleichs

1. Stand prüfen, wie oben, am besten mit `--out`, um `changes.diff` durchzusehen.
2. Schema neu erzeugen und damit den Ausgangsstand weitersetzen:

   ```bash
   npm run update-proto -- ../mbapi2020 --ref=<Zielstand>
   ```

3. Konstanten und Logik nach den Regeln oben übernehmen, Tests ergänzen.
4. `npm test`.
5. Änderungen als Pull Request vorlegen, mit der Beschreibung unten.
6. Der Maintainer prüft, testet am Fahrzeug, führt zusammen und veröffentlicht.

Gibt es nichts zu übernehmen, bleibt der Ausgangsstand stehen. Die übergangenen Commits
erscheinen beim nächsten Abgleich wieder, als ignoriert.

## Beschreibung des Pull Requests

```markdown
## Stand
mbapi2020 <Ausgangsstand> → <Zielstand>

## Übernommen
- <Commit(s) von mbapi2020>: was sich hier ändert, in welchen Dateien, mit welchem Test

## Nicht übernommen
- <Commit(s)>: Grund (betrifft nur Home Assistant, Verhalten hier schon vorhanden, …)

## Mögliche Erweiterungen
- neue Funktionen von mbapi2020, die es hier nicht gibt

## Offene Fragen
- Stellen, an denen unklar ist, ob oder wie eine Änderung hierher gehört

## Am Fahrzeug zu prüfen
- was sich nur mit echten Daten bestätigen lässt
```
