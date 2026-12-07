# PKM Suite

## Testversionen und Downloads

- Jede neue Testversion bekommt eine eigene Versionsnummer. Gleiche die Version in `manifest.json`, `package.json` und `package-lock.json` ab. Obsidian zeigt die Version aus `manifest.json`.
- Baue mit `npm run build`. Packe `main.js`, `manifest.json` und `styles.css` direkt ins ZIP `PKM-Suite-<Version>.zip`. Prüfe ZIP und Manifest.
- Gib im Chat einen geprüften Direktdownload mit dem Linktext **PKM Suite <Version>**. Für Testversionen verwende den Download-Branch mit einer auf den Commit festgelegten ZIP-URL. Nach der offiziellen Veröffentlichung verwende das ZIP des GitHub-Releases.
- Bei Änderungen an der Anhangsbereinigung prüfe den Ablauf in einem separaten Obsidian-Testvault mit `tests/native-folder-cleanup.test.cjs`. Der Test verwendet `OBSIDIAN_TEST_CDP` und `PKM_CLEANUP_TEST_VAULT`.

## Offizielle Veröffentlichung

1. Warte auf die ausdrückliche Freigabe. Übernimm den bestätigten Stand in `main` und prüfe, ob er den Testdateien entspricht.
2. Erstelle den GitHub-Release als Entwurf für den genauen Commit in `main`. Release-Name und Tag entsprechen **PKM Suite <Version>** und **<Version>**. Verfasse kurze Hinweise auf Deutsch und Englisch.
3. Verwende den bestehenden GitHub-Actions-Ablauf `release-community.yml` aus dem letzten `release-community-<Version>`-Branch als Vorlage. Der Cloud-Zugang liefert beim direkten Upload an `uploads.github.com` HTTP 401. GitHub Actions lädt die Dateien mit dem eigenen Repository-Token hoch.
4. Lege für die neue Version einen separaten Release-Branch an. Aktualisiere im Workflow Version, Quell-Commit, URL der geprüften ZIP-Datei und SHA-256-Prüfsummen. Starte Workflow `434745069` für diesen Branch. Der Workflow baut den bestätigten Commit und prüft vor der Freigabe die drei Plugin-Dateien und das ZIP.
5. Warte auf den erfolgreichen Lauf. Prüfe, ob die neue Version als aktueller Release angezeigt wird und der offizielle ZIP-Direktdownload funktioniert.
