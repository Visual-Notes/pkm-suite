# PKM Suite

With PKM Suite, you can organize, search, and edit your notes directly in Obsidian. Use collections, categories, and filters to query your notes much like you would a database. Preview the results as note cards, then open and edit a note in a modal window.

The editor lets you work with paragraphs, headings, lists, and other elements as individual blocks. PKM Suite also includes image galleries with a lightbox and a built-in calendar. Your notes stay in standard Markdown files.

The Community edition runs on desktop and mobile with Obsidian 1.15.1 or later. The interface follows Obsidian's language and offers English and German.

## Compatibility with other plugins and CSS snippets

PKM Suite is designed for an Obsidian setup with few additional plugins. It requires no extra community plugins or CSS snippets, and you can adjust its appearance and behavior in the plugin settings.

Plugins and CSS snippets that change the same editor features or views can interfere with PKM Suite. If you run into display or editing issues, temporarily disable plugins and snippets with overlapping features, then re-enable them one at a time to identify the conflict.

## Installation and first steps

Open **Settings → Community plugins → Browse**, search for **PKM Suite**, then choose **Install** and **Enable**. Open **Overview** to browse your vault or **Collections** to create a collection. In a note, use **Assign categories** to open the shared category editor. You can manage the standard note template and optional calendar in **PKM Suite** settings. Obsidian handles installation and updates for the Community edition.

## Network and local file actions

YouTube previews request thumbnails from YouTube's image service (`i.ytimg.com`). When you play a YouTube video, Obsidian’s embedded player connects to YouTube. If you request web link metadata or a thumbnail, PKM Suite contacts the selected website and the host serving its thumbnail. Browser bookmark import reads a file you choose. The suite uses the system clipboard and Obsidian’s local vault trash. On desktop, Obsidian can reveal a file in the system file manager. Obsidian's settings govern attachment locations and the default behavior when deleting files.

## Deutsch

PKM Suite bündelt die Vault-Übersicht, Sammlungen, einen gemeinsamen Kategorienkatalog, Markdown-Blockwerkzeuge und einen optionalen Kalender. In **Übersicht** findest du deine Dateien. Unter **Sammlungen** gruppierst du Notizen. Im Notizdialog öffnet **Kategorien zuordnen** die Auswahl für Kategorien und Unterkategorien. Die Notizen bleiben Markdown-Dateien.

Die Community-Fassung ist für Obsidian auf Desktop und Mobilgeräten ab 1.15.1 vorgesehen. Nach der Aufnahme ins Verzeichnis findest du sie unter **Einstellungen → Community-Plugins → Durchsuchen**. Obsidian übernimmt Installation und Updates. Die Standardvorlage und den Kalender verwaltest du in den Einstellungen der PKM Suite.

YouTube-Vorschauen laden Bilder von `i.ytimg.com`. Für die Videowiedergabe verbindet sich der eingebettete Player mit YouTube. Wenn du für einen Weblink Metadaten oder ein Vorschaubild abrufst, kontaktiert die Suite die gewählte Website und den Bildhost. Beim Lesezeichenimport liest die Suite die von dir gewählte Datei. Die Suite verwendet die Systemzwischenablage und den lokalen Papierkorb von Obsidian. Am Desktop kann Obsidian eine Datei im System-Dateimanager anzeigen. Anhangsorte und das Standardverhalten beim Löschen richten sich nach den Obsidian-Einstellungen.

## Build

Run from the repository root using Node.js:

```sh
npm ci
npm run build
```

The release files are written to `dist/`. See [LICENSE](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).
