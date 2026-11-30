'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
function safePath(path) {
  return !!path && !/[\\\0\r\n]/.test(path) &&
    path.split('/').every(part => part && !['.', '..', '.obsidian', '.trash'].includes(part));
}

// Resolve Obsidian's four vault settings without creating a folder during a preview.
function attachmentFolder(app, notePath) {
  const preference = app?.vault?.getConfig?.('attachmentFolderPath');
  if (typeof preference !== 'string') throw Error(uiText("ui.obsidian-s-setting-for-the-attachment-folder-is-not"));
  if (typeof notePath !== 'string' || !safePath(notePath))
    throw Error(uiText("ui.invalid-note-path-for-the-attachment-folder-check"));
  const parent = notePath.slice(0, Math.max(0, notePath.lastIndexOf('/')));
  if (!preference || preference === '/') return '';
  if (preference === '.' || preference === './') return parent;
  const path = preference.startsWith('./')
    ? [parent, preference.slice(2)].filter(Boolean).join('/')
    : preference;
  if (!safePath(path) || /[{}]/.test(path))
    throw Error(uiText("ui.invalid-attachment-folder-in-the-obsidian-settings"));
  return path;
}

function attachmentFolderOrNull(app, notePath) {
  try { return attachmentFolder(app, notePath); }
  catch (_) { return null; }
}

function isNoteLocalAttachment(app, notePath, path) {
  // A shared vault folder or the note folder itself does not establish ownership.
  const separator = typeof notePath === 'string' ? notePath.lastIndexOf('/') : -1;
  if (separator < 1 || typeof path !== 'string' || !safePath(path)) return false;
  const folder = attachmentFolderOrNull(app, notePath);
  return !!folder && folder.startsWith(notePath.slice(0, separator) + '/') &&
    app.vault.getConfig('attachmentFolderPath').startsWith('./') &&
    path.slice(0, Math.max(0, path.lastIndexOf('/'))) === folder;
}

module.exports = {attachmentFolder, attachmentFolderOrNull, isNoteLocalAttachment};
