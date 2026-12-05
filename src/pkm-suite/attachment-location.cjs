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

// Only dedicated attachment folders are reserved. A vault root or a note's
// own folder may also contain ordinary files by design.
function attachmentDestinationProblem(app, targetPath) {
  const preference = app?.vault?.getConfig?.('attachmentFolderPath');
  if (typeof preference !== 'string' || typeof targetPath !== 'string') return null;
  const relative = preference.startsWith('./');
  const folder = (relative ? preference.slice(2) : preference).replace(/\/+$/, '');
  if (!safePath(folder) || !safePath(targetPath)) return null;
  const key = path => path.normalize('NFC').toLowerCase();
  const target = '/' + key(targetPath) + '/';
  const root = '/' + key(folder) + '/';
  const reserved = relative ? target.includes(root) : target.startsWith(root);
  return reserved ? uiText("attachments.ordinaryFileTarget") : null;
}

function assertOrdinaryFileTarget(app, targetPath, sourcePath = '') {
  // A rename within the same directory does not put a file into a new folder.
  const parent = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const problem = attachmentDestinationProblem(app, targetPath);
  if (problem && (!sourcePath || parent(sourcePath) !== parent(targetPath) ||
      !attachmentDestinationProblem(app, sourcePath))) throw Error(problem);
}

module.exports = {attachmentFolder, attachmentFolderOrNull, isNoteLocalAttachment,
  attachmentDestinationProblem, assertOrdinaryFileTarget};
