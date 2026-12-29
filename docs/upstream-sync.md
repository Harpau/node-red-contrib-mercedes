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
| `--out=<Verzeichnis>` | schreibt den Bericht (`report.md`, `report.json`), die Unterschiede der zu prüfenden Dateien ohne das Schema (`changes.diff`) und dieselben Änderungen je Commit mit Meldung, älteste zuerst (`commits/`) |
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
   nachgebildete Server; `npm test` muss am Ende fehlerfrei durchlaufen. Das gilt auch für
   eine Fehlerbehebung, deren Verhalten es hier schon gibt: Deckt noch kein Test es ab,
   hält ein neuer Test es fest. So ist „schon vorhanden" belegt und bleibt es.
3. **Keine Anfragen an Mercedes.** Live-Tests am Fahrzeug macht der Maintainer, gebündelt
   über eine Verbindung, weil Mercedes viele Verbindungen mit HTTP 429 sperrt.
4. **Stil wie im umgebenden Code:** Kommentare und Meldungen auf Deutsch, Bezeichner auf
   Englisch, keine neuen Abhängigkeiten.
5. **Dokumentation mitführen,** wo sich das beschriebene Verhalten ändert: die Referenz,
   englisch in [reference.md](reference.md) und deutsch in [reference.de.md](reference.de.md),
   die README ebenso, sofern sie es erwähnt ([README.md](../README.md) und
   [README.de.md](README.de.md)). Was nur anhand von mbapi2020 nachgebildet und nicht an einem
   Fahrzeug erprobt ist, wird dort so benannt.
6. **Im Zweifel nicht übernehmen,** sondern als offene Frage beschreiben.
7. **Einheiten:** Der Wert eines Attributs (`value`) ist metrisch, die Einheit gehört nur zum
   Anzeigetext. mbapi2020 zeigt meist den Anzeigetext, dieses Projekt rechnet mit dem Wert,
   siehe [lib/units.js](../lib/units.js).
8. **Nicht anfassen:** die Versionsnummer in `package.json`, `.github/` und alles, was eine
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

## Workflow auf GitHub

[.github/workflows/upstream-sync.yml](../.github/workflows/upstream-sync.yml) führt den
Abgleich auf GitHub aus. Er startet jeden Montag um 05:17 UTC von selbst und vergleicht
dann mit dem neuesten stabilen Release; gibt es etwas zu übernehmen, öffnet er einen
Entwurfs-PR. GitHub schaltet Zeitpläne in öffentlichen Repositories nach 60 Tagen ohne
Aktivität ab und meldet das vorher per E-Mail; unter „Actions" lässt sich der Workflow
dann wieder einschalten.

Von Hand startet er unter „Actions" → „Abgleich mit mbapi2020" → „Run workflow" oder mit

```bash
gh workflow run upstream-sync.yml -f dry_run=true
```

Ein Start von Hand kennt diese Eingaben:

| Eingabe | Bedeutung |
|---|---|
| `dry_run` | Probelauf (Voreinstellung beim Start von Hand): Das Ergebnis liegt nur als Artefakt und in der Zusammenfassung des Laufs vor, es entsteht kein Pull Request. Mit `dry_run=false` verhält sich der Lauf wie einer nach Zeitplan. |
| `ref` | Zielstand wie bei `--ref`; leer gilt das neueste stabile Release. |
| `base` | Ausgangsstand wie bei `--base`, nur zum Testen. |

Der Workflow hat zwei Jobs mit getrennten Rechten:

1. **prepare** darf nur lesen. Er prüft den Stand wie `npm run upstream-check`. Gibt es
   nichts zu übernehmen, endet der Lauf. Sonst erzeugt er das Schema neu, setzt damit den
   Stand weiter, lässt Claude Konstanten und Logik übertragen und danach die Tests laufen.
   Alles liegt als Artefakt `upstream-sync` vor: Bericht, Unterschiede in mbapi2020, die
   Änderungen an diesem Projekt als Patch, Claudes Beschreibung und die Ausgabe der Tests.
2. **publish** darf schreiben, führt aber nichts aus dem Ergebnis aus. Er wendet den Patch
   an, prüft, dass nur `lib/`, `nodes/`, `test/`, `proto/`, `docs/`, `examples/`, `tools/`,
   `README.md` und `THIRD-PARTY-NOTICES.md` betroffen sind, und öffnet einen Entwurfs-PR
   auf einem Zweig `upstream-sync/<Release>-<Laufnummer>`.

Schlagen die Tests fehl, entsteht der Entwurfs-PR trotzdem; sein Titel sagt es. Solange
ein Abgleich-PR offen ist, bereitet der Workflow keinen weiteren vor.

Damit der Workflow Pull Requests anlegen darf, muss im Repository unter „Settings" →
„Actions" → „General" → „Workflow permissions" die Einstellung „Allow GitHub Actions to
create and approve pull requests" eingeschaltet sein. Für Probeläufe ist sie nicht nötig.
Der Workflow öffnet nur Entwürfe; zusammengeführt wird von Hand.

### Der Claude-Schritt

Den Schritt führt die Action `anthropics/claude-code-action` aus. Er läuft nur, wenn im
Repository unter „Settings" → „Secrets and variables" → „Actions" ein Zugang hinterlegt
ist: `ANTHROPIC_API_KEY` (API-Schlüssel, Abrechnung nach Verbrauch) oder
`CLAUDE_CODE_OAUTH_TOKEN` (Token eines Claude-Abos aus `claude setup-token`). Ohne Zugang
überträgt der Workflow nur das Schema; Konstanten und Logik bleiben dann Handarbeit im
Zweig des PR.

Claude arbeitet nach diesem Dokument und bekommt als Unterlagen den Bericht, die
Unterschiede je Commit und die Dateien von mbapi2020 am Zielstand. Freigegeben sind das
Ändern von Dateien im Arbeitsverzeichnis und zwei Befehle: `npm test` und
`node --test <Datei>`. Daneben lässt Claude Code Befehle zu, die nur lesen, etwa `ls` und
`grep`. Alles andere ist abgelehnt, weil im Workflow niemand zustimmen kann. Seine
Beschreibung wird Teil des PR-Texts; Verweise und Erwähnungen darin macht der Workflow
vorher unwirksam.

Zum Nachvollziehen liegen im Artefakt die Kennzahlen der Sitzung mit abgelehnten Aufrufen
(`claude-result.json`), die Liste aller Aufrufe mit Werkzeug und Ziel (`claude-tools.tsv`)
und Claudes Schlusswort (`claude-final.md`).

| Grenze | Wert |
|---|---|
| Modell | `claude-opus-5-5`; ein anderes über die Repository-Variable `UPSTREAM_SYNC_MODEL` |
| Arbeitsschritte | höchstens 200 |
| Kosten | höchstens 15 US-Dollar je Lauf |
| Dauer | höchstens 45 Minuten |

Schlägt der Claude-Schritt fehl, schlägt der Lauf fehl und es entsteht kein Pull Request.
Was bis dahin geändert wurde, liegt im Artefakt.

Was Claude liest, stammt von außen: Code, Kommentare und Commit-Meldungen von mbapi2020
könnten versuchen, ihn zu lenken. Deshalb hat der Job nur Leserechte, die Zugangsdaten
sind für Claudes Befehle nicht sichtbar, und das Ergebnis ist immer ein Entwurf. Ganz
ausschließen lässt sich ein Missbrauch des Claude-Zugangs damit nicht, weil Claude selbst
geschriebene Tests ausführt. Ein API-Schlüssel mit Ausgabenlimit begrenzt den möglichen
Schaden.

## Beschreibung des Pull Requests

Commits von mbapi2020 stehen als kurzer Hash in Backticks. Verweise der Form `#123`,
Erwähnungen mit `@` und Links auf Issues oder Pull Requests von mbapi2020 gehören nicht
hinein: Sie würden dort Benachrichtigungen auslösen.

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
