'use strict';
// Explicit user deletions follow Obsidian's selected policy. Internal recovery
// and staging cleanup retain their existing reversible operations.
function nativeDeletion(app) {
 const raw=app?.vault?.getConfig?.('trashOption'),mode=raw==='none'?'none':raw==='system'?'system':'local';
 return {mode,action:mode==='none'?'Endgültig löschen':'In Papierkorb verschieben',
  destination:mode==='none'?'Die Dateien werden gemäß Obsidian-Einstellung endgültig gelöscht. Eine Wiederherstellung aus einem Papierkorb ist nicht möglich.':mode==='system'?'Die Dateien werden gemäß Obsidian-Einstellung in den Systempapierkorb verschoben.':'Die Dateien werden gemäß Obsidian-Einstellung in den Obsidian-Papierkorb „.trash“ verschoben.',
  completed:mode==='none'?'endgültig gelöscht':mode==='system'?'in den Systempapierkorb verschoben':'in den Obsidian-Papierkorb verschoben'};
}
async function deleteFile(app,file,expectedMode=nativeDeletion(app).mode) {
 if(nativeDeletion(app).mode!==expectedMode)throw Error('Die Obsidian-Löschmethode wurde seit der Vorschau geändert. Bitte den Dialog erneut öffnen.');
 if(typeof app?.fileManager?.trashFile!=='function')throw Error('Die native Obsidian-Löschfunktion ist nicht verfügbar.');
 if(!file||app.vault.getAbstractFileByPath(file.path)!==file)throw Error('Die Datei oder der Ordner wurde inzwischen verändert.');
 const result=await app.fileManager.trashFile(file);
 if(result===false)throw Error('Obsidian konnte die Datei oder den Ordner nicht löschen. Bitte den nativen Hinweis beachten.');
}
module.exports={nativeDeletion,deleteFile};
