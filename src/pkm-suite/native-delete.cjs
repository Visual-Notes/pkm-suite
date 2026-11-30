'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
// Explicit user deletions follow Obsidian's selected policy. Internal recovery
// and staging cleanup retain their existing reversible operations.
function nativeDeletion(app) {
 const raw=app?.vault?.getConfig?.('trashOption'),mode=raw==='none'?'none':raw==='system'?'system':'local';
 return {mode,action:mode==='none'?uiText("ui.delete-permanently"):uiText("ui.move-to-trash"),
  destination:mode==='none'?uiText("ui.your-obsidian-settings-specify-permanent-deletion-these-files-cannot"):mode==='system'?uiText("ui.your-obsidian-settings-specify-moving-these-files-to-the"):uiText("ui.your-obsidian-settings-specify-moving-these-files-to-the-2"),
  completed:mode==='none'?uiText("ui.permanently-deleted"):mode==='system'?uiText('deletion.systemCompleted'):uiText("ui.moved-to-the-obsidian-trash")};
}
async function deleteFile(app,file,expectedMode=nativeDeletion(app).mode) {
 if(nativeDeletion(app).mode!==expectedMode)throw Error(uiText("ui.the-obsidian-deletion-method-has-been-changed-since-the"));
 if(typeof app?.fileManager?.trashFile!=='function')throw Error(uiText("ui.the-native-obsidian-erasure-function-is-not-available"));
 if(!file||app.vault.getAbstractFileByPath(file.path)!==file)throw Error(uiText("ui.the-file-or-folder-has-since-been-changed"));
 const result=await app.fileManager.trashFile(file);
 if(result===false)throw Error(uiText("ui.obsidian-couldn-t-delete-the-file-or-folder"));
}
module.exports={nativeDeletion,deleteFile};
