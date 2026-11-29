# PKM Suite

Organize your Markdown notes with a vault overview, collections, and a shared category catalog. Browse files in **Overview**, group notes in **Collections**, and assign categories and subcategories directly from the note editor. The suite also includes Markdown block editing tools and an optional calendar.

The Community edition runs on desktop and mobile with Obsidian 1.15.1 or later. The interface follows Obsidian's language and offers English and German. Notes remain ordinary Markdown files.

## Installation and first steps

Once PKM Suite is listed, open **Settings → Community plugins → Browse**, search for **PKM Suite**, then choose **Install** and **Enable**. Open **Overview** to browse your vault or **Collections** to create a collection. In a note, use **Assign categories** to open the shared category editor. You can manage the standard note template and optional calendar in **PKM Suite** settings. Obsidian handles installation and updates for the Community edition.

## Network and local file actions

YouTube previews request thumbnails from YouTube's image service (`i.ytimg.com`). When you play a YouTube video, Obsidian’s embedded player connects to YouTube. If you request web link metadata or a thumbnail, PKM Suite contacts the selected website and the host serving its thumbnail. Browser bookmark import reads a file you choose. The suite uses the system clipboard and Obsidian’s local vault trash. On desktop, Obsidian can reveal a file in the system file manager. Obsidian's settings govern attachment locations and the default behavior when deleting files.

## Deutsch

PKM Suite bündelt die Vault-Übersicht, Sammlungen, einen gemeinsamen Kategorienkatalog, Markdown-Blockwerkzeuge und einen optionalen Kalender. In **Übersicht** findest du deine Dateien. Unter **Sammlungen** gruppierst du Notizen. Im Notizdialog öffnet **Kategorien zuordnen** die Auswahl für Kategorien und Unterkategorien. Die Notizen bleiben Markdown-Dateien.

Die Community-Fassung ist für Obsidian auf Desktop und Mobilgeräten ab 1.15.1 vorgesehen. Nach der Aufnahme ins Verzeichnis findest du sie unter **Einstellungen → Community-Plugins → Durchsuchen**. Obsidian übernimmt Installation und Updates. Die Standardvorlage und den Kalender verwaltest du in den Einstellungen der PKM Suite.

YouTube-Vorschauen laden Bilder von `i.ytimg.com`. Für die Videowiedergabe verbindet sich der eingebettete Player mit YouTube. Wenn du für einen Weblink Metadaten oder ein Vorschaubild abrufst, kontaktiert die Suite die gewählte Website und den Bildhost. Beim Lesezeichenimport liest die Suite die von dir gewählte Datei. Die Suite verwendet die Systemzwischenablage und den lokalen Papierkorb von Obsidian. Am Desktop kann Obsidian eine Datei im System-Dateimanager anzeigen. Anhangsorte und das Standardverhalten beim Löschen richten sich nach den Obsidian-Einstellungen.

## Build

Run from the repository root using Node.js:

```sh
npm ci --prefix tests/runtime
npm run build
```

The release files are written to `dist/`. See [LICENSE](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).
