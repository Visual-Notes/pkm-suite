# PKM Suite

PKM Suite combines a vault overview, note collections, tools for editing Markdown blocks, categories, and an optional calendar in Obsidian. Notes remain Markdown files. The interface follows the Obsidian language and is available in German and English.

## Beta installation

Install BRAT, open **Add a beta plugin**, and select this repository and version **0.2.30**. Enable PKM Suite under Obsidian’s community plugins. The GitHub release contains the three files downloaded by BRAT. Start with a test vault if you want to explore the beta before using it in your main vault.

Optional YouTube previews and playback connect to YouTube and its thumbnail service. When you request web link metadata or a thumbnail, PKM Suite connects to the chosen website or the host serving its thumbnail. Obsidian's settings control attachment locations and file deletion behavior.

## Deutsch

PKM Suite bündelt Übersicht, Sammlungen, Markdown-Blockwerkzeuge, Kategorien und einen optionalen Kalender in Obsidian. Notizen bleiben Markdown-Dateien. Die Oberfläche folgt der Obsidian-Sprache und steht auf Deutsch und Englisch zur Verfügung.

Installiere für die Beta BRAT, öffne **Add a beta plugin** und wähle dieses Repository sowie Version **0.2.30**. Aktiviere dann PKM Suite unter den Community-Plugins. BRAT bezieht die drei Programmdateien aus dem GitHub-Release. Zum Ausprobieren kannst du einen separaten Test-Vault verwenden.

Optionale YouTube-Vorschauen und die Wiedergabe verbinden sich mit YouTube beziehungsweise dessen Vorschaubilddienst. Wenn du für einen Weblink Metadaten oder ein Vorschaubild abrufst, verbindet sich die Suite mit der ausgewählten Website beziehungsweise dem Bildhost. Die Obsidian-Einstellungen bestimmen Anhangsorte und Löschverhalten.

## Build

Use Node.js and run:

```sh
npm ci --prefix tests/runtime
npm run build
```

The release files are written to `dist/`. See [LICENSE](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).
