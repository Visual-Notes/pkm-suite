'use strict';
const {OVERVIEW_ICON}=require('../overview-icon.cjs');
const { weblinkNoteMarkdown } = require('../weblink-markdown.cjs');
const {protectionFor}=require('../folder-protection.cjs');
const { menuBounds } = require('../menu-bounds.cjs');
const { isNoteLocalAttachment: vnVtnOwnedMoveSource, attachmentFolderOrNull, attachmentDestinationProblem, assertOrdinaryFileTarget } = require('../attachment-location.cjs');
const {nativeDeletion,deleteFile:deleteUserFile}=require('../native-delete.cjs');
const {getDefault: suiteDefault, setDefault: saveSuiteDefault, baseWindowSize, readNoteTemplate}=require('../shared-defaults.cjs');
const {mobileNoteForm}=require('../mobile-note-form.cjs');
const {expandWeblinkProperties,clearStaleWeblinkProperties}=require('../weblink-properties.cjs');

// Shared VN/VTN editor-target policy v1.0.2 (identical source in both plugins).
// A native editor to the RIGHT of Visual Navigator is the default navigation
// target. Never use getLeaf(false) for VN-linked navigation: it can select a
// different tab group after the previous editor column has disappeared.
// All reads inspect the workspace tree, not DOM geometry; no layout writes
// occur unless the intended right-side editor is actually missing.
const VN_VTN_EDITOR_TYPES = new Set(['markdown', 'pdf', 'image', 'canvas', 'audio', 'video', 'empty', 'webviewer']);

// A web-link note has no useful editing cursor in its normal viewing mode.
// Share only a transient mode snapshot on the native workspace leaf, never
// between plugin data stores. This permits VN and VTN to stay independent.
const VN_VTN_WEBLINK_READING_MODE = Symbol.for('vn-vtn-weblink-reading-mode-v1');
function vnVtnCaptureMarkdownMode(app, leaf) {
  const state = leaf?.getViewState?.()?.state || {};
  return {
    mode: leaf?.view?.getMode?.() === 'preview' ? 'preview' : 'source',
    source: typeof state.source === 'boolean' ? state.source : app?.vault?.getConfig?.('livePreview') === false,
  };
}


function vnVtnPathInRoot(workspace, leaf) {
  const root = workspace?.rootSplit;
  if (!root || !leaf) return null;
  const path = [];
  const seen = new Set();
  for (let item = leaf; item && !seen.has(item); item = item.parent) {
    path.unshift(item);
    if (item === root) return path;
    seen.add(item);
  }
  return null; // sidebar or pop-out: never turn it into the main editor
}

function vnVtnRightOfNavigator(workspace, navigatorLeaf, candidate) {
  if (!candidate || candidate === navigatorLeaf) return false;
  const a = vnVtnPathInRoot(workspace, navigatorLeaf);
  const b = vnVtnPathInRoot(workspace, candidate);
  if (!a || !b) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (!i || i === a.length || i === b.length) return false;
  const parent = a[i - 1];
  if (!Array.isArray(parent?.children)) return false;
  // Two tabs in the same group are NOT two side-by-side columns.
  if (a[i]?.view && b[i]?.view) return false;
  // A horizontal split lays panes above/below each other, not left/right.
  if (parent.direction === 'horizontal') return false;
  return parent.children.indexOf(a[i]) >= 0 &&
    parent.children.indexOf(b[i]) > parent.children.indexOf(a[i]);
}

function vnVtnEditorType(leaf) {
  return leaf?.getViewState?.()?.type || leaf?.view?.getViewType?.() || '';
}

function vnVtnFindRightEditor(workspace, navigatorLeaf, preferredLeaf = null) {
  if (!vnVtnPathInRoot(workspace, navigatorLeaf)) return null;
  const eligible = leaf => vnVtnRightOfNavigator(workspace, navigatorLeaf, leaf) &&
    VN_VTN_EDITOR_TYPES.has(vnVtnEditorType(leaf)) && !leaf?.getViewState?.()?.pinned;
  if (preferredLeaf && eligible(preferredLeaf)) return preferredLeaf;
  // When VTN and VN are installed together, both independently select the
  // same existing root editor rather than creating tabs in the VN group.
  const found = [];
  const visit = node => {
    if (!node) return;
    if (Array.isArray(node.children)) for (const child of node.children) visit(child);
    else if (node.view || typeof node.getViewState === 'function') found.push(node);
  };
  visit(workspace.rootSplit);
  const candidates = found.filter(eligible);
  if (!candidates.length) return null;
  // Prefer the regular Markdown editor, but a currently displayed PDF/image
  // remains reusable when no Markdown editor exists in the right column.
  return candidates.find(leaf => vnVtnEditorType(leaf) === 'markdown') || candidates[0];
}

function vnVtnResolveEditorLeaf(workspace, preferredLeaf = null, create = true) {
  const doc=workspace?.rootSplit?.containerEl?.ownerDocument || (typeof document!=='undefined'?document:null);
  if(doc?.body?.classList.contains('is-mobile')) {
    const leaves=[];workspace.iterateRootLeaves?.(leaf=>{if(VN_VTN_EDITOR_TYPES.has(vnVtnEditorType(leaf)) && !leaf.getViewState?.()?.pinned)leaves.push(leaf);});
    const existing=leaves.includes(preferredLeaf)?preferredLeaf:leaves.find(leaf=>vnVtnEditorType(leaf)==='markdown') || leaves[0];
    return existing || (create?workspace.getLeaf('tab'):null);
  }
  const navigatorLeaf = workspace?.getLeavesOfType?.('visual-navigator-view')
    ?.find(leaf => vnVtnPathInRoot(workspace, leaf));
  if (!navigatorLeaf) return null; // VTN still works independently of VN
  const existing = vnVtnFindRightEditor(workspace, navigatorLeaf, preferredLeaf);
  if (existing || !create) return existing;
  if (typeof workspace.createLeafBySplit !== 'function')
    throw new Error(uiText("ui.the-obsidian-api-for-right-editor-division-is-not"));
  return workspace.createLeafBySplit(navigatorLeaf, 'vertical', false);
}


const { getLanguage, Plugin,
  ItemView,
  PluginSettingTab,
  Modal,
  SuggestModal,
  Notice,
  requireApiVersion,
  Setting,
  TFolder,
  TFile,
  FileSystemAdapter,
  setIcon,
} = require('obsidian');
const uiText = require('../localization.cjs').createUiTranslator(getLanguage);

// Base-only pop-out navigation. Reuse an existing desktop popout for this
// exact physical file, even when it was created by the other independent
// navigator. Never move/detach an existing root editor or the VN layout.
function vnVtnIsBaseFile(file) {
  return file instanceof TFile && file.extension.toLowerCase() === 'base';
}
function vtnCanOpenBasePopout(workspace) {
  const doc = workspace.rootSplit?.containerEl?.ownerDocument || workspace.containerEl?.ownerDocument;
  return !doc?.body?.classList.contains('is-mobile') &&
    typeof workspace.openPopoutLeaf === 'function' && typeof workspace.iterateAllLeaves === 'function';
}
async function vnVtnOpenBasePopout(app, file, suggestedSize = null) {
  if (!vnVtnIsBaseFile(file) || app.vault.getAbstractFileByPath(file.path) !== file)
    throw new Error(uiText("ui.the-base-file-no-longer-exists"));
  const workspace = app.workspace;
  if (typeof workspace.openPopoutLeaf !== 'function' ||
      typeof workspace.iterateAllLeaves !== 'function')
    throw new Error(uiText("ui.pop-out-windows-are-not-available-in-this-obsidian"));
  const mainDoc = workspace.rootSplit?.containerEl?.ownerDocument ||
    workspace.containerEl?.ownerDocument;
  let existing = null;
  if (mainDoc) workspace.iterateAllLeaves(leaf => {
    if (existing || leaf?.view?.file?.path !== file.path) return;
    const leafDoc = leaf.view?.containerEl?.ownerDocument;
    if (leafDoc && leafDoc !== mainDoc) existing = leaf;
  });
  if (existing) {
    if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(existing);
    workspace.setActiveLeaf?.(existing, { focus: true });
    existing.view?.containerEl?.ownerDocument?.defaultView?.focus?.();
    return existing;
  }
  const size = suggestedSize && Number.isInteger(suggestedSize.width) &&
    Number.isInteger(suggestedSize.height) && suggestedSize.width > 0 && suggestedSize.height > 0 ? {size: {width: suggestedSize.width, height: suggestedSize.height}} : undefined;
  const leaf = workspace.openPopoutLeaf(size);
  if (!leaf) throw new Error(uiText("ui.the-pop-out-window-could-not-be-created"));
  try { await leaf.openFile(file, { active: true }); }
  catch (error) { try { leaf.detach?.(); } catch (_) {} throw error; }
  if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(leaf);
  workspace.setActiveLeaf?.(leaf, { focus: true });
  return leaf;
}

// When a Base view is closed, no other live workspace leaf may still own the
// Base before VTN clears its selected file. This covers native tab closing
// and a VTN-managed pop-out. If the workspace cannot be inspected, keep the
// selection rather than risking an incorrect deselection.
function vtnHasOpenBaseLeaf(workspace, path, ignoredDocument = null) {
  if (!workspace || typeof workspace.iterateAllLeaves !== 'function') return true;
  let found = false;
  workspace.iterateAllLeaves(leaf => {
    if (leaf?.view?.file?.path !== path) return;
    if (ignoredDocument && leaf.view?.containerEl?.ownerDocument === ignoredDocument) return;
    found = true;
  });
  return found;
}

// Close only a VTN-managed, single-Base pop-out on Escape. The event is
// observed on THAT pop-out Window in bubble phase, after the active Base UI
// has had the opportunity to consume Escape (editing, menus, dialogs etc.).
// No global hotkey, no main-window listener and no workspace-leaf detachment.
const VTN_BASE_ESCAPE_INPUT_SELECTOR = [
  'input', 'textarea', 'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]', '[role="combobox"]', '[role="listbox"]',
  '[role="menu"]', '[role="dialog"]',
  '.cm-editor', '.cm-content',
  '.bases-cell-editor', '.bases-td.is-editing', '.bases-cell.is-editing'
].join(',');
const VTN_BASE_ESCAPE_OVERLAY_SELECTOR = [
  '.modal-container', '.modal', '.menu', '.suggestion-container',
  '.prompt', '[role="dialog"]', '[role="menu"]',
  '.popover'
].join(',');
function vtnBasePopoutMayCloseOnEscape(event, leaf, workspace, popoutDoc) {
  if (!event || event.key !== 'Escape' || event.defaultPrevented ||
      event.repeat || event.isComposing || event.metaKey || event.ctrlKey ||
      event.altKey || event.shiftKey) return false;
  const file = leaf?.view?.file;
  if (!vnVtnIsBaseFile(file) || leaf.view?.containerEl?.ownerDocument !== popoutDoc ||
      !popoutDoc || !popoutDoc.defaultView || popoutDoc.defaultView.closed ||
      typeof popoutDoc.defaultView.close !== 'function') return false;
  const mainDoc = workspace?.rootSplit?.containerEl?.ownerDocument ||
    workspace?.containerEl?.ownerDocument;
  // Fail closed if we cannot distinguish this window from the main window.
  if (!mainDoc || popoutDoc === mainDoc ||
      typeof workspace?.iterateAllLeaves !== 'function') return false;
  // Do not close an entire pop-out if the user has added another tab/split.
  let count = 0;
  let found = false;
  workspace.iterateAllLeaves(candidate => {
    if (candidate?.view?.containerEl?.ownerDocument !== popoutDoc) return;
    count++;
    if (candidate === leaf) found = true;
  });
  if (count !== 1 || !found) return false;
  const target = event.target?.nodeType === 1 ? event.target : popoutDoc.activeElement;
  if (target?.closest?.(VTN_BASE_ESCAPE_INPUT_SELECTOR)) return false;
  // A dialog/menu can own Escape even if the keyboard focus is on its opener.
  // Query on Escape only, never during layout or rendering.
  if (typeof popoutDoc.querySelectorAll === 'function') {
    for (const overlay of popoutDoc.querySelectorAll(VTN_BASE_ESCAPE_OVERLAY_SELECTOR)) {
      if (overlay?.getClientRects?.().length) return false;
    }
  }
  return true;
}

// Shared VN/VTN asset ownership policy v1.0.2 (identical source in both plugins).
// Resolve the configured attachment folder READ-ONLY. getNewFileParent() with
// a synthetic .png path asks Obsidian for a file creator and can emit an error;
// getAvailablePathForAttachment() may create a missing directory. Neither API
// is appropriate for inspection. Actual writes keep using Obsidian's attachment
// API with their separate collision and safety checks.

const VIEW_TYPE = 'vault-tree-navigator-view';
const DEFAULT_SETTINGS = Object.freeze({
  expandedPaths: [],
  autoRevealActive: true,
  autoCollapseInactiveFolders: true,
  autoCloseOtherFolders: true,
  openWithVnModal: true,
  filesDockWidthMode: 'auto',
  filesDockWidthNormal: 260,
  filesDockWidthModal: 350,
  animationMs: 240,
  trashRestoreFolder: 'Wiederhergestellt',
  basePopoutPaths: [],
  baseTabPaths: [],
  basePopoutWidth: 1440,
  basePopoutHeight: 900,
  basePopoutCloseOnEscape: true,
  webLinkDefaultFolder: '',
  newNoteTemplatePath: null,
  newNoteDefaultFolder: null,
  pinnedPaths: [],
  pinnedCommandLabels: {},
  pinnedCommandAliases: {},
  pinnedExpanded: true,
  mobilePinnedPanePercent: 40,
});
function vtnNormalizeMobilePanePercent(value) {
  return typeof value==='number' && Number.isFinite(value)
    ? Math.max(20,Math.min(70,Math.round(value))) : 40;
}
// Stage 1: a read-only browser for Obsidian's vault-local .trash folder.
// The system trash is not accessible through Obsidian's DataAdapter.
// Configuration is read fail-closed: an unavailable/unknown option is NOT
// interpreted as permission to expose the local trash view.
// Native left-dock ownership lives in VTN. VN can be absent: in that case
// the normal profile applies. No imports or required plugin dependencies.
const VTN_TRASH_ROOT = '.trash';
const VTN_TRASH_MAX_SCAN = 4000;
const VTN_TRASH_MAX_VISIBLE = 160;
// VTN 0.1.109: Obsidian's local .trash retains file timestamps, but no
// trustworthy deletion timestamp. Capture deletions while VTN is running;
// older/unobserved files must NOT be passed off as recently deleted.
const VTN_TRASH_ORDER_VERSION = 1;
const VTN_TRASH_ORDER_LIMIT = VTN_TRASH_MAX_SCAN;
function vtnTrashOrderKey(entry) {
  return `${entry.path}\u0000${entry.size}\u0000${entry.mtime}`;
}
function vtnTrashOrderImport(raw) {
  const index = new Map();
  if (!raw || raw.version !== VTN_TRASH_ORDER_VERSION || !Array.isArray(raw.entries)) return index;
  for (const item of raw.entries.slice(0,VTN_TRASH_ORDER_LIMIT)) {
    if (!vtnTrashFilePath(item?.path) || !Number.isFinite(item?.size) || item.size < 0 ||
        !Number.isFinite(item?.mtime) ||
        (item.deletedAt != null && (!Number.isFinite(item.deletedAt) || item.deletedAt < 0)) ||
        (item.observedAt != null && (!Number.isFinite(item.observedAt) || item.observedAt < 0))) continue;
    index.set(vtnTrashOrderKey(item), {
      path:item.path, size:item.size, mtime:item.mtime,
      deletedAt:item.deletedAt ?? null, observedAt:item.observedAt ?? null,
    });
  }
  return index;
}
function vtnTrashOrderExport(index) {
  return {version:VTN_TRASH_ORDER_VERSION,
    entries:[...index.values()].slice(0,VTN_TRASH_ORDER_LIMIT).map(item=>({...item}))};
}
function vtnTrashEventMatch(entry, event) {
  if (!vtnTrashFilePath(entry?.path) || !event || typeof event.path !== 'string') return false;
  const target=`${VTN_TRASH_ROOT}/${event.path}`;
  if (event.folder) return entry.path.startsWith(target+'/');
  if (entry.path===target) return true;
  // Obsidian may append an ordinal to disambiguate an already deleted file.
  // Do not infer references merely from a matching basename in another folder.
  const dot=target.lastIndexOf('.');
  const suffix=dot>target.lastIndexOf('/') ? target.slice(dot) : '';
  const stem=suffix ? target.slice(0,-suffix.length) : target;
  const actual=entry.path;
  if (!actual.startsWith(stem+' ') || !actual.endsWith(suffix)) return false;
  const number=actual.slice(stem.length + 1, suffix ? -suffix.length : undefined);
  return /^\(?\d+\)?$/.test(number);
}
function vtnTrackTrashOrder(previous, entries, recentEvents, now, previouslyScanned, truncated=false) {
  const next = new Map();
  let changed = false;
  for (const entry of entries) {
    const key=vtnTrashOrderKey(entry);
    const prev=previous.get(key);
    const matched=(recentEvents||[]).filter(e=>vtnTrashEventMatch(entry,e));
    const deletedAt=matched.length ? Math.max(...matched.map(x=>x.at)) : null;
    if (prev) {
      // A second trash operation with an identical original path may create
      // a *new* numbered file. Never re-date an existing trash entry merely
      // because a newer delete event refers to the same source path.
      next.set(key,prev);
    } else {
      next.set(key,{path:entry.path,size:entry.size,mtime:entry.mtime,
        deletedAt,observedAt:deletedAt == null && previouslyScanned ? now : null});
      changed=true;
    }
  }
  // A truncated scan cannot prove older entries absent. Preserve them until
  // the next complete inventory; do not discard user-visible chronology.
  if (truncated) for (const [key,item] of previous) if (!next.has(key)) next.set(key,item);
  if (!truncated && previous.size!==next.size) changed=true;
  return {index:next,changed};
}
function vtnSortTrashByDeletion(entries, index) {
  return [...entries].sort((a,b)=>{
    const ad=index.get(vtnTrashOrderKey(a));
    const bd=index.get(vtnTrashOrderKey(b));
    const at=ad?.deletedAt ?? ad?.observedAt;
    const bt=bd?.deletedAt ?? bd?.observedAt;
    if (at != null && bt != null) return bt-at || collator.compare(a.path,b.path);
    if (at != null) return -1;
    if (bt != null) return 1;
    // Legacy entries have no verifiable deletion time; preserve old mtime sort.
    return b.mtime-a.mtime || collator.compare(a.name,b.name) || collator.compare(a.path,b.path);
  });
}
function vtnUsesLocalTrash(app) {
  try { return app?.vault?.getConfig?.('trashOption') === 'local'; }
  catch (_) { return false; }
}
function vtnValidRestoreFolder(raw) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() ||
      raw.startsWith('/') || raw.endsWith('/') || raw.includes('\\') ||
      /[\x00-\x1f<>:"|?*]/.test(raw)) return false;
  const parts = raw.split('/');
  return parts.every(part => !!part && !part.startsWith('.') && part !== '..');
}
function vtnTrashFilePath(path) {
  if (typeof path !== 'string' || !path.startsWith(VTN_TRASH_ROOT + '/') ||
      path.includes('\\') || /[\x00-\x1f]/.test(path)) return false;
  const parts = path.split('/');
  return parts.length > 1 && parts.every((part,i) => !!part && (i === 0 || (part !== '.' && part !== '..')));
}
async function vtnScanLocalTrash(adapter) {
  if (!adapter || typeof adapter.list !== 'function' || typeof adapter.stat !== 'function')
    throw new Error(uiText("ui.the-obsidian-file-interface-is-not-available"));
  const rootStat = await adapter.stat(VTN_TRASH_ROOT);
  if (!rootStat) return { entries:[], truncated:false };
  if (rootStat.type !== 'folder') throw new Error(uiText("ui.the-local-trash-is-not-a-folder"));
  const entries = [];
  const visited = new Set();
  const folders = [];
  const pending = [VTN_TRASH_ROOT];
  let scanned = 0;
  let truncated = false;
  while (pending.length) {
    const folder = pending.shift();
    if (visited.has(folder)) continue;
    visited.add(folder);
    if (folder !== VTN_TRASH_ROOT) folders.push(folder);
    const found = await adapter.list(folder);
    if (!Array.isArray(found?.files) || !Array.isArray(found?.folders))
      throw new Error(uiText("ui.incomplete-recycle-bin-directory-list"));
    for (const path of found.files) {
      if (!vtnTrashFilePath(path)) throw new Error(uiText("ui.invalid-file-path-in-the-trash"));
      if (++scanned > VTN_TRASH_MAX_SCAN) { truncated = true; break; }
      const stat = await adapter.stat(path);
      if (!stat || stat.type !== 'file') continue;
      const name = path.split('/').pop();
      entries.push({path,name,size:stat.size,mtime:stat.mtime});
    }
    if (truncated) break;
    for (const path of found.folders) {
      if (!vtnTrashFilePath(path) || path === folder || !path.startsWith(folder+'/'))
        throw new Error(uiText("ui.invalid-subfolder-in-the-trash"));
      if (++scanned > VTN_TRASH_MAX_SCAN) { truncated = true; break; }
      if (!visited.has(path)) pending.push(path);
    }
    if (truncated) break;
  }
  entries.sort((a,b) => b.mtime - a.mtime || collator.compare(a.name,b.name) || collator.compare(a.path,b.path));
  return {entries,folders,truncated};
}
// Presentation groups physical files under their deleted top-level folder.
// Physical inventories stay unchanged for permanent-delete safety checks.
function vtnTrashDisplayEntries(scan) {
  const roots=new Map((scan.folders||[]).filter(p=>vtnTrashFilePath(p)&&!p.slice(VTN_TRASH_ROOT.length+1).includes('/')).map(path=>[path,{kind:'folder',path,name:path.split('/').pop(),entries:scan.entries.filter(e=>e.path.startsWith(path+'/')),folders:(scan.folders||[]).filter(p=>p.startsWith(path+'/'))}]));
  const items=[],shown=new Set();
  for(const file of scan.entries){
    const root=file.path.split('/').slice(0,2).join('/'),folder=roots.get(root);
    if(folder){if(!shown.has(root)){items.push(folder);shown.add(root);}}
    else items.push(file);
  }
  for(const [path,folder] of roots)if(!shown.has(path))items.push(folder);
  return items;
}
async function vtnTrashFolderSnapshot(adapter,path) {
  if(!vtnTrashFilePath(path))throw Error(uiText("ui.invalid-trash-folder"));
  const stat=await adapter.stat(path);
  if(stat?.type!=='folder')throw Error(uiText("ui.the-folder-in-the-trash-has-been-changed-or"));
  const scan=await vtnScanLocalTrash(adapter);
  if(scan.truncated)throw Error(uiText("ui.recycle-bin-list-is-incomplete-restore-locked"));
  const snapshot={kind:'folder',path,mtime:stat.mtime,entries:scan.entries.filter(e=>e.path.startsWith(path+'/')),folders:(scan.folders||[]).filter(p=>p===path||p.startsWith(path+'/')),truncated:false};
  if(!snapshot.folders.includes(path)||(await adapter.stat(path))?.mtime!==stat.mtime)throw Error(uiText("ui.the-folder-in-the-trash-has-been-changed"));
  return snapshot;
}
async function vtnTrashRestoreSourceMatches(adapter,source,expected) {
  if(expected?.kind==='folder'){
    if(expected.path!==source||expected.truncated)throw Error(uiText("ui.trash-list-is-incomplete-or-belongs-to-another-folder"));
    const fresh=await vtnTrashFolderSnapshot(adapter,source);
    return fresh.mtime===expected.mtime&&vtnTrashSignature(fresh)===vtnTrashSignature(expected);
  }
  return vtnTrashIdentityMatches(await adapter.stat(source),expected);
}
// AppleDouble sidecars are filesystem metadata, not deleted user documents.
// Filter presentation only; complete physical snapshots still guard deletion.
function vtnTrashMetadata(entry) { return entry.name.startsWith('._'); }
function vtnTrashSignature(scan) {
  return JSON.stringify({
    entries: scan.entries.map(x => [x.path, x.size, x.mtime]).sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    folders: [...(scan.folders || [])].sort(),
    truncated: scan.truncated,
  });
}
function vtnTrashIdentityMatches(a,b) {
  return a && a.type === 'file' && a.size === b.size && a.mtime === b.mtime;
}
// Unlike vault.trash(), adapter.remove permanently deletes a file. Only
// .trash descendants may ever reach this helper; never include the root.
async function vtnPermanentlyDeleteTrashFile(app, snapshot) {
  if (!vtnUsesLocalTrash(app)) throw new Error(uiText("ui.the-local-obsidian-paper-basket-is-not-activated"));
  if (!vtnTrashFilePath(snapshot?.path)) throw new Error(uiText("ui.invalid-trash-path"));
  const adapter = app.vault.adapter;
  if (typeof adapter?.remove !== 'function' || typeof adapter?.stat !== 'function')
    throw new Error(uiText("ui.the-secure-file-deletion-function-is-not-available"));
  if (!vtnTrashIdentityMatches(await adapter.stat(snapshot.path),snapshot))
    throw new Error(uiText("ui.file-in-the-trash-changed-or-removed-please-update"));
  await adapter.remove(snapshot.path);
  if (await adapter.stat(snapshot.path))
    throw new Error(uiText("ui.the-file-is-still-present-after-deletion"));
}
// A full, unchanged .trash snapshot is mandatory for bulk deletion. The
// operation is not transactional: surface verified partial progress instead
// of presenting deleted files as a completely emptied trash.
function vtnTrashDeleteFailure(message, removed, expected, phase) {
  const error = new Error(message);
  error.vtnTrashRemoved = removed;
  error.vtnTrashExpected = expected;
  error.vtnTrashPhase = phase;
  return error;
}
async function vtnPermanentlyEmptyLocalTrash(app, snapshot, onProgress) {
  if (!vtnUsesLocalTrash(app)) throw new Error(uiText("ui.the-local-obsidian-paper-basket-is-not-activated"));
  const adapter = app.vault.adapter;
  // The desktop adapter rejects non-recursive removal of directories (EISDIR).
  const keepEmptyFolders = typeof FileSystemAdapter === 'function' && adapter instanceof FileSystemAdapter;
  if (typeof adapter?.remove !== 'function' || (!keepEmptyFolders && typeof adapter?.rmdir !== 'function') ||
      typeof adapter?.stat !== 'function' || typeof adapter?.list !== 'function')
    throw new Error(uiText("ui.the-required-file-functions-are-missing"));
  if (!snapshot || snapshot.truncated) throw new Error(uiText("ui.recycle-bin-list-is-incomplete-delete-blocked"));
  const fresh = await vtnScanLocalTrash(adapter);
  if (fresh.truncated || vtnTrashSignature(fresh) !== vtnTrashSignature(snapshot))
    throw new Error(uiText("ui.the-trash-has-changed-since-the-confirmation-no-files"));
  let removed = 0;
  const total = snapshot.entries.length;
  for (const entry of snapshot.entries) {
    try {
      if (!vtnUsesLocalTrash(app) || !vtnTrashIdentityMatches(await adapter.stat(entry.path),entry))
        throw new Error(uiText("ui.the-file-has-since-been-modified-or-removed"));
      await adapter.remove(entry.path);
      if (await adapter.stat(entry.path)) throw new Error(uiText("ui.file-still-present"));
      removed++;
      if (onProgress && (removed % 10 === 0 || removed === total)) onProgress(removed);
    } catch (error) {
      throw vtnTrashDeleteFailure(uiText("ui.from-files-finally-deleted-cancellation-at", {0: (removed), 1: (total), 2: (entry.path), 3: (error?.message || error)}),
        removed, total, 'files');
    }
  }
  // Delete only *empty* nested directories. Keep the .trash root itself.
  let directories = 0;
  const folders = keepEmptyFolders ? [] : [...(snapshot.folders || [])];
  folders.sort((a,b)=>b.split('/').length-a.split('/').length);
  for (const folder of folders) {
    try {
      if (!vtnTrashFilePath(folder)) throw new Error(uiText("ui.invalid-subfolder"));
      if (!vtnUsesLocalTrash(app)) throw new Error(uiText("ui.recycle-bin-setting-changed"));
      const contents = await adapter.list(folder);
      if (!Array.isArray(contents?.files) || !Array.isArray(contents?.folders) ||
          contents.files.length || contents.folders.length)
        throw new Error(uiText("ui.directory-is-not-empty-or-could-not-be-read"));
      // Keep the operation non-recursive. If the host cannot remove the
      // directory, the existing partial-progress error names the remainder.
      await adapter.rmdir(folder, false);
      if (await adapter.stat(folder)) throw new Error(uiText("ui.the-folder-still-exists"));
      directories++;
    } catch (error) {
      throw vtnTrashDeleteFailure(uiText("ui.permanently-deleted-of-files-could-not-clean", {0: (removed), 1: (total), 2: (folder), 3: (error?.message || error)}),
        removed, total, 'folders');
    }
  }
  // A success notice may only be shown after a verified empty scan.
  let after;
  try { after = await vtnScanLocalTrash(adapter); }
  catch (error) {
    throw vtnTrashDeleteFailure(uiText("ui.deleted-of-files-but-the-final-check", {0: (removed), 1: (total), 2: (error?.message || error)}),
      removed, total, 'verify');
  }
  const remainingFolders = (after.folders || []).length;
  if (after.truncated || after.entries.length || (!keepEmptyFolders && remainingFolders))
    throw vtnTrashDeleteFailure(uiText("ui.deleted-of-files-the-trash-still-contains", {0: (removed), 1: (total)}),
      removed, total, 'verify');
  return {removed,directories,remainingFolders};
}
async function vtnRestoreLocalTrashFile(app, source, targetFolder, expected) {
  if (!vtnUsesLocalTrash(app)) throw new Error(uiText("ui.obsidian-paper-basket-is-not-activated"));
  if (!vtnTrashFilePath(source) || !vtnValidRestoreFolder(targetFolder))
    throw new Error(uiText("ui.invalid-source-or-destination-path"));
  const adapter = app.vault.adapter;
  if (!adapter || typeof adapter.stat !== 'function' || typeof adapter.rename !== 'function' ||
      typeof adapter.exists !== 'function')
    throw new Error(uiText("ui.the-required-obsidian-file-functions-are-missing"));
  const filename = source.split('/').pop();
  if (!filename || filename === '.' || filename === '..' || /[\/\x00-\x1f]/.test(filename))
    throw new Error(uiText("ui.invalid-file-name-in-the-trash"));
  const destination = `${targetFolder}/${filename}`;
  assertOrdinaryFileTarget(app,destination);
  if (await adapter.exists(destination) || app.vault.getAbstractFileByPath(destination))
    throw new Error(uiText("ui.at-the-restore-site-there-is-already-a-file"));
  if (!(await vtnTrashRestoreSourceMatches(adapter,source,expected)))
    throw new Error(uiText("ui.the-file-or-folder-in-the-trash-has-been"));
  // Folder creation is deliberate and only occurs upon confirmed restoration.
  // Obsidian's Vault API registers newly created folders with the normal tree.
  const components = targetFolder.split('/');
  let currentPath = '';
  for (const component of components) {
    currentPath = currentPath ? `${currentPath}/${component}` : component;
    const existing = app.vault.getAbstractFileByPath(currentPath);
    if (existing && !(existing instanceof TFolder))
      throw new Error(uiText("ui.the-destination-path-is-already-a-file", [currentPath]));
    if (!(await adapter.exists(currentPath))) {
      if (typeof app.vault.createFolder !== 'function')
        throw new Error(uiText("ui.obsidian-cannot-create-the-restore-folder"));
      try { await app.vault.createFolder(currentPath); }
      catch (e) {
        if (!(await adapter.exists(currentPath))) throw e;
      }
    }
    const stat = await adapter.stat(currentPath);
    if (!stat || stat.type !== 'folder') throw new Error(uiText("ui.target-is-not-a-folder", [currentPath]));
  }
  // Check again immediately before the rename. No overwrite is intended;
  // if the adapter offers no exclusive rename, external races cannot be
  // completely eliminated. Never replace a pre-existing vault file.
  if (!vtnUsesLocalTrash(app)) throw new Error(uiText("ui.the-obsidian-paper-basket-setting-has-been-changed"));
  if (await adapter.exists(destination) || app.vault.getAbstractFileByPath(destination))
    throw new Error(uiText("ui.the-target-file-has-since-been-created-restore-cancelled"));
  if (!(await vtnTrashRestoreSourceMatches(adapter,source,expected)))
    throw new Error(uiText("ui.the-source-has-been-changed-restoration-canceled"));
  assertOrdinaryFileTarget(app,destination);
  await adapter.rename(source, destination); // Move, not copy+delete; preserves file bytes.
  if (!(await adapter.exists(destination)) || await adapter.exists(source))
    throw new Error(uiText("ui.restore-could-not-be-confirmed-as-complete-check-location"));
  return destination;
}


// Virtual quick-access entries, never physical copies. Existing note/base pins
// keep their original plain paths; folder pins carry an explicit type marker.
// Distinguishing the types avoids mistaking a folder named "Notes.md" for a note.
const VTN_PIN_LIMIT = 150;
const VTN_FOLDER_PIN_PREFIX = 'folder:';
const VTN_COMMAND_PIN_PREFIX = 'command:';
const VTN_COLLECTION_PIN_PREFIX = 'collection://';
function vtnIsCollectionPin(key) { return typeof key === 'string' && key.startsWith(VTN_COLLECTION_PIN_PREFIX); }
function vtnCollectionId(key) { return key.slice(VTN_COLLECTION_PIN_PREFIX.length); }
function vtnIsCommandPin(key) { return typeof key === 'string' && key.startsWith(VTN_COMMAND_PIN_PREFIX); }
function vtnCommandId(key) { return vtnIsCommandPin(key) ? key.slice(VTN_COMMAND_PIN_PREFIX.length) : null; }
function vtnValidCommandId(id) { return typeof id === 'string' && !!id && id.length <= 512 && id.trim() === id && !/[\x00-\x1f\x7f]/.test(id); }
function vtnRegisteredCommands(app) {
  const api = app?.commands;
  if (typeof api?.listCommands !== 'function' || typeof api?.executeCommandById !== 'function') return [];
  try {
    const commands = api.listCommands();
    if (!Array.isArray(commands)) return [];
    return commands.filter(c => vtnValidCommandId(c?.id) && typeof c.name === 'string' && c.name.trim())
      .map(c => ({id:c.id, name:c.name.trim().slice(0,240)}));
  } catch { return []; }
}
// Hide known unsupported destinations on phones without changing stored pins.
function vtnPinAvailableOnDevice(app,key){
  const doc=app?.workspace?.rootSplit?.containerEl?.ownerDocument||(typeof document!=='undefined'?document:null);
  if(!doc?.body?.classList.contains('is-mobile'))return true;
  if(vtnIsCommandPin(key)){
    const id=vtnCommandId(key),pluginId=id.split(':')[0];
    const manifest=app?.plugins?.manifests?.[pluginId]||app?.plugins?.plugins?.[pluginId]?.manifest;
    return manifest?.isDesktopOnly!==true&&app?.commands?.commands?.[id]?.isDesktopOnly!==true;
  }
  return vtnIsFolderPin(key)||!/\.base$/i.test(vtnPinTargetPath(key));
}
function vtnCommandLabels(raw, pins, limit = 240) {
  return Object.fromEntries(pins.filter(vtnIsCommandPin).map(vtnCommandId)
    .filter(id => raw && Object.hasOwn(raw,id) && typeof raw[id] === 'string' && raw[id].trim())
    .map(id => [id,raw[id].trim().slice(0,limit)]));
}
function vtnIsFolderPin(key) {
  return typeof key === 'string' && key.startsWith(VTN_FOLDER_PIN_PREFIX);
}
function vtnPinTargetPath(key) {
  if (vtnIsCommandPin(key) || vtnIsCollectionPin(key)) return null;
  return vtnIsFolderPin(key) ? key.slice(VTN_FOLDER_PIN_PREFIX.length) : key;
}
function vtnValidPinPath(key) {
  if (typeof key !== 'string' || !key || key.length > 2048) return false;
  if (vtnIsCommandPin(key)) return vtnValidCommandId(vtnCommandId(key));
  if (vtnIsCollectionPin(key)) return vtnCollectionId(key).length > 0;
  const path = vtnPinTargetPath(key);
  return !!path && !path.startsWith('/') && !path.includes('\\') &&
    !/[\x00-\x1f]/.test(path) &&
    path.split('/').every(piece => piece && piece !== '.' && piece !== '..') &&
    (vtnIsFolderPin(key) || /\.(md|base)$/i.test(path));
}
function vtnPinKey(entry) {
  const key = entry instanceof TFolder && !!entry.path
    ? VTN_FOLDER_PIN_PREFIX + entry.path
    : (vtnPinnableFile(entry) ? entry.path : null);
  return key && vtnValidPinPath(key) ? key : null;
}
function vtnNormalizePinnedPaths(paths) {
  return [...new Set((Array.isArray(paths) ? paths : []).filter(vtnValidPinPath))].slice(0, VTN_PIN_LIMIT);
}
function vtnMovePin(list, source, target, after) {
  if (source === target || !list.includes(source) || !list.includes(target)) return [...list];
  const result = list.filter(path => path !== source);
  result.splice(result.indexOf(target) + (after ? 1 : 0), 0, source);
  return result;
}
function vtnMigratedPinPaths(paths, oldPath, newPath, isFolder) {
  return vtnNormalizePinnedPaths(paths.map(key => {
    const path = vtnPinTargetPath(key);
    if (path === null) return key;
    const moved = path === oldPath || (isFolder && path.startsWith(oldPath + '/'));
    return moved ? (vtnIsFolderPin(key) ? VTN_FOLDER_PIN_PREFIX : '') +
      newPath + path.slice(oldPath.length) : key;
  }));
}
function vtnPinnableFile(file) {
  return file instanceof TFile && ['md', 'base'].includes(file.extension.toLowerCase());
}

const MAX_RESULTS = 160;
const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// One decorative icon for all four full-width section toggles.
// Its direction follows each button's existing aria-expanded state.
function vtnSectionStates(settings){
  const state=settings.sectionExpanded||{};
  return {pinned:typeof state.pinned==='boolean'?state.pinned:settings.pinnedExpanded!==false,
    folders:state.folders===true,search:state.search===true,trash:state.trash===true};
}
function vtnSectionChevron() {
  const icon = node('span', 'vtn-section-chevron');
  icon.setAttribute('aria-hidden', 'true');
  setIcon(icon, 'chevron-right');
  return icon;
}

// Accessible names without Obsidian's immediate, redundant hover popups.
// Use aria-labelledby instead of aria-label/title on icon-only controls.
let accessibleId = 0;
function addAccessibleName(element, text) {
  const label = node('span', 'vtn-sr-only', text);
  label.id = `vtn-screenreader-${++accessibleId}`;
  element.appendChild(label);
  element.setAttribute('aria-labelledby', label.id);
}

function isMarkdownFile(file) {
  return file instanceof TFile && file.extension.toLowerCase() === 'md';
}

function isVaultFile(file) {
  return file instanceof TFile;
}

function displayFileName(file) {
  return file.basename;
}

function fileKindIcon(file) {
  if (isMarkdownFile(file)) return 'file-text';
  const extension = file.extension.toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'tif', 'tiff', 'heic'].includes(extension)) return 'image';
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(extension)) return 'file-audio';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(extension)) return 'file-video';
  return 'file';
}

function orderedChildren(folder) {
  return folder.children
    .filter((entry) => entry instanceof TFolder || isVaultFile(entry))
    .sort((a, b) => {
      const aFolder = a instanceof TFolder;
      const bFolder = b instanceof TFolder;
      if (aFolder !== bFolder) return aFolder ? -1 : 1;
      return collator.compare(aFolder ? a.name : a.basename, bFolder ? b.name : b.basename) || collator.compare(a.name, b.name);
    });
}

// Count Markdown notes (including Weblinks) and Bases below each folder,
// including nested folders. Assets and other file types do not contribute.
// Iterative post-order traversal computes each folder total once;
// there is no file I/O and no repeated walk when a folded branch is opened.
function vtnCountFolderFiles(root) {
  const counts = new Map();
  if (!(root instanceof TFolder)) return counts;
  const pending = [{ folder: root, ready: false }];
  while (pending.length) {
    const current = pending.pop();
    const folder = current.folder;
    if (!current.ready) {
      pending.push({ folder, ready: true });
      for (const child of folder.children) {
        if (child instanceof TFolder) pending.push({ folder: child, ready: false });
      }
    } else {
      let count = 0;
      for (const child of folder.children) {
        if (child instanceof TFolder) count += counts.get(child.path) || 0;
        else if (isVaultFile(child)) {
          const extension = child.extension.toLowerCase();
          if (extension === 'md' || extension === 'base') count++;
        }
      }
      counts.set(folder.path, count);
    }
  }
  return counts;
}

function normalizeSearch(value) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('de').trim();
}

function ancestorFolders(path, includeSelf) {
  const parts = path.split('/');
  if (!includeSelf) parts.pop();
  const result = [];
  for (let i = 1; i <= parts.length; i++) {
    if (parts.slice(0, i).join('/')) result.push(parts.slice(0, i).join('/'));
  }
  return result;
}

// Single directory component only. Do not allow path traversal or platform-specific
// forbidden filename characters; never normalize user input into additional paths.

// Small, click-only section explanations shared by VN and VTN. Neither
// the header nor the popover creates hover tooltips or modifies Vault data.
let sectionInfoId = 0;
function makeSectionInfoButton(section, showInfo) {
  // Use a keyboard-accessible non-button control: Obsidian themes commonly
  // add hover styling to native buttons, which this icon must never inherit.
  const button = document.createElement('span');
  button.className = 'vn-vtn-section-info-trigger';
  button.setAttribute('role', 'button');
  button.tabIndex = 0;
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  const glyph = document.createElement('span');
  glyph.className = 'vn-vtn-section-info-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  // Fine outline as in proposal B; the upright dot and stem are drawn
  // separately so the 'i' stays clearly legible at normal UI size.
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const ring = document.createElementNS(svgNS, 'circle');
  ring.setAttribute('class', 'vn-vtn-section-info-ring');
  ring.setAttribute('cx', '12');
  ring.setAttribute('cy', '12');
  ring.setAttribute('r', '9.4');
  const dot = document.createElementNS(svgNS, 'circle');
  dot.setAttribute('class', 'vn-vtn-section-info-dot');
  dot.setAttribute('cx', '12');
  dot.setAttribute('cy', '7.8');
  dot.setAttribute('r', '1.5');
  const stem = document.createElementNS(svgNS, 'path');
  stem.setAttribute('class', 'vn-vtn-section-info-stem');
  stem.setAttribute('d', 'M12 11.4v5.4');
  svg.append(ring, dot, stem);
  glyph.append(svg);
  const label = document.createElement('span');
  label.className = 'vn-vtn-section-info-sr-only';
  label.textContent = uiText("ui.about", {0: (section)});
  label.id = `vn-vtn-section-info-label-${++sectionInfoId}`;
  button.setAttribute('aria-labelledby', label.id);
  button.append(glyph, label);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    showInfo(button);
  });
  button.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      button.click();
    }
  });
  return button;
}

function openSectionInfoPopover(trigger, heading, paragraphs, summary) {
  const doc = trigger.ownerDocument;
  const mobileWindow = doc.body.classList.contains('is-mobile') ? doc.defaultView : null;
  const popup = doc.createElement('div');
  popup.className = 'vn-vtn-section-info-popup';
  popup.setAttribute('role', 'dialog');
  popup.tabIndex = -1;
  const header = doc.createElement('div');
  header.className = 'vn-vtn-section-info-heading';
  const title = doc.createElement('strong');
  title.textContent = heading;
  title.id = `vn-vtn-section-info-title-${++sectionInfoId}`;
  popup.setAttribute('aria-labelledby', title.id);
  const closeButton = doc.createElement('button');
  closeButton.className = 'vn-vtn-section-info-close';
  closeButton.type = 'button';
  const closeLabel = doc.createElement('span');
  closeLabel.className = 'vn-vtn-section-info-sr-only';
  closeLabel.id = `vn-vtn-section-info-close-${++sectionInfoId}`;
  closeLabel.textContent = uiText("ui.close-information");
  closeButton.setAttribute('aria-labelledby', closeLabel.id);
  setIcon(closeButton, 'x');
  closeButton.appendChild(closeLabel);
  header.append(title, closeButton);
  popup.appendChild(header);
  for (const paragraph of paragraphs) {
    const line = doc.createElement('p');
    line.textContent = paragraph;
    popup.appendChild(line);
  }
  const divider = doc.createElement('hr');
  divider.className = 'vtn-overview-info-divider';
  const totals = doc.createElement('p');
  totals.textContent = summary;
  popup.append(divider, totals);
  let closed = false;
  let onClose = () => {};
  const close = (restoreFocus = false) => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    mobileWindow?.removeEventListener('resize', onResize);
    popup.remove();
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose();
  };
  const onResize = () => close();
  const onOutside = (event) => {
    if (!popup.contains(event.target) && !trigger.contains(event.target)) close();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };
  closeButton.addEventListener('click', (event) => {
    event.stopPropagation();
    close(true);
  });
  doc.body.appendChild(popup); // outside scrollable/clipped sidebars
  const buttonRect = trigger.getBoundingClientRect();
  const bounds = menuBounds(popup);
  const below = buttonRect.bottom + 6;
  const y = below + bounds.height <= bounds.bottom ? below : buttonRect.top - bounds.height - 6;
  bounds.place(buttonRect.left, y);
  trigger.setAttribute('aria-expanded', 'true');
  doc.addEventListener('pointerdown', onOutside, true);
  doc.addEventListener('keydown', onKeyDown, true);
  mobileWindow?.addEventListener('resize', onResize);
  popup.focus({ preventScroll: true });
  return { trigger, close, setOnClose(callback) { onClose = callback; } };
}

function validateFolderName(name) {
  if (!name) return uiText("ui.please-enter-a-folder-name");
  if (name === '.' || name === '..') return uiText("ui.this-folder-name-is-not-allowed");
  if (/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name)) return uiText("ui.the-folder-name-contains-inadmissible-characters");
  return null;
}

// Visual Navigator-style DOM menu: avoids macOS' compact native popup and
// keeps the large labels/icons without changing menus in other plugins.
// Mounted at document.body so the sidebar's clipped scroll container cannot
// crop the menu or its flyout.
function vtnContextMenu(doc, trigger, point, actions) {
  const popup = node('div', 'vtn-context-menu');
  popup.setAttribute('role', 'menu');
  const win = doc.defaultView;
  const mobile = doc.body.classList.contains('is-mobile');
  let enabled = [];
  let flyout = null;
  let closeTimer;
  let closed = false;
  let onClose = () => {};
  const cancelFlyoutClose = () => {
    win.clearTimeout(closeTimer);
    closeTimer = undefined;
  };
  const closeFlyout = (restoreFocus = false) => {
    cancelFlyoutClose();
    if (!flyout) return;
    const {parent, element} = flyout;
    flyout = null;
    parent.setAttribute('aria-expanded', 'false');
    element.remove();
    if (restoreFocus) parent.focus({preventScroll:true});
  };
  const scheduleFlyoutClose = event => {
    if (!flyout || event.pointerType !== 'mouse') return;
    cancelFlyoutClose();
    closeTimer = win.setTimeout(() => closeFlyout(flyout?.element.contains(doc.activeElement)), 180);
  };
  const dismiss = (restoreFocus = false) => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('resize', onResize);
    closeFlyout();
    popup.remove();
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose();
  };
  let parentAction = null;
  const place = () => {
    const bounds = menuBounds(popup);
    const yPreferred = point.y + 4;
    const y = yPreferred + bounds.height <= bounds.bottom ? yPreferred : point.y - bounds.height - 4;
    bounds.place(point.x, y);
  };
  const render = (menu, items) => {
    menu.replaceChildren();
    const entries = [];
    for (const action of items) {
      if (action.separator) {
        const separator = node('div', 'vtn-context-separator');
        separator.setAttribute('role', 'separator');
        menu.appendChild(separator);
        continue;
      }
      const item = node('button', 'vtn-context-item');
      item.type = 'button';
      item.setAttribute('role', typeof action.checked === 'boolean' ? 'menuitemcheckbox' : 'menuitem');
      if (typeof action.checked === 'boolean') item.setAttribute('aria-checked', String(action.checked));
      if (action.disabled) { item.disabled = true; item.setAttribute('aria-disabled', 'true'); }
      if (action.icon) {
        const glyph = node('span', 'vtn-context-icon');
        setIcon(glyph, action.icon);
        glyph.setAttribute('aria-hidden', 'true');
        item.appendChild(glyph);
      }
      item.appendChild(node('span', 'vtn-context-label', action.title));
      if (action.submenu) {
        item.setAttribute('aria-haspopup', 'menu');
        item.setAttribute('aria-expanded', 'false');
        const arrow = node('span', 'vtn-context-icon');
        arrow.setAttribute('aria-hidden', 'true');
        setIcon(arrow, 'chevron-right');
        item.append(arrow);
      }
      if (action.checked) {
        const check = node('span', 'vtn-context-icon');
        check.setAttribute('aria-hidden', 'true');
        setIcon(check, 'check');
        item.append(check);
      }
      if (!mobile && menu === popup) item.addEventListener('pointerenter', event => {
        if (event.pointerType !== 'mouse') return;
        if (action.submenu && !action.disabled) openFlyout(item, action);
        else closeFlyout(flyout?.element.contains(doc.activeElement));
      });
      item.addEventListener('click', (event) => {
        event.preventDefault(); event.stopPropagation();
        if (action.disabled) return;
        if (action.submenu) {
          if (!mobile) {
            openFlyout(item, action, true);
            return;
          }
          parentAction = action;
          popup.setAttribute('aria-label', action.title);
          renderMain([{title:uiText("calendar.back"), icon:'chevron-left', back:true}, ...action.submenu]);
        } else if (action.back) back();
        else {
          dismiss(Boolean(parentAction || flyout));
          action.run();
        }
      });
      menu.appendChild(item);
      if (!action.disabled) entries.push({item, action});
    }
    return entries;
  };
  const renderMain = (items, focusAction) => {
    enabled = render(popup, items);
    place();
    (enabled.find(entry => entry.action === focusAction) || enabled[0])?.item.focus({preventScroll:true});
  };
  const openFlyout = (parent, action, focus = false) => {
    cancelFlyoutClose();
    if (flyout?.parent !== parent) {
      closeFlyout();
      const element = node('div', 'vtn-context-menu vtn-context-submenu');
      element.setAttribute('role', 'menu');
      element.setAttribute('aria-label', action.title);
      const entries = render(element, action.submenu);
      doc.body.appendChild(element);
      const bounds = menuBounds(element);
      const parentMenu = popup.getBoundingClientRect();
      const roomRight = bounds.right - parentMenu.right;
      const roomLeft = parentMenu.left - bounds.left;
      const placeRight = bounds.width <= roomRight || (bounds.width > roomLeft && roomRight >= roomLeft);
      bounds.place(placeRight ? parentMenu.right : parentMenu.left - bounds.width, parent.getBoundingClientRect().top);
      element.addEventListener('pointerenter', cancelFlyoutClose);
      element.addEventListener('pointerleave', scheduleFlyoutClose);
      parent.setAttribute('aria-expanded', 'true');
      flyout = {parent, element, entries};
    }
    if (focus) flyout.entries[0]?.item.focus({preventScroll:true});
  };
  const back = () => {
    const action = parentAction;
    parentAction = null;
    popup.removeAttribute('aria-label');
    renderMain(actions, action);
  };
  const onResize = () => dismiss();
  const onOutside = (event) => {
    if (popup.contains(event.target) || flyout?.element.contains(event.target) || trigger.contains(event.target)) return;
    dismiss();
  };
  const onKeyDown = (event) => {
    const inFlyout = flyout?.element.contains(doc.activeElement);
    const entries = inFlyout ? flyout.entries : enabled;
    const index = entries.findIndex(entry => entry.item === doc.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (flyout) closeFlyout(true);
      else if (parentAction) back();
      else dismiss(true);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && entries.length) {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = index < 0 ? (direction > 0 ? 0 : entries.length - 1) : (index + direction + entries.length) % entries.length;
      if (!inFlyout) closeFlyout();
      entries[next].item.focus();
    } else if (event.key === 'ArrowRight' && entries[index]?.action.submenu) {
      event.preventDefault();
      entries[index].item.click();
    } else if (event.key === 'ArrowLeft' && (flyout || parentAction)) {
      event.preventDefault();
      if (flyout) closeFlyout(true);
      else back();
    } else if (event.key === 'Tab') dismiss();
  };
  if (!mobile) popup.addEventListener('pointerleave', scheduleFlyoutClose);
  doc.body.appendChild(popup);
  doc.addEventListener('pointerdown', onOutside, true);
  doc.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('resize', onResize);
  renderMain(actions);
  return { close: dismiss, setOnClose(fn) { onClose = fn; } };
}

function migrateExpandedPaths(paths, oldPath, newPath) {
  return paths.map((p) => {
    if (p === oldPath) return newPath;
    if (p.startsWith(oldPath + '/')) return newPath + p.slice(oldPath.length);
    return p;
  });
}

// Writes only through Obsidian's official Vault API; no direct adapter writes.
class VaultTreeNewFolderModal extends Modal {
  constructor(app, plugin, parentPath = '', sourceView = null) {
    super(app);
    this.plugin = plugin;
    this.parentPath = parentPath;
    this.sourceView = sourceView;
    this.working = false;
  }

  onOpen() {
    const parent = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(parent instanceof TFolder)) {
      new Notice(uiText("ui.the-destination-folder-is-no-longer-available"));
      this.close();
      return;
    }
    this.contentEl.replaceChildren();
    this.contentEl.appendChild(node('h3', 'vtn-new-folder-title', this.parentPath ? uiText("ui.new-subfolder") : uiText("ui.new-folder")));
    this.contentEl.appendChild(node('p', 'vtn-new-folder-location', uiText("ui.location", {0: (this.parentPath || uiText("ui.root-vault-location"))})));
    const form = node('form', 'vtn-new-folder-form');
    const label = node('label', 'vtn-new-folder-label', uiText("ui.folder-name"));
    this.nameInput = node('input', 'vtn-new-folder-input');
    this.nameInput.id = `vtn-new-folder-${++accessibleId}`;
    label.htmlFor = this.nameInput.id;
    this.nameInput.type = 'text';
    this.nameInput.autocomplete = 'off';
    this.nameInput.spellcheck = false;
    this.nameInput.placeholder = uiText("ui.name-of-the-new-folder");
    form.append(label, this.nameInput);
    this.errorEl = node('p', 'vtn-new-folder-error');
    this.errorEl.hidden = true;
    this.errorEl.setAttribute('role', 'alert');
    form.appendChild(this.errorEl);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    this.createButton = node('button', 'mod-cta vtn-new-folder-submit', uiText("ui.create-folders"));
    this.createButton.type = 'submit';
    actions.append(cancel, this.createButton);
    form.appendChild(actions);
    form.addEventListener('submit', (evt) => { evt.preventDefault(); void this.createFolder(); });
    this.nameInput.addEventListener('input', () => { this.errorEl.hidden = true; });
    this.contentEl.appendChild(form);
    this.nameInput.focus();
  }

  showError(message) {
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
    this.nameInput.focus();
  }

  async createFolder() {
    if (this.working) return;
    const name = this.nameInput.value.trim();
    const problem = validateFolderName(name);
    if (problem) { this.showError(problem); return; }
    const parent = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(parent instanceof TFolder)) { this.showError(uiText("ui.the-destination-folder-is-no-longer-available")); return; }
    const path = this.parentPath ? `${this.parentPath}/${name}` : name;
    if (this.app.vault.getAbstractFileByPath(path)) {
      this.showError(uiText("ui.under-this-name-a-file-or-folder"));
      return;
    }
    this.working = true;
    this.createButton.disabled = true;
    try {
      await this.app.vault.createFolder(path);
      this.plugin.revealCreatedFolder(path, this.sourceView);
      this.close();
      new Notice(uiText("ui.folder-created", {0: (name)}));
    } catch (error) {
      console.error('[Vault Tree Navigator] Ordner konnte nicht erstellt werden:', error);
      this.showError(uiText("ui.could-not-create-folder", {0: (error.message || String(error))}));
    } finally {
      this.working = false;
      this.createButton.disabled = false;
    }
  }
}

// VTN stores only the vault-relative Markdown path, like VN. The two plugins
// remain independent: either may use the same template without requiring the
// other plugin at runtime. Invalid/vanished templates fail closed.
function vtnNormalizeNewNoteTemplatePath(path) {
  if (typeof path !== 'string' || !path.toLowerCase().endsWith('.md') ||
      path.startsWith('/') || path.includes('\\') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return path;
}

async function vtnReadNewNoteTemplate(vault, configuredPath) {
  if (configuredPath === null || configuredPath === undefined) return '';
  const path = vtnNormalizeNewNoteTemplatePath(configuredPath);
  if (!path) throw new Error(uiText("ui.the-saved-template-path-is-invalid-please-select-a"));
  const file = vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md')
    throw new Error(uiText("ui.the-default-template-was-not-found-please-select-a", [path]));
  try { return await readNoteTemplate(vault,file); }
  catch (_) { throw new Error(uiText("ui.the-standard-template-could-not-be-read-no-note", [path])); }
}

// Create one real Markdown note in the explicitly selected folder. Use Vault.create
// so Obsidian and installed default-template plugins receive their normal create
// event. When explicitly configured, VTN copies Markdown from the selected
// vault template (frontmatter included); no additional asset processing occurs.
class VaultTreeNewNoteModal extends Modal {
  constructor(app, plugin, parentPath = null, sourceView = null) {
    super(app);
    this.plugin = plugin;
    const configuredDefault = plugin.settings.newNoteDefaultFolder;
    this.defaultFolder = configuredDefault === null || typeof configuredDefault === 'string'
      ? configuredDefault : null;
    this.parentPath = parentPath === null
      ? (this.defaultFolder === null ? '' : this.defaultFolder) : parentPath;
    this.unresolvedDefault = parentPath === null && typeof this.defaultFolder === 'string' &&
      this.defaultFolder !== '' && !(app.vault.getAbstractFileByPath(this.defaultFolder) instanceof TFolder);
    if (this.unresolvedDefault) this.parentPath = '';
    this.sourceView = sourceView;
    this.working = false;
    this.expandedFolders = new Set(['']);
    for (const ancestor of ancestorFolders(this.parentPath, true)) this.expandedFolders.add(ancestor);
    this.searchCollapsedFolders = new Set();
  }

  onOpen() {
    const parent = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(parent instanceof TFolder)) {
      new Notice(uiText("ui.the-destination-folder-is-no-longer-available"));
      this.close();
      return;
    }
    this.contentEl.replaceChildren();
    // Reuse the hierarchical folder-picker appearance from the existing move
    // dialog. This only chooses the creation location; it moves no files.
    this.contentEl.classList.add('vtn-move-dialog', 'vtn-create-note-dialog', 'vnt-note-content');
    this.modalEl.classList.add('vtn-create-note-modal', 'vnt-note-modal');
    this.contentEl.appendChild(node('h3', 'vtn-new-folder-title', uiText("ui.create-note")));
    // The note title is the first field; keep it associated with the submit
    // form below the folder picker so Enter still creates the note.
    const form = node('form', 'vtn-new-folder-form');
    form.id = `vtn-new-note-form-${++accessibleId}`;
    const nameField = node('div', 'vtn-new-note-name-field vnt-note-name-field');
    const label = node('label', 'vtn-new-folder-label vnt-note-label', uiText("ui.notename"));
    this.nameInput = node('input', 'vtn-new-folder-input vnt-note-title-input');
    this.nameInput.id = `vtn-new-note-${++accessibleId}`;
    this.nameInput.setAttribute('form', form.id);
    label.htmlFor = this.nameInput.id;
    this.nameInput.type = 'text';
    this.nameInput.autocomplete = 'off';
    this.nameInput.spellcheck = false;
    this.nameInput.placeholder = uiText("ui.name-of-the-new-note");
    nameField.append(label, this.nameInput);
    this.contentEl.appendChild(nameField);
    const folderLabel = node('label', 'vtn-new-folder-label vnt-note-label vnt-note-folder-label', uiText("ui.physical-location-in-the-vault"));
    this.searchInput = node('input', 'vtn-new-folder-input vtn-move-search');
    this.searchInput.type = 'search';
    this.searchInput.placeholder = uiText("ui.search-folder-names-or-paths");
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    this.searchInput.id = `vtn-new-note-search-${++accessibleId}`;
    folderLabel.htmlFor = this.searchInput.id;
    this.contentEl.append(folderLabel, this.searchInput);
    this.targetList = node('div', 'vtn-move-target-list vnt-note-tree');
    this.targetList.setAttribute('role', 'tree');
    this.targetList.setAttribute('aria-label', uiText("ui.location-for-the-new-note"));
    this.contentEl.appendChild(this.targetList);
    const summary = node('div', 'vnt-note-summary');
    this.selectedLabel = node('div', 'vtn-move-selected vnt-note-selected',
      uiText("ui.selected-3", {0: (this.parentPath || uiText("ui.root-vault-label"))}));
    this.selectedLabel.setAttribute('role', 'status');
    summary.appendChild(this.selectedLabel);
    const defaultRow = node('div', 'vnt-note-default-row');
    this.defaultInfo = node('span', 'vnt-note-default-info');
    this.saveDefaultButton = node('button', 'vnt-note-set-default', uiText("ui.set-as-a-standard-folder"));
    this.saveDefaultButton.type = 'button';
    this.saveDefaultButton.addEventListener('click', () => { void this.saveDefaultFolder(); });
    defaultRow.append(this.defaultInfo, this.saveDefaultButton);
    summary.appendChild(defaultRow);
    const templatePath = suiteDefault(this.plugin,'template');
    summary.appendChild(node('div', 'vtn-new-note-template-status vnt-note-template-status', templatePath === null
      ? uiText("ui.standard-template-none-empty-note") : uiText("ui.standard-template", {0: (templatePath || uiText("ui.invalid-path-label"))})));
    this.contentEl.appendChild(summary);
    this.searchInput.addEventListener('input', () => {
      this.searchCollapsedFolders.clear();
      this.renderFolders();
    });
    this.errorEl = node('p', 'vtn-new-folder-error');
    this.errorEl.hidden = true;
    this.errorEl.setAttribute('role', 'alert');
    form.appendChild(this.errorEl);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    this.createButton = node('button', 'mod-cta vtn-new-folder-submit', uiText("ui.creating-a-note"));
    this.createButton.type = 'submit';
    actions.append(cancel, this.createButton);
    form.appendChild(actions);
    form.addEventListener('submit', (evt) => { evt.preventDefault(); void this.createNote(); });
    this.nameInput.addEventListener('input', () => { this.errorEl.hidden = true; });
    this.contentEl.appendChild(form);
    this.renderFolders();
    if (this.unresolvedDefault) {
      this.errorEl.textContent = uiText("ui.the-previous-default-folder-no-longer-exists");
      this.errorEl.hidden = false;
      this.createButton.disabled = true;
    }
    this.mobileForm=mobileNoteForm(this,{locale:getLanguage?.(),heading:this.contentEl.querySelector('h3'),footerContent:form,error:this.errorEl,onBack:()=>cancel.click()});
    if(!this.mobileForm)this.nameInput.focus();
  }

  onClose(){this.mobileForm?.dispose();this.mobileForm=null;}

  renderDefaultFolderStatus() {
    this.defaultInfo.textContent = this.defaultFolder === null
      ? uiText("ui.no-standard-folder-specified")
      : uiText("ui.standard-folder", {0: (this.defaultFolder || uiText("ui.root-vault-label"))});
    this.saveDefaultButton.disabled = this.working || this.unresolvedDefault || this.parentPath === this.defaultFolder;
    this.saveDefaultButton.textContent = this.parentPath === this.defaultFolder
      ? uiText("ui.is-the-standard-folder") : uiText("ui.set-as-a-standard-folder");
  }

  async saveDefaultFolder() {
    if (this.working || this.parentPath === this.defaultFolder) return;
    const target = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(target instanceof TFolder)) {
      this.showError(uiText("ui.the-selected-folder-no-longer-exists"));
      return;
    }
    this.working = true;
    const old = this.defaultFolder;
    this.plugin.settings.newNoteDefaultFolder = this.parentPath;
    try {
      await this.plugin.saveSettings();
      this.defaultFolder = this.parentPath;
      this.errorEl.hidden = true;
    } catch (error) {
      this.plugin.settings.newNoteDefaultFolder = old;
      this.showError(uiText("ui.could-not-save-the-default-folder"));
    } finally {
      this.working = false;
      this.renderDefaultFolderStatus();
    }
  }

  renderFolders() {
    // Same click-to-select / click-to-expand interaction as the VTN move picker.
    // Searching reveals matching paths and their ancestors without changing
    // the selected destination until the user explicitly chooses a row.
    const query = normalizeSearch(this.searchInput.value);
    const root = this.app.vault.getRoot();
    const folders = [root, ...this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f !== root && f.parent)];
    const byPath = new Map(folders.map(folder => [vtnFolderPath(folder), folder]));
    const visible = new Set();
    const searchParents = new Set();
    let matches = 0;
    if (query) {
      for (const folder of folders) {
        const path = vtnFolderPath(folder);
        if (!normalizeSearch(path || uiText("ui.root-vault-location")).includes(query)) continue;
        matches++;
        let current = folder;
        while (current instanceof TFolder) {
          const key = vtnFolderPath(current);
          visible.add(key);
          if (current !== folder) searchParents.add(key);
          current = current.parent;
        }
        visible.add('');
      }
    }
    this.targetList.replaceChildren();
    if (query) this.targetList.appendChild(node('p', 'vtn-move-result-count', uiText("ui.suitable-folders", {0: (matches)})));
    if (query && !matches) {
      this.targetList.appendChild(node('p', 'vtn-move-empty', uiText("ui.no-suitable-folders")));
      return;
    }
    let created = 0;
    const maxRows = 300;
    const walk = (folder, depth) => {
      if (created >= maxRows) return;
      const path = vtnFolderPath(folder);
      if (query && !visible.has(path)) return;
      const children = (folder.children || []).filter(child => child instanceof TFolder &&
        byPath.get(vtnFolderPath(child)) === child).sort((a, b) => collator.compare(a.name, b.name));
      const open = !this.searchCollapsedFolders.has(path) &&
        (this.expandedFolders.has(path) || Boolean(query && searchParents.has(path)));
      const row = node('button', 'vtn-move-target');
      row.type = 'button';
      row.style.setProperty('--vtn-folder-depth', String(depth));
      row.style.setProperty('--vnt-note-depth', String(depth));
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-selected', String(this.parentPath === path));
      row.setAttribute('aria-label', path || uiText("defaults.root"));
      if (children.length) row.setAttribute('aria-expanded', String(open));
      if (this.parentPath === path) row.classList.add('is-selected');
      const glyph = node('span', 'vtn-move-target-icon');
      setIcon(glyph, path ? (open ? 'folder-open' : 'folder') : 'hard-drive');
      glyph.setAttribute('aria-hidden', 'true');
      const name = node('span', 'vtn-move-target-name', path ? folder.name : uiText("ui.vault-origin-folder"));
      row.append(glyph, name);
      created++;
      row.addEventListener('click', () => {
        if (this.working) return;
        const scrollTop = this.targetList.scrollTop;
        this.parentPath = path;
        this.unresolvedDefault = false;
        this.selectedLabel.textContent = uiText("ui.selected-3", {0: (path || uiText("ui.root-vault-label"))});
        this.errorEl.hidden = true;
        if (children.length) {
          if (query) {
            if (open) this.searchCollapsedFolders.add(path);
            else this.searchCollapsedFolders.delete(path);
          } else if (this.expandedFolders.has(path)) this.expandedFolders.delete(path);
          else this.expandedFolders.add(path);
        }
        this.renderFolders();
        this.targetList.scrollTop = scrollTop;
      });
      this.targetList.appendChild(row);
      if (open) for (const child of children) walk(child, depth + 1);
    };
    walk(root, 0);
    if (created >= maxRows) this.targetList.appendChild(node('p', 'vtn-move-result-count',
      uiText("ui.very-many-folders-please-use-the-search")));
    this.createButton.disabled = this.working || this.unresolvedDefault;
    this.renderDefaultFolderStatus();
  }

  showError(message) {
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
    this.nameInput.focus();
  }

  async createNote() {
    if (this.working) return;
    if (this.unresolvedDefault) {
      this.showError(uiText("ui.please-select-a-valid-location-first"));
      return;
    }
    const inputName = this.nameInput.value.trim();
    // Accept either 'Titel' or 'Titel.md', but never create a double extension.
    const name = inputName.replace(/\.md$/i, '').trim();
    const problem = validateFolderName(name);
    if (problem) { this.showError(problem.replace(uiText("ui.folder-name"), uiText("ui.notename"))); return; }
    const parent = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(parent instanceof TFolder)) { this.showError(uiText("ui.the-destination-folder-is-no-longer-available")); return; }
    // Reconfirm the selected folder immediately before creating the file.
    // A renamed/deleted folder cannot silently redirect creation elsewhere.
    if (vtnFolderPath(parent) !== this.parentPath) {
      this.showError(uiText("ui.the-selected-folder-has-changed-please-select")); return;
    }
    const path = `${this.parentPath ? this.parentPath + '/' : ''}${name}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) {
      this.showError(uiText("ui.under-this-name-a-note-already-exists"));
      return;
    }
    this.working = true;
    this.createButton.disabled = true;
    let file;
    try {
      // Resolve the template immediately before creation, never after. A missing
      // template must not silently create a blank note. No cache or polling.
      const content = await vtnReadNewNoteTemplate(this.app.vault, suiteDefault(this.plugin,'template'));
      // The folder may have been renamed while the template was being read.
      if ((this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot()) !== parent ||
          this.app.vault.getAbstractFileByPath(path)) {
        throw new Error(uiText("ui.the-destination-folder-or-filename-has-changed-please-check"));
      }
      assertOrdinaryFileTarget(this.app,path);
      file = await this.app.vault.create(path, content);
    } catch (error) {
      console.error('[Vault Tree Navigator] Notiz konnte nicht erstellt werden:', error);
      this.showError(uiText("ui.note-could-not-be-created", {0: (error.message || String(error))}));
    }
    if (file) {
      // Creation succeeded. Opening is a separate, non-destructive step.
      this.plugin.revealMovedEntry(path, false, this.sourceView);
      this.close();
      try {
        if (await vtnTryOpenInVnModal(this.app,this.plugin,file,{newNote:true})) {
          this.working=false;
          this.createButton.disabled=false;
          return;
        }
        const workspace = this.app.workspace;
        const leaf = vnVtnResolveEditorLeaf(workspace, null, true) || workspace.getLeaf(false);
        if (!leaf) throw new Error(uiText("ui.no-editor-window-is-available"));
        const doc=workspace.rootSplit?.containerEl?.ownerDocument || (typeof document!=='undefined'?document:null),mobile=doc?.body?.classList.contains('is-mobile');
        if(mobile)leaf[Symbol.for('vn-vtn-mobile-edit-intent-v1')]=file;
        await leaf.openFile(file, mobile?{active:true,state:{mode:'source',source:false}}:{active:true});
        if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(leaf);
        if (typeof workspace.setActiveLeaf === 'function') workspace.setActiveLeaf(leaf, { focus: true });
      } catch (error) {
        console.error('[Vault Tree Navigator] Neue Notiz konnte nicht geöffnet werden:', error);
        new Notice(uiText("ui.note-was-created-but-could-not-be", {0: (name)}));
      }
    }
    this.working = false;
    this.createButton.disabled = false;
  }
}

// A managed Weblink is a real Markdown file, with an explicit callout or legacy
// marker and URL. Properties and other Markdown content are allowed, but plain
// links and examples inside fenced code blocks are never treated as Weblinks.
function vtnParseWeblink(markdown, diagnostics = false) {
  if (typeof markdown !== 'string') return null;
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start++;
  // Obsidian frontmatter is allowed, but only in its actual document-header position.
  if (lines[start]?.trim() === '---') {
    let closing = start + 1;
    while (closing < lines.length && !['---', '...'].includes(lines[closing].trim())) closing++;
    if (closing === lines.length) return null; // Incomplete frontmatter.
    start = closing + 1;
  }
  let fence = null;
  let result = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].trim();
    // A pasted Markdown example must never turn an ordinary note into a Weblink.
    const delim = /^(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (delim && delim[0] === fence[0] && delim.length >= fence.length) fence = null;
      continue;
    }
    if (delim) { fence = delim; continue; }
    const legacy = line === '<!-- VN-WEBLINK -->';
    const nativeCallout = line === '> [!info] Weblink';
    if (!legacy && !nativeCallout) continue;
    // A file with competing Weblink definitions is ambiguous; don't guess.
    if (result) return diagnostics ? {invalid: true} : null;
    let next = i + 1;
    while (next < lines.length && (!lines[next].trim() ||
        (nativeCallout && lines[next].trim() === '>'))) next++;
    const linkLine = (lines[next] || '').trim();
    const match = legacy
      ? /^\[Webseite öffnen\]\(<?([^\s<>]+)>?\)$/u.exec(linkLine)
      : /^> \[Webseite öffnen\]\(<?([^\s<>]+)>?\)$/u.exec(linkLine);
    if (!match) return diagnostics ? {invalid: true} : null;
    try {
      const url = new URL(match[1]);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
          url.username || url.password) return diagnostics ? {invalid: true} : null;
      result = { url: url.href };
    } catch (_) { return diagnostics ? {invalid: true} : null; }
    i = next;
  }
  return result;
}

// A VTN-opened note belongs to its own immediate folder, rather than to a
// VN collection. Reuse VTN's existing alphabetical file order as a snapshot
// for VN's native modal pager. Do not cross into subfolders or enumerate the
// vault. VN already skips managed Weblinks lazily as it changes notes.
function vtnModalSiblingNotePaths(file) {
  if (!isMarkdownFile(file) || !(file.parent instanceof TFolder)) return [];
  const paths = orderedChildren(file.parent)
    .filter(isMarkdownFile)
    .map(entry => entry.path);
  return paths.includes(file.path) ? paths : [];
}

// Optional feature bridge: never import VN, install/activate it, or declare a
// dependency. Markdown Weblink files use the same note modal; malformed
// definitions retain native repair routing. Explicit modifier-key actions
// remain native.
async function vtnTryOpenInVnModal(app, plugin, file, options) {
  if (plugin.settings.openWithVnModal !== true || !file?.extension) return false;
  const extension=file.extension.toLowerCase();
  const isMarkdown=extension==='md';
  const isAttachment=['png','jpg','jpeg','gif','webp','svg','bmp','avif','tif','tiff','heic','pdf'].includes(extension);
  if (!isMarkdown && !isAttachment) return false;
  const vn=app?.plugins?.plugins?.['visual-navigator'];
  if (!vn || (!plugin.suiteIndependentOpenModes && vn.store?.data?.noteCardOpenMode !== 'modal')) return false;
  const confirmedMedia = !isMarkdown && typeof vn.openAttachmentInModalConfirmed === 'function';
  const openMethod = isMarkdown ? vn.openNoteInModal :
    (confirmedMedia ? vn.openAttachmentInModalConfirmed : vn.openAttachmentInModal);
  if (typeof openMethod !== 'function') return false;
  if (!plugin.suiteIndependentOpenModes && !app.workspace?.getLeavesOfType?.('visual-navigator-view')?.length) return false;
  if (app.vault.getAbstractFileByPath(file.path) !== file) return false;
  if (isMarkdown) {
    try {
      const text=await app.vault.cachedRead(file);
      const diagnosis=vtnParseWeblink(text,true);
      if (diagnosis?.invalid) return false;
    } catch (_) { return false; } // classification unavailable: native fallback
  }
  try {
    const opened = isMarkdown
      ? await openMethod.call(vn, file, vtnModalSiblingNotePaths(file), null, options)
      : await openMethod.call(vn, file, plugin.suiteIndependentOpenModes === true, {
          navigationFiles: file.parent instanceof TFolder ? orderedChildren(file.parent) : []
        });
    if (confirmedMedia && opened !== true) {
      new Notice(uiText("ui.pkm-suite-could-not-load-the-preview"), 6000);
    }
    return opened === true;
  } catch (error) {
    console.warn('[Vault Tree Navigator] Optionale VN-Modal-Öffnung fehlgeschlagen:', error);
    if (confirmedMedia) new Notice(uiText("ui.pkm-suite-the-preview-dialog-failed-opening"), 6000);
    return false;
  }
}

async function vtnOpenFileWithWeblinkReading(app, leaf, file, active = true) {
  // Desktop notes retain the native preference; mobile notes start in Reading.
  // For managed Weblink notes,
  // Reading View deliberately has no CodeMirror cursor or revealed Markdown.
  let managedWeblink = false;
  if (file?.extension?.toLowerCase() === 'md') {
    try {
      const text = await app.vault.cachedRead(file);
      const diagnosis = vtnParseWeblink(text, true);
      managedWeblink = Boolean(diagnosis?.url);
      if (diagnosis?.invalid)
        new Notice(uiText("ui.invalid-web-link-definition-check-the-callout"), 8000);
    } catch (error) {
      // A failed optional classification must not block normal file opening.
      console.warn('[Vault Tree Navigator] Weblink-Typprüfung fehlgeschlagen:', error);
    }
  }
  const previousMode = leaf[VN_VTN_WEBLINK_READING_MODE];
  const doc=app.workspace?.rootSplit?.containerEl?.ownerDocument || (typeof document!=='undefined'?document:null);
  const mobileNote=doc?.body?.classList.contains('is-mobile') && file?.extension?.toLowerCase()==='md';
  if (managedWeblink) {
    if (!previousMode) leaf[VN_VTN_WEBLINK_READING_MODE] = vnVtnCaptureMarkdownMode(app, leaf);
    await leaf.openFile(file, { active:mobileNote?false:active, state: { mode: 'preview' } });
    // Some Obsidian versions preserve a per-file mode despite openState.
    // Ensure a cursor-free Reading View before displaying this Weblink.
    if (leaf.view?.getViewType?.() === 'markdown' &&
        leaf.view?.file?.path === file.path &&
        leaf.view?.getMode?.() !== 'preview' &&
        typeof leaf.view.setMode === 'function') await leaf.view.setMode('preview');
    try {
      expandWeblinkProperties(leaf.view, file);
    } catch (error) { console.warn('[VTN] Eigenschaften konnten nicht aufgeklappt werden:', error); }
    return true;
  }
  const options = { active:mobileNote?false:active };
  if(mobileNote)options.state={mode:'preview'};
  else if (previousMode && file?.extension?.toLowerCase() === 'md')
    options.state = { mode: previousMode.mode, source: previousMode.source };
  await leaf.openFile(file, options);
  const desiredMode=mobileNote?'preview':previousMode?.mode;
  if (desiredMode && file?.extension?.toLowerCase() === 'md' && leaf.view?.getViewType?.() === 'markdown' && leaf.view?.getMode?.() !== desiredMode && typeof leaf.view.setMode === 'function')
    await leaf.view.setMode(desiredMode);
  if (previousMode) delete leaf[VN_VTN_WEBLINK_READING_MODE];
}

function vtnWeblinkUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s<>\u0000-\u001f]/.test(raw)) return null;
  // Scheme-less domains are accepted; explicit non-HTTP(S) schemes are rejected.
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (!['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname ||
        parsed.username || parsed.password) return null;
    return parsed.href;
  } catch (_) { return null; }
}
// Validate the stored preference without resolving it against the vault. On
// plugin load the vault's folder index may not be ready yet: treating a
// temporarily unresolved folder as invalid loses the user's default on reload.
function vtnWeblinkFolderPathValid(path) {
  return typeof path === 'string' && (path === '' ||
    (!path.startsWith('/') && !path.endsWith('/') && !path.includes('\\') &&
     !/[\x00-\x1f]/.test(path) && path.split('/').every(v => !!v && v !== '.' && v !== '..')));
}
function vtnWeblinkFolder(app, path) {
  if (!vtnWeblinkFolderPathValid(path)) return null;
  const folder = path ? app.vault.getAbstractFileByPath(path) : app.vault.getRoot();
  return folder instanceof TFolder ? folder : null;
}
function vtnWeblinkFolders(app) {
  const root = app.vault.getRoot();
  return [root, ...app.vault.getAllLoadedFiles().filter(file => file instanceof TFolder && file !== root && file.path)]
    .sort((a,b) => vtnFolderPath(a).localeCompare(vtnFolderPath(b),'de',{numeric:true,sensitivity:'base'}));
}

class VaultTreeNewWeblinkModal extends Modal {
  constructor(app, plugin, parentPath = null, sourceView = null) {
    super(app);
    this.plugin = plugin;
    this.parentPath = parentPath === null ? suiteDefault(plugin,'weblinkFolder') : parentPath;
    this.sourceView = sourceView;
    this.working = false;
  }
  onOpen() {
    const folder = this.parentPath ? this.app.vault.getAbstractFileByPath(this.parentPath) : this.app.vault.getRoot();
    if (!(folder instanceof TFolder)) {
      new Notice(uiText("ui.the-destination-folder-is-no-longer-available")); this.close(); return;
    }
    this.contentEl.replaceChildren();
    this.modalEl?.classList?.add('vtn-weblink-modal');
    this.contentEl.classList.add('vtn-weblink-dialog');
    this.contentEl.appendChild(node('h3', 'vtn-weblink-heading', uiText("ui.create-web-link")));
    const form = node('form', 'vtn-new-folder-form vtn-weblink-form');
    const locationLabel = node('label', 'vtn-new-folder-label', uiText("ui.location-in-the-vault"));
    const destination = node('select', 'vtn-new-folder-input vtn-weblink-folder-select');
    for (const candidate of vtnWeblinkFolders(this.app)) {
      const folderPath = vtnFolderPath(candidate);
      const option = node('option', '', folderPath || uiText("defaults.root"));
      option.value = folderPath;
      destination.appendChild(option);
    }
    destination.value = this.parentPath;
    const destinationHint = node('small', 'vtn-weblink-hint', uiText("ui.a-real-folder-structure-existing-files-are"));
    locationLabel.append(destination, destinationHint);
    const defaultRow = node('div', 'vtn-weblink-default-row');
    const defaultLabel = node('small', 'vtn-weblink-hint', uiText("ui.standard-folder-2") + (suiteDefault(this.plugin,'weblinkFolder') || uiText("defaults.root")));
    const defaultButton = node('button', '', uiText("ui.set-as-a-standard-folder"));
    defaultButton.type = 'button';
    defaultButton.addEventListener('click', async () => {
      const selected = destination.value;
      if (!vtnWeblinkFolder(this.app, selected)) return;
      defaultButton.disabled = true;
      try {
        await saveSuiteDefault(this.plugin,'weblinkFolder',selected);
        defaultLabel.textContent = uiText("ui.standard-folder-2") + (selected || uiText("defaults.root"));
        new Notice(uiText("ui.default-web-link-folder-saved"));
      } catch (error) {
        console.error('[Vault Tree Navigator] Weblink-Standardordner konnte nicht gespeichert werden:', error);
        new Notice(uiText("ui.could-not-save-the-default-folder"));
      } finally {
        defaultButton.disabled = false;
      }
    });
    defaultRow.append(defaultLabel, defaultButton);
    const titleLabel = node('label', 'vtn-new-folder-label', uiText("calendar.eventTitle"));
    const title = node('input', 'vtn-new-folder-input');
    title.type = 'text';
    title.id = `vtn-web-title-${++accessibleId}`;
    titleLabel.htmlFor = title.id;
    title.autocomplete = 'off';
    title.placeholder = uiText("ui.web-link-title");
    titleLabel.appendChild(title);
    const urlLabel = node('label', 'vtn-new-folder-label', uiText("ui.web-address-2"));
    const url = node('input', 'vtn-new-folder-input');
    url.id = `vtn-web-url-${++accessibleId}`;
    urlLabel.htmlFor = url.id;
    // Native type=url would reject scheme-less domains before submit.
    url.type = 'text';
    url.inputMode = 'url';
    url.autocomplete = 'url';
    url.spellcheck = false;
    url.placeholder = 'https://example.com/';
    urlLabel.appendChild(url);
    urlLabel.appendChild(node('small', 'vtn-weblink-hint', uiText("ui.without-protocol-https-is-automatically-added")));
    const descriptionLabel = node('label', 'vtn-new-folder-label', uiText('weblink.description'));
    const description = node('textarea', 'vtn-new-folder-input');
    description.rows = 3;
    descriptionLabel.append(description);
    const error = node('p', 'vtn-new-folder-error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    const create = node('button', 'mod-cta vtn-new-folder-submit', uiText("ui.create-web-link"));
    create.type = 'submit';
    actions.append(cancel, create);
    form.append(titleLabel, urlLabel, descriptionLabel, locationLabel, defaultRow, error, actions);
    this.contentEl.append(form);
    const showError = message => { error.textContent = message; error.hidden = false; };
    for (const field of [title, url]) field.addEventListener('input', () => { error.hidden = true; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (this.working) return;
      const name = title.value.trim().replace(/\.md$/i, '').trim();
      const problem = validateFolderName(name);
      if (problem) { showError(problem.replace(uiText("ui.folder-name"), uiText("ui.file-name"))); return; }
      const address = vtnWeblinkUrl(url.value);
      if (!address) { showError(uiText("ui.enter-a-valid-web-address")); return; }
      const selectedPath = destination.value;
      const current = vtnWeblinkFolder(this.app, selectedPath);
      if (!(current instanceof TFolder) || current !== (selectedPath ? this.app.vault.getAbstractFileByPath(selectedPath) : this.app.vault.getRoot())) {
        showError(uiText("ui.the-destination-folder-no-longer-exists-please")); return;
      }
      const filename = `${name}.md`;
      if ((current.children || []).some(child => child.name.toLocaleLowerCase() === filename.toLocaleLowerCase())) {
        showError(uiText("ui.a-file-with-this-name-already-exists")); return;
      }
      const path = `${selectedPath ? selectedPath + '/' : ''}${filename}`;
      if (this.app.vault.getAbstractFileByPath(path)) { showError(uiText("ui.the-file-already-exists")); return; }
      this.working = true;
      create.disabled = true;
      try {
        assertOrdinaryFileTarget(this.app,path);
        await this.app.vault.create(path, weblinkNoteMarkdown(address, description.value));
        this.plugin.revealMovedEntry(path, false, this.sourceView);
        this.close();
        new Notice(uiText("ui.web-link-created", {0: (filename)}));
      } catch (failure) {
        console.error('[Vault Tree Navigator] Weblink konnte nicht erstellt werden:', failure);
        showError(uiText("ui.weblink-could-not-be-created", {0: (failure?.message || String(failure))}));
      } finally {
        this.working = false;
        create.disabled = false;
      }
    });
    title.focus();
  }
}

// Rename real vault paths through Obsidian's FileManager so configured
// internal-link maintenance (including links inside other notes) can run.
// File extensions are preserved; only the basename is editable.

// Browser bookmark import, policy 1: local read-only analysis, then explicit
// approval and create-only writes. Source HTML is never inserted as DOM/HTML.
// No URL fetch, no mutation of existing vault files, no automatic relocation.
const VTN_BOOKMARK_MAX_BYTES = 20 * 1024 * 1024;
const VTN_BOOKMARK_MAX_LINKS = 25000;
const VTN_BOOKMARK_MAX_FOLDERS = 4000;
const VTN_BOOKMARK_MAX_PREVIEW = 160;
const VTN_BOOKMARK_WRAPPER = /^(bookmarks bar|bookmarks toolbar|other bookmarks|mobile bookmarks|lesezeichenleiste|weitere lesezeichen|mobile lesezeichen|lesezeichen-symbolleiste)$/i;
function vtnBookmarkDecode(s) {
  const textarea = document.createElement('textarea');
  textarea.innerHTML = String(s || '').replace(/<[^>]*>/g, ' ');
  return textarea.value.replace(/\s+/g, ' ').trim();
}
function vtnBookmarkAttribute(s, name) {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(s);
  return match ? vtnBookmarkDecode(match[1] ?? match[2] ?? match[3]) : '';
}
function vtnBookmarkPathPart(raw) {
  let name = String(raw || '').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/\s+/g,' ').trim();
  name = name.replace(/\.+$/,'').slice(0,100).trim();
  if (!name || name === '.' || name === '..' || name.startsWith('.')) name = 'Ohne Namen';
  return name;
}
// Similar-name suggestions only; never merge folders automatically.
function vtnBookmarkFolderHints(folderModel) {
  const roots=[...folderModel.values()].filter(x=>x.source).map(x=>({source:x.source,
    basename:x.source.split('/').at(-1)}));
  const output=[];
  const groups=new Map();
  for (const item of roots) {
    const n=normalizeSearch(item.basename).replace(/[^a-z0-9]/g,'');
    if (!n) continue;
    if (!groups.has(n)) groups.set(n,[]);
    groups.get(n).push(item.source);
  }
  for (const [name,paths] of groups) {
    if (paths.length > 1 && output.length<25)
      output.push(`${name}: ${paths.slice(0,3).join(' · ')}${paths.length>3?' · …':''}`);
  }
  // Prefix similarities such as "Foto" and "Fotografie" are presented as
  // review candidates, never as instructions or automatic categorization.
  const names=[...groups.keys()].filter(x=>x.length>=4).slice(0,400);
  for(let i=0;i<names.length && output.length<25;i++) for(let j=i+1;j<names.length && output.length<25;j++) {
    const a=names[i],b=names[j];
    if ((a.startsWith(b)||b.startsWith(a)) && Math.min(a.length,b.length)>=4) output.push(`${a} / ${b}`);
  }
  return output;
}
function vtnBookmarkSubpath(path) {
  if (typeof path !== 'string') return null;
  const val = path.trim();
  if (!val) return '';
  if (val.length > 800 || val.startsWith('/') || val.endsWith('/') || val.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(val)) return null;
  const parts = val.split('/');
  if (parts.some(part => !part || part.trim() !== part || part === '.' || part === '..' ||
      part.startsWith('.') || validateFolderName(part))) return null;
  return val;
}
function vtnBookmarkParse(html) {
  const source = String(html || '');
  if (source.length > VTN_BOOKMARK_MAX_BYTES) throw new Error(uiText("ui.the-html-file-is-too-large-maximum-20-mb"));
  if (!/<a\s/i.test(source) || !/<dl[\s>]/i.test(source))
    throw new Error(uiText("ui.no-supported-browser-bookmark-export-html-with-dl-a"));
  const entries = [], folders = new Map(), warnings = [];
  let stack = [], pending = null, invalid = 0, ignored = 0, sawDl = false;
  const tag = /<(\/?)\s*(dl|h3|a)\b([^>]*)>/gi;
  let m;
  while ((m = tag.exec(source))) {
    const close = Boolean(m[1]);
    const type = m[2].toLowerCase();
    if (type === 'dl') {
      if (!close) {
        sawDl = true;
        stack.push(pending || null);
        pending = null;
      } else {
        if (stack.length) stack.pop();
        pending = null;
      }
      continue;
    }
    if (close) continue;
    if (type !== 'h3' && type !== 'a') continue;
    const end = new RegExp('<\\s*\\/\\s*' + type + '\\s*>', 'ig');
    end.lastIndex = tag.lastIndex;
    const stop = end.exec(source);
    if (!stop) { invalid++; continue; }
    const title = vtnBookmarkDecode(source.slice(tag.lastIndex, stop.index)).slice(0,300);
    tag.lastIndex = end.lastIndex;
    if (type === 'h3') {
      pending = vtnBookmarkPathPart(title || 'Ohne Namen');
      continue;
    }
    const href = vtnBookmarkAttribute(m[3], 'href');
    const url = vtnWeblinkUrl(href);
    if (!url) { ignored++; continue; }
    const pathParts = stack.filter(Boolean);
    const key = pathParts.join('\u001f');
    if (!folders.has(key)) folders.set(key, [...pathParts]);
    entries.push({url, title: title || new URL(url).hostname, key, source: pathParts.join('/'), index: entries.length});
    if (entries.length > VTN_BOOKMARK_MAX_LINKS || folders.size > VTN_BOOKMARK_MAX_FOLDERS)
      throw new Error(uiText("ui.the-export-exceeds-the-security-limit-25-000-links"));
  }
  if (!sawDl || !entries.length) throw new Error(uiText("ui.no-valid-http-s-bookmarks-were-found-in-the"));
  if (ignored) warnings.push(uiText("ui.omitted-invalid-or-unsupported-urls", [ignored]));
  if (invalid) warnings.push(uiText("ui.skipped-damaged-html-entries", [invalid]));
  return {entries, folders, warnings, ignored};
}
function vtnBookmarkFolderModel(parsed, stripWrappers = true) {
  return new Map([...parsed.folders].map(([key, path]) => {
    const segments = stripWrappers && path.length && VTN_BOOKMARK_WRAPPER.test(path[0]) ? path.slice(1) : path;
    return [key, {source:path.join('/'), target:segments.map(vtnBookmarkPathPart).join('/'), include:true}];
  }));
}
// Import-vs-existing checks are vault-wide: not just the selected destination.
// Only recognized managed Weblink note formats are read as URL identities.
async function vtnBookmarkExistingLinks(app) {
  const files = app.vault.getMarkdownFiles();
  const found = new Map();
  for (let offset = 0; offset < files.length; offset += 16) {
    await Promise.all(files.slice(offset, offset + 16).map(async file => {
      if (file.path.split('/').some(part => part === '.trash' || part === '.obsidian')) return;
      try {
        const text = await app.vault.cachedRead(file);
        const parsed = vtnParseWeblink(text);
        if (!parsed?.url) return;
        const url = vtnWeblinkUrl(parsed.url);
        if (!url) return;
        if (!found.has(url)) found.set(url, []);
        found.get(url).push(file.path);
      } catch (error) { throw new Error(uiText("ui.vault-web-links-could-not-be-fully-verified") + (error?.message || String(error))); }
    }));
  }
  return found;
}
function vtnBookmarkPlan(parsed, folderModel, overrides, root, existing, occupiedFiles, occupiedFolders) {
  const rows = [], seen = new Map(), proposed = new Set(), folders = new Set();
  const lowerFiles = new Set(occupiedFiles.map(path => path.toLocaleLowerCase()));
  const lowerFolders = new Set(occupiedFolders.map(path => path.toLocaleLowerCase()));
  const excludedSources = new Set([...folderModel.values()].filter(x=>!x.include).map(x=>x.source));
  const counts = {new:0, duplicate:0, vaultDuplicate:0, excluded:0, conflicts:0, renamed:0, invalid:0};
  for (const entry of parsed.entries) {
    const fm = folderModel.get(entry.key);
    const edit = overrides.get(entry.index) || {};
    let status = '', path = '', info = '';
    let rel = edit.folder !== undefined ? edit.folder : fm?.target;
    const sourcePath = fm?.source || '';
    const parentExcluded = excludedSources.has(sourcePath) || sourcePath.split('/').some((part,i,parts)=>
      excludedSources.has(parts.slice(0,i+1).join('/')));
    if (!fm?.include || parentExcluded || edit.exclude) status = 'excluded';
    if (!status && (rel === undefined || vtnBookmarkSubpath(rel) === null)) { status='conflict'; info=uiText("ui.invalid-target-subfolder"); }
    if (!status && existing.has(entry.url) && !edit.allowCopy) {
      status='vaultDuplicate'; info=existing.get(entry.url).join(' · ');
    }
    if (!status && seen.has(entry.url) && !edit.allowCopy) {
      status='duplicate'; info=uiText("ui.already-in-import", [seen.get(entry.url)]);
    }
    if (!status) {
      const folderPath = [root, rel].filter(Boolean).join('/');
      const pieces = folderPath.split('/').filter(Boolean);
      for (let i=1;i<=pieces.length;i++) {
        const folder = pieces.slice(0,i).join('/');
        if (lowerFiles.has(folder.toLocaleLowerCase())) { status='conflict'; info=uiText("ui.folder-path-is-a-file", [folder]); break; }
        folders.add(folder);
      }
      if (!status) {
        const title = vtnBookmarkPathPart(edit.title || entry.title).slice(0,115);
        let n=1;
        do {
          const name = n === 1 ? `${title}.md` : `${title} (${n}).md`;
          path = [folderPath, name].filter(Boolean).join('/');
          n++;
        } while ((lowerFiles.has(path.toLocaleLowerCase()) || proposed.has(path.toLocaleLowerCase()) || lowerFolders.has(path.toLocaleLowerCase())) && n <= 10000);
        if (n > 10000) { status='conflict'; info=uiText("ui.no-free-filename"); }
        else {
          status='new';
          if (n > 2) { counts.renamed++; info=uiText("ui.filename-adapted-due-to-collision"); }
          proposed.add(path.toLocaleLowerCase());
          if (!seen.has(entry.url)) seen.set(entry.url, path);
        }
      }
    }
    counts[status]++;
    rows.push({entry, status, path, info, folder:rel});
  }
  return {rows, counts, folders:[...folders].sort((a,b)=>a.split('/').length-b.split('/').length || a.localeCompare(b))};
}

class VaultTreeBookmarkImportModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin=plugin;
    this.parsed=null;
    this.folderModel=new Map();
    this.overrides=new Map();
    this.existing=null;
    this.plan=null;
    this.running=false;
    this.fileSignature='';
    this.sourceFile=null;
  }
  onOpen() {
    this.modalEl.classList.add('vtn-bookmark-import-modal');
    this.contentEl.replaceChildren();
    this.contentEl.classList.add('vtn-bookmark-import-dialog');
    this.contentEl.appendChild(node('h3','vtn-weblink-heading',uiText("ui.import-browser-bookmarks")));
    this.contentEl.appendChild(node('p','vtn-bookmark-description',
      uiText("ui.chrome-firefox-or-edge-export-bookmarks-as")));
    const form=node('div','vtn-bookmark-import-form');
    const sourceLabel=node('label','vtn-new-folder-label',uiText("ui.bookmark-file-html"));
    this.fileInput=node('input','vtn-bookmark-file'); this.fileInput.type='file'; this.fileInput.accept='.html,.htm,text/html';
    sourceLabel.append(this.fileInput);
    const destLabel=node('label','vtn-new-folder-label',uiText("ui.destination-folder-in-the-vault"));
    this.destination=node('select','vtn-weblink-folder-select');
    for (const candidate of vtnWeblinkFolders(this.app)) {
      const path=vtnFolderPath(candidate); const option=node('option','',path || uiText("defaults.root")); option.value=path;
      this.destination.appendChild(option);
    }
    this.destination.value=suiteDefault(this.plugin,'weblinkFolder');
    const missingDefault=this.destination.selectedIndex<0;
    if (missingDefault) this.destination.value='';
    destLabel.append(this.destination);
    const modeLabel=node('label','vtn-new-folder-label',uiText("ui.import-mode"));
    this.mode=node('select','vtn-weblink-folder-select');
    for (const [value,label] of [['clean',uiText("ui.clean-up-folder-structure-recommended")],['keep',uiText("ui.keep-folder-structure")]]) {
      const opt=node('option','',label); opt.value=value; this.mode.append(opt);
    }
    modeLabel.append(this.mode);
    this.wrapperRow=node('label','vtn-bookmark-check');
    this.stripWrappers=node('input'); this.stripWrappers.type='checkbox'; this.stripWrappers.checked=true;
    this.wrapperRow.append(this.stripWrappers,node('span','',uiText("ui.resolve-browser-collection-folders-e-g-bookmark")));
    this.message=node('div','vtn-bookmark-message'); this.message.setAttribute('role','status');
    if (missingDefault) this.message.textContent=uiText("ui.the-saved-default-folder-is-unavailable-choose");
    this.summary=node('div','vtn-bookmark-summary');
    this.foldersUI=node('div','vtn-bookmark-folders');
    this.linksUI=node('div','vtn-bookmark-links');
    const actions=node('div','vtn-new-folder-actions vtn-bookmark-actions');
    this.scanButton=node('button','',uiText("ui.analyze-html")); this.scanButton.type='button';
    this.importButton=node('button','mod-cta',uiText("ui.confirm-import")); this.importButton.type='button'; this.importButton.disabled=true;
    const cancel=node('button','',uiText("dialog.close")); cancel.type='button';
    cancel.addEventListener('click',()=> { if (!this.running) this.close(); });
    this.scanButton.addEventListener('click',()=>void this.analyze());
    this.importButton.addEventListener('click',()=>void this.execute());
    actions.append(this.scanButton,this.importButton,cancel);
    form.append(sourceLabel,destLabel,modeLabel,this.wrapperRow,this.message,this.summary,this.foldersUI,this.linksUI,actions);
    this.contentEl.append(form);
    this.fileInput.addEventListener('change',()=>this.invalidate(true));
    this.destination.addEventListener('change',()=>{if(this.parsed && this.existing) void this.replan();});
    this.mode.addEventListener('change',()=>this.resetFolderModel());
    this.stripWrappers.addEventListener('change',()=>this.resetFolderModel());
  }
  invalidate(clearFile=false) {
    this.plan=null; this.existing=null; this.importButton.disabled=true;
    this.summary.replaceChildren(); this.linksUI.replaceChildren();
    if (clearFile) { this.parsed=null; this.folderModel.clear(); this.overrides.clear(); this.foldersUI.replaceChildren(); }
    this.message.textContent=uiText("ui.a-change-was-detected-run-analyze-html");
  }
  resetFolderModel() {
    if (!this.parsed) return;
    this.folderModel=vtnBookmarkFolderModel(this.parsed,this.stripWrappers.checked);
    this.overrides.clear();
    this.renderFolderEditor();
    void this.replan();
  }
  async analyze() {
    if (this.running) return;
    const file=this.fileInput.files?.[0];
    if (!file || !/\.html?$/i.test(file.name) || file.size > VTN_BOOKMARK_MAX_BYTES) {
      this.message.textContent=uiText("ui.choose-a-browser-bookmarks-export-html-up"); return;
    }
    this.running=true; this.scanButton.disabled=true; this.importButton.disabled=true;
    this.message.textContent=uiText("ui.reading-html-locally-and-checking-web-links");
    try {
      const html=await file.text();
      this.parsed=vtnBookmarkParse(html);
      this.sourceFile=file;
      this.fileSignature=`${file.name}|${file.size}|${file.lastModified}`;
      this.folderModel=vtnBookmarkFolderModel(this.parsed,this.stripWrappers.checked);
      this.overrides.clear();
      this.existing=await vtnBookmarkExistingLinks(this.app);
      this.renderFolderEditor();
      await this.replan();
      this.message.textContent=this.parsed.warnings.length ? this.parsed.warnings.join(' ') : uiText("ui.analysis-completed-changes-to-folder-assignments-are");
    } catch(error) {
      this.parsed=null; this.existing=null; this.plan=null;
      this.summary.replaceChildren();this.foldersUI.replaceChildren();this.linksUI.replaceChildren();
      this.message.textContent=error?.message || String(error);
      console.error('[Vault Tree Navigator] Lesezeichenimport-Analyse:',error);
    } finally { this.running=false; this.scanButton.disabled=false; }
  }
  renderFolderEditor() {
    const oldQuery=this.foldersUI.querySelector?.('.vtn-bookmark-folder-search')?.value || '';
    this.foldersUI.replaceChildren();
    if (!this.parsed) return;
    this.foldersUI.append(node('h4','',uiText("ui.assigning-destination-folders")));
    this.foldersUI.append(node('p','vtn-bookmark-hint',
      uiText("ui.similar-destination-paths-merge-folders-subfolders-are")));
    if (this.mode.value==='keep') {
      this.foldersUI.append(node('p','vtn-bookmark-hint',uiText("ui.take-folder-structure-change-to-clean-folder")));
      return;
    }
    const hints=vtnBookmarkFolderHints(this.folderModel);
    if(hints.length) this.foldersUI.append(node('p','vtn-bookmark-hint',
      uiText("ui.similar-folders-for-manual-checking-no-automatic")+hints.slice(0,6).join(' · ')));
    const search=node('input','vtn-bookmark-folder-search');search.type='search';
    search.placeholder=uiText("ui.search-source-folders-or-destination-subfolders"); search.value=oldQuery;
    const scroll=node('div','vtn-bookmark-folder-scroll');
    const render=()=>{
      scroll.replaceChildren();
      const query=normalizeSearch(search.value||'');
      const matched=[...this.folderModel].filter(([key,m])=>!query || normalizeSearch(m.source+' '+m.target).includes(query));
      for (const [key,model] of matched.slice(0,VTN_BOOKMARK_MAX_PREVIEW)) {
        const row=node('div','vtn-bookmark-folder-row');
        const source=node('div','vtn-bookmark-source',model.source || uiText("ui.without-browser-folder"));
        const target=node('input','vtn-bookmark-target');target.type='text';target.value=model.target;
        target.setAttribute('aria-label',uiText("ui.destination-subfolder-for", {0: (model.source || 'Root')}));
        const include=node('label','vtn-bookmark-check');
        const enabled=node('input'); enabled.type='checkbox'; enabled.checked=model.include;
        include.append(enabled,node('span','',uiText("ui.importing")));
        enabled.addEventListener('change',()=>{model.include=enabled.checked;void this.replan();});
        target.addEventListener('change',()=>{
          const before=model.target,after=target.value.trim();model.target=after;
          if(before && vtnBookmarkSubpath(after)!==null) for(const child of this.folderModel.values()) {
            if(child!==model && child.source.startsWith(model.source+'/') && child.target.startsWith(before+'/'))
              child.target=after+child.target.slice(before.length);
          }
          this.renderFolderEditor();void this.replan();
        });
        row.append(source,target,include);scroll.append(row);
      }
      if(matched.length>VTN_BOOKMARK_MAX_PREVIEW) scroll.append(node('p','vtn-bookmark-hint',
        uiText("ui.additional-folders", {0: (matched.length-VTN_BOOKMARK_MAX_PREVIEW)})));
    };
    search.addEventListener('input',render);
    this.foldersUI.append(search,scroll);render();
  }
  async replan() {
    if (!this.parsed || !this.existing) return;
    const root=this.destination.value;
    const folderPath=vtnWeblinkFolder(this.app,root);
    if (!folderPath) {this.message.textContent=uiText("ui.the-destination-folder-is-missing-choose-it");this.importButton.disabled=true;return;}
    const occupied=this.app.vault.getAllLoadedFiles();
    this.plan=vtnBookmarkPlan(this.parsed,this.folderModel,this.overrides,root,this.existing,
      occupied.filter(f=>f instanceof TFile).map(f=>f.path),
      occupied.filter(f=>f instanceof TFolder).map(f=>f.path));
    this.renderSummary(); this.renderLinks();
    this.importButton.disabled=!this.plan.counts.new || Boolean(this.plan.counts.conflicts);
  }
  renderSummary() {
    const c=this.plan.counts;
    this.summary.textContent=uiText("ui.bookmarks-new-internal-duplicates-already-in-vault", {0: (this.parsed.entries.length), 1: (c.new), 2: (c.duplicate), 3: (c.vaultDuplicate), 4: (c.excluded), 5: (c.conflicts), 6: (c.renamed)});
  }
  renderLinks() {
    const oldQuery=this.linksUI.querySelector?.('.vtn-bookmark-search')?.value || '';
    const oldScroll=this.linksUI.querySelector?.('.vtn-bookmark-link-scroll')?.scrollTop || 0;
    this.linksUI.replaceChildren();
    this.linksUI.append(node('h4','',uiText("ui.adapting-individual-web-links-optional")));
    this.linksUI.append(node('p','vtn-bookmark-hint vtn-bookmark-explain',
      uiText("ui.you-don-t-have-to-edit-anything") +
      uiText("ui.duplicate-urls-are-skipped-by-default-existing") +
      uiText("ui.in-case-of-unresolved-conflicts-the-import")));
    this.linksUI.append(node('p','vtn-bookmark-hint',
      uiText("ui.why-the-list-it-shows-all-the") +
      uiText("ui.new-dublette-export-existing-in-the-vault")));
    if (this.mode.value === 'clean') this.linksUI.append(node('p','vtn-bookmark-hint',
      uiText("ui.the-editable-folder-field-is-an-optional") +
      uiText("ui.example-cloud-obsidian-a-change-affects-only")));
    const search=node('input','vtn-bookmark-search'); search.type='search'; search.placeholder=uiText("ui.search-titles-urls-or-source-folders"); search.value=oldQuery;
    const list=node('div','vtn-bookmark-link-scroll');
    const render=()=>{
      list.replaceChildren();
      const needle=normalizeSearch(search.value || '');
      const matched=this.plan.rows.filter(row=>!needle || normalizeSearch([row.entry.title,row.entry.url,row.entry.source,row.path].join(' ')).includes(needle));
      for (const row of matched.slice(0,VTN_BOOKMARK_MAX_PREVIEW)) {
        const item=node('div','vtn-bookmark-link-row');
        const heading=node('div','vtn-bookmark-link-title',row.entry.title);
        const location=node('div','vtn-bookmark-link-path',`${row.entry.source || uiText("ui.without-folder")} → ${row.path || row.info || row.status}`);
        const url=node('div','vtn-bookmark-link-url',row.entry.url);
        const tag=node('span','vtn-bookmark-status vtn-bookmark-status-'+row.status,{
          new:'Neu', duplicate:'Dublette (Export)', vaultDuplicate:uiText("ui.already-in-the-vault"), excluded:uiText("ui.excluded"), conflict:'Konflikt'
        }[row.status] || row.status);
        const controls=node('div','vtn-bookmark-link-controls');
        const edit=this.overrides.get(row.entry.index) || {};
        const exclude=node('label','vtn-bookmark-check'); const chk=node('input'); chk.type='checkbox';chk.checked=Boolean(edit.exclude);
        exclude.append(chk,node('span','',uiText("ui.entry-excluded")));
        chk.addEventListener('change',()=>{this.overrides.set(row.entry.index,{...edit,exclude:chk.checked});void this.replan();});
        const copy=node('label','vtn-bookmark-check'); const copyCheckbox=node('input'); copyCheckbox.type='checkbox';copyCheckbox.checked=Boolean(edit.allowCopy);
        copy.append(copyCheckbox,node('span','',uiText("ui.explicitly-allow-for-additional-copy")));
        copyCheckbox.addEventListener('change',()=>{this.overrides.set(row.entry.index,{...edit,allowCopy:copyCheckbox.checked});void this.replan();});
        const folder=node('input','vtn-bookmark-target'); folder.type='text';folder.value=edit.folder!==undefined?edit.folder:(this.folderModel.get(row.entry.key)?.target || '');
        folder.placeholder=uiText("ui.destination-subfolder"); folder.setAttribute('aria-label',uiText("ui.target-subfolder-for")+row.entry.title);
        folder.addEventListener('change',()=>{this.overrides.set(row.entry.index,{...edit,folder:folder.value.trim()});void this.replan();});
        controls.append(folder,exclude,copy);
        item.append(heading,tag,url,location);
        if (this.mode.value==='clean') item.append(controls);
        list.append(item);
      }
      if (matched.length>VTN_BOOKMARK_MAX_PREVIEW) list.append(node('p','vtn-bookmark-hint',
        uiText("ui.more-hits-use-search-field-to-narrow", {0: (matched.length-VTN_BOOKMARK_MAX_PREVIEW)})));
    };
    search.addEventListener('input',render);
    this.linksUI.append(search,list);
    render(); list.scrollTop=oldScroll;
  }
  async execute() {
    if (this.running || !this.plan || !this.parsed || this.plan.counts.conflicts) return;
    const approvedSignature = this.plan.rows.map(row=>row.status + ':' + row.path).join('\n');
    const expected=this.fileSignature;
    const selected=this.fileInput.files?.[0];
    if (!selected || `${selected.name}|${selected.size}|${selected.lastModified}`!==expected) {
      this.invalidate(true);return;
    }
    // Rescan inventory and URLs immediately before executing a potentially long plan.
    this.running=true;this.scanButton.disabled=true;this.importButton.disabled=true;
    for (const field of [this.fileInput,this.destination,this.mode,this.stripWrappers]) field.disabled=true;
    let created=0, fail=null;
    try {
      this.message.textContent=uiText("ui.checking-the-vault-again-before-writing");
      this.existing=await vtnBookmarkExistingLinks(this.app);
      const occupied=this.app.vault.getAllLoadedFiles();
      const root=this.destination.value;
      if (!vtnWeblinkFolder(this.app,root)) throw new Error(uiText("ui.the-selected-destination-folder-is-no-longer"));
      this.plan=vtnBookmarkPlan(this.parsed,this.folderModel,this.overrides,root,this.existing,
        occupied.filter(f=>f instanceof TFile).map(f=>f.path),
        occupied.filter(f=>f instanceof TFolder).map(f=>f.path));
      this.renderSummary();
      const latestSignature = this.plan.rows.map(row=>row.status + ':' + row.path).join('\n');
      if (approvedSignature !== latestSignature) {
        this.renderLinks();
        throw new Error(uiText("ui.the-import-plan-has-changed-since-the-preview-please"));
      }
      if (this.plan.counts.conflicts) throw new Error(uiText("ui.conflicts-detected-in-the-vault-please-check-before-importing"));
      const planSnapshot=this.plan.rows.filter(row=>row.status==='new');
      if (!planSnapshot.length) {this.message.textContent=uiText("ui.no-new-web-links-to-import");return;}
      for(const row of planSnapshot)assertOrdinaryFileTarget(this.app,row.path);
      const pathsToMake=this.plan.folders.filter(path=>path && !this.app.vault.getAbstractFileByPath(path));
      // No overwrite: adapter.exists guards non-indexed files; create/createFolder
      // must still reject collisions in the interval between checks and writes.
      for (const folder of pathsToMake) {
        if (await this.app.vault.adapter.exists(folder)) throw new Error(uiText("ui.folder-destination-already-exists-unexpectedly")+folder);
      }
      for (const row of planSnapshot) {
        if (await this.app.vault.adapter.exists(row.path)) throw new Error(uiText("ui.file-conflict-detected")+row.path);
      }
      this.message.textContent=uiText("ui.importing-web-links", {0: (planSnapshot.length)});
      for (const folder of pathsToMake) {
        const found=this.app.vault.getAbstractFileByPath(folder);
        if (found instanceof TFolder) continue;
        if (found) throw new Error(uiText("ui.folder-conflict")+folder);
        await this.app.vault.createFolder(folder);
      }
      for (const row of planSnapshot) {
        if (this.app.vault.getAbstractFileByPath(row.path) || await this.app.vault.adapter.exists(row.path))
          throw new Error(uiText("ui.file-conflict-when-writing")+row.path);
        assertOrdinaryFileTarget(this.app,row.path);
        await this.app.vault.create(row.path,`> [!info] Weblink\n> [Webseite öffnen](<${row.entry.url}>)\n`);
        created++;
      }
      this.message.textContent=uiText("ui.import-complete-new-web-links-duplicates-skipped", {0: (created), 1: (this.plan.counts.duplicate+this.plan.counts.vaultDuplicate)});
      new Notice(uiText("ui.pkm-suite-imported-browser-bookmarks", {0: (created)}),7000);
      this.plugin.scheduleRefresh();
      this.importButton.disabled=true;
      this.parsed=null; // Explicit second import requires a fresh scan.
    } catch(error) {
      fail=error;
      console.error('[Vault Tree Navigator] Browser-Lesezeichenimport:',error);
      this.message.textContent=uiText("ui.import-stopped-after-files-created-files-are", {0: (created), 1: (error?.message || String(error))});
      this.plan=null;
    } finally {
      this.running=false;this.scanButton.disabled=false;
      for (const field of [this.fileInput,this.destination,this.mode,this.stripWrappers]) field.disabled=false;
      if (fail) this.importButton.disabled=true;
    }
  }
}

class VaultTreeRenameModal extends Modal {
  constructor(app, path) {
    super(app);
    this.originalPath = path;
    this.working = false;
  }

  onOpen() {
    const target = this.app.vault.getAbstractFileByPath(this.originalPath);
    if (!(target instanceof TFolder) && !isVaultFile(target)) {
      new Notice(uiText("ui.the-folder-or-file-is-no-longer"));
      this.close(); return;
    }
    this.contentEl.replaceChildren();
    const isFolder = target instanceof TFolder;
    const parentPath = this.originalPath.includes('/') ? this.originalPath.slice(0, this.originalPath.lastIndexOf('/')) : '';
    const originalName = isFolder ? target.name : target.basename;
    const extension = !isFolder && target.extension ? `.${target.extension}` : '';
    this.contentEl.appendChild(node('h3', 'vtn-new-folder-title', isFolder ? uiText("ui.rename-the-folder") : uiText("ui.file-renamed")));
    this.contentEl.appendChild(node('p', 'vtn-new-folder-location', uiText("ui.location", {0: (parentPath || uiText("ui.root-vault-location"))})));
    if (extension) this.contentEl.appendChild(node('p', 'vtn-new-folder-location', uiText("ui.the-file-extension-is-retained", {0: (extension)})));
    const form = node('form', 'vtn-new-folder-form');
    const label = node('label', 'vtn-new-folder-label', uiText("ui.new-name"));
    this.nameInput = node('input', 'vtn-new-folder-input');
    this.nameInput.type = 'text';
    this.nameInput.id = `vtn-rename-${++accessibleId}`;
    this.nameInput.autocomplete = 'off';
    this.nameInput.spellcheck = false;
    this.nameInput.value = originalName;
    label.htmlFor = this.nameInput.id;
    form.append(label, this.nameInput);
    this.errorEl = node('p', 'vtn-new-folder-error');
    this.errorEl.hidden = true;
    this.errorEl.setAttribute('role', 'alert');
    form.appendChild(this.errorEl);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    this.renameButton = node('button', 'mod-cta vtn-new-folder-submit', uiText("ui.rename"));
    this.renameButton.type = 'submit';
    actions.append(cancel, this.renameButton);
    form.appendChild(actions);
    form.addEventListener('submit', (event) => { event.preventDefault(); void this.renameTarget(); });
    this.nameInput.addEventListener('input', () => { this.errorEl.hidden = true; });
    this.contentEl.appendChild(form);
    this.nameInput.focus();
    this.nameInput.select();
  }

  showError(message) {
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
    this.nameInput.focus();
  }

  async renameTarget() {
    if (this.working) return;
    const name = this.nameInput.value.trim();
    const problem = validateFolderName(name);
    if (problem) { this.showError(problem); return; }
    const file = this.app.vault.getAbstractFileByPath(this.originalPath);
    if (!(file instanceof TFolder) && !isVaultFile(file)) {
      this.showError(uiText("ui.the-folder-or-file-is-no-longer")); return;
    }
    const isFolder = file instanceof TFolder;
    const parentPath = this.originalPath.includes('/') ? this.originalPath.slice(0, this.originalPath.lastIndexOf('/')) : '';
    const extension = isFolder || !file.extension ? '' : `.${file.extension}`;
    const newPath = `${parentPath ? `${parentPath}/` : ''}${name}${extension}`;
    if (newPath === file.path) { this.close(); return; }
    // On default case-insensitive macOS volumes, a case-only rename can be
    // confused with a destination collision. Never silently overwrite.
    if (newPath.toLowerCase() === file.path.toLowerCase()) {
      this.showError(uiText("ui.changes-to-upper-case-lower-case-only"));
      return;
    }
    if (this.app.vault.getAbstractFileByPath(newPath)) {
      this.showError(uiText("ui.under-this-name-a-file-or-folder")); return;
    }
    if (typeof this.app.fileManager?.renameFile !== 'function') {
      this.showError(uiText("ui.obsidian-does-not-provide-the-safe-renaming")); return;
    }
    this.working = true;
    this.renameButton.disabled = true;
    try {
      // Also check the storage adapter: its existence check detects some
      // file-system collisions not yet reflected in Obsidian's vault index.
      if (await this.app.vault.adapter.exists(newPath)) {
        this.showError(uiText("ui.the-new-name-is-already-occupied-on")); return;
      }
      if (this.app.vault.getAbstractFileByPath(this.originalPath) !== file) {
        this.showError(uiText("ui.the-original-element-has-since-been-changed")); return;
      }
      assertOrdinaryFileTarget(this.app,newPath,file.path);
      await this.app.fileManager.renameFile(file, newPath);
      this.close();
      new Notice(uiText("ui.renamed-to", {0: (isFolder ? uiText("ui.folder") : uiText("ui.file")), 1: (name)}));
    } catch (error) {
      console.error('[Vault Tree Navigator] Umbenennen fehlgeschlagen:', error);
      this.showError(uiText("ui.failed-renaming", {0: (error?.message || String(error))}));
    } finally {
      this.working = false;
      this.renameButton.disabled = false;
    }
  }
}


// Collect only Vault API objects. The signature guards against a folder/file
// changing while the user considers the confirmation dialog. Hidden files are
// outside the Vault index and cannot be enumerated here; the modal says so.
function vtnTrashSnapshot(target) {
  if (!(target instanceof TFolder) && !isVaultFile(target)) return null;
  if (!target.path || target.parent == null) return null; // never trash Vault root
  const paths = [];
  const files = new Set();
  let folders = 0, notes = 0, attachments = 0;
  const stack = [target];
  while (stack.length) {
    const entry = stack.pop();
    if (entry instanceof TFolder) {
      folders++;
      paths.push(`d:${entry.path}`);
      for (const child of entry.children) stack.push(child);
    } else if (isVaultFile(entry)) {
      const stat = entry.stat;
      paths.push(`f:${entry.path}:${stat?.mtime ?? '?'}:${stat?.size ?? '?'}`);
      files.add(entry.path);
      if (isMarkdownFile(entry)) notes++;
      else attachments++;
    }
  }
  paths.sort();
  return {
    signature: JSON.stringify(paths),
    isFolder: target instanceof TFolder,
    path: target.path, folders, notes, attachments, files,
  };
}

// Audit on-disk directory entries too: Vault's in-memory tree excludes some
// hidden files. A folder delete must account for those extra descendants.
// Fail closed if the disk listing is unavailable or a visible child vanished.
async function vtnDiskAudit(app, target) {
  if (!(target instanceof TFolder)) return { signature: '', hidden: [] };
  const adapter = app.vault.adapter;
  if (typeof adapter?.list !== 'function') throw new Error(uiText("ui.no-file-system-check-available-folder-is-not-moved"));
  const stack = [target];
  const all = [], hidden = [], visitedPaths = new Set();
  let visited = 0;
  while (stack.length) {
    const folder = stack.pop();
    if (visitedPaths.has(folder.path)) throw new Error(uiText("ui.cyclical-directory-structure-do-not-move-safely"));
    visitedPaths.add(folder.path);
    if (++visited > 5000) throw new Error(uiText("ui.more-than-5-000-subfolders-the-security-check-has"));
    const contents = await adapter.list(folder.path);
    if (!contents || !Array.isArray(contents.files) || !Array.isArray(contents.folders))
      throw new Error(uiText("ui.file-system-content-of-could-not-be-determined", [folder.path]));
    const known = new Set(folder.children.map(child => child.path));
    const disk = [...contents.files, ...contents.folders];
    const diskPaths = new Set(disk);
    for (const child of known) {
      if (!diskPaths.has(child)) throw new Error(uiText("ui.the-file-cannot-be-found-in-the-directory", [child]));
    }
    for (const path of disk) {
      all.push(path);
      if (!known.has(path)) hidden.push(path);
    }
    for (const path of contents.folders) if (!known.has(path)) stack.push({ path, children: [] });
    for (const child of folder.children) if (child instanceof TFolder) stack.push(child);
  }
  all.sort(); hidden.sort();
  return { signature: JSON.stringify(all), hidden };
}

// Obsidian's link index is useful for *known* inbound references, but it is
// not a complete audit of plugins, properties, plain-text paths or unsaved
// edits. In particular, VN's virtual container references are not included.
function vtnKnownExternalReferences(metadataCache, snapshot) {
  const resolved = metadataCache?.resolvedLinks;
  if (!resolved || typeof resolved !== 'object') return { available: false, sources: [] };
  const sourcePaths = new Set();
  for (const [source, destinations] of Object.entries(resolved)) {
    if (snapshot.isFolder && (source === snapshot.path || source.startsWith(snapshot.path + '/'))) continue;
    if (!destinations || typeof destinations !== 'object') continue;
    for (const [destination, count] of Object.entries(destinations)) {
      if (count > 0 && snapshot.files.has(destination) && source !== destination) {
        sourcePaths.add(source);
        break;
      }
    }
  }
  return { available: true, sources: [...sourcePaths].sort(collator.compare) };
}

// The Vault root may be represented as "" or "/" by adapters. Always
// construct file paths relative to the vault, never with a leading slash.
function vtnFolderPath(folder) { return folder && folder.parent ? folder.path : ''; }

// Single, shared preflight for the drag-and-drop route as well as the
// existing explicit "Verschieben nach" dialog. Every operation is a real Vault
// move: no manual adapter.rename() and no rewriting of links by this plugin.
function vtnMoveDestinationProblem(app, source, destination) {
  if (!(destination instanceof TFolder)) return uiText("ui.the-destination-folder-is-no-longer-available");
  if (!(source instanceof TFolder) && !isVaultFile(source)) return uiText("ui.the-source-file-no-longer-exists");
  if (!source.path || !source.parent) return uiText("ui.the-vault-root-cannot-be-moved");
  const destinationPath = vtnFolderPath(destination);
  const parentPath = vtnFolderPath(source.parent);
  if (destinationPath === parentPath) return uiText("ui.the-item-is-already-in-this-folder");
  if (source instanceof TFolder && (destinationPath === source.path || destinationPath.startsWith(source.path + '/')))
    return uiText("ui.a-folder-cannot-be-moved-into-itself");
  return attachmentDestinationProblem(app, destinationPath ? destinationPath+'/'+source.name : source.name);
}

function vtnMoveFoldedName(name) {
  // Protect case-insensitive and Unicode-normalizing volumes, even if the
  // adapter's exists() or the in-memory Vault index are case-sensitive.
  return name.normalize('NFC').toLocaleLowerCase('en-US');
}

async function vtnMovePreflight(app, source, destination, snapshot, diskAudit, referenceSnapshot) {
  const vault = app.vault;
  const adapter = vault.adapter;
  if (typeof app.fileManager?.renameFile !== 'function') throw new Error(uiText("ui.obsidian-s-safe-shifting-function-is-not-available"));
  if (typeof adapter?.list !== 'function' || typeof adapter?.exists !== 'function')
    throw new Error(uiText("ui.the-required-file-system-checks-are-not-available"));
  if (vault.getAbstractFileByPath(snapshot.path) !== source)
    throw new Error(uiText("ui.the-source-element-has-since-been-changed-please-reopen"));
  const liveDestination = vtnFolderPath(destination) ? vault.getAbstractFileByPath(destination.path) : vault.getRoot();
  if (liveDestination !== destination) throw new Error(uiText("ui.the-destination-folder-has-been-changed"));
  const problem = vtnMoveDestinationProblem(app, source, destination);
  if (problem) throw new Error(problem);
  if (vtnTrashSnapshot(source)?.signature !== snapshot.signature)
    throw new Error(uiText("ui.the-source-content-has-changed-please-reopen-the-dialog"));
  const referenceNow = vtnKnownExternalReferences(app.metadataCache, snapshot);
  if (referenceNow.available !== referenceSnapshot.available ||
      JSON.stringify(referenceNow.sources) !== JSON.stringify(referenceSnapshot.sources))
    throw new Error(uiText("ui.the-identified-links-have-changed-please-reopen"));
  const newPath = vtnFolderPath(destination) ? `${destination.path}/${source.name}` : source.name;
  if (vault.getAbstractFileByPath(newPath) || await adapter.exists(newPath))
    throw new Error(uiText("ui.in-the-destination-folder-there-already-exists-an-element"));
  if (!await adapter.exists(snapshot.path))
    throw new Error(uiText("ui.the-source-element-is-no-longer-present-on-the"));
  // Read the actual directory instead of only the Obsidian index: hidden
  // entries and differently-cased names may be absent from the Vault tree.
  const checkDestination = async () => {
    const contents = await adapter.list(vtnFolderPath(destination) || '/');
    if (!contents || !Array.isArray(contents.files) || !Array.isArray(contents.folders))
      throw new Error(uiText("ui.the-destination-folder-could-not-be-fully-checked"));
    const folded = vtnMoveFoldedName(source.name);
    if ([...contents.files, ...contents.folders].some(path =>
      vtnMoveFoldedName(path.split('/').pop()) === folded))
      throw new Error(uiText("ui.in-the-destination-folder-there-is-already-an-element"));
  };
  await checkDestination();
  if (snapshot.isFolder) {
    if (!diskAudit) throw new Error(uiText("ui.the-source-folder-check-is-not-completed"));
    const fresh = await vtnDiskAudit(app, source);
    if (fresh.signature !== diskAudit.signature)
      throw new Error(uiText("ui.the-actual-contents-of-the-source-folder-have-changed"));
  }
  // Disk checks are asynchronous. Repeat all path/identity/collision checks
  // directly before the FileManager write (best effort; no filesystem lock).
  if (vault.getAbstractFileByPath(snapshot.path) !== source ||
      (vtnFolderPath(destination) ? vault.getAbstractFileByPath(destination.path) : vault.getRoot()) !== destination ||
      vtnTrashSnapshot(source)?.signature !== snapshot.signature ||
      vtnMoveDestinationProblem(app, source, destination))
    throw new Error(uiText("ui.source-or-destination-changed-during-the-exam-please-reopen"));
  await checkDestination();
  if (vault.getAbstractFileByPath(snapshot.path) !== source ||
      (vtnFolderPath(destination) ? vault.getAbstractFileByPath(destination.path) : vault.getRoot()) !== destination ||
      vtnTrashSnapshot(source)?.signature !== snapshot.signature ||
      vtnMoveDestinationProblem(app, source, destination))
    throw new Error(uiText("ui.source-or-destination-has-been-changed-during-the-target"));
  const finalReferences = vtnKnownExternalReferences(app.metadataCache, snapshot);
  if (finalReferences.available !== referenceSnapshot.available ||
      JSON.stringify(finalReferences.sources) !== JSON.stringify(referenceSnapshot.sources))
    throw new Error(uiText("ui.the-identified-links-have-changed-please-reopen"));
  if (vault.getAbstractFileByPath(newPath) || await adapter.exists(newPath))
    throw new Error(uiText("ui.the-target-name-has-now-been-used-please-select"));
  return newPath;
}

// VTN 0.1.19 – verified attachment copy + link rewrite, followed by
// conservative, reversible cleanup of proven unused original attachments.
const VTN_ASSET_LIMIT = 64 * 1024 * 1024;
const VTN_ASSET_EXTENSION = /\.(?:png|jpe?g|gif|svg|webp|bmp|avif|tiff?|heic|pdf|mp3|wav|m4a|ogg|flac|mp4|mov|webm|zip|css)$/i;
function vtnAssetPathSafe(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') &&
    !path.includes('\\') && path.split('/').every(p => p && p !== '.' && p !== '..' && !/[\0\r\n]/.test(p));
}
function vtnAssetLinkPath(raw) {
  if (typeof raw !== 'string') return null;
  let path = raw.trim().split(/[|#]/, 1)[0].replace(/^<|>$/g, '');
  if (!path || /^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(path)) return null;
  try { path = decodeURIComponent(path); } catch (_) { return null; }
  return path;
}
function vtnAssetRelative(notePath, assetPath) {
  const a = notePath.split('/').slice(0, -1), b = assetPath.split('/');
  while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
  return [...a.map(() => '..'), ...b].join('/');
}
function vtnAssetEncode(path) {
  return path.split('/').map(p => encodeURIComponent(p).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
}
// Source-position checked replacement preserving aliases, anchors and alt text.
function vtnAssetTokenEdit(text, entry, destinationNotePath, assetPath) {
  const start = entry?.position?.start?.offset, end = entry?.position?.end?.offset;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || end <= start) return null;
  const old = text.slice(start, end);
  let match, replacement;
  if ((match = /^(!?\[\[)([^\]\r\n]+)(\]\])$/.exec(old))) {
    const inner = match[2], split = inner.search(/[|#]/);
    if (!inner || /[\]#|]/.test(assetPath)) return null;
    replacement = match[1] + assetPath + (split === -1 ? '' : inner.slice(split)) + match[3];
  } else if ((match = /^(!?\[[^\]\r\n]*\]\()(<[^>\r\n]*>|(?:\\.|[^()\s])+)(\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?(\))$/.exec(old))) {
    const angle = match[2].startsWith('<');
    const path = angle ? match[2].slice(1, -1) : match[2];
    const hash = path.indexOf('#');
    const relative = vtnAssetEncode(vtnAssetRelative(destinationNotePath, assetPath));
    const finalPath = relative + (hash === -1 ? '' : path.slice(hash));
    replacement = match[1] + (angle ? `<${finalPath}>` : finalPath) + (match[3] || '') + match[4];
  } else return null;
  return {start, end, old, replacement};
}
function vtnAssetPositionedCover(text) {
  // Cover is treated as a note-owned local link only for an exact scalar
  // wikilink in the initial frontmatter. Ambiguous variants remain untouched.
  const yaml = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  if (!yaml) return [];
  const block = yaml[1], offset = yaml[0].indexOf(block);
  const result = [], regex = /^([ \t]*cover[ \t]*:[ \t]*)(["']?)(\[\[[^\]\r\n]+\]\])\2[ \t]*(?:#.*)?$/gmi;
  let match;
  while ((match = regex.exec(block))) {
    const start = offset + match.index + match[1].length + match[2].length;
    result.push({link:match[3].slice(2, -2),position:{start:{offset:start},end:{offset:start + match[3].length}}});
  }
  return result.length === 1 ? result : [];
}
// Obsidian's frontmatterLinks are references to YAML values, not reliable
// document-wide token offsets. Resolve supported inline YAML scalars against
// the saved note text and use only those exact positions for link rewrites.
function vtnAssetPositionedFrontmatter(text, cachedEntries) {
  if (!Array.isArray(cachedEntries) || cachedEntries.length === 0) return [];
  const yaml = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  if (!yaml) throw new Error(uiText("ui.yaml-links-cannot-be-checked-against-the-saved-notebook"));
  const block = yaml[1], blockOffset = yaml[0].indexOf(block), used = new Set(), results = [];
  const covers = vtnAssetPositionedCover(text);
  for (const cached of cachedEntries) {
    const key = cached?.key, raw = vtnAssetLinkPath(cached?.link);
    if (typeof key !== 'string' || !key || !raw)
      throw new Error(uiText("ui.yaml-link-without-a-unique-property-key-or-path"));
    // Cover already has a source-position-verified parser. Never re-use the
    // separate frontmatterLinks position (it can be property-relative).
    if (key.toLocaleLowerCase('en-US') === 'cover') {
      if (covers.length !== 1 || vtnAssetLinkPath(covers[0].link) !== raw)
        throw new Error(uiText("ui.cover-link-in-yaml-does-not-match-the-saved"));
      continue;
    }
    const candidates = [];
    const scalar = /^([ \t]*(?:[\w-]+|"[^"\r\n]+"|'[^'\r\n]+')[ \t]*:[ \t]*)([^\r\n]*)/gm;
    let line;
    while ((line = scalar.exec(block))) {
      const actualKey = line[1].trim().replace(/:$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
      if (actualKey !== key) continue;
      const valueStart = blockOffset + line.index + line[1].length;
      const wiki = /\[\[([^\]\r\n]+)\]\]/g;
      let token;
      while ((token = wiki.exec(line[2]))) {
        if (vtnAssetLinkPath(token[1]) !== raw) continue;
        const start = valueStart + token.index, end = start + token[0].length;
        if (!used.has(start)) candidates.push({link:cached.link,position:{start:{offset:start},end:{offset:end}}});
      }
    }
    if (candidates.length !== 1)
      throw new Error(uiText("ui.yaml-link-in-is-not-uniquely-found-in-the", [key]));
    used.add(candidates[0].position.start.offset);
    results.push({entry:candidates[0],kind:'frontmatter'});
  }
  return results;
}

function vtnCaptureNoteAssets(app, note, text) {
  if (!isMarkdownFile(note)) return null;
  if (typeof text !== 'string') throw new Error(uiText("ui.note-content-cannot-be-checked"));
  const cache = app.metadataCache?.getFileCache?.(note);
  if (!cache) throw new Error(uiText("ui.obsidian-has-not-yet-identified-the-link-information-in"));
  if (typeof app.metadataCache?.getFirstLinkpathDest !== 'function')
    throw new Error(uiText("ui.obsidian-s-link-resolver-is-not-available"));
  const seen = new Map(), positions = new Map();
  const types = [ ...(Array.isArray(cache.embeds) ? cache.embeds : []).map(entry => ({entry, kind:'embed'})),
    ...(Array.isArray(cache.links) ? cache.links : []).map(entry => ({entry,kind:'link'})),
    ...vtnAssetPositionedFrontmatter(text, cache.frontmatterLinks),
    ...vtnAssetPositionedCover(text).map(entry => ({entry,kind:'cover'})) ];
  for (const {entry, kind} of types) {
    const raw = vtnAssetLinkPath(entry?.link);
    if (!raw) continue;
    let dest = null;
    try { dest = app.metadataCache.getFirstLinkpathDest(raw, note.path); } catch (_) { /* fail closed below */ }
    if (!(dest instanceof TFile)) {
      if (kind !== 'link' || VTN_ASSET_EXTENSION.test(raw) || /\.[a-z0-9_-]{1,20}$/i.test(raw))
        throw new Error(uiText("ui.attachment-could-not-be-clearly-resolved", [entry.link]));
      continue;
    }
    if (isMarkdownFile(dest)) continue;
    if (!vtnAssetPathSafe(dest.path)) throw new Error(uiText("ui.inadmissible-trail", [dest.path]));
    // A cache entry can refer to an earlier auto-saved version. Never use its
    // link resolution if the token at the stated offset now names another file.
    const tokenStart = entry?.position?.start?.offset;
    const tokenEnd = entry?.position?.end?.offset;
    const token = Number.isInteger(tokenStart) && Number.isInteger(tokenEnd)
      ? text.slice(tokenStart, tokenEnd) : '';
    const wiki = /^!?\[\[([^\]\r\n]+)\]\]$/.exec(token);
    const markdown = /^!?\[[^\]\r\n]*\]\((<[^>\r\n]*>|(?:\\.|[^()\s])+)/.exec(token);
    const actualLink = wiki ? wiki[1] : markdown ? markdown[1].replace(/^<|>$/g, '')
      : kind === 'cover' ? /^\[\[([^\]\r\n]+)\]\]$/.exec(token)?.[1] : null;
    if (!actualLink || vtnAssetLinkPath(actualLink) !== raw)
      throw new Error(uiText("ui.obsidian-s-link-index-is-not-current-for-this"));
    // Validate the link's exact token in the saved source *before* any move.
    const probe = vtnAssetTokenEdit(text, entry, note.path, dest.path);
    if (!probe) throw new Error(uiText("ui.attachment-link-cannot-be-safely-updated", [entry.link]));
    if (positions.has(probe.start)) {
      if (positions.get(probe.start).dest !== dest) throw new Error(uiText("ui.contradictory-attachment-link"));
      continue;
    }
    for (const existing of positions.values()) if (probe.start < existing.end && existing.start < probe.end)
      throw new Error(uiText("ui.overlapping-attachment-links"));
    const record = {entry, kind, dest, originalPath:dest.path, start:probe.start, end:probe.end, token:probe.old};
    positions.set(probe.start, record);
    seen.set(dest.path, dest);
  }
  return {text, originNotePath:note.path, records:[...positions.values()].sort((a,b)=>b.start-a.start), files:[...seen.values()]};
}
function vtnAssetEditorGuard(app, path, text) {
  const leaves = app.workspace?.getLeavesOfType?.('markdown');
  const views = Array.isArray(leaves) ? leaves.map(l => l?.view).filter(v => v?.file?.path === path) : [];
  if (!views.length) return {view:null, issue:null};
  if (views.length !== 1) return {view:null,issue:uiText("ui.the-note-is-open-multiple-times-automatic-link-change")};
  const view=views[0], editor=view.editor;
  if (typeof editor?.getValue !== 'function' || typeof editor?.offsetToPos !== 'function' ||
      typeof editor?.replaceRange !== 'function' || typeof view.save !== 'function')
    return {view:null,issue:uiText("ui.there-is-no-secure-editor-update-available-for-the")};
  if (editor.getValue() !== text) return {view:null,issue:uiText("ui.editor-and-saved-note-currently-do-not-match-and")};
  return {view,issue:null};
}
// Ensure an edited Markdown note is durably saved before collecting its
// attachment positions or moving the file. Obsidian normally debounces saves.
// A changed on-disk source since the dialog was opened must not be overwritten.
async function vtnFlushPendingMoveEditor(app, file, openingSnapshot, useAssets) {
  if (!isMarkdownFile(file)) return null;
  const leaves = app.workspace?.getLeavesOfType?.('markdown');
  const views = Array.isArray(leaves) ? leaves.map(l => l?.view).filter(v => v?.file === file) : [];
  if (!views.length) return null;
  if (views.length !== 1) {
    if (useAssets) throw new Error(uiText("ui.the-note-is-open-multiple-times-please-leave-only"));
    const disk = await app.vault.read(file);
    if (views.some(view => typeof view.editor?.getValue !== 'function' || view.editor.getValue() !== disk))
      throw new Error(uiText("ui.the-note-is-open-multiple-times-and-is-not"));
    return null;
  }
  const view = views[0], editor = view.editor;
  if (typeof editor?.getValue !== 'function' || typeof view.save !== 'function')
    throw new Error(uiText("ui.the-editor-changes-cannot-be-reliably-stored-before-moving"));
  const disk = await app.vault.read(file);
  const current = editor.getValue();
  if (current === disk) {
    // Obsidian may have completed its delayed save *after* this dialog opened.
    // The open editor is the witnessed source, so a new file-stat snapshot is
    // acceptable; later source/link and identity preflights remain mandatory.
    const fresh = vtnTrashSnapshot(file);
    return fresh?.signature !== openingSnapshot.signature ? fresh : null;
  }
  if (app.vault.getAbstractFileByPath(openingSnapshot.path) !== file ||
      vtnTrashSnapshot(file)?.signature !== openingSnapshot.signature)
    throw new Error(uiText("ui.the-note-has-also-been-changed-on-the-data"));
  // Subscribe BEFORE save(): metadataCache can reindex very quickly. The
  // callback supplies the exact indexed source, unlike getFileCache() alone.
  let eventSeen = false, signal = null, listener = null;
  if (useAssets && typeof app.metadataCache?.on === 'function') {
    signal = new Promise(resolve => {
      listener = app.metadataCache.on('changed', (indexedFile, data) => {
        if (indexedFile === file && data === current) { eventSeen = true; resolve(true); }
      });
    });
  }
  try {
    await view.save();
    if (editor.getValue() !== current || await app.vault.read(file) !== current ||
        app.vault.getAbstractFileByPath(openingSnapshot.path) !== file)
      throw new Error(uiText("ui.the-content-of-the-editor-has-changed-during-the"));
    if (signal && !eventSeen) {
      // No new file operation may start until Obsidian's attachment index has
      // actually processed the saved version. A timeout fails closed.
      let timeout;
      const indexed = await Promise.race([
        signal,
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 3500); })
      ]);
      clearTimeout(timeout);
      if (!indexed) throw new Error(uiText("ui.obsidian-s-link-index-isn-t-up-to-date"));
    }
    return vtnTrashSnapshot(file);
  } finally {
    if (listener && typeof app.metadataCache.offref === 'function') app.metadataCache.offref(listener);
  }
}

async function vtnAssetDestinationList(app, folder) {
  const index = folder ? app.vault.getAbstractFileByPath(folder) : app.vault.getRoot();
  if (index && !(index instanceof TFolder)) throw new Error(uiText("ui.the-attachment-destination-path-is-not-a-folder"));
  if (!index) throw new Error(uiText("ui.the-configured-attachment-folder-was-not-found"));
  const listing = await app.vault.adapter.list(folder || '/');
  if (!Array.isArray(listing?.files) || !Array.isArray(listing?.folders))
    throw new Error(uiText("ui.the-attachment-folder-could-not-be-fully-verified"));
  return {index, taken:new Set([...listing.files,...listing.folders].map(path => vtnMoveFoldedName(path.split('/').pop())))};
}
async function vtnPrepareNoteAssets(app, newPath, recovery) {
  const note = app.vault.getAbstractFileByPath(newPath);
  if (!isMarkdownFile(note)) throw new Error(uiText("ui.the-postponed-note-was-not-found"));
  if (!recovery || !recovery.records.length) throw new Error(uiText("ui.no-attachments-covered-for-mapping"));
  const text = await app.vault.read(note);
  if (text !== recovery.text) throw new Error(uiText("ui.the-note-has-been-changed-since-the-original-attachment"));
  const guard = vtnAssetEditorGuard(app,newPath,text);
  if (guard.issue) throw new Error(guard.issue);
  if (typeof app.fileManager?.getAvailablePathForAttachment !== 'function')
    throw new Error(uiText("ui.obsidian-s-attachment-folder-resolution-is-missing"));
  // The native async function also creates a not-yet-existing attachment
  // subfolder. getNewFileParent() is synchronous and cannot do that.
  const nativePath = await app.fileManager.getAvailablePathForAttachment('vn-vtn-asset-check.png',newPath);
  const folder = nativePath.includes('/')?nativePath.slice(0,nativePath.lastIndexOf('/')):'';
  if (folder && !vtnAssetPathSafe(folder)) throw new Error(uiText("ui.invalid-attachment-folder"));
  const {taken} = await vtnAssetDestinationList(app,folder);
  const rows=[], targets=new Map(), edits=[];
  for (const file of recovery.files) {
    if (app.vault.getAbstractFileByPath(file.path) !== file) throw new Error(uiText("ui.attachment-no-longer-available", [file.path]));
    if (!Number.isSafeInteger(file.stat?.size) || file.stat.size > VTN_ASSET_LIMIT)
      throw new Error(uiText("ui.attachment-too-large-or-without-valid-size-specification-maximum", [file.path]));
    // A new physical asset for the moved note. No cross-note reuse or
    // deduplication, even when the old file is already in the destination.
    let name=file.name;
    if (taken.has(vtnMoveFoldedName(name))) name=`${note.basename}--${file.name}`;
    const suffixDot=name.lastIndexOf('.');
    const stem=suffixDot>0?name.slice(0,suffixDot):name;
    const suffix=suffixDot>0?name.slice(suffixDot):'';
    let candidate=name, i=2;
    while (taken.has(vtnMoveFoldedName(candidate))) candidate=`${stem}-${i++}${suffix}`;
    const destination=folder?`${folder}/${candidate}`:candidate;
    if (!vtnAssetPathSafe(destination) || destination===file.path ||
        app.vault.getAbstractFileByPath(destination) || await app.vault.adapter.exists(destination))
      throw new Error(uiText("ui.the-target-name-is-not-surely-free", [destination]));
    taken.add(vtnMoveFoldedName(candidate));
    targets.set(file.path,destination);
    rows.push({source:file,target:destination,copy:true,size:file.stat.size,mtime:file.stat.mtime});
  }
  for (const record of recovery.records) {
    const target=targets.get(record.originalPath);
    const edit=vtnAssetTokenEdit(text,record.entry,newPath,target);
    if (!edit || edit.start!==record.start || edit.end!==record.end || edit.old!==record.token)
      throw new Error(uiText("ui.link-changed-after-moving", [record.originalPath]));
    edits.push(edit);
  }
  edits.sort((a,b)=>b.start-a.start);
  for(let i=1;i<edits.length;i++)if(edits[i].end>edits[i-1].start)throw new Error(uiText("ui.overlapping-link-positions"));
  return {note, text, rows, edits, folder, oldNotePath:recovery.originNotePath, editorView:guard.view, signature:JSON.stringify({
    note:newPath,oldNotePath:recovery.originNotePath,text,rows:rows.map(r=>[r.source.path,r.target,r.size,r.mtime]),
    edits:edits.map(e=>[e.start,e.end,e.old,e.replacement])})};
}
function vtnAssetApplyEdits(text,edits) {
  let next=text;
  for(const edit of edits) {
    if(next.slice(edit.start,edit.end)!==edit.old)throw new Error(uiText("ui.link-position-changed-during-processing"));
    next=next.slice(0,edit.start)+edit.replacement+next.slice(edit.end);
  }
  return next;
}
async function vtnAssetSHA(buffer) {
  if (!globalThis.crypto?.subtle) throw new Error(uiText("ui.secure-checksums-are-not-available"));
  const hash = await globalThis.crypto.subtle.digest('SHA-256',buffer);
  return [...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
// Scan all other local references after successfully copying assets and saving
// link changes. This audit is intentionally conservative: uncertainty retains
// originals. The scan does NOT use metadata-link counts alone: its raw-text
// check also catches frontmatter and not-yet-indexed Markdown links. It cannot
// promise to detect dependencies from external applications.
const VTN_CLEANUP_TEXT_TYPES = new Set(['md','canvas','base','json','css','html','htm','txt','yml','yaml','xml','js','ts','csv','svg']);

function vtnCleanupTextIncludes(text, name) {
  const normal = value => value.normalize('NFC').toLocaleLowerCase();
  const needles = [normal(name), normal(encodeURIComponent(name)), normal(encodeURI(name))];
  const source = normal(text);
  if (needles.some(n => n && source.includes(n))) return true;
  // Encoded spaces, umlauts and parentheses may appear in Markdown URLs.
  try { return needles.some(n => n && normal(decodeURIComponent(text)).includes(n)); }
  catch (_) { return false; }
}
// Some notes have no link-related arrays in Obsidian's metadata cache.
// Treat those as valid *empty* results, but guard against an unindexed
// extensionless link (e.g. ![[photo]] when the source is photo.png).
// VTN 0.1.108: a filename in prose does not constitute a second link.
// Match actual Markdown link tokens (and direct vault paths), then resolve
// the physical destination. An unresolved ambiguous link remains protected.
function vtnCleanupReferencesFile(app, doc, content, original) {
  // A filename, or even a path, in explanatory Markdown is not a link.
  // Non-Markdown structured content may refer to vault paths in string fields.
  if(doc.extension.toLowerCase()!=='md' &&
      vtnCleanupTextIncludes(content,original.path)) return true;
  const tokens=/!?\[\[([^\]\r\n]+)\]\]|!?\[[^\]\r\n]*\]\((<[^>\r\n]*>|(?:\\.|[^()\s])+)\)/g;
  let match;
  while((match=tokens.exec(content))){
    const raw=vtnAssetLinkPath(match[1] || match[2].replace(/^<|>$/g,''));
    if (!raw) continue;
    let resolved=null;
    try {resolved=app.metadataCache?.getFirstLinkpathDest?.(raw,doc.path);}catch(_){}
    if(resolved===original) return true;
    if(resolved instanceof TFile) continue; // link belongs to another file
    const basename=raw.split('/').pop();
    if(basename===original.name || basename===original.basename ||
       raw===original.path) return true; // ambiguous: do not delete
  }
  // Encoded non-Markdown links and raw paths can appear in Canvas, HTML,
  // CSS or proprietary text; do not claim they are definitely unused.
  if(/\b(?:src|href|poster)\s*=|url\s*\(/i.test(content) &&
      vtnCleanupTextIncludes(content,original.name)) return true;
  return false;
}
function vtnCleanupPossibleExtensionlessLink(text, file, app=null, doc=null) {
  const basename=file?.basename;
  if (!basename || typeof text !== 'string') return false;
  const wanted=basename.normalize('NFC').toLocaleLowerCase();
  const tokens=/!?\[\[([^\]\r\n]+)\]\]|!?\[[^\]\r\n]*\]\((<[^>\r\n]*>|(?:\\.|[^()\s])+)/g;
  let match;
  while ((match=tokens.exec(text))) {
    const raw=vtnAssetLinkPath(match[1] || match[2].replace(/^<|>$/g,''));
    if (!raw || raw.split('/').pop().normalize('NFC').toLocaleLowerCase() !== wanted) continue;
    let resolved=null;
    try {resolved=app?.metadataCache?.getFirstLinkpathDest?.(raw,doc?.path);}catch(_){}
    if(resolved instanceof TFile && resolved!==file) continue;
    return true; // unresolved/ambiguous or a real original reference
  }
  return false;
}
async function vtnCleanupOriginals(app, preview, copiedDigests) {
  const result = {trashed:[],retained:[]};
  const rows = preview.rows.filter(r => r.copy);
  if (!rows.length) return result;
  const keepAll = reason => {
    for (const row of rows) result.retained.push({path:row.source.path,reason});
    return result;
  };
  if (typeof app.vault.trash !== 'function' || typeof app.vault.getFiles !== 'function' ||
      typeof app.vault.getMarkdownFiles !== 'function')
    return keepAll(uiText("ui.for-the-complete-security-check-obsidian-functions-are-missing"));
  try {
    const noteNow = await app.vault.read(preview.note);
    const expected = vtnAssetApplyEdits(preview.text,preview.edits);
    if (noteNow !== expected || vtnAssetEditorGuard(app,preview.note.path,expected).issue)
      return keepAll(uiText("ui.the-shifted-note-has-changed-during-the-assignment"));
    const inventory=app.vault.getFiles();
    const markdown=app.vault.getMarkdownFiles();
    if (!Array.isArray(inventory) || !Array.isArray(markdown) ||
        markdown.length !== inventory.filter(f => f instanceof TFile && f.extension.toLowerCase()==='md').length ||
        markdown.some(f => !inventory.includes(f)))
      return keepAll(uiText("ui.the-vault-file-index-is-incomplete"));
    const textFiles=inventory.filter(f => f instanceof TFile && VTN_CLEANUP_TEXT_TYPES.has(f.extension.toLowerCase()));
    const evidence=new Map(rows.map(row=>[row.source.path,null]));
    const snapshot=inventory.map(f=>[f,f.path,f.stat?.mtime,f.stat?.size]);
    // Dirty editors may contain links not yet present on disk.
    const open=app.workspace?.getLeavesOfType?.('markdown');
    if (!Array.isArray(open)) return keepAll(uiText("ui.opened-editors-could-not-be-checked"));
    for (const leaf of open) {
      const view=leaf?.view;
      if (!(view?.file instanceof TFile) || !view.file.path.endsWith('.md')) continue;
      if (typeof view.editor?.getValue !== 'function' ||
          view.editor.getValue() !== await app.vault.read(view.file))
        return keepAll(uiText("ui.an-open-note-contains-unsaved-changes"));
    }
    for (const doc of textFiles) {
      if (!Number.isSafeInteger(doc.stat?.size) || doc.stat.size > 8*1024*1024)
        return keepAll(uiText("ui.text-file-not-fully-verifiable", [doc.path]));
      const content=await app.vault.read(doc);
      for (const row of rows) {
        if (evidence.get(row.source.path)) continue;
        if (doc === preview.note) {
          // The moved note now intentionally refers to the new file, which
          // commonly has the same basename. Detect remaining explicit old paths.
          if (vtnCleanupTextIncludes(content,row.source.path))
            evidence.set(row.source.path,uiText("ui.old-file-path-still-included-in", [doc.path]));
          continue;
        }
        if (vtnCleanupReferencesFile(app,doc,content,row.source) ||
            vtnCleanupPossibleExtensionlessLink(content,row.source,app,doc))
          evidence.set(row.source.path,uiText("ui.further-linkage-in", [doc.path]));
      }
      // The just-moved note's final saved text was verified above and its old
      // paths were checked directly. Obsidian may not yet have indexed the new
      // path: requiring its metadata cache here would falsely retain *all*
      // old assets. Only OTHER notes need this independent cache cross-check.
      if (doc !== preview.note && doc.extension.toLowerCase()==='md') {
        const cache=app.metadataCache?.getFileCache?.(doc);
        // An Obsidian CachedMetadata object is allowed to omit both arrays
        // when the note contains no parsed links. 0.1.18 misclassified this
        // normal state as an incomplete index and kept *all* originals.
        // Truly missing caches or malformed non-array values remain unsafe.
        if (!cache ||
            (cache.links != null && !Array.isArray(cache.links)) ||
            (cache.embeds != null && !Array.isArray(cache.embeds)) ||
            (cache.frontmatterLinks != null && !Array.isArray(cache.frontmatterLinks)))
          return keepAll(uiText("ui.metadata-for-is-not-complete", [doc.path]));
        for (const entry of [...(cache.links||[]),...(cache.embeds||[]),...(cache.frontmatterLinks||[])]) {
          for(const row of rows) {
            if (doc === preview.note || evidence.get(row.source.path)) continue;
            const name=vtnAssetLinkPath(entry?.link);
            if (!name) continue;
            // CachedMetadata can lag behind a recent move/rewrite. Only a
            // source-backed link present in the current saved text counts.
            const range=entry?.position;
            const start=range?.start?.offset, end=range?.end?.offset;
            const verified=Number.isInteger(start) && Number.isInteger(end) &&
              start>=0 && end>start && end<=content.length &&
              content.slice(start,end).includes(entry.link);
            if (!verified) continue;
            let resolved;
            try { resolved=app.metadataCache.getFirstLinkpathDest(name,doc.path); } catch (_) { resolved=null; }
            if (resolved === row.source) evidence.set(row.source.path,uiText("ui.another-link-in", [doc.path]));
          }
        }
      }
    }
    const afterInventory=app.vault.getFiles();
    if (!Array.isArray(afterInventory) || afterInventory.length !== snapshot.length ||
        snapshot.some(([f,path,mtime,size]) => !afterInventory.includes(f) || f.path!==path ||
          f.stat?.mtime!==mtime || f.stat?.size!==size))
      return keepAll(uiText("ui.during-the-reference-check-files-have-changed"));
    for (const row of rows) {
      const original=row.source, path=original.path;
      const retain=reason=>result.retained.push({path,reason});
      const extension=original.extension.toLowerCase();
      if (!vnVtnOwnedMoveSource(app,preview.oldNotePath,path)) {
        retain(uiText("ui.foreign-source-or-central-attachment-folder-original-remains"));continue;
      }
      if (evidence.get(path)) {retain(evidence.get(path));continue;}
      // Files in a verified note-local attachment directory are not
      // restricted to a handful of media extensions. This also handles ZIP,
      // DMG, JPL and other explicitly linked binary packages. Protect actual
      // native documents/system files and all non-owned paths instead.
      if (['md','base','canvas'].includes(extension) || path.split('/').includes('.obsidian') ||
          path.split('/').includes('.trash') || protectionFor(app)?.covers(path)) {
        retain(uiText("ui.file-type-or-protected-path-is-not-automatically-cleaned"));continue;
      }
      try {
        if (app.vault.getAbstractFileByPath(path)!==original ||
            original.stat?.size!==row.size || original.stat?.mtime!==row.mtime)
          throw new Error(uiText("ui.original-file-has-been-modified"));
        const copy=app.vault.getAbstractFileByPath(row.target);
        if (!(copy instanceof TFile) || await vtnAssetSHA(await app.vault.readBinary(copy))!==copiedDigests.get(path))
          throw new Error(uiText("ui.the-new-attachment-copy-could-no-longer-be-verified"));
        const source=await app.vault.readBinary(original);
        if (source.byteLength!==row.size || await vtnAssetSHA(source)!==copiedDigests.get(path))
          throw new Error(uiText("ui.original-file-no-longer-matches-the-copy"));
        if (await app.vault.read(preview.note)!==expected ||
            vtnAssetEditorGuard(app,preview.note.path,expected).issue)
          throw new Error(uiText("ui.the-note-or-its-editor-has-changed"));
        // A changed or newly introduced Markdown/Canvas reference invalidates
        // the earlier whole-vault scan. Retain rather than racing a write.
        const now=app.vault.getFiles();
        if (!Array.isArray(now) || now.length!==snapshot.length ||
            snapshot.some(([f,p,m,size])=>!now.includes(f)||f.path!==p||f.stat?.mtime!==m||f.stat?.size!==size))
          throw new Error(uiText("ui.vault-files-have-been-modified-since-the-reference-check"));
        await app.vault.trash(original,false); // Local, reversible Obsidian trash.
        result.trashed.push(path);
        // The deliberate trash event changed inventory; update the expected
        // snapshot so subsequent originals can still be examined safely.
        const idx=snapshot.findIndex(x=>x[0]===original);
        if(idx!==-1)snapshot.splice(idx,1);
      } catch(error) {retain(error?.message||String(error));}
    }
    return result;
  } catch(error) {return keepAll(error?.message||String(error));}
}

async function vtnApplyNoteAssets(app, preview, recovery) {
  // Copies and rewritten links must be fully verified before any cleanup.
  const fresh=await vtnPrepareNoteAssets(app,preview.note.path,recovery);
  if(fresh.signature!==preview.signature || fresh.note!==preview.note || fresh.editorView!==preview.editorView)
    throw new Error(uiText("ui.note-attachments-or-destination-have-changed-since-the-preview"));
  const copyRows=fresh.rows.filter(row=>row.copy), bytes=new Map(), digests=new Map();
  for(const row of copyRows) {
    const buffer=await app.vault.readBinary(row.source);
    if(buffer.byteLength!==row.size || row.source.stat.size!==row.size || row.source.stat.mtime!==row.mtime)
      throw new Error(uiText("ui.attachment-modified-during-test", [row.source.path]));
    bytes.set(row.source.path,buffer);
    digests.set(row.source.path,await vtnAssetSHA(buffer));
  }
  const recheck=await vtnPrepareNoteAssets(app,preview.note.path,recovery);
  if(recheck.signature!==preview.signature || recheck.editorView!==preview.editorView)
    throw new Error(uiText("ui.the-preview-is-now-obsolete"));
  let created=[];
  try {
    if (copyRows.length && preview.folder && !app.vault.getAbstractFileByPath(preview.folder)) {
      if(await app.vault.adapter.exists(preview.folder))throw new Error(uiText("ui.attachment-folder-now-occupied"));
      await app.vault.createFolder(preview.folder);
    }
    for(const row of copyRows) {
      if(app.vault.getAbstractFileByPath(row.source.path)!==row.source ||
         row.source.stat.size!==row.size || row.source.stat.mtime!==row.mtime ||
         await app.vault.adapter.exists(row.target))throw new Error(uiText("ui.attachment-or-destination-now-changed", [row.target]));
      const newFile=await app.vault.createBinary(row.target,bytes.get(row.source.path));
      created.push(row.target);
      if(!isVaultFile(newFile) || newFile.path!==row.target ||
         await vtnAssetSHA(await app.vault.readBinary(newFile))!==digests.get(row.source.path))
        throw new Error(uiText("ui.copied-attachment-could-not-be-verified", [row.target]));
    }
    const saved=await app.vault.read(preview.note);
    const guard=vtnAssetEditorGuard(app,preview.note.path,preview.text);
    if(saved!==preview.text || guard.issue || guard.view!==preview.editorView)
      throw new Error(guard.issue || uiText("ui.the-note-was-changed-during-copying"));
    const after=vtnAssetApplyEdits(preview.text,preview.edits);
    if(guard.view){
      const editor=guard.view.editor;
      for(const edit of preview.edits){
        if(editor.getValue().slice(edit.start,edit.end)!==edit.old)throw new Error(uiText("ui.editor-link-position-changed"));
        editor.replaceRange(edit.replacement,editor.offsetToPos(edit.start),editor.offsetToPos(edit.end));
      }
      if(editor.getValue()!==after)throw new Error(uiText("ui.editor-change-could-not-be-verified"));
      await guard.view.save();
      if(await app.vault.read(preview.note)!==after)throw new Error(uiText("ui.the-editor-change-could-not-be-stored-reliably"));
    }else{
      if(typeof app.vault.process!=='function')throw new Error(uiText("ui.the-nuclear-note-update-is-not-available"));
      await app.vault.process(preview.note,current=>{
        if(current!==preview.text)throw new Error(uiText("ui.note-changed-since-the-preview-links-not-overwritten"));
        return vtnAssetApplyEdits(current,preview.edits);
      });
    }
    // Cleanup failures never undo verified copies or link changes. An original
    // is retained if use elsewhere cannot be excluded beyond reasonable doubt.
    const cleanup = await vtnCleanupOriginals(app,preview,digests);
    return {count:copyRows.length, links:preview.edits.length,...cleanup};
  } catch(error) {
    // Intentional: no cleanup of files on a partial failure. Creating extras
    // is safer than deleting a file which another user/plugin may have used.
    const detail=created.length ? uiText("ui.already-copied-originals-unchanged", {0: (created.join(' · '))}) : '';
    throw new Error((error?.message||String(error))+detail);
  }
}
class VaultTreeMoveModal extends Modal {
  constructor(app, plugin, path, sourceView = null, initialTargetPath = null) {
    super(app);
    this.plugin = plugin;
    this.originalPath = path;
    this.sourceView = sourceView;
    this.initialTargetPath = initialTargetPath;
    this.selectedFolder = null;
    this.expandedFolders = new Set(['']);
    this.searchCollapsedFolders = new Set();
    this.working = false;
    this.closedForAudit = false;
    this.invalidated = false;
    this.diskReady = false;
  }

  onOpen() {
    const source = this.app.vault.getAbstractFileByPath(this.originalPath);
    const snapshot = vtnTrashSnapshot(source);
    if (!snapshot) { new Notice(uiText("ui.the-item-is-no-longer-available-or")); this.close(); return; }
    if (typeof this.app.fileManager?.renameFile !== 'function') {
      new Notice(uiText("ui.obsidian-s-safe-move-operation-is-unavailable")); this.close(); return;
    }
    this.source = source;
    this.snapshot = snapshot;
    this.references = vtnKnownExternalReferences(this.app.metadataCache, snapshot);
    if (this.initialTargetPath !== null) {
      const target = this.initialTargetPath
        ? this.app.vault.getAbstractFileByPath(this.initialTargetPath) : this.app.vault.getRoot();
      if (!vtnMoveDestinationProblem(this.app, source, target)) {
        this.selectedFolder = target;
        for (const path of ancestorFolders(vtnFolderPath(target), true)) this.expandedFolders.add(path);
      }
    }
    const isFolder = snapshot.isFolder;
    this.contentEl.replaceChildren();
    this.contentEl.classList.add('vtn-move-dialog', 'vtn-move-entry-dialog');
    this.contentEl.appendChild(node('h3', 'vtn-new-folder-title', isFolder ? uiText("ui.move-the-folder") : uiText("ui.move-the-file")));
    const paths = node('div', 'vtn-move-paths');
    paths.append(node('p', 'vtn-new-folder-location', uiText("ui.source", {0:snapshot.path})));
    this.selectedLabel = node('p', 'vtn-move-selected');
    this.selectedLabel.setAttribute('role', 'status');
    paths.append(this.selectedLabel);
    this.contentEl.append(paths);
    this.refreshDestination();

    if (isMarkdownFile(source)) {
      this.contentEl.append(node('p', 'vtn-move-info',
        uiText("ui.when-moved-the-attachments-are-automatically-transferred")));
    } else if (isFolder || this.references.sources.length || !this.references.available) {
      this.contentEl.append(node('p', 'vtn-move-info', uiText("move.checkLinks")));
    }

    const label = node('label', 'vtn-new-folder-label', this.initialTargetPath === null
      ? uiText("ui.select-the-destination-folder") : uiText("move.chooseAnother"));
    this.searchInput = node('input', 'vtn-new-folder-input vtn-move-search');
    this.searchInput.type = 'search';
    this.searchInput.placeholder = uiText("ui.search-folder-names-or-paths");
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    this.searchInput.id = `vtn-move-search-${++accessibleId}`;
    label.htmlFor = this.searchInput.id;
    this.contentEl.append(label, this.searchInput);
    this.targetList = node('div', 'vtn-move-target-list');
    this.targetList.setAttribute('role', 'group');
    this.targetList.setAttribute('aria-label', uiText("ui.destination-folder"));
    this.contentEl.appendChild(this.targetList);
    this.searchInput.addEventListener('input', () => { this.searchCollapsedFolders.clear(); this.renderTargets(); });
    if (isFolder) {
      this.auditStatusEl = node('p', 'vtn-trash-caution', uiText("ui.check-the-source-folder-for-hidden-files"));
      this.contentEl.appendChild(this.auditStatusEl);
    }
    if (isFolder || this.references.sources.length || !this.references.available) {
      const acknowledgeLabel = node('label', 'vtn-trash-acknowledgment');
      this.acknowledge = node('input');
      this.acknowledge.type = 'checkbox';
      acknowledgeLabel.append(this.acknowledge, node('span', '', uiText("ui.i-checked-the-affected-files-and-possible")));
      this.contentEl.appendChild(acknowledgeLabel);
      this.acknowledge.addEventListener('change', () => this.refreshButton());
    }
    this.errorEl = node('p', 'vtn-new-folder-error');
    this.errorEl.setAttribute('role', 'alert');
    this.errorEl.hidden = true;
    this.contentEl.appendChild(this.errorEl);
    const footer = node('div', 'vtn-move-footer');
    this.confirmPrompt = node('p', 'vtn-move-confirm', uiText("move.confirm"));
    footer.append(this.confirmPrompt);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    this.moveButton = node('button', 'mod-cta vtn-new-folder-submit', uiText("ui.move"));
    this.moveButton.type = 'button';
    this.moveButton.disabled = true;
    this.moveButton.addEventListener('click', () => { void this.moveTarget(); });
    actions.append(cancel, this.moveButton);
    footer.append(actions);
    this.contentEl.append(footer);
    this.renderTargets();
    if (isFolder) void this.prepareDiskAudit();
    else { this.diskReady = true; this.refreshButton(); }
    this.searchInput.focus();
  }

  // Once the user has confirmed the combined note/asset operation, closing
  // the window must not silently cancel the attachment half of the move.
  close() { if (!this.working) super.close(); }
  onClose() { this.closedForAudit = true; }

  renderTargets() {
    // Mirror VN's folder picker: only expanded branches are rendered. Search
    // preserves the hierarchy by revealing matching paths and their ancestors.
    const query = normalizeSearch(this.searchInput.value);
    const root = this.app.vault.getRoot();
    const folders = [root, ...this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f !== root && f.parent)];
    const byPath = new Map(folders.map(folder => [vtnFolderPath(folder), folder]));
    const visibleForSearch = new Set();
    const searchParents = new Set();
    let matchCount = 0;
    if (query) {
      for (const folder of folders) {
        const path = vtnFolderPath(folder);
        if (!normalizeSearch(path || uiText("ui.root-vault-location")).includes(query)) continue;
        matchCount++;
        let current = folder;
        while (current instanceof TFolder) {
          const key = vtnFolderPath(current);
          visibleForSearch.add(key);
          if (current !== folder) searchParents.add(key);
          current = current.parent;
        }
        visibleForSearch.add('');
      }
    }
    this.targetList.replaceChildren();
    this.targetList.setAttribute('role', 'tree');
    if (query) this.targetList.appendChild(node('p', 'vtn-move-result-count',
      uiText("ui.suitable-folders", {0: (matchCount)})));
    if (query && !matchCount) {
      this.targetList.appendChild(node('p', 'vtn-move-empty', uiText("ui.no-suitable-folders")));
      return;
    }
    const collateFolders = (a, b) => collator.compare(a.name, b.name);
    // Cap DOM creation for very large Vaults, without silently selecting an
    // invisible folder. Existing modal preflight remains authoritative.
    let created = 0;
    const maxRows = 300;
    const walk = (folder, depth) => {
      if (created >= maxRows) return;
      const path = vtnFolderPath(folder);
      if (query && !visibleForSearch.has(path)) return;
      const children = (folder.children || []).filter(child => child instanceof TFolder &&
        byPath.get(vtnFolderPath(child)) === child).sort(collateFolders);
      const open = !this.searchCollapsedFolders.has(path) && (this.expandedFolders.has(path) || Boolean(query && searchParents.has(path)));
      const problem = vtnMoveDestinationProblem(this.app, this.source, folder);
      const row = node('button', 'vtn-move-target');
      row.type = 'button';
      row.style.setProperty('--vtn-folder-depth', String(depth));
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-selected', String(this.selectedFolder === folder));
      row.setAttribute('aria-label', `${path || uiText("ui.root-vault-location")}${problem ? ` – ${problem}` : ''}`);
      if (children.length) row.setAttribute('aria-expanded', String(open));
      if (this.selectedFolder === folder) row.classList.add('is-selected');
      // A non-selectable folder (e.g. source parent) remains clickable so its
      // valid descendants can still be reached.
      if (problem) row.classList.add('is-unavailable');
      const glyph = node('span', 'vtn-move-target-icon');
      setIcon(glyph, path ? (open ? 'folder-open' : 'folder') : 'hard-drive');
      glyph.setAttribute('aria-hidden', 'true');
      const name = node('span', 'vtn-move-target-name', path ? folder.name : uiText("ui.vault-origin-folder"));
      row.append(glyph, name);
      created++;
      row.addEventListener('click', () => {
        if (this.working || this.invalidated) return;
        const scrollTop = this.targetList.scrollTop;
        if (!problem) {
          this.selectedFolder = folder;
          this.refreshDestination();
          this.errorEl.hidden = true;
        } else if (problem === uiText("attachments.ordinaryFileTarget")) {
          this.showError(problem);
        }
        if (children.length) {
          if (query) {
            if (open) this.searchCollapsedFolders.add(path);
            else this.searchCollapsedFolders.delete(path);
          } else if (this.expandedFolders.has(path)) this.expandedFolders.delete(path);
          else this.expandedFolders.add(path);
        }
        this.renderTargets();
        // Keep the previously clicked row in view, without jumping to the top
        // whenever the user opens a branch in a long directory tree.
        this.targetList.scrollTop = scrollTop;
        this.refreshButton();
      });
      this.targetList.appendChild(row);
      if (open && children.length) for (const child of children) walk(child, depth + 1);
    };
    walk(root, 0);
    if (created >= maxRows) this.targetList.appendChild(node('p','vtn-move-result-count',
      uiText("ui.very-many-folders-please-use-the-search")));
  }

  async prepareDiskAudit() {
    try {
      this.diskAudit = await vtnDiskAudit(this.app, this.source);
      if (this.closedForAudit) return;
      if (this.app.vault.getAbstractFileByPath(this.originalPath) !== this.source ||
          vtnTrashSnapshot(this.source)?.signature !== this.snapshot.signature)
        throw new Error(uiText("ui.the-source-folder-was-changed-during-the-test"));
      const hidden = this.diskAudit.hidden;
      this.auditStatusEl.textContent = hidden.length
        ? uiText("ui.additional-hidden-file-system-entries-are-also", {0: (hidden.length), 1: (hidden.slice(0, 5).join(' · ')), 2: (hidden.length > 5 ? ' · …' : '')})
        : uiText("ui.file-system-matching-completed-no-other-hidden");
      if (hidden.length) this.auditStatusEl.classList.add('vtn-trash-warning');
      this.diskReady = true;
      this.refreshButton();
    } catch (error) {
      if (this.closedForAudit) return;
      this.auditStatusEl.textContent = uiText("ui.the-safety-check-failed-the-move-is");
      this.showError(error?.message || String(error), true);
    }
  }

  refreshDestination() {
    this.selectedLabel.textContent = uiText("ui.destination", {0:this.selectedFolder
      ? vtnFolderPath(this.selectedFolder) || uiText("ui.root-vault-location")
      : '—'});
  }

  refreshButton() {
    if (!this.moveButton) return;
    this.moveButton.disabled = this.working || this.invalidated || !this.diskReady ||
      !this.selectedFolder || Boolean(this.acknowledge && !this.acknowledge.checked);
    this.confirmPrompt.hidden = !this.selectedFolder || this.working || this.invalidated;
  }

  showError(message, blocking = false) {
    if (blocking) this.invalidated = true;
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
    this.refreshButton();
  }

  async moveTarget() {
    if (this.working || this.invalidated || !this.diskReady || !this.selectedFolder ||
        (this.acknowledge && !this.acknowledge.checked)) return;
    if (this.plugin.moveInProgress) {
      this.showError(uiText("ui.another-shifting-operation-is-already-running"));
      return;
    }
    this.plugin.moveInProgress = true;
    this.working = true;
    this.refreshButton();
    const buttonLabel = this.moveButton.textContent;
    this.moveButton.textContent = uiText("ui.moving-note-and-attachments");
    let fileManagerCalled = false;
    let movedPath = null;
    let attachmentRecovery = null;
    let assetResult = null;
    let assetError = null;
    try {
      const useAssets = isMarkdownFile(this.source);
      const savedSnapshot = await vtnFlushPendingMoveEditor(this.app, this.source,
        this.snapshot, useAssets);
      const moveSnapshot = savedSnapshot || this.snapshot;
      const moveReferences = savedSnapshot
        ? vtnKnownExternalReferences(this.app.metadataCache, moveSnapshot) : this.references;
      if (savedSnapshot && (moveReferences.available !== this.references.available ||
          JSON.stringify(moveReferences.sources) !== JSON.stringify(this.references.sources)))
        throw new Error(uiText("ui.the-incoming-links-have-changed-since-the-opening-of"));
      const path = await vtnMovePreflight(this.app, this.source, this.selectedFolder,
        moveSnapshot, this.diskAudit, moveReferences);
      // All supported outgoing attachment references must be captured while
      // their relative paths still resolve from the ORIGINAL note location.
      // A failed capture aborts before any file move.
      if (useAssets) {
        const oldText = await this.app.vault.read(this.source);
        const editorState = vtnAssetEditorGuard(this.app, this.source.path, oldText);
        if (editorState.issue) throw new Error(editorState.issue);
        attachmentRecovery = vtnCaptureNoteAssets(this.app, this.source, oldText);
        if (vtnTrashSnapshot(this.source)?.signature !== moveSnapshot.signature ||
            await this.app.vault.read(this.source) !== oldText)
          throw new Error(uiText("ui.note-changed-during-attachment-check-please-reopen-dialog"));
      }
      if (this.closedForAudit) return;
      assertOrdinaryFileTarget(this.app,path,this.source.path);
      fileManagerCalled = true;
      await this.app.fileManager.renameFile(this.source, path);
      movedPath = path;
      // NO second modal: the user's one confirmation authorizes the full
      // operation. Keep the same dialog and move lock until copying and link
      // rewriting have finished. Dismissing the window cannot skip this step.
      if (attachmentRecovery?.records.length) {
        this.moveButton.textContent = uiText("ui.copying-attachments-and-updating-links");
        try {
          const preview = await vtnPrepareNoteAssets(this.app, movedPath, attachmentRecovery);
          assetResult = await vtnApplyNoteAssets(this.app, preview, attachmentRecovery);
        } catch (error) {
          assetError = error;
          console.error('[Vault Tree Navigator] Anhangzuordnung nach Notizverschiebung fehlgeschlagen:', error);
        }
      }
    } catch (error) {
      console.error('[Vault Tree Navigator] Verschieben fehlgeschlagen:', error);
      const prefix = fileManagerCalled
        ? uiText("ui.obsidian-is-reporting-an-error-the-item")
        : uiText("ui.move-cancelled");
      if (!this.closedForAudit) this.showError(`${prefix} ${error?.message || String(error)}`);
      else if (fileManagerCalled) new Notice(uiText("ui.pkm-suite-obsidian-reported-a-move-error"), 10000);
    } finally {
      this.plugin.moveInProgress = false;
      this.working = false;
      this.moveButton.textContent = buttonLabel;
      if (!this.closedForAudit) this.refreshButton();
    }
    if (movedPath === null) return;
    // A view-refresh error must not conceal a verified filesystem move.
    try { this.plugin.revealMovedEntry(movedPath, this.snapshot.isFolder, this.sourceView); }
    catch (error) { console.error('[Vault Tree Navigator] Nachführung der Baumansicht fehlgeschlagen:', error); }
    if (assetError) {
      // Do not claim a complete move; don't delete any old attachments. Keep
      // the dialog open, naming the exact remaining manual recovery step.
      this.invalidated = true;
      this.showError(uiText("ui.the-note-was-moved-to-but-its", {0: (movedPath), 1: (assetError?.message || String(assetError))}), true);
      new Notice(uiText("ui.pkm-suite-the-note-was-moved-but"), 10000);
      return;
    }
    if (assetResult) {
      const retained = assetResult.retained.length;
      new Notice(uiText("ui.pkm-suite-note-moved-attachments-copied-unused", {0: (assetResult.count), 1: (assetResult.trashed.length)}), 7500);
      if (retained) {
        // Shared attachments are not an error. They cannot be removed without
        // breaking the other notes. Keep the summary human-readable rather
        // than displaying a large red traceback-like path list.
        const otherLinks = assetResult.retained.filter(row=>
          /Verknüpfung|weitere Verwendung|Weiterer Link/i.test(row.reason)).length;
        const unexpected=retained-otherLinks;
        if(unexpected) {
          const details=assetResult.retained.filter(row=>
            !/Verknüpfung|weitere Verwendung|Weiterer Link/i.test(row.reason))
            .slice(0,3).map(row=>`${row.path}: ${row.reason}`).join(' · ');
          new Notice(uiText("ui.pkm-suite-original-files-left-for-review", {0: (unexpected), 1: (details)}),12000);
        }
        if(otherLinks)new Notice(uiText("ui.pkm-suite-original-files-kept-because-other", {0: (otherLinks)}),10000);
      }
    } else {
      new Notice(uiText("ui.moved-to", {0: (this.snapshot.isFolder ? uiText("ui.folder") : uiText("ui.file")), 1: (vtnFolderPath(this.selectedFolder) || uiText("ui.root-vault-location"))}));
    }
    this.close();
  }

}

// VTN 0.1.115: When a note is trashed, its explicitly linked, verified local attachments go into local .trash as well. Do not use the
// strict move/rewrite engine here: deletion does not rewrite any link tokens.
// Other notes' assets in the same directory are never deleted by folder scan.
function vtnNoteTrashLocalAsset(app, note, file) {
  if (!isMarkdownFile(note) || !(file instanceof TFile) || !vtnAssetPathSafe(file.path)) return false;
  return vnVtnOwnedMoveSource(app,note.path,file.path) && !['md','base','canvas'].includes(file.extension.toLowerCase()) &&
    !file.path.split('/').some(part => part === '.obsidian' || part === '.trash');
}
function vtnTrashNormalizeLinkPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || /[\0\r\n]/.test(path)) return null;
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}
function vtnTrashResolveNoteLocalAsset(app, note, raw) {
  const link = vtnAssetLinkPath(raw);
  if (!link) return null;
  const parent = note.path.includes('/') ? note.path.slice(0, note.path.lastIndexOf('/')) : '';
  const paths = [];
  // Try explicit vault and note paths before a bare-name fallback.
  paths.push(vtnTrashNormalizeLinkPath(link.replace(/^\/+/, '')));
  if (!link.startsWith('/')) paths.push(vtnTrashNormalizeLinkPath(parent ? parent + '/' + link : link));
  // Obsidian wikilinks often consist of just the filename.
  const attachmentDir = attachmentFolderOrNull(app,note.path);
  if (attachmentDir && !link.includes('/')) paths.push(attachmentDir + '/' + link);
  for (const path of paths) {
    if (!path) continue;
    const file = app.vault.getAbstractFileByPath(path);
    if (vtnNoteTrashLocalAsset(app,note,file)) return file;
  }
  return null;
}
function vtnTrashNoteLinkedAssets(app, note, text) {
  const assets = new Map();
  const add = raw => {
    const file = vtnTrashResolveNoteLocalAsset(app,note,raw);
    if (file) assets.set(file.path,file);
  };
  let match;
  // Wikilinks (embeds and ordinary file links), with optional |alias or #page.
  const wiki = /!?\[\[([^\]\r\n]+)\]\]/g;
  while ((match=wiki.exec(text))) add(match[1]);
  // Markdown image/file links, including angle-bracket URLs containing spaces.
  const markdown = /!?\[[^\]\r\n]*\]\(\s*(<[^>\r\n]+>|[^\s)]+)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?\s*\)/g;
  while ((match=markdown.exec(text))) add(match[1].replace(/^<|>$/g,''));
  // HTML media links used by some imported notes.
  const html = /\b(?:src|href)\s*=\s*["']([^"'\r\n]+)["']/gi;
  while ((match=html.exec(text))) add(match[1]);
  // File-valued YAML properties can also refer to a local attachment.
  const yaml = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  if (yaml) {
    const prop = /^\s*(?:cover|image|thumbnail|banner|poster)\s*:\s*["']?([^"'\s#]+)["']?/gmi;
    while ((match=prop.exec(yaml[1]))) add(match[1]);
  }
  return [...assets.values()];
}
async function vtnTrashNoteEditorClean(app,note,text) {
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if (!Array.isArray(leaves)) return true;
  for (const leaf of leaves) {
    const view=leaf?.view;
    if (view?.file !== note && view?.file?.path !== note.path) continue;
    if (typeof view.editor?.getValue === 'function' && view.editor.getValue() !== text) return false;
  }
  return true;
}
async function vtnPlanNoteTrashAssets(app,note) {
  if (!isMarkdownFile(note)) throw new Error(uiText("ui.no-markdown-note"));
  if (typeof app.vault?.read !== 'function' || typeof app.vault?.getAbstractFileByPath !== 'function')
    throw new Error(uiText("ui.obsidian-file-access-is-not-available"));
  const text=await app.vault.read(note);
  if (!(await vtnTrashNoteEditorClean(app,note,text)))
    throw Object.assign(new Error(uiText("ui.please-save-the-changes-to-this-note-first")), {code: 'PKM_UNSAVED_NOTE'});
  const linked=vtnTrashNoteLinkedAssets(app,note,text);
  const candidates=[];
  const retained=[];
  const resolved=app.metadataCache?.resolvedLinks;
  const ownerMap=app[EXCLUSIVE_ASSET_COORDINATOR_KEY];
  const liveOtherReferences=new Set();
  // A second note may contain an UNSAVED pasted asset link. Inspect its live
  // editor before trashing the old owner's file; the saved ownership map
  // cannot yet know about that new reference.
  for(const leaf of app.workspace?.getLeavesOfType?.('markdown') || []) {
    const other=leaf?.view?.file, editor=leaf?.view?.editor;
    if(!(other instanceof TFile) || other.path===note.path || other.extension.toLowerCase()!=='md' ||
       typeof editor?.getValue!=='function')continue;
    try {
      for(const ref of exclusiveReferences(app,other,editor.getValue()))
        liveOtherReferences.add(ref.file.path);
    } catch(error) {
      console.warn('[VTN] Fremdeditor-Asset-Prüfung nicht möglich:',other.path,error);
    }
  }
  // Never rely on a partially built ownership map during startup. Deletion
  // of the NOTE must remain possible even if the scan fails; in that case
  // retain unverified attachments rather than deleting someone else's copy.
  if(ownerMap && !ownerMap.ready)await ownerMap.initialScan;
  for (const file of linked) {
    const knownOwners=ownerMap?.ready ? ownerMap.index.get(file.path) : null;
    const sharedByScan=knownOwners && [...knownOwners].some(path=>path!==note.path);
    const sharedByObsidian=resolved && typeof resolved==='object' &&
      Object.entries(resolved).some(([source,dest])=>source!==note.path &&
        dest && Number(dest[file.path])>0);
    if(sharedByScan || sharedByObsidian || liveOtherReferences.has(file.path) ||
       (ownerMap && !ownerMap.ready)) {
      retained.push({path:file.path,reason:uiText("ui.reference-from-further-note-or-not-fully-verifiable")});
      continue;
    }
    candidates.push({file,path:file.path,mtime:file.stat?.mtime,size:file.stat?.size});
  }
  return {note,notePath:note.path,text,candidates,retained,linked:linked.length};
}

// Explicit deletion respects the native policy; referring notes are not rewritten. The same confirmation applies to context menu and search.
class VaultTreeTrashModal extends Modal {
  constructor(app, path) {
    super(app);
    this.originalPath = path;
    this.deletion = nativeDeletion(app);
    this.working = false;
  }

  onOpen() {
    const target = this.app.vault.getAbstractFileByPath(this.originalPath);
    const snapshot = vtnTrashSnapshot(target);
    if (!snapshot) {
      new Notice(uiText("ui.the-folder-or-file-is-no-longer-2"));
      this.close(); return;
    }
    if (typeof this.app.fileManager?.trashFile !== 'function') {
      new Notice(uiText("ui.obsidian-s-trash-operation-is-unavailable"));
      this.close(); return;
    }
    this.target = target;
    this.snapshot = snapshot;
    this.references = vtnKnownExternalReferences(this.app.metadataCache, snapshot);
    this.contentEl.replaceChildren();
    this.contentEl.appendChild(node('h3', 'vtn-new-folder-title',
      snapshot.isFolder ? uiText("ui.delete-folders") : uiText("ui.delete-the-file")));
    this.contentEl.appendChild(node('p', 'vtn-new-folder-location', uiText("ui.path-2", {0: (snapshot.path)})));
    if (snapshot.isFolder) {
      const innerFolders = snapshot.folders - 1;
      this.contentEl.appendChild(node('p', 'vtn-trash-summary',
        uiText("ui.affected-subfolders-notes-and-other-files-e", {0: (innerFolders), 1: (snapshot.notes), 2: (snapshot.attachments)})));
    } else {
      this.contentEl.appendChild(node('p', 'vtn-trash-summary',
        isMarkdownFile(target) ? uiText("ui.affected-1-note") : uiText("ui.affected-1-file-attachment")));
    }
    const count = this.references.sources.length;
    if (!isMarkdownFile(target) && count) {
      this.contentEl.appendChild(node('p', 'vtn-trash-warning',
        uiText("ui.obsidian-s-link-index-found-other-note", {0: (count), 1: (count === 1 ? '' : uiText('grammar.pluralSuffix.en'))})));
      this.contentEl.appendChild(node('p', 'vtn-trash-references',
        uiText("ui.examples", {0: (this.references.sources.slice(0, 6).join(' · ')), 1: (count > 6 ? ` · … (+${count - 6})` : '')})));
    } else if (!isMarkdownFile(target) && !this.references.available) {
      this.contentEl.appendChild(node('p', 'vtn-trash-warning',
        uiText("ui.the-obsidian-link-index-is-not-available")));
    } else if (!isMarkdownFile(target)) {
      this.contentEl.appendChild(node('p', 'vtn-trash-references',
        uiText("ui.in-the-current-obsidian-link-index-no")));
    }
    // For a single note, do not bury the ordinary trash action under a
    // whole-vault reference warning. It is not an ownership proof.
    if (snapshot.isFolder) this.contentEl.appendChild(node('p', 'vtn-trash-caution',
      uiText("ui.vtn-does-not-automatically-remove-shortcuts-in")));
    if (!snapshot.isFolder && isMarkdownFile(target)) {
      this.assetAuditStatusEl = node('p', 'vtn-trash-summary', uiText("ui.check-linked-files-from-the-neighboring-assets"));
      this.contentEl.appendChild(this.assetAuditStatusEl);
    }
    this.contentEl.appendChild(node('p', 'vtn-trash-destination',
      this.deletion.destination));
    if (snapshot.isFolder) {
      this.auditStatusEl = node('p', 'vtn-trash-caution', uiText("ui.check-all-directory-entries-on-the-data"));
      this.contentEl.appendChild(this.auditStatusEl);
    }

    const requireAcknowledgment = snapshot.isFolder || (!isMarkdownFile(target) && (count > 0 || !this.references.available));
    if (requireAcknowledgment) {
      const label = node('label', 'vtn-trash-acknowledgment');
      this.acknowledge = node('input');
      this.acknowledge.type = 'checkbox';
      label.append(this.acknowledge, node('span', '', uiText("ui.i-checked-the-affected-files-and-possible")));
      this.contentEl.appendChild(label);
    }
    this.errorEl = node('p', 'vtn-new-folder-error');
    this.errorEl.hidden = true;
    this.errorEl.setAttribute('role', 'alert');
    this.contentEl.appendChild(this.errorEl);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', 'vtn-new-folder-cancel', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => { if (!this.working) this.close(); });
    this.trashButton = node('button', 'mod-warning vtn-trash-submit', this.deletion.action);
    this.trashButton.type = 'button';
    this.trashButton.disabled = Boolean(this.acknowledge) || snapshot.isFolder || isMarkdownFile(target);
    this.trashButton.addEventListener('click', () => { void this.trashTarget(); });
    if (this.acknowledge) this.acknowledge.addEventListener('change', () => {
      this.trashButton.disabled = !this.acknowledge.checked || this.working || this.invalidated || (snapshot.isFolder && !this.diskAudit) || (isMarkdownFile(target) && !this.assetAudit);
    });
    actions.append(cancel, this.trashButton);
    this.contentEl.appendChild(actions);
    if (snapshot.isFolder) void this.prepareDiskAudit();
    else if (isMarkdownFile(target)) void this.prepareNoteAssetAudit();
  }

  onClose() { this.closedForAudit = true; }

  async prepareNoteAssetAudit() {
    try {
      const audit = await vtnPlanNoteTrashAssets(this.app, this.target);
      if (this.closedForAudit) return;
      this.assetAudit = audit;
      const count = audit.candidates.length;
      const retained = audit.retained.length;
      const parts = [uiText("ui.move-the-note-and-its-assets-file", {0: (count), 1: (count===1?'':uiText('grammar.pluralSuffix.en'))})];
      if (retained) parts.push(uiText("ui.already-received-file-linked-elsewhere", [retained, retained===1?' bleibt':'en bleiben']));
      this.assetAuditStatusEl.textContent = parts.join(' ');
      if (retained) this.assetAuditStatusEl.title = audit.retained.map(r => `${r.path}: ${r.reason}`).join('\n');
      this.trashButton.disabled = Boolean(this.acknowledge && !this.acknowledge.checked);
    } catch (error) {
      if (this.closedForAudit) return;
      // A broken asset lookup must not prevent the user deleting their note.
      // With an incomplete plan, keep attachments and allow note-only trash.
      // Never discard an unsaved note without an explicit save first.
      if (error?.code === 'PKM_UNSAVED_NOTE') {
        this.assetAuditStatusEl.textContent = uiText("ui.save-the-note-first");
        this.showError(error.message);
        return;
      }
      this.assetAudit = {note:this.target,notePath:this.target.path,text:null,candidates:[],retained:[],linked:0,partial:true};
      this.assetAuditStatusEl.textContent = uiText("ui.could-not-check-the-attachments-you-can");
      console.warn('[Vault Tree Navigator] Optionale Anhangsermittlung fehlgeschlagen:',error);
      this.trashButton.disabled = Boolean(this.acknowledge && !this.acknowledge.checked);
    }
  }

  async prepareDiskAudit() {
    try {
      const audit = await vtnDiskAudit(this.app, this.target);
      if (this.closedForAudit) return;
      this.diskAudit = audit;
      if (audit.hidden.length) {
        this.auditStatusEl.textContent = uiText("ui.found-additional-entries-hidden-from-the-obsidian", {0: (audit.hidden.length), 1: (audit.hidden.slice(0, 5).join(' · ')), 2: (audit.hidden.length > 5 ? ' · …' : '')});
        this.auditStatusEl.classList.add('vtn-trash-warning');
      } else {
        this.auditStatusEl.textContent = uiText("ui.file-system-check-complete-no-additional-hidden");
      }
      this.trashButton.disabled = Boolean(this.acknowledge && !this.acknowledge.checked);
    } catch (error) {
      if (this.closedForAudit) return;
      this.auditStatusEl.textContent = uiText("ui.the-safety-check-failed-the-folder-cannot");
      this.showError(error?.message || String(error));
      this.trashButton.disabled = true;
    }
  }

  showError(message) {
    this.invalidated = true;
    this.errorEl.textContent = message;
    this.errorEl.hidden = false;
    if (this.trashButton) this.trashButton.disabled = true;
  }

  async trashTarget() {
    if (this.working || this.invalidated || (this.acknowledge && !this.acknowledge.checked) || (this.snapshot.isFolder && !this.diskAudit) || (isMarkdownFile(this.target) && !this.assetAudit)) return;
    this.working = true;
    this.trashButton.disabled = true;
    try {
      // Re-resolve to avoid acting on a replaced path; refuse if any visible
      // descendant changed (including its stat) during the dialog.
      const current = this.app.vault.getAbstractFileByPath(this.originalPath);
      if (current !== this.target || !current) {
        this.showError(uiText("ui.in-the-meantime-the-objective-has-been"));
        return;
      }
      const currentSnapshot = vtnTrashSnapshot(current);
      if (!currentSnapshot || currentSnapshot.signature !== this.snapshot.signature) {
        this.showError(uiText("ui.the-content-has-changed-since-the-review"));
        return;
      }
      if (this.snapshot.isFolder) {
        const freshAudit = await vtnDiskAudit(this.app, current);
        if (freshAudit.signature !== this.diskAudit.signature) {
          this.showError(uiText("ui.the-actual-directory-content-has-changed-so"));
          return;
        }
        // Scan took time: check Vault identity and visible descendants again.
        if (this.app.vault.getAbstractFileByPath(this.originalPath) !== current ||
            vtnTrashSnapshot(current)?.signature !== this.snapshot.signature) {
          this.showError(uiText("ui.the-vault-content-has-changed-during-the"));
          return;
        }
      }
      // Re-check known outside references; if the link index changed while
      // the modal was open, require an entirely new preview/confirmation.
      const currentReferences = vtnKnownExternalReferences(this.app.metadataCache, currentSnapshot);
      if (currentReferences.available !== this.references.available ||
          JSON.stringify(currentReferences.sources) !== JSON.stringify(this.references.sources)) {
        this.showError(uiText("ui.the-identified-links-have-changed-please-reopen"));
        return;
      }
      const audit = this.assetAudit;
      if (audit) {
        if (audit.note !== current ||
            (audit.text !== null && (await this.app.vault.read(current) !== audit.text ||
              !(await vtnTrashNoteEditorClean(this.app,current,audit.text))))) {
          this.showError(uiText("ui.this-note-has-been-changed-since-the"));
          return;
        }
        // Only the target attachments themselves need an identity check.
        // Other changes elsewhere in the vault are unrelated to this trash.
        for (const row of audit.candidates) {
          if (this.app.vault.getAbstractFileByPath(row.path) !== row.file ||
              row.file.stat?.size !== row.size || row.file.stat?.mtime !== row.mtime) {
            this.showError(uiText("ui.appendix-has-been-changed-please-reopen", {0: (row.path)}));
            return;
          }
        }
      }
      // Keep the validated confirmation; the native FileManager selects the destination.
      await deleteUserFile(this.app,current,this.deletion.mode);
      if (!audit) {
        this.close();
        new Notice(`${this.snapshot.isFolder ? uiText("ui.folder") : uiText("ui.file")} ${this.deletion.completed}.`);
        return;
      }
      let moved = 0, failure = null;
      for (const row of audit.candidates) {
        try {
          if (this.app.vault.getAbstractFileByPath(row.path) !== row.file ||
              row.file.stat?.size !== row.size || row.file.stat?.mtime !== row.mtime)
            throw new Error(uiText("ui.in-the-meantime-the-attachment-has-been-amended"));
          await deleteUserFile(this.app,row.file,this.deletion.mode);
          moved++;
        } catch (error) { failure = `${row.path}: ${error?.message || error}`; break; }
      }
      this.close();
      if (failure) {
        new Notice(uiText("ui.pkm-suite-note-deleted-with-one-attachment", {0: (moved), 1: (moved===1?uiText("ui.attachment"):uiText("ui.attachments")), 2: (failure)}), 12000);
      } else {
        new Notice(uiText("ui.pkm-suite-note-and", {0: (moved), 1: (moved===1?uiText("ui.attachment"):uiText("ui.attachments")), 2: (this.deletion.completed), 3: (audit.retained.length ? uiText("ui.are-given-otherwise-linked-attachments", {0: (audit.retained.length)}) : ''), 4: (audit.partial ? uiText("ui.annexes-have-not-been-examined") : '')}), 7500);
      }
    } catch (error) {
      console.error('[Vault Tree Navigator] Verschieben in Papierkorb fehlgeschlagen:', error);
      this.showError(uiText("ui.failed-to-move", {0: (error?.message || String(error))}));
    } finally {
      this.working = false;
      if (this.trashButton?.isConnected && !this.closedForAudit) this.trashButton.disabled = Boolean(this.invalidated || (this.snapshot.isFolder && !this.diskAudit) || (isMarkdownFile(this.target) && !this.assetAudit) || (this.acknowledge && !this.acknowledge.checked));
    }
  }
}

// Explicit single-file restore, with a second identity check before the move.
class VaultTreeRestoreTrashModal extends Modal {
  constructor(app, plugin, entry, onRestored) {
    super(app);
    this.plugin = plugin;
    this.entry = {...entry};
    this.restoreFolder = plugin.settings.trashRestoreFolder;
    this.onRestored = onRestored;
    this.working = false;
  }
  onOpen() {
    this.contentEl.replaceChildren();
    const folder=this.entry.kind==='folder';
    this.contentEl.appendChild(node('h3', '', folder?uiText("ui.recover-folder-and-content"):uiText("ui.restore-the-file")));
    this.contentEl.appendChild(node('p', '', this.entry.name));
    this.contentEl.appendChild(node('p', 'vtn-trash-restore-path', uiText("ui.recycle-bin", {0: (this.entry.path)})));
    this.contentEl.appendChild(node('p', 'vtn-trash-restore-path',
      uiText("ui.recover-to", {0: (this.restoreFolder), 1: (this.entry.name)})));
    this.contentEl.appendChild(node('p', 'vtn-trash-caution',
      folder?uiText("ui.the-entire-folder-including-subfolders-and-attachments"):uiText("ui.the-original-location-is-not-determined-an")));
    this.errorEl = node('p','vtn-new-folder-error');
    this.errorEl.hidden = true;
    this.contentEl.appendChild(this.errorEl);
    const actions = node('div', 'vtn-new-folder-actions');
    const cancel = node('button', '', uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const confirm = node('button', 'mod-cta', uiText("ui.restore"));
    confirm.type = 'button';
    confirm.disabled=folder;
    confirm.addEventListener('click', async () => {
      if (this.working) return;
      this.working = true;
      confirm.disabled = true;
      try {
        const target = await vtnRestoreLocalTrashFile(this.app, this.entry.path,
          this.restoreFolder, folder?this.folderSnapshot:this.entry);
        this.close();
        new Notice(uiText("ui.restored", {0: (target)}));
        this.plugin.scheduleRefresh();
        if (this.onRestored) await this.onRestored();
      } catch (error) {
        console.error('[Vault Tree Navigator] Wiederherstellung fehlgeschlagen:',error);
        this.errorEl.hidden = false;
        this.errorEl.textContent = error?.message || String(error);
      } finally {
        this.working = false;
        if (confirm.isConnected) confirm.disabled = false;
      }
    });
    actions.append(cancel,confirm);
    this.contentEl.appendChild(actions);
    if(folder){
      const status=node('p','vtn-trash-note',uiText("ui.folder-content-is-checked"));this.contentEl.insertBefore(status,this.errorEl);
      void vtnTrashFolderSnapshot(this.app.vault.adapter,this.entry.path).then(snapshot=>{
        if(!confirm.isConnected)return;this.folderSnapshot=snapshot;
        status.textContent=snapshot.entries.length+uiText("ui.files")+(snapshot.folders.length-1)+uiText("ui.subfolders");confirm.disabled=false;
      }).catch(error=>{if(confirm.isConnected){status.textContent='';this.errorEl.hidden=false;this.errorEl.textContent=error.message;}});
    }
  }
}

// Destructive operations remain separate from restore. VTN never deletes
// regular Vault paths, and never touches the macOS system trash.
class VaultTreePermanentTrashModal extends Modal {
  constructor(app, plugin, options, onFinished) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.onFinished = onFinished;
    this.running = false;
    this.snapshot = null;
  }
  onOpen() {
    const all = this.options.mode === 'all';
    this.contentEl.replaceChildren();
    this.contentEl.appendChild(node('h3','',all ? uiText("ui.finally-emptying-obsidian-paper-basket") : uiText("ui.delete-the-file-permanently")));
    this.contentEl.appendChild(node('p','vtn-trash-warning',
      uiText("ui.this-process-is-final-and-cannot-be")));
    this.contentEl.appendChild(node('p','vtn-trash-restore-path', all ?
      uiText("ui.only-files-within-the-local-trash-vault") :
      uiText("ui.trash-file", {0: (this.options.entry.path)})));
    this.detailsEl = node('p','vtn-trash-caution',all ? uiText("ui.check-complete-trash-content") : uiText("ui.the-file-is-checked-again-immediately-before"));
    this.contentEl.appendChild(this.detailsEl);
    if (all) {
      this.contentEl.appendChild(node('p','vtn-trash-caution',
        uiText("trash.emptyWarning",{word:uiText("trash.confirmWord")})));
      const label = node('label','vtn-trash-restore-path',uiText("ui.confirmation"));
      this.word = node('input','vtn-trash-confirm-word'); this.word.type='text';
      this.word.placeholder=uiText("trash.confirmWord"); this.word.setAttribute('aria-label',uiText("trash.enterConfirmWord",{word:this.word.placeholder}));
      label.append(this.word); this.contentEl.appendChild(label);
    } else {
      const label = node('label','vtn-trash-acknowledgment');
      this.ack = node('input'); this.ack.type='checkbox';
      label.append(this.ack,node('span','',uiText("ui.i-want-to-finally-delete-this-file")));
      this.contentEl.appendChild(label);
    }
    this.errorEl=node('p','vtn-trash-error'); this.errorEl.hidden=true; this.contentEl.appendChild(this.errorEl);
    const actions=node('div','vtn-new-folder-actions');
    const cancel=node('button','',uiText("calendar.cancel")); cancel.type='button'; cancel.addEventListener('click',()=>{if(!this.running)this.close();});
    this.cancel = cancel;
    this.confirm=node('button','mod-warning vtn-trash-submit',all?uiText("ui.wastebasket-finally-empty"):uiText("ui.delete-definitively"));
    this.confirm.type='button'; this.confirm.disabled=true;
    this.confirm.addEventListener('click',()=>void this.perform());
    if (all) this.word.addEventListener('input',()=>this.updateConfirm());
    else this.ack.addEventListener('change',()=>this.updateConfirm());
    actions.append(cancel,this.confirm); this.contentEl.appendChild(actions);
    if (all) void this.loadSnapshot();
    else this.updateConfirm();
  }
  async loadSnapshot() {
    try {
      if (!vtnUsesLocalTrash(this.app)) throw new Error(uiText("ui.local-obsidian-paper-basket-not-activated"));
      const snapshot=await vtnScanLocalTrash(this.app.vault.adapter);
      if (!this.contentEl.isConnected) return;
      if (snapshot.truncated) throw new Error(uiText("ui.recycle-bin-list-exceeds-test-limit-complete-emptying-is"));
      this.snapshot=snapshot;
      const metadataCount=snapshot.entries.filter(vtnTrashMetadata).length;
      this.detailsEl.textContent=uiText("ui.files-and-subfolders-are-finally-removed-trash", {0: (snapshot.entries.length), 1: ((snapshot.folders||[]).length)}) +
        (metadataCount ? uiText("ui.including-macos-metafiles-hidden-in-the-normal", {0: (metadataCount)}) : '');
      this.updateConfirm();
    } catch (error) {
      this.errorEl.hidden=false; this.errorEl.textContent=error?.message || String(error);
      this.detailsEl.textContent=uiText("ui.could-not-fully-verify-the-trash");
    }
  }
  showEmptyTrashResult(removed, total, remaining, phase) {
    // Never leave the destructive *question* visible after a completed/partial
    // attempt: those controls and the confirmed snapshot are now invalid.
    const content = this.contentEl;
    content.replaceChildren();
    content.appendChild(node('h3', '', uiText("ui.recycle-bin-not-completely-emptied")));
    const status = node('p', 'vtn-trash-result-status',
      uiText("ui.from-files-finally-deleted", {0: (removed), 1: (total)}));
    content.appendChild(status);
    let summary = '';
    if (remaining && !remaining.truncated) {
      const files = remaining.entries.length;
      const folders = (remaining.folders || []).length;
      summary = files || folders
        ? uiText("ui.in-the-trash-remain-file-s-and-subfolders", [files, folders])
        : uiText("ui.the-trash-shall-no-longer-contain-any-entries-upon");
    } else {
      summary = uiText("ui.the-current-remaining-stock-could-not-be-reliably-checked");
    }
    content.appendChild(node('p', 'vtn-trash-result-detail', summary));
    if (phase === 'folders') {
      content.appendChild(node('p', 'vtn-trash-result-detail',
        uiText("ui.the-files-were-deleted-but-at-least")));
    }
    content.appendChild(node('p', 'vtn-trash-result-help',
      uiText("ui.you-can-t-recover-files-that-have")));
    const actions = node('div', 'vtn-new-folder-actions');
    const done = node('button', 'mod-cta', uiText("dialog.close"));
    done.type = 'button';
    done.addEventListener('click', () => { if (!this.running) this.close(); });
    actions.append(done);
    content.append(actions);
    this.confirm = null;
    this.word = null;
    this.errorEl = null;
    this.detailsEl = null;
  }
  updateConfirm() {
    if (!this.confirm) return;
    this.confirm.disabled=this.running || Boolean(this.plugin.vtnTrashDeleteBusy) || !vtnUsesLocalTrash(this.app) ||
      (this.options.mode==='all' ? !this.snapshot || this.word?.value !== uiText("trash.confirmWord") : !this.ack?.checked);
  }
  async perform() {
    this.updateConfirm();
    if (this.confirm.disabled || this.running) return;
    this.running=true; this.plugin.vtnTrashDeleteBusy=true;
    this.confirm.disabled=true; this.errorEl.hidden=true;
    if (this.options.mode==='all')
      this.detailsEl.textContent=uiText("ui.checking-the-entire-trash-again-immediately-before");
    try {
      if (this.options.mode==='all') {
        const result=await vtnPermanentlyEmptyLocalTrash(this.app,this.snapshot,count=>{
          if(this.detailsEl?.isConnected) this.detailsEl.textContent=uiText("ui.permanently-deleted-of-files-final-check", {0: (count), 1: (this.snapshot.entries.length)});
        });
        this.close();
        const resultMessage = result.remainingFolders
          ? uiText("ui.obsidian-trash-files-deleted-empty-folders-remain", [result.removed, result.remainingFolders])
          : uiText("ui.obsidian-trash-emptied-files-permanently-deleted", [result.removed]);
        new Notice(resultMessage,7000);
      } else {
        await vtnPermanentlyDeleteTrashFile(this.app,this.options.entry);
        this.close();
        new Notice(uiText("ui.file-permanently-deleted-from-the-trash"));
      }
    } catch(error) {
      console.error('[Vault Tree Navigator] Endgültiges Löschen nicht vollständig abgeschlossen:',error);
      let remaining=null;
      if (this.options.mode==='all') {
        try { remaining=await vtnScanLocalTrash(this.app.vault.adapter); }
        catch (scanError) {
          console.error('[Vault Tree Navigator] Papierkorb-Nachprüfung fehlgeschlagen:',scanError);
        }
      }
      const verifiedEmpty=remaining && !remaining.truncated && !remaining.entries.length && !(remaining.folders||[]).length;
      if (verifiedEmpty) {
        this.close();
        new Notice(uiText("ui.the-obsidian-trash-is-empty-this-was"),7000);
      } else if (this.options.mode==='all') {
        // Once an attempt was made the original approval is irreversibly
        // invalid. Render results, never another actionable delete question.
        const removed=Number.isInteger(error?.vtnTrashRemoved) ? error.vtnTrashRemoved : 0;
        const total=Number.isInteger(error?.vtnTrashExpected) ? error.vtnTrashExpected : this.snapshot?.entries.length ?? 0;
        this.snapshot=null;
        this.showEmptyTrashResult(removed,total,remaining,error?.vtnTrashPhase);
      } else {
        this.errorEl.hidden=false;
        this.errorEl.textContent=uiText("ui.could-not-permanently-delete-the-file-refresh");
      }
    } finally {
      this.running=false; this.plugin.vtnTrashDeleteBusy=false;
      if (this.onFinished) {
        try { await this.onFinished(); }
        catch (error) { console.error('[Vault Tree Navigator] Papierkorb-Anzeige konnte nicht aktualisiert werden:',error); }
      }
      this.updateConfirm();
    }
  }

}

// Search-based picker for folders, notes, managed Weblinks, and Bases.
class VaultTreeCommandAliasModal extends Modal {
  constructor(app,plugin,key){super(app);this.plugin=plugin;this.key=key;}
  onOpen(){
    const id=vtnCommandId(this.key),canonical=vtnRegisteredCommands(this.app).find(c=>c.id===id)?.name || this.plugin.settings.pinnedCommandLabels[id] || id;
    this.modalEl.classList.add('vtn-command-alias-modal');this.contentEl.replaceChildren();
    this.contentEl.append(node('h3','',uiText("ui.change-the-display-name")),node('p','',canonical));
    const input=node('input','vtn-command-alias-input');input.type='text';input.maxLength=120;input.setAttribute('aria-label',uiText("ui.display-name-for-the-pinned-command"));input.value=this.plugin.settings.pinnedCommandAliases[id] || canonical;
    this.contentEl.append(input,node('p','vtn-pin-picker-help',uiText("ui.only-the-label-under-stacked-changes-an")));
    const actions=node('div','vtn-command-alias-actions'),cancel=node('button','',uiText("calendar.cancel")),save=node('button','mod-cta',uiText("calendar.save"));cancel.type=save.type='button';cancel.onclick=()=>this.close();
    const apply=()=>{if(this.plugin.setPinnedCommandAlias(this.key,input.value))this.close();};save.onclick=apply;input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();apply();}};actions.append(cancel,save);this.contentEl.append(actions);input.focus();input.select();
  }
  onClose(){this.contentEl.replaceChildren();}
}

class VaultTreePinPickerModal extends Modal {
  constructor(app, plugin, kind = 'files') { super(app); this.plugin = plugin; this.kind = kind; }
  onOpen() {
    this.modalEl.classList.add('vtn-pin-picker-modal');
    this.contentEl.replaceChildren();
    this.helpEl = node('p','vtn-pin-picker-help',uiText("ui.select-folder-note-web-link-or-base"));
    this.contentEl.append(node('h3','vtn-pin-picker-title',uiText("ui.add-the-attached-entry")), this.helpEl);
    const kinds=node('div','vtn-pin-picker-kinds');kinds.setAttribute('role','group');kinds.setAttribute('aria-label',uiText("ui.pinned-item-type"));
    this.kindButtons=[];
    for(const [kind,name] of [['files',uiText("ui.files-and-folders")],['commands',uiText("ui.pin-picker-commands")]]){
      const button=node('button','vtn-pin-picker-kind',name);button.type='button';button.setAttribute('aria-pressed',String(kind===this.kind));
      button.addEventListener('click',()=>this.selectKind(kind));
      this.kindButtons.push([kind,button]);kinds.append(button);
    }
    this.contentEl.append(kinds);
    this.queryInput = node('input','vtn-pin-picker-search');
    this.queryInput.type = 'search';
    this.queryInput.autocomplete = 'off';
    this.queryInput.spellcheck = false;
    this.resultsEl = node('div','vtn-pin-picker-results');
    this.resultsEl.setAttribute('role','list');
    this.queryInput.addEventListener('input',()=>this.renderMatches());
    this.contentEl.append(this.queryInput,this.resultsEl);
    this.selectKind(this.kind);
    this.queryInput.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (this.queryInput.isConnected) this.queryInput.focus();
    });
  }
  selectKind(kind) {
    this.kind = kind;
    this.queryInput.value = '';
    const commands = kind === 'commands';
    this.helpEl.textContent = commands ? uiText("ui.select-command-it-s-not-executed-until") : uiText("ui.select-folder-note-web-link-or-base");
    this.queryInput.placeholder = commands ? uiText("ui.searching-for-orders") : uiText("ui.search-folders-files-or-paths");
    this.queryInput.setAttribute('aria-label', commands ? uiText("ui.seek-orders-to-pin-on") : uiText("ui.find-a-folder-or-file-to-pin"));
    for (const [key, button] of this.kindButtons) button.setAttribute('aria-pressed', String(kind === key));
    this.renderMatches();
    this.queryInput.focus();
  }
  renderMatches() {
    const q = normalizeSearch(this.queryInput.value);
    const pinned = new Set(this.plugin.settings.pinnedPaths);
    if(this.kind==='commands'){this.renderCommands(q,pinned);return;}
    const matches = this.app.vault.getAllLoadedFiles()
      .filter(entry => {
        const key = vtnPinKey(entry);
        return key && vtnPinAvailableOnDevice(this.app,key) && !pinned.has(key) && (!q || normalizeSearch(entry.path).includes(q));
      })
      .sort((a,b) => collator.compare(a instanceof TFolder ? a.name : a.basename,
        b instanceof TFolder ? b.name : b.basename) || collator.compare(a.path,b.path));
    this.resultsEl.replaceChildren();
    if (!matches.length) {
      this.resultsEl.appendChild(node('div','vtn-pin-picker-empty',
        uiText("ui.no-other-suitable-folders-or-files-found")));
      return;
    }
    this.resultsEl.appendChild(node('div','vtn-pin-picker-count',
      uiText("ui.hits", {0: (matches.length), 1: (matches.length > 120 ? ' · erste 120' : '')})));
    for (const entry of matches.slice(0,120)) {
      const btn = node('button','vtn-pin-picker-row'); btn.type = 'button';
      const icon = node('span','vtn-pin-file-icon');
      const isFolder = entry instanceof TFolder;
      setIcon(icon, isFolder ? 'folder' : (vnVtnIsBaseFile(entry) ? 'layers' : 'file-text'));
      const names = node('span','vtn-pin-picker-names');
      names.append(node('span','vtn-pin-picker-name',isFolder ? entry.name : entry.basename),
        node('span','vtn-pin-picker-path',entry.path));
      btn.append(icon,names);
      btn.addEventListener('click', async () => {
        if (await this.plugin.pinFile(entry.path)) this.close();
      });
      this.resultsEl.appendChild(btn);
    }
  }
  renderCommands(q,pinned) {
    const commands=vtnRegisteredCommands(this.app).filter(c=>vtnPinAvailableOnDevice(this.app,VTN_COMMAND_PIN_PREFIX+c.id)&&!pinned.has(VTN_COMMAND_PIN_PREFIX+c.id) && (!q || normalizeSearch(c.name+' '+c.id).includes(q)))
      .sort((a,b)=>collator.compare(a.name,b.name)||collator.compare(a.id,b.id));
    this.resultsEl.replaceChildren();
    if(!commands.length){
      const api=this.app.commands;
      const available=typeof api?.listCommands==='function' && typeof api?.executeCommandById==='function';
      this.resultsEl.append(node('div','vtn-pin-picker-empty',available?uiText("ui.no-other-suitable-orders-were-found"):uiText("ui.command-selection-is-not-available-in-this")));return;
    }
    this.resultsEl.append(node('div','vtn-pin-picker-count',uiText("ui.hits", {0: (commands.length), 1: (commands.length>120?' · erste 120':'')})));
    for(const command of commands.slice(0,120)){
      const button=node('button','vtn-pin-picker-row');button.type='button';
      const icon=node('span','vtn-pin-file-icon');setIcon(icon,'command');
      const names=node('span','vtn-pin-picker-names');names.append(node('span','vtn-pin-picker-name',command.name),node('span','vtn-pin-picker-path',uiText("ui.commander")));
      button.append(icon,names);button.addEventListener('click',async()=>{if(await this.plugin.pinCommand(command.id))this.close();});this.resultsEl.append(button);
    }
  }
  onClose() { this.contentEl.replaceChildren(); }
}

// Render the native mobile vault select as an Obsidian dialog. Values and the
// actual change handler remain owned by Obsidian; no vault paths are stored.
class VaultTreeMobileVaultModal extends Modal {
  constructor(app,select,currentName){super(app);this.select=select;this.currentName=currentName;}
  onOpen(){
    this.modalEl.classList.add('vtn-mobile-vault-modal');
    this.modalEl.setAttribute('role','dialog');this.modalEl.setAttribute('aria-label',uiText("ui.switch-vault"));
    this.setTitle?.(uiText("ui.switch-vault"));this.contentEl.replaceChildren();
    if(!this.titleEl)this.contentEl.append(node('h3','',uiText("ui.switch-vault")));
    const list=node('div','vtn-mobile-vault-list');this.contentEl.append(list);
    const row=(label,value,current=false,manage=false)=>{
      const button=node('button','vtn-mobile-vault-row'+(manage?' is-management':''));button.type='button';
      const icon=node('span','vtn-mobile-vault-row-icon');setIcon(icon,manage?'settings-2':'vault');
      const text=node('span','vtn-mobile-vault-name',label);button.append(icon,text);
      if(current){button.setAttribute('aria-current','true');button.disabled=true;const check=node('span','vtn-mobile-vault-check');setIcon(check,'check');button.append(check);}
      else button.addEventListener('click',()=>{
        const option=[...this.select.options].find(option=>option.value===value&&!option.disabled);
        if(!this.select.isConnected||!option){new Notice(uiText("ui.the-vault-list-changed-open-it-again"));return;}
        this.close();this.select.value=value;
        this.select.dispatchEvent(new this.select.ownerDocument.defaultView.Event('change',{bubbles:true}));
      });
      list.append(button);
    };
    row(this.currentName,null,true);
    const seen=new Set(),options=[...this.select.options];let manage=null;
    for(const option of options){
      if(option.value==='manage-vaults'){manage=option;continue;}
      const label=option.textContent.trim();
      if(!label||label===this.currentName||option.disabled||seen.has(option.value))continue;
      seen.add(option.value);row(label,option.value);
    }
    if(manage)row(uiText("ui.managing-vaults"),manage.value,false,true);
  }
  onClose(){this.contentEl.replaceChildren();}
}

class VaultTreeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.rowByPath = new Map();
    this.folderByPath = new Map();
    // Only paths with a visibly opened row in this VTN view. Multiple VTN
    // leaves share expandedPaths but keep separate DOM, so update each view.
    this.renderedExpandedPaths = new Set();
    this.folderFileCounts = new Map();
    this.activePath = null;
    this.searchQuery = '';
    this.folderSectionExpanded = plugin.settings.sectionExpanded?.folders ?? true;
    this.searchDebounce = null;
    this.pendingFrames = new Set();
    this.openContextMenu = null;
    this.disposed = false;
    this.moveDragPath = null;
    this.moveDragRow = null;
    this.moveDropRow = null;
    this.moveDropSince = 0;
    this.movePointer = null;
    this.movePreviewEl = null;
    this.movePreviewState = null;
    this.moveFolderOpenTimer = null;
    this.moveSuppressClickRow = null;
    this.pinPointer = null;
    this.pinSuppressClick = null;
    this.pinIconCache = new Map();
    this.revealedPinFolderPath = null;
    this.revealedPinFolderRow = null;
    // Invalidates a pending one-frame reveal if the user navigates manually.
    this.autoRevealToken = 0;
    this.autoRevealTimer = null;
    // One-shot focus restoration guard for a dismissed VN modal. Independent
    // of active-file highlights; removed after focus returns or a short timeout.
    this.pendingModalFocusCleanup = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return uiText("tab.vault-tree-navigator"); }
  getIcon() { return OVERVIEW_ICON; }

  async onOpen() {
    this.disposed = false;
    this.contentEl.classList.add('vtn-view-content');
    this.contentEl.replaceChildren();
    this.rootEl = node('div', 'vtn-root');
    this.rootEl.style.setProperty('--vtn-motion-ms', `${this.plugin.settings.animationMs}ms`);
    this.contentEl.appendChild(this.rootEl);

    const header = node('div', 'vtn-header');
    const titleRow = node('div', 'vtn-title-row');
    const heading = node('strong', 'vtn-heading', uiText("tab.vault-tree-navigator"));
    heading.id = `vtn-heading-${++accessibleId}`;
    const headingGroup = node('div', 'vn-vtn-section-info-title-group');
    this.fileInfoButton = makeSectionInfoButton(uiText("tab.vault-tree-navigator"), button => this.showOverviewInfo(button));
    headingGroup.append(heading);
    if (!this.rootEl.ownerDocument.body.classList.contains('is-mobile')) headingGroup.append(this.fileInfoButton);
    const titleButtons = node('div', 'vtn-title-buttons');
    const createButton = node('button', 'vtn-new-folder-icon');
    createButton.type = 'button';
    setIcon(createButton, 'plus');
    addAccessibleName(createButton, uiText("ui.create-new-files-or-folders-and-add"));
    createButton.setAttribute('aria-haspopup', 'menu');
    createButton.setAttribute('aria-expanded', 'false');
    createButton.addEventListener('click', (evt) => {
      this.showActionMenu(evt, createButton, [
        { title: uiText("ui.create-note"), icon: 'file-plus', run: () => this.plugin.openNewNote(null, this) },
        { title: uiText("ui.create-web-link"), icon: 'globe', run: () => this.plugin.openNewWeblink(null, this) },
        { title: uiText("ui.import-browser-bookmarks"), icon: 'download', run: () => this.plugin.openBookmarkImporter() },
        { title: uiText("ui.new-folder"), icon: 'folder-plus', run: () => this.plugin.openNewFolder('', this) },
        { separator: true },
        { title: uiText("ui.add-pinned-item"), icon: 'pin', run: () => new VaultTreePinPickerModal(this.app, this.plugin).open() },
      ], true);
    });
    // Optional Category Manager shortcut; VTN stays fully usable without CM.
    // Do not register observers or maintain a second category catalog.
    const categoryButton = node('button', 'vtn-new-folder-icon vtn-category-manager-icon');
    categoryButton.type = 'button';
    setIcon(categoryButton, 'tags');
    addAccessibleName(categoryButton, uiText("ui.manage-category-catalog"));
    categoryButton.addEventListener('click', () => {
      const cm = this.app.plugins?.getPlugin?.('category-manager') || this.app.plugins?.plugins?.['category-manager'];
      const openCatalog = cm?.api?.openCatalog || cm?.openCatalog;
      if (typeof openCatalog === 'function') {
        try { openCatalog.call(cm?.api?.openCatalog ? cm.api : cm); }
        catch (error) { console.error('[VTN] Category Manager konnte nicht geöffnet werden:', error); new Notice(uiText("ui.could-not-open-categories")); }
      } else {
        new Notice(uiText("ui.categories-are-currently-unavailable-restart-pkm-suite"));
      }
    });
    if(typeof this.plugin.suiteToggleCollections==='function'&&!this.rootEl.ownerDocument.body.classList.contains('is-mobile')){
      const collectionsButton=node('button','vtn-new-folder-icon vtn-open-collections');
      const icon=node('span','vtn-open-collections-icon');
      icon.setAttribute('aria-hidden','true');
      setIcon(icon,'panel-left-open');
      const name=uiText("tab.visual-navigator");
      const label=node('span','vtn-open-collections-label',name);
      collectionsButton.append(icon,label);
      addAccessibleName(collectionsButton,name);
      collectionsButton.type='button';
      const doc=this.rootEl.ownerDocument;
      const refresh=()=>{
        collectionsButton.setAttribute('aria-expanded',String(this.plugin.suiteCollectionsOpen(doc)));
        label.hidden=this.plugin.suiteCollectionsIntroduced?.()===true;
        collectionsButton.classList.toggle('has-label',!label.hidden);
      };
      this.registerEvent(this.app.workspace.on('layout-change',refresh));
      this.registerEvent(this.app.workspace.on('pkm-suite:collections-introduced',refresh));
      refresh();
      let toggling=false;
      collectionsButton.addEventListener('click',async()=>{
        if(toggling)return;
        toggling=true;
        try{await this.plugin.suiteToggleCollections(doc);}
        finally{refresh();toggling=false;}
      });
      titleButtons.append(collectionsButton);
    }
    if (typeof this.plugin.suiteCalendar === 'function') {
      const calendarButton = node('button', 'vtn-new-folder-icon vtn-open-calendar');
      calendarButton.type = 'button';
      setIcon(calendarButton, 'calendar-days');
      addAccessibleName(calendarButton, uiText("calendar.open"));
      calendarButton.addEventListener('click', () => void this.plugin.suiteCalendar()?.openCalendar());
      const refresh = () => { calendarButton.hidden = !this.plugin.suiteCalendar(); };
      this.registerEvent(this.app.workspace.on('pkm-suite:calendar-entry-changed', refresh));
      refresh();
      titleButtons.append(calendarButton);
    }
    titleButtons.append(categoryButton, createButton);
    // Top-level header matches both VN panes: heading/info in row one,
    // the + action and optional catalog access in row two. The folder-tree toggle lives on
    // the Files section itself, matching the pinned-section interaction.
    titleRow.append(headingGroup, titleButtons);
    // Preserve the original Vault-root drop target at the top-level heading.
    this.attachMoveDropTarget(headingGroup, '');
    header.appendChild(titleRow);
    this.rootEl.appendChild(header);

    const searchBox = this.folderSearchBox = node('div', 'vtn-search-wrap');
    const searchIcon = node('span', 'vtn-search-icon');
    setIcon(searchIcon, 'search');
    searchBox.appendChild(searchIcon);
    this.searchInput = node('input', 'vtn-search');
    this.searchInput.type = 'search';
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    this.searchInput.placeholder = uiText("ui.search-for-a-folder-or-note");
    this.searchInput.id = `vtn-search-${++accessibleId}`;
    const searchLabel = node('label', 'vtn-sr-only', uiText("ui.find-folder-or-file"));
    searchLabel.htmlFor = this.searchInput.id;
    searchBox.appendChild(searchLabel);
    this.searchInput.addEventListener('input', () => this.onSearchChanged());
    this.searchInput.addEventListener('keydown', (evt) => {
      if (evt.key === 'Escape') {
        this.searchInput.value = '';
        this.onSearchChanged(true);
        this.searchInput.blur();
        evt.stopPropagation();
      }
      if (evt.key === 'ArrowDown' && this.searchQuery) {
        const first = this.searchResults.querySelector('.vtn-result');
        if (first) { first.focus(); evt.preventDefault(); }
      }
    });
    searchBox.appendChild(this.searchInput);

    // Pinned, folders, search and trash each own their collapsible content.
    this.setupPinnedSection();
    const folderHeader = node('div', 'vtn-folder-section-header vtn-section-header');
    const folderTitle = node('strong', 'vtn-folder-section-title vtn-section-title', uiText("ui.folder-tree"));
    folderTitle.id = `vtn-folder-heading-${++accessibleId}`;
    const folderHeadingGroup = node('div', 'vtn-folder-section-label');
    // A native button makes the entire section label accessible with the
    // keyboard, while the surrounding element remains the Vault-root drop target.
    this.folderToggleButton = node('button', 'vtn-folder-section-toggle vtn-section-toggle');
    this.folderToggleButton.type = 'button';
    this.folderToggleButton.append(vtnSectionChevron(), folderTitle);
    this.folderToggleButton.addEventListener('click', () => {
      this.setFolderSectionExpanded(this.folderToggleButton.getAttribute('aria-expanded') !== 'true');
    });
    folderHeadingGroup.appendChild(this.folderToggleButton);
    this.attachMoveDropTarget(folderHeadingGroup, '');
    folderHeader.append(folderHeadingGroup);
    this.folderSection = node('section','vtn-folder-section');
    this.folderSection.append(folderHeader);
    this.rootEl.append(this.folderSection);

    this.scrollEl = node('div', 'vtn-scroll');
    // A manual tree interaction must win over a queued automatic scroll.
    // No scroll listener: ordinary scrolling must never schedule work.
    const cancelPendingReveal = () => this.cancelActiveFileScroll();
    this.scrollEl.addEventListener('wheel', cancelPendingReveal, { passive: true });
    this.scrollEl.addEventListener('touchstart', cancelPendingReveal, { passive: true });
    this.scrollEl.addEventListener('pointerdown', cancelPendingReveal);
    this.scrollEl.addEventListener('keydown', cancelPendingReveal);
    this.scrollEl.setAttribute('role', 'navigation');
    this.scrollEl.setAttribute('aria-labelledby', folderTitle.id);
    this.treeWrap = node('div', 'vtn-tree');
    this.treeWrap.id = `vtn-folder-tree-${++accessibleId}`;
    this.scrollEl.id = `vtn-folder-content-${++accessibleId}`;
    searchBox.id = `vtn-folder-search-${++accessibleId}`;
    this.folderToggleButton.setAttribute('aria-controls', this.scrollEl.id);
    this.searchResults = node('div', 'vtn-results');
    this.searchResults.hidden = true;
    this.scrollEl.append(this.treeWrap);
    this.folderSection.append(this.scrollEl);
    this.searchScroll = node('div','vtn-search-scroll');
    this.searchScroll.hidden = true;
    this.searchScroll.append(this.searchResults);
    const searchBody = node('div','vtn-search-body');
    searchBody.append(searchBox,this.searchScroll);
    this.rootEl.insertBefore(searchBody,this.pinnedSection);

    // Obsidian's native vault bar stays outside this view.
    this.setupTrashSection();
    this.setupMobileFooter(titleButtons);
    this.registerEvent(this.app.workspace.on('pkm-suite:folder-protection-changed', () => {
      for (const row of this.rootEl.querySelectorAll('[data-folder-path]')) this.updateFolderProtectionBadge(row);
    }));
    this.rebuild();
    // At view creation, highlight the current file without opening its parents.
    this.syncActive(this.app.workspace.getActiveFile(), false);
  }

  setupMobileFooter(titleButtons) {
    this.rootEl.classList.add('vtn-has-mobile-footer');
    this.mobileViewsButton=node('button','vtn-new-folder-icon vtn-mobile-views-button vtn-overview-actions');
    this.mobileViewsButton.type='button';setIcon(this.mobileViewsButton,'ellipsis');
    this.mobileViewsButton.setAttribute('aria-label',uiText("ui.more-overview-actions"));
    this.mobileViewsButton.setAttribute('aria-expanded','false');
    this.mobileViewsButton.setAttribute('aria-haspopup','menu');
    this.mobileViewsButton.addEventListener('click',event=>{
      const mobile=this.rootEl.ownerDocument.body.classList.contains('is-mobile');
      const drawer=mobile ? this.mobileDrawer() : null;
      const actions=(drawer?.children||[]).filter(leaf=>leaf.view).map(leaf=>({
        title:leaf.view.getDisplayText?.()||leaf.view.getViewType(),icon:leaf.view.getIcon?.()||'panel-left',
        run:()=>{drawer.selectTab?.(leaf);drawer.setTabOptionsCollapsed?.(true);this.app.workspace.setActiveLeaf?.(leaf,{focus:false});drawer.expand?.();}
      }));
      const layout=this.plugin.suiteDesktopLayout;
      if (!mobile && layout?.vn) actions.push({
        title:uiText("overview.automaticWidths"),icon:'columns-3',checked:layout.data.desktopLayoutMode!=='manual',
        run:()=>{if(layout.data.desktopLayoutMode==='manual')void layout.automatic().catch(error=>new Notice(error.message));}
      });
      if (this.plugin.suiteInspectFolder) actions.push({
        title:uiText("overview.inspectFolderAttachments"),icon:'folder-search',run:()=>this.plugin.suiteInspectFolder()
      });
      if (this.plugin.suiteOpenFolderProtection) actions.push({
        title:uiText("folderProtection.action"),icon:'shield',run:()=>this.plugin.suiteOpenFolderProtection()
      });
      actions.push({title:uiText("ui.about-overview"),icon:'info',run:()=>this.showOverviewInfo(this.mobileViewsButton)});
      this.showActionMenu(event,this.mobileViewsButton,actions,true);
    });
    titleButtons.append(this.mobileViewsButton);
    this.mobileFooter=node('div','vtn-mobile-footer');
    this.mobileFooter.setAttribute('role','group');this.mobileFooter.setAttribute('aria-label',uiText("ui.vault-and-trash"));
    this.mobileTrashButton=node('button','vtn-mobile-footer-trash');this.mobileTrashButton.type='button';
    setIcon(this.mobileTrashButton,'trash-2');this.mobileTrashCount=node('span','vtn-mobile-trash-count','…');
    this.mobileTrashButton.append(this.mobileTrashCount);
    this.mobileTrashButton.setAttribute('aria-controls',this.trashBody.id);
    this.mobileTrashButton.addEventListener('click',()=>{this.trashToggle.click();this.syncMobileTrashButton();});
    this.mobileVaultButton=node('button','vtn-mobile-vault-button');this.mobileVaultButton.type='button';
    this.mobileVaultButton.setAttribute('aria-label',uiText("ui.switch-vault"));this.mobileVaultButton.setAttribute('aria-haspopup','dialog');
    const name=node('span','vtn-mobile-vault-label',this.app.vault.getName?.()||'Vault');
    const chevron=node('span','vtn-mobile-vault-chevron');setIcon(chevron,'chevron-down');this.mobileVaultButton.append(name,chevron);
    this.mobileVaultButton.addEventListener('click',()=>{
      const select=this.mobileNativeHeader()?.querySelector('.workspace-drawer-header-switcher select');
      if(!select){new Notice(uiText("ui.the-vault-picker-is-currently-unavailable"));return;}
      this.mobileVaultModal?.close();
      this.mobileVaultModal=new VaultTreeMobileVaultModal(this.app,select,this.app.vault.getName?.()||name.textContent);
      this.mobileVaultModal.open();
    });
    const settings=node('button','vtn-mobile-footer-settings');settings.type='button';setIcon(settings,'settings');
    settings.setAttribute('aria-label',uiText("command.settings"));settings.addEventListener('click',()=>{
      const native=this.mobileNativeHeader()?.querySelector('.mod-settings');
      if(native)native.click();else if(typeof this.app.setting?.open==='function')this.app.setting.open();
      else new Notice(uiText("ui.settings-are-currently-unavailable"));
    });
    this.mobileFooter.append(this.mobileTrashButton,this.mobileVaultButton,settings);this.rootEl.append(this.mobileFooter);
    this.syncMobileTrashButton();this.plugin.refreshMobileFooterState?.();
    if(this.rootEl.ownerDocument.body.classList.contains('is-mobile')&&vtnUsesLocalTrash(this.app))
      void this.plugin.scanTrashChronologically().then(scan=>{if(!this.disposed)this.setMobileTrashCount(String(vtnTrashDisplayEntries(scan).length)+(scan.truncated?'+':''));}).catch(()=>{if(!this.disposed)this.setMobileTrashCount('—');});
  }

  mobileDrawer() {
    const root=this.rootEl.closest('.workspace-drawer');
    return [this.app.workspace.leftSplit,this.app.workspace.rightSplit].find(drawer=>drawer?.containerEl===root)||this.app.workspace.leftSplit;
  }

  mobileNativeHeader() { return this.mobileDrawer()?.containerEl?.querySelector('.workspace-drawer-header'); }

  setMobileTrashCount(text) {
    if(this.mobileTrashCount)this.mobileTrashCount.textContent=text;
    if(this.trashCount)this.trashCount.textContent=text;
  }

  syncMobileTrashButton() {
    if(!this.mobileTrashButton)return;
    this.mobileTrashButton.hidden=!vtnUsesLocalTrash(this.app);
    const expanded=this.trashExpanded&&!this.searchQuery;
    this.mobileTrashButton.setAttribute('aria-label',expanded?uiText("ui.closing-the-trash"):uiText("ui.opening-the-trash"));
    this.mobileTrashButton.setAttribute('aria-expanded',String(expanded));
  }

  setupPinnedSection() {
    this.pinnedSection = node('section','vtn-pinned-section');
    this.pinnedHeader = node('div','vtn-pinned-header vtn-section-header');
    this.pinnedToggle = node('button','vtn-pinned-toggle vtn-section-toggle');
    this.pinnedToggle.type = 'button';
    this.pinnedToggle.append(vtnSectionChevron(),node('span','vtn-pinned-title vtn-section-title',uiText("ui.pinned")));
    this.pinnedToggle.addEventListener('click', () => {
      this.setSectionExpanded('pinned', this.pinnedToggle.getAttribute('aria-expanded') !== 'true');
    });
    this.pinnedHeader.appendChild(this.pinnedToggle);
    this.pinnedList = node('div','vtn-pinned-list');
    this.pinnedList.id=`vtn-pinned-list-${++accessibleId}`;
    this.pinnedToggle.setAttribute('aria-controls',this.pinnedList.id);
    this.pinnedSection.append(this.pinnedHeader,this.pinnedList);
    this.rootEl.appendChild(this.pinnedSection);
    this.renderPinned();
  }

  // Never rebuild the physical tree merely because virtual pins changed.
  renderPinned() {
    if (!this.pinnedList || this.disposed) return;
    this.clearPinDrag();
    const pins = this.plugin.settings.pinnedPaths.filter(key=>vtnPinAvailableOnDevice(this.app,key));
    const expanded = !this.searchQuery && (this.pinnedSectionExpanded ?? this.plugin.settings.pinnedExpanded);
    this.pinnedToggle.setAttribute('aria-expanded',String(expanded));
    this.pinnedList.hidden = !expanded;
    this.pinnedSection.classList.toggle('is-collapsed', !expanded);
    if (!expanded) return;
    const addCommand = node('button','vtn-add-command');
    addCommand.type = 'button';
    const icon = node('span','vtn-pin-file-icon');
    setIcon(icon,'plus');
    icon.setAttribute('aria-hidden','true');
    addCommand.append(icon,node('span','',uiText("ui.add-command-pin")));
    addCommand.addEventListener('click',()=>new VaultTreePinPickerModal(this.app,this.plugin,'commands').open());
    this.pinnedList.replaceChildren(addCommand);
    if (!pins.length) {
      this.pinnedList.appendChild(node('div','vtn-pinned-empty',uiText("ui.no-pinned-items-yet")));
      return;
    }
    const commands = pins.some(vtnIsCommandPin) ? new Map(vtnRegisteredCommands(this.app).map(c=>[c.id,c])) : new Map();
    for (const key of pins) {
      if (vtnIsCommandPin(key)) { this.renderCommandPin(key,commands.get(vtnCommandId(key)));continue; }
      if (vtnIsCollectionPin(key)) { this.renderCollectionPin(key);continue; }
      const path = vtnPinTargetPath(key);
      const entry = this.app.vault.getAbstractFileByPath(path);
      const isFolder = vtnIsFolderPin(key);
      const valid = isFolder ? (entry instanceof TFolder && !!entry.path) : vtnPinnableFile(entry);
      const row = node('button','vtn-pin-row'); row.type='button';
      row.dataset.pinPath = key;
      if (!valid) row.classList.add('vtn-pin-missing');
      const active = valid && (isFolder ? path === this.revealedPinFolderPath : path === this.activePath);
      row.classList.toggle('is-active',active);
      if (active) row.setAttribute('aria-current','page');
      const glyph = node('span','vtn-pin-file-icon');
      setIcon(glyph, valid ? (isFolder ? 'folder' : (vnVtnIsBaseFile(entry) ? 'layers' : 'file-text')) : 'file-question');
      const label = node('span','vtn-pin-label',valid ? (isFolder ? entry.name : entry.basename) : path.split('/').pop());
      const state = valid ? '' : node('span','vtn-pin-unavailable',uiText("ui.not-available"));
      row.append(glyph,label);
      if (valid && isFolder) {
        row.dataset.folderPath = path;
        this.updateFolderProtectionBadge(row);
      }
      if (state) row.appendChild(state);
      row.addEventListener('click',evt => {
        if (this.pinSuppressClick === key) {
          this.pinSuppressClick = null; evt.preventDefault();evt.stopPropagation();return;
        }
        if (!valid) { new Notice(uiText("ui.the-pinned-item-is-no-longer-available"));return; }
        if (isFolder) this.revealPinnedFolder(path);
        else { this.clearPinnedFolderReveal(); void this.openFile(path,evt); }
      });
      row.addEventListener('contextmenu',evt => this.showPinMenu(evt,key,row));
      row.addEventListener('keydown',evt => {
        if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) {
          this.showPinMenu(evt,key,row);evt.preventDefault();
        }
      });
      this.attachPinReorder(row,key);
      this.pinnedList.appendChild(row);
      if (valid && !isFolder && isMarkdownFile(entry)) this.classifyPinnedIcon(entry,glyph,row);
    }
  }

  renderCommandPin(key,command) {
    const id=vtnCommandId(key);
    const row=node('button','vtn-pin-row vtn-pin-command');row.type='button';row.dataset.pinPath=key;
    const name=this.plugin.settings.pinnedCommandAliases?.[id] || command?.name || this.plugin.settings.pinnedCommandLabels?.[id] || id;
    const glyph=node('span','vtn-pin-file-icon');setIcon(glyph,'command');
    row.append(glyph,node('span','vtn-pin-label',name));
    if(!command){row.classList.add('vtn-pin-missing');row.setAttribute('aria-disabled','true');row.append(node('span','vtn-pin-unavailable',uiText("ui.not-available")));}
    row.setAttribute('aria-label',name+uiText("ui.command")+(command?'':uiText("ui.not-available-2")));
    // Preserve the editor's current selection for context-sensitive commands.
    row.addEventListener('mousedown',event=>{if(event.button===0)event.preventDefault();});
    row.addEventListener('click',event=>{if(this.pinSuppressClick===key){this.pinSuppressClick=null;event.preventDefault();event.stopPropagation();return;}void this.plugin.runPinnedCommand(key);});
    row.addEventListener('contextmenu',event=>this.showPinMenu(event,key,row));
    row.addEventListener('keydown',event=>{if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){this.showPinMenu(event,key,row);event.preventDefault();}});
    this.attachPinReorder(row,key);this.pinnedList.append(row);
  }

  renderCollectionPin(key) {
    const row = node('button','vtn-pin-row vtn-pin-collection');
    row.type = 'button';
    row.dataset.pinPath = key;
    const glyph = node('span','vtn-pin-file-icon');
    setIcon(glyph,'layers');
    row.append(glyph,node('span','vtn-pin-label'));
    this.updateCollectionPin(row);
    row.addEventListener('click',event => {
      if (this.pinSuppressClick === key) {
        this.pinSuppressClick = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      void this.plugin.openCollectionPin(key);
    });
    row.addEventListener('contextmenu',event => this.showPinMenu(event,key,row));
    row.addEventListener('keydown',event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        this.showPinMenu(event,key,row);
        event.preventDefault();
      }
    });
    this.attachPinReorder(row,key);
    this.pinnedList.append(row);
  }

  updateCollectionPin(row) {
    const id = vtnCollectionId(row.dataset.pinPath);
    const name = this.plugin.suiteCollectionName?.(id);
    const label = row.querySelector('.vtn-pin-label');
    const text = name ?? uiText('ui.collection-no-longer-available');
    if (label.textContent !== text) label.textContent = text;
    row.classList.toggle('vtn-pin-missing',!name);
  }

  classifyPinnedIcon(file,glyph,row) {
    const saved = this.pinIconCache.get(file.path);
    const mtime = file.stat?.mtime;
    if (saved?.mtime === mtime) {
      if (saved.isWeblink) setIcon(glyph,'globe');
      return;
    }
    void this.app.vault.cachedRead(file).then(content => {
      const isWeblink = Boolean(vtnParseWeblink(content));
      this.pinIconCache.set(file.path,{mtime,isWeblink});
      if (!this.disposed && row.isConnected &&
          this.app.vault.getAbstractFileByPath(file.path) === file && isWeblink) setIcon(glyph,'globe');
    }).catch(() => {});
  }

  // CM is the sole owner of CAT/SUB hierarchy. Resolve it only upon action,
  // so VTN stays independently installable and never caches CM instances.
  openCategoriesForNote(path) {
    return vtnOpenCategoriesForNote(this.app, path);
  }

  showPinMenu(evt,path,trigger) {
    const paths = this.plugin.settings.pinnedPaths;
    const index = paths.indexOf(path);
    if (index < 0) return;
    this.showActionMenu(evt,trigger,[
      ...(vtnIsCommandPin(path)?[{title:uiText("ui.change-display-name"),icon:'pencil',run:()=>new VaultTreeCommandAliasModal(this.app,this.plugin,path).open()},...(this.plugin.settings.pinnedCommandAliases?.[vtnCommandId(path)]?[{title:uiText("ui.use-original-name"),icon:'rotate-ccw',run:()=>this.plugin.setPinnedCommandAlias(path,'')}]:[]),{separator:true}]:[]),
      {title:uiText("ui.move-up"), icon:'arrow-up',disabled:index===0,
        run:()=>this.plugin.reorderPin(path,paths[index-1],false)},
      {title:uiText("ui.move-down"), icon:'arrow-down',disabled:index===paths.length-1,
        run:()=>this.plugin.reorderPin(path,paths[index+1],true)},
      {separator:true},
      {title:uiText("ui.unpin"),icon:'pin-off',run:()=>this.plugin.unpinFile(path)},
      ...(vtnIsFolderPin(path) ? this.folderProtectionActions(vtnPinTargetPath(path)) : []),
      ...(!vtnIsCommandPin(path) && !vtnIsCollectionPin(path) && isMarkdownFile(this.app.vault.getAbstractFileByPath(path)) ? [
        {separator:true},
        {title:uiText("ui.edit-categories-cat-sub"),icon:'tags',run:()=>this.openCategoriesForNote(path)},
      ] : []),
    ]);
  }

  // Isolated pointer gesture: never enters VTN's physical file-moving drag.
  attachPinReorder(row,path) {
    row.addEventListener('pointerdown',evt => {
      if (evt.pointerType !== 'mouse' || evt.button !== 0 || !evt.isPrimary || this.pinPointer) return;
      const doc = row.ownerDocument;
      const startX = evt.clientX, startY = evt.clientY;
      const state = {doc,row,path,startX,startY,dragging:false,target:null,after:false};
      const clearTarget = () => {
        for (const el of this.pinnedList.querySelectorAll('.vtn-pin-drop-before,.vtn-pin-drop-after'))
          el.classList.remove('vtn-pin-drop-before','vtn-pin-drop-after');
      };
      const onMove = e => {
        if (this.pinPointer !== state) return;
        if (!state.dragging) {
          if (Math.hypot(e.clientX-startX,e.clientY-startY) < 7) return;
          state.dragging=true;row.classList.add('vtn-pin-is-dragging');
        }
        clearTarget(); state.target=null;
        const hit = doc.elementFromPoint?.(e.clientX,e.clientY)?.closest?.('.vtn-pin-row');
        if (!hit || !this.pinnedList.contains(hit) || hit===row) return;
        state.target=hit.dataset.pinPath;
        const rect=hit.getBoundingClientRect();
        state.after=e.clientY >= rect.top + rect.height/2;
        hit.classList.add(state.after?'vtn-pin-drop-after':'vtn-pin-drop-before');
      };
      const cleanup = () => {
        doc.removeEventListener('pointermove',onMove,true);
        doc.removeEventListener('pointerup',onUp,true);
        doc.removeEventListener('pointercancel',onCancel,true);
        doc.removeEventListener('keydown',onKeyDown,true);
        doc.defaultView?.removeEventListener('blur',onCancel);
        row.classList.remove('vtn-pin-is-dragging');clearTarget();
        if(this.pinPointer===state) this.pinPointer=null;
      };
      const onUp = e => {
        if (this.pinPointer !== state) return;
        const didDrag=state.dragging, target=state.target, after=state.after;
        cleanup();
        if (didDrag) {
          this.pinSuppressClick=path;
          // Pointer-generated click occurs immediately after pointerup, if at all.
          setTimeout(()=>{if(this.pinSuppressClick===path)this.pinSuppressClick=null;},60);
          if(target) this.plugin.reorderPin(path,target,after);
        }
      };
      const onCancel=()=>cleanup();
      const onKeyDown=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();cleanup();}};
      state.cleanup=cleanup;
      this.pinPointer=state;
      doc.addEventListener('pointermove',onMove,true);
      doc.addEventListener('pointerup',onUp,true);
      doc.addEventListener('pointercancel',onCancel,true);
      doc.addEventListener('keydown',onKeyDown,true);
      doc.defaultView?.addEventListener('blur',onCancel);
    });
  }
  clearPinDrag() {this.pinPointer?.cleanup?.();this.pinPointer=null;}

  setupTrashSection() {
    this.trashExpanded = false;
    this.trashEntries = [];
    this.trashOpenFolders = new Set();
    this.trashHiddenMetadataCount = 0;
    this.trashTruncated = false;
    this.trashLoading = false;
    this.trashSection = node('section', 'vtn-trash-section');
    this.trashHeader = node('div', 'vtn-trash-header vtn-section-header');
    this.trashToggle = node('button', 'vtn-trash-toggle vtn-section-toggle');
    this.trashToggle.type = 'button';
    this.trashToggle.setAttribute('aria-expanded','false');
    // Keep the full-width click surface; show its existing fold state with
    // the same unobtrusive chevron used by the other VTN section headers.
    const title = node('span','vtn-trash-title vtn-section-title',uiText("ui.trash"));
    this.trashCount = node('span','vtn-trash-count','');
    this.trashToggle.append(vtnSectionChevron(),title,this.trashCount);
    this.trashBody = node('div','vtn-trash-body');
    this.trashBody.hidden = true;
    this.trashToggle.setAttribute('aria-controls', `vtn-trash-body-${++accessibleId}`);
    this.trashBody.id = this.trashToggle.getAttribute('aria-controls');
    this.trashToggle.addEventListener('click', () => {
      if (!vtnUsesLocalTrash(this.app)) { this.updateTrashVisibility(); return; }
      this.setSectionExpanded('trash', this.trashToggle.getAttribute('aria-expanded') !== 'true');
    });
    // Opening the accordion and completing restore/delete operations refresh
    // its contents automatically. Close/reopen also refreshes changes made
    // elsewhere; a dedicated refresh icon is not needed.
    this.trashHeader.appendChild(this.trashToggle);
    const search = node('input','vtn-trash-search');
    search.type = 'search';
    search.placeholder = uiText("ui.search-deleted-files");
    search.setAttribute('aria-label',uiText("ui.search-deleted-files-2"));
    search.addEventListener('input', () => this.renderTrashRows());
    this.trashSearch = search;
    this.trashList = node('div','vtn-trash-list');
    this.trashEmptyButton = node('button','vtn-trash-empty',uiText("ui.empty-trash"));
    this.trashEmptyButton.type='button';
    this.trashEmptyButton.disabled=true;
    this.trashEmptyButton.addEventListener('click',()=> {
      if (this.trashLoading || this.trashTruncated || !vtnUsesLocalTrash(this.app)) return;
      new VaultTreePermanentTrashModal(this.app,this.plugin,{mode:'all'},()=>this.refreshTrash()).open();
    });
    const trashActions=node('div','vtn-trash-actions');trashActions.append(this.trashEmptyButton);
    this.trashBody.append(search,node('p','vtn-trash-note',
      uiText("ui.recorded-deletions-first-unfold-folders-view-content")),this.trashList,trashActions);
    this.trashSection.append(this.trashHeader,this.trashBody);
    this.rootEl.appendChild(this.trashSection);
    this.updateTrashVisibility();
  }

  updateTrashVisibility() {
    if (!this.trashSection) return;
    const visible = vtnUsesLocalTrash(this.app);
    this.trashSection.hidden = !visible;
    if(this.mobileTrashButton)this.mobileTrashButton.hidden=!visible;
    if (!visible) {
      this.trashExpanded = false;
      this.trashToggle.setAttribute('aria-expanded','false');
      this.trashBody.hidden = true;
      this.trashEntries = [];
      if (this.trashEmptyButton) this.trashEmptyButton.disabled=true;
    }
  }

  async refreshTrash() {
    this.updateTrashVisibility();
    if (!this.trashExpanded || this.trashLoading || this.disposed || !vtnUsesLocalTrash(this.app)) return;
    this.trashLoading = true;
    this.trashEmptyButton.disabled=true;
    this.trashList.replaceChildren(node('div','vtn-trash-note',uiText("ui.recycle-bin-is-read")));
    try {
      const {entries,folders,truncated,hiddenMetadataCount=0} = await this.plugin.scanTrashChronologically();
      if (this.disposed || !this.trashExpanded || !vtnUsesLocalTrash(this.app)) return;
      this.trashEntries = vtnTrashDisplayEntries({entries,folders});
      this.trashHiddenMetadataCount = hiddenMetadataCount;
      this.trashTruncated = truncated;
      this.trashEmptyButton.disabled=truncated || !(entries.length || hiddenMetadataCount || folders?.length) || !vtnUsesLocalTrash(this.app);
      this.trashCount.textContent = String(this.trashEntries.length) + (truncated ? '+' : '');
      this.setMobileTrashCount(this.trashCount.textContent);
      // The renderer intentionally skips while loading; release that guard
      // after a completed scan and before drawing the results.
      this.trashLoading = false;
      this.renderTrashRows();
    } catch (error) {
      this.trashEntries = [];
      this.trashTruncated = false;
      this.trashEmptyButton.disabled=true;
      this.setMobileTrashCount('—');
      this.trashHiddenMetadataCount = 0;
      this.trashList.replaceChildren(node('div','vtn-trash-error',
        uiText("ui.wastebasket-could-not-be-read", {0: (error?.message || String(error))})));
    } finally {
      this.trashLoading = false;
    }
  }

  renderTrashRows() {
    if (!this.trashList || !this.trashExpanded || this.trashLoading) return;
    const query = normalizeSearch(this.trashSearch.value || '');
    const matches = this.trashEntries.filter(entry =>
      !query || normalizeSearch(entry.name).includes(query) || normalizeSearch(entry.path).includes(query) || (entry.kind==='folder'&&entry.entries.some(file=>normalizeSearch(file.path).includes(query))));
    this.trashList.replaceChildren();
    if (this.trashHiddenMetadataCount) this.trashList.appendChild(node('div','vtn-trash-note',
      uiText("ui.macos-metadata-files-are-hidden", {0: (this.trashHiddenMetadataCount)})));
    if (!matches.length) {
      this.trashList.appendChild(node('div','vtn-trash-note',
        this.trashTruncated ? uiText("ui.recycle-bin-list-incomplete") : query ? uiText("ui.no-suitable-deleted-files-or-folders") : this.trashHiddenMetadataCount ? uiText("ui.no-deleted-user-files") : uiText("ui.recycle-bin-is-empty")));
      return;
    }
    this.trashList.appendChild(node('div','vtn-trash-note',
      uiText("ui.entries", {0: (matches.length), 1: (matches.length > VTN_TRASH_MAX_VISIBLE ? ` · erste ${VTN_TRASH_MAX_VISIBLE}` : '')}) +
      (this.trashTruncated ? uiText("ui.list-limited-search-may-be-incomplete") : '')));
    const fileRow=entry=>{
      const row = node('button','vtn-trash-file');
      row.type = 'button';
      const glyph = node('span','vtn-trash-file-icon');
      setIcon(glyph, /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(entry.name) ? 'image' :
        /\.md$/i.test(entry.name) ? 'file-text' : 'file');
      const copy = node('span','vtn-trash-file-info');
      copy.append(node('span','vtn-trash-file-name',entry.name),
        node('span','vtn-trash-file-location',entry.path));
      row.append(glyph,copy);
      row.addEventListener('click', () => new VaultTreeRestoreTrashModal(this.app,this.plugin,entry,
        () => this.refreshTrash()).open());
      const erase=node('button','vtn-trash-delete-one');erase.type='button';
      setIcon(erase,'trash-2');
      addAccessibleName(erase,uiText("ui.definitively-delete", {0: (entry.name)}));
      erase.addEventListener('click',()=>new VaultTreePermanentTrashModal(this.app,this.plugin,
        {mode:'file',entry},()=>this.refreshTrash()).open());
      const itemRow=node('div','vtn-trash-row');itemRow.append(row,erase);
      return itemRow;
    };
    for(const entry of matches.slice(0,VTN_TRASH_MAX_VISIBLE)){
      if(entry.kind!=='folder'){this.trashList.appendChild(fileRow(entry));continue;}
      const group=node('details','vtn-trash-folder');group.dataset.path=entry.path;
      group.open=Boolean(query)||Boolean(this.trashOpenFolders?.has(entry.path));
      group.addEventListener('toggle',()=>{if(group.isConnected){this.trashOpenFolders||=new Set();if(group.open)this.trashOpenFolders.add(entry.path);else this.trashOpenFolders.delete(entry.path);}});
      const summary=node('summary','vtn-trash-folder-summary'),label=node('span','vtn-trash-folder-label'),icon=node('span','vtn-trash-file-icon');setIcon(icon,'folder');
      const copy=node('span','vtn-trash-file-info');copy.append(node('span','vtn-trash-file-name',entry.name),node('span','vtn-trash-file-location',entry.entries.length+uiText("ui.files")+entry.folders.length+uiText("ui.subfolders")));
      label.append(icon,copy);const restore=node('button','vtn-trash-folder-restore',uiText("ui.restore"));restore.type='button';addAccessibleName(restore,uiText("ui.recover-folders")+entry.name);
      restore.onclick=event=>{event.stopPropagation();new VaultTreeRestoreTrashModal(this.app,this.plugin,entry,()=>this.refreshTrash()).open();};
      summary.append(label,restore);group.append(summary);
      const contents=node('div','vtn-trash-folder-contents');
      if(!entry.entries.length)contents.append(node('div','vtn-trash-note',entry.folders.length?uiText("ui.no-files-empty-subfolders-are-restored-with"):uiText("ui.empty-folder")));
      for(const file of entry.entries.slice(0,VTN_TRASH_MAX_VISIBLE))contents.append(fileRow(file));
      if(entry.entries.length>VTN_TRASH_MAX_VISIBLE)contents.append(node('div','vtn-trash-note',uiText("ui.first")+VTN_TRASH_MAX_VISIBLE+uiText("ui.files-displayed-restore-includes-the-full-folder")));
      group.append(contents);this.trashList.appendChild(group);
    }
  }

  setSectionExpanded(section,expanded) {
    if (!['pinned','folders','trash'].includes(section)) return;
    const settings=this.plugin.settings;
    const before=settings.sectionExpanded?vtnSectionStates(settings):{
      pinned:settings.pinnedExpanded!==false,folders:this.folderSectionExpanded!==false,
      search:false,trash:!!this.trashExpanded};
    const next=expanded?{pinned:false,folders:false,search:false,trash:false}:{...before};
    next[section]=Boolean(expanded);
    const changed=JSON.stringify(before)!==JSON.stringify(next)||expanded&&settings.sectionActive!==section;
    settings.sectionExpanded=next;
    if(expanded)settings.sectionActive=section;
    settings.pinnedExpanded=next.pinned; // legacy local alias
    if(expanded&&this.searchInput?.value){
      this.searchInput.value='';
      this.onSearchChanged(true);
    }
    const views=new Set([this]);
    this.plugin.forEachView?.(view=>{if(!view.disposed)views.add(view)});
    for(const view of views)view.applySectionStates();
    if(changed)this.plugin.queueSave();
  }

  setFolderSectionExpanded(expanded) { this.setSectionExpanded('folders',expanded); }

  applySectionStates() {
    const settings=this.plugin.settings;
    const state=settings.sectionExpanded?vtnSectionStates(settings):{
      pinned:settings.pinnedExpanded!==false,folders:this.folderSectionExpanded!==false,
      search:false,trash:!!this.trashExpanded};
    {
      // Every view projects one last deliberate choice, including old or merged
      // multi-open settings, without writing received values back on rendering.
      state.search=false; // Legacy setting from the former search section.
      const active=state[settings.sectionActive]?settings.sectionActive:Object.keys(state).find(key=>state[key]);
      for(const key of Object.keys(state))state[key]=key===active;
    }
    if(this.folderSectionExpanded && !state.folders){
      this.clearMoveDrag();this.clearPinnedFolderReveal();this.collapseAll(false);
    }
    this.folderSectionExpanded=state.folders;
    this.pinnedSectionExpanded=state.pinned;
    this.renderPinned();this.refreshFoldToggleButton();
    if(this.trashToggle){
      const wasOpen=this.trashExpanded;
      this.trashExpanded=state.trash&&vtnUsesLocalTrash(this.app);
      const expanded=this.trashExpanded&&!this.searchQuery;
      this.trashToggle.setAttribute('aria-expanded',String(expanded));
      this.trashBody.hidden=!expanded;
      this.trashSection.classList.toggle('is-collapsed',!expanded);
      this.syncMobileTrashButton();
      if(this.trashExpanded&&!wasOpen)void this.refreshTrash();
    }
  }

  refreshFoldToggleButton() {
    if (!this.folderToggleButton) return;
    const expanded = !this.searchQuery && this.folderSectionExpanded !== false;
    this.folderToggleButton.setAttribute('aria-expanded', String(expanded));
    this.folderToggleButton.removeAttribute('aria-label');
    this.folderToggleButton.removeAttribute('title');
    if (this.scrollEl) this.scrollEl.hidden = !expanded;
    this.folderSection?.classList.toggle('is-collapsed', !expanded);
    this.rootEl?.classList.toggle('is-folder-section-collapsed', !expanded);
  }

  closeSectionInfo() {
    this.sectionInfoPopover?.close();
    this.sectionInfoPopover = null;
  }

  showOverviewInfo(button) {
    if (this.sectionInfoPopover?.trigger === button) {
      this.closeSectionInfo();
      return;
    }
    this.closeSectionInfo();
    this.openContextMenu?.close();
    const heading=uiText("tab.vault-tree-navigator");
    const paragraphs=[
      uiText("ui.overview-brings-together-pinned-notes-folders-and"),
      uiText("ui.pinned-items-are-shortcuts-renaming-moving-and")
    ];
    const popup = openSectionInfoPopover(button, heading, paragraphs, this.vaultSummary());
    this.sectionInfoPopover = popup;
    popup.setOnClose(() => { if (this.sectionInfoPopover === popup) this.sectionInfoPopover = null; });
  }

  async onClose() {
    this.mobileVaultModal?.close();
    this.openContextMenu?.close();
    this.closeSectionInfo();
    this.clearMoveDrag();
    this.clearPinDrag();
    this.disposed = true;
    this.cancelActiveFileScroll();
    this.pendingModalFocusCleanup?.();
    if (this.searchDebounce != null) clearTimeout(this.searchDebounce);
    this.pendingFrames.forEach((id) => cancelAnimationFrame(id));
    this.pendingFrames.clear();
    this.trashEntries = [];
    this.rowByPath.clear();
    this.folderByPath.clear();
    this.folderFileCounts.clear();
    this.contentEl.classList.remove('vtn-view-content');
    this.contentEl.replaceChildren();
    this.plugin.refreshMobileFooterState?.();
  }

  requestFrame(callback) {
    const id = requestAnimationFrame(() => {
      this.pendingFrames.delete(id);
      if (!this.disposed) callback();
    });
    this.pendingFrames.add(id);
  }

  rebuild() {
    if (this.disposed || !this.treeWrap) return;
    this.cancelActiveFileScroll(); // recreated DOM invalidates pending targets
    const gesture = this.movePointer;
    // Vault sync can rebuild the tree while a note is carried to Collections.
    // The gesture belongs to the file, and the pointer listeners to the document.
    if (!gesture?.linkFile || this.app.vault.getFileByPath(gesture.path) !== gesture.linkFile)
      this.clearMoveDrag();
    else if (this.rootEl?.contains(this.moveDropRow)) this.clearMoveDropHighlight();
    this.applySectionStates();
    const y = this.scrollEl.scrollTop;
    this.updateTrashVisibility();
    this.rowByPath.clear();
    this.folderByPath.clear();
    this.renderedExpandedPaths.clear();
    this.revealedPinFolderRow = null;
    if (this.revealedPinFolderPath &&
        !(this.app.vault.getAbstractFileByPath(this.revealedPinFolderPath) instanceof TFolder))
      this.revealedPinFolderPath = null;
    this.treeWrap.replaceChildren();
    const root = this.app.vault.getRoot();
    this.folderFileCounts = vtnCountFolderFiles(root);
    const entries = orderedChildren(root);
    for (const entry of entries) this.treeWrap.appendChild(this.createEntry(entry));
    if (entries.length === 0) {
      this.treeWrap.appendChild(node('div', 'vtn-empty', uiText("ui.there-are-no-folders-or-files-yet")));
    }
    this.refreshHighlights();
    this.refreshFoldToggleButton();
    if (this.searchQuery) this.renderSearchResults();
    this.scrollEl.scrollTop = y;
  }

  // Drag & Drop remains an INPUT to the existing safe move dialog; it never
  // directly changes the Vault. Obsidian/Electron can intercept native HTML5
  // `dragstart` on a button in its workspace, so use a local PointerEvent
  // gesture instead. Ordinary clicks must retain their original behavior.
  clearMoveDropHighlight() {
    if (this.moveFolderOpenTimer !== null) {
      clearTimeout(this.moveFolderOpenTimer);
      this.moveFolderOpenTimer = null;
    }
    this.moveDropRow?.classList.remove('vtn-is-drop-target', 'is-card-drop-target');
    this.moveDropRow = null;
    this.moveDropSince = 0;
  }

  clearMoveDrag() {
    const gesture = this.movePointer;
    this.movePointer = null;
    if (gesture) {
      const doc = gesture.doc;
      doc.removeEventListener('pointermove', gesture.onMove, true);
      doc.removeEventListener('pointerup', gesture.onUp, true);
      doc.removeEventListener('pointercancel', gesture.onCancel, true);
      doc.removeEventListener('keydown', gesture.onKeyDown, true);
      doc.defaultView?.removeEventListener('blur', gesture.onCancel);
    }
    this.clearMoveDropHighlight();
    // Preview lives on ownerDocument.body (outside the potentially clipped
    // tree pane). Always release it, including Escape, blur and tree rebuild.
    if (this.movePreviewEl) this.movePreviewEl.remove();
    this.movePreviewEl = null;
    this.movePreviewState = null;
    if (this.moveDragRow) this.moveDragRow.classList.remove('vtn-is-dragging');
    this.moveDragRow = null;
    this.moveDragPath = null;
  }

  createMovePreview(gesture, source, x, y) {
    const doc = gesture.doc;
    if (!doc?.body) return;
    const preview = doc.createElement('div');
    preview.className = 'vtn-move-preview';
    preview.setAttribute('aria-hidden', 'true');
    const glyph = doc.createElement('span');
    glyph.className = 'vtn-move-preview-icon';
    setIcon(glyph, source instanceof TFolder ? 'folder' : fileKindIcon(source));
    const label = doc.createElement('span');
    label.className = 'vtn-move-preview-name';
    label.textContent = source.name || gesture.path.split('/').pop();
    preview.append(glyph, label);
    doc.body.appendChild(preview);
    this.movePreviewEl = preview;
    this.movePreviewState = 'neutral';
    this.positionMovePreview(doc, x, y);
  }

  positionMovePreview(doc, x, y) {
    const preview = this.movePreviewEl;
    if (!preview) return;
    // Only a compositor-friendly transform changes during pointer movement;
    // never read geometry or force layout on every frame.
    const w = doc.defaultView?.innerWidth || 0;
    const h = doc.defaultView?.innerHeight || 0;
    const left = w ? Math.max(6, Math.min(x + 18, w - 246)) : x + 18;
    const top = h ? Math.max(6, Math.min(y + 20, h - 56)) : y + 20;
    preview.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  setMovePreviewState(state) {
    if (!this.movePreviewEl || this.movePreviewState === state) return;
    const preview = this.movePreviewEl;
    preview.classList.toggle('vtn-preview-valid', state === 'valid');
    preview.classList.toggle('vtn-preview-invalid', state === 'invalid');
    this.movePreviewState = state;
  }

  moveDropProblem(targetPath) {
    if (this.disposed || !this.moveDragPath || this.plugin.moveInProgress)
      return 'Kein aktiver Verschiebevorgang.';
    const source = this.app.vault.getAbstractFileByPath(this.moveDragPath);
    const target = targetPath ? this.app.vault.getAbstractFileByPath(targetPath) : this.app.vault.getRoot();
    return vtnMoveDestinationProblem(this.app, source, target);
  }

  // Explicit attributes distinguish destination folders from file rows. The
  // empty string is the valid Vault-root target, not a missing destination.
  moveTargetAt(gesture, x, y) {
    const hit = gesture.doc.elementFromPoint?.(x, y);
    if (gesture.linkFile) {
      const target = this.plugin.suiteCollectionDropTarget?.(hit, gesture.linkFile);
      if (target) return target;
    }
    const row = hit?.closest?.('[data-vtn-drop-folder]');
    if (!row || !this.rootEl?.contains(row)) return null;
    const path = row.getAttribute('data-vtn-drop-folder');
    return { row, path };
  }

  updateMovePointerTarget(gesture, x, y) {
    const target = this.moveTargetAt(gesture, x, y);
    const problem = target?.collectionId ? target.problem : target && this.moveDropProblem(target.path);
    this.setMovePreviewState(target ? (problem ? 'invalid' : 'valid') : 'neutral');
    if (!target || problem) {
      this.clearMoveDropHighlight();
      if (target?.collectionId) return target;
      return problem === uiText("attachments.ordinaryFileTarget") ? {...target, problem} : null;
    }
    if (this.moveDropRow === target.row) return target;
    this.clearMoveDropHighlight();
    this.moveDropRow = target.row;
    this.moveDropSince = Date.now();
    target.row.classList.add(target.collectionId ? 'is-card-drop-target' : 'vtn-is-drop-target');
    // Opening a folded folder must also work while the mouse is stationary.
    // Cancel the delayed action immediately when hovering over another row.
    if (target.path && target.row.classList.contains('vtn-folder-row') &&
        !this.plugin.expandedPaths.has(target.path)) {
      this.moveFolderOpenTimer = setTimeout(() => {
        this.moveFolderOpenTimer = null;
        if (this.movePointer === gesture && this.moveDragPath &&
            this.moveDropRow === target.row && !this.moveDropProblem(target.path) &&
            !this.plugin.expandedPaths.has(target.path)) {
          this.setFolderOpen(target.path, true);
        }
      }, 700);
    }
    return target;
  }

  attachMoveDragSource(row, path) {
    // Disabling native drag avoids Obsidian's workspace-level HTML5 drag
    // handlers and leaves the regular row click fully functional.
    row.draggable = false;
    row.classList.add('vtn-move-source');
    row.addEventListener('click', (event) => {
      if (this.moveSuppressClickRow !== row) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.moveSuppressClickRow = null;
    }, true);
    row.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0 || !event.isPrimary || this.disposed ||
          this.plugin.moveInProgress || this.movePointer) return;
      const source = this.app.vault.getAbstractFileByPath(path);
      if ((!isVaultFile(source) && !(source instanceof TFolder)) || !source.parent) return;
      const doc = row.ownerDocument || this.contentEl?.ownerDocument;
      if (!doc) return;
      const gesture = {
        id: event.pointerId, path, row, doc,
        linkFile: row.classList.contains('vtn-file-row') && isMarkdownFile(source) ? source : null,
        x: event.clientX, y: event.clientY, active: false,
      };
      gesture.onMove = (move) => {
        if (this.movePointer !== gesture || move.pointerId !== gesture.id) return;
        if (!gesture.active) {
          if (Math.hypot(move.clientX - gesture.x, move.clientY - gesture.y) < 7) return;
          // Re-check the source: a change since pointerdown must not drag a
          // stale file or start an operation while another move is running.
          if (this.disposed || this.plugin.moveInProgress ||
              this.app.vault.getAbstractFileByPath(path) !== source) {
            this.clearMoveDrag(); return;
          }
          gesture.active = true;
          this.moveDragPath = path;
          this.moveDragRow = row;
          row.classList.add('vtn-is-dragging');
          this.createMovePreview(gesture, source, move.clientX, move.clientY);
        }
        this.positionMovePreview(gesture.doc, move.clientX, move.clientY);
        move.preventDefault();
        move.stopPropagation();
        this.updateMovePointerTarget(gesture, move.clientX, move.clientY);
      };
      gesture.onUp = (up) => {
        if (this.movePointer !== gesture || up.pointerId !== gesture.id) return;
        if (!gesture.active) { this.clearMoveDrag(); return; }
        if (this.app.vault.getAbstractFileByPath(path) !== source) {
          this.clearMoveDrag();
          return;
        }
        up.preventDefault();
        up.stopPropagation();
        const target = this.updateMovePointerTarget(gesture, up.clientX, up.clientY);
        this.clearMoveDrag();
        this.moveSuppressClickRow = row;
        // Native click dispatch (if any) follows pointerup synchronously.
        // Never allow a future independent click to be consumed.
        setTimeout(() => {
          if (this.moveSuppressClickRow === row) this.moveSuppressClickRow = null;
        }, 0);
        if (!target) return;
        if (target.problem) { new Notice(target.problem); return; }
        if (target.collectionId) {
          void this.plugin.suiteLinkDroppedNote?.(gesture.linkFile, target.collectionId);
          return;
        }
        new VaultTreeMoveModal(this.app, this.plugin, path, this, target.path).open();
      };
      gesture.onCancel = () => { if (this.movePointer === gesture) this.clearMoveDrag(); };
      gesture.onKeyDown = (key) => {
        if (key.key !== 'Escape' || this.movePointer !== gesture) return;
        if (gesture.active) { key.preventDefault(); key.stopPropagation(); }
        this.clearMoveDrag();
      };
      this.movePointer = gesture;
      doc.addEventListener('pointermove', gesture.onMove, true);
      doc.addEventListener('pointerup', gesture.onUp, true);
      doc.addEventListener('pointercancel', gesture.onCancel, true);
      doc.addEventListener('keydown', gesture.onKeyDown, true);
      doc.defaultView?.addEventListener('blur', gesture.onCancel);
    });
  }

  attachMoveDropTarget(row, targetPath) {
    row.setAttribute('data-vtn-drop-folder', targetPath);
  }

  createEntry(entry) {
    if (entry instanceof TFolder) return this.createFolder(entry);
    return this.createFile(entry);
  }

  createFolder(folder) {
    const wrap = node('div', 'vtn-item vtn-folder');
    wrap.dataset.path = folder.path;
    const row = node('button', 'vtn-row vtn-folder-row');
    row.type = 'button';
    row.dataset.folderPath = folder.path;
    if (this.revealedPinFolderPath === folder.path) {
      row.classList.add('vtn-pin-revealed-folder');
      this.revealedPinFolderRow = row;
    }
    // Folder name is visible; aria-expanded describes its state.
    const isOpen = this.plugin.expandedPaths.has(folder.path);
    row.setAttribute('aria-expanded', String(isOpen));
    const chevron = node('span', 'vtn-chevron');
    setIcon(chevron, 'chevron-right');
    row.appendChild(chevron);
    row.appendChild(node('span', 'vtn-name', folder.name));
    this.updateFolderProtectionBadge(row);
    const total = this.folderFileCounts.get(folder.path) || 0;
    if (total > 0) {
      const countEl = node('span', 'vtn-folder-count', String(total));
      countEl.setAttribute('aria-hidden', 'true');
      row.appendChild(countEl);
      row.appendChild(node('span', 'vtn-sr-only', uiText("ui.notes-web-links-and-bases-including-subfolders", {0: (total)})));
    }
    wrap.appendChild(row);

    const branch = node('div', 'vtn-branch');
    const inside = node('div', 'vtn-branch-inner');
    branch.appendChild(inside);
    wrap.appendChild(branch);
    const instance = { folder, row, branch, inside, mounted: false };
    this.folderByPath.set(folder.path, instance);

    if (isOpen) {
      this.renderedExpandedPaths.add(folder.path);
      this.mountFolder(instance);
      branch.classList.add('is-open');
      branch.inert = false;
      branch.setAttribute('aria-hidden', 'false');
      wrap.classList.add('is-expanded');
    } else {
      branch.inert = true;
      branch.setAttribute('aria-hidden', 'true');
    }

    this.attachMoveDragSource(row, folder.path);
    this.attachMoveDropTarget(row, folder.path);
    row.addEventListener('click', () => {
      this.clearPinnedFolderReveal();
      this.setManualFolderOpen(folder.path, !this.plugin.expandedPaths.has(folder.path));
    });
    row.addEventListener('contextmenu', (evt) => this.showFolderMenu(evt, folder.path));
    row.addEventListener('keydown', (evt) => {
      if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) {
        this.showFolderMenu(evt, folder.path, row);
      } else if (evt.key === 'ArrowRight' && !this.plugin.expandedPaths.has(folder.path)) {
        this.setManualFolderOpen(folder.path, true); evt.preventDefault();
      } else if (evt.key === 'ArrowLeft' && this.plugin.expandedPaths.has(folder.path)) {
        this.setManualFolderOpen(folder.path, false); evt.preventDefault();
      }
    });
    return wrap;
  }

  showActionMenu(evt, trigger, actions, fromToolbar = false) {
    evt.preventDefault();
    evt.stopPropagation();
    // Repeated toolbar clicks toggle the SAME menu instead of closing and
    // immediately reopening it. Folder context menus still replace each other.
    if (fromToolbar && this.openContextMenu && this.openContextMenuTrigger === trigger) {
      this.openContextMenu.close();
      return;
    }
    this.openContextMenu?.close();
    const doc = this.contentEl.ownerDocument;
    const bounds = trigger.getBoundingClientRect();
    const keyboard = evt.type === 'keydown';
    const point = fromToolbar ? { x: bounds.left, y: bounds.bottom }
      : (keyboard ? { x: bounds.left + 22, y: bounds.bottom - 2 }
        : { x: evt.clientX, y: evt.clientY });
    const menu = vtnContextMenu(doc, trigger, point, actions);
    this.openContextMenu = menu;
    this.openContextMenuTrigger = trigger;
    if (fromToolbar) trigger.setAttribute('aria-expanded', 'true');
    menu.setOnClose(() => {
      if (this.openContextMenu === menu) {
        this.openContextMenu = null;
        this.openContextMenuTrigger = null;
        if (fromToolbar) trigger.setAttribute('aria-expanded', 'false');
      }
    });
  }

  updateFolderProtectionBadge(row) {
    const rule = protectionFor(this.app)?.covering(row.dataset.folderPath);
    row.querySelector(':scope > .vtn-folder-protection-badge')?.remove();
    if (!rule) return;
    const label = uiText('folderProtection.' + rule.mode);
    const badge = node('span', 'vtn-folder-protection-badge');
    badge.dataset.mode = rule.mode;
    badge.title = rule.path === row.dataset.folderPath ? label
      : uiText("folderProtection.inherited", {mode:label, path:rule.path});
    setIcon(badge, rule.mode === 'block' ? 'lock' : 'shield-alert');
    badge.querySelector('svg')?.setAttribute('aria-hidden', 'true');
    badge.append(node('span', 'vtn-sr-only', badge.title));
    row.insertBefore(badge, row.querySelector(':scope > .vtn-folder-count'));
  }

  folderProtectionActions(path) {
    const protection = protectionFor(this.app);
    if (!protection || !(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)) return [];
    const stored = protection.modeFor(path);
    const save = mode => void protection.setMode(path, mode).catch(error => new Notice(error.message));
    return [{
      title:uiText("folderProtection.add"), icon:'shield',
      submenu:[
        {title:uiText("folderProtection.warn"), icon:'shield-alert', checked:stored === 'warn', run:() => save('warn')},
        {title:uiText("folderProtection.block"), icon:'lock', checked:stored === 'block', run:() => save('block')},
        {title:uiText("folderProtection.removeMenu"), icon:'shield-off', disabled:!stored, run:() => save(null)}
      ]
    }];
  }

  showFolderMenu(evt, path, trigger = evt.currentTarget) {
    if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)) return;
    const pinKey = VTN_FOLDER_PIN_PREFIX + path;
    const pinned = this.plugin.settings.pinnedPaths.includes(pinKey);
    this.showActionMenu(evt, trigger, [
      { title: pinned ? uiText("ui.unpin") : uiText("ui.pin"),
        icon: pinned ? 'pin-off' : 'pin',
        run: () => pinned ? this.plugin.unpinFile(pinKey) : void this.plugin.pinFile(path) },
      { separator: true },
      { title: uiText("ui.create-note"), icon: 'file-plus', run: () => this.plugin.openNewNote(path, this) },
      { title: uiText("ui.create-web-link"), icon: 'globe', run: () => this.plugin.openNewWeblink(path, this) },
      { title: uiText("ui.new-subfolder"), icon: 'folder-plus', run: () => this.plugin.openNewFolder(path, this) },
      { separator: true },
      { title: uiText("ui.rename-2"), icon: 'pencil', run: () => new VaultTreeRenameModal(this.app, path).open() },
      { title: uiText("ui.move-to"), icon: 'folder-input', run: () => new VaultTreeMoveModal(this.app, this.plugin, path, this).open() },
      { separator: true },
      ...this.folderProtectionActions(path),
      { title: uiText("ui.delete-folder"), icon: 'trash-2', run: () => new VaultTreeTrashModal(this.app, path).open() },
    ]);
  }

  showFileMenu(evt, path, trigger = evt.currentTarget) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!isVaultFile(file)) return;
    const canPopout = vnVtnIsBaseFile(file) && vtnCanOpenBasePopout(this.app.workspace);
    const opensInTab = canPopout && this.plugin.settings.baseTabPaths.includes(path);
    const pinnable = vtnPinnableFile(file);
    const pinned = this.plugin.settings.pinnedPaths.includes(path);
    this.showActionMenu(evt, trigger, [
      ...(pinnable ? [{title:pinned ? uiText("ui.unpin") : uiText("ui.pin"),
        icon:pinned ? 'pin-off' : 'pin',
        run:()=>pinned ? this.plugin.unpinFile(path) : void this.plugin.pinFile(path)}] : []),
      ...(pinnable ? [{separator:true}] : []),
      ...(canPopout ? [{
        title: opensInTab ? uiText("ui.always-open-in-a-separate-window") : uiText("ui.always-open-in-the-tab"),
        icon: opensInTab ? 'external-link' : 'panel-top',
        run: () => { void this.plugin.setBasePopout(path, opensInTab); },
      }] : []),
      ...(isMarkdownFile(file) ? [
        { title: uiText("ui.edit-categories-cat-sub"), icon: 'tags', run: () => this.openCategoriesForNote(path) },
        { separator: true },
      ] : []),
      { title: uiText("ui.rename-2"), icon: 'pencil', run: () => new VaultTreeRenameModal(this.app, path).open() },
      { title: uiText("ui.move-to"), icon: 'folder-input', run: () => new VaultTreeMoveModal(this.app, this.plugin, path, this).open() },
      { separator: true },
      { title: uiText(isMarkdownFile(file)?"ui.delete-note-2":"ui.delete-file"), icon: 'trash-2', run: () => {
        if (!isMarkdownFile(file) || !this.plugin.suiteTrashNote?.(path)) new VaultTreeTrashModal(this.app, path).open();
      } },
    ]);
  }

  clearPinnedFolderReveal() {
    if (!this.revealedPinFolderPath) return;
    this.revealedPinFolderRow?.classList.remove('vtn-pin-revealed-folder');
    this.revealedPinFolderPath = null;
    this.revealedPinFolderRow = null;
    this.refreshHighlights();
  }

  revealPinnedFolder(path) {
    this.cancelActiveFileScroll(); // a deliberate folder jump takes priority
    const folder = this.app.vault.getAbstractFileByPath(path);
    if (!(folder instanceof TFolder) || !folder.path) {
      new Notice(uiText("ui.the-pinned-folder-is-no-longer-available"));
      return;
    }
    this.clearPinnedFolderReveal();
    this.revealedPinFolderPath = path;
    // Only virtual navigation; open the real tree ancestors and the target.
    // Never invoke the physical file move drag or change the active editor.
    this.clearSearchAndReveal(path, true);
    this.revealedPinFolderRow = this.folderByPath.get(path)?.row || null;
    this.revealedPinFolderRow?.classList.add('vtn-pin-revealed-folder');
    this.refreshHighlights();
  }

  revealCreatedFolder(path) {
    if (this.disposed || !this.treeWrap) return;
    if (this.searchQuery) {
      this.searchInput.value = '';
      this.onSearchChanged(true);
    }
    const instance = this.folderByPath.get(path);
    if (!instance) return;
    this.requestFrame(() => {
      if (this.folderByPath.get(path) !== instance) return;
      instance.row.scrollIntoView({ block: 'nearest' });
      instance.row.focus({ preventScroll: true });
    });
  }

  mountFolder(instance) {
    if (instance.mounted) return;
    instance.mounted = true;
    const entries = orderedChildren(instance.folder);
    for (const entry of entries) instance.inside.appendChild(this.createEntry(entry));
    if (entries.length === 0) {
      instance.inside.appendChild(node('div', 'vtn-empty-folder', uiText("ui.empty")));
    }
  }

  createFile(file) {
    const wrap = node('div', 'vtn-item vtn-file');
    const row = node('button', 'vtn-row vtn-file-row');
    row.type = 'button';
    row.dataset.filePath = file.path;
    const offset = node('span', 'vtn-file-offset');
    row.appendChild(offset);
    row.appendChild(node('span', 'vtn-name', displayFileName(file)));
    if (!isMarkdownFile(file)) {
      const extension = node('span', 'vtn-file-extension', file.extension.toUpperCase());
      extension.setAttribute('aria-hidden', 'true');
      row.appendChild(extension);
      row.classList.add('vtn-attachment-row');
    }
    this.attachMoveDragSource(row, file.path);
    // The visible filename is a sufficient button label; avoid duplicate popups.
    row.addEventListener('click', (evt) => {
      this.clearPinnedFolderReveal();
      void this.openFile(file.path, evt);
    });
    row.addEventListener('contextmenu', (evt) => this.showFileMenu(evt, file.path, row));
    row.addEventListener('keydown', (evt) => {
      if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) this.showFileMenu(evt, file.path, row);
    });
    wrap.appendChild(row);
    this.trackFileRow(file.path, row);
    return wrap;
  }

  trackFileRow(path, row) {
    if (!this.rowByPath.has(path)) this.rowByPath.set(path, new Set());
    this.rowByPath.get(path).add(row);
    row.classList.toggle('is-active', this.activePath === path);
    if (this.activePath === path) row.setAttribute('aria-current', 'page');
  }

  // A deliberate folder action keeps one visible ancestor chain. Internal
  // expansion (file reveal and drag-hover) retains its own policy.
  setManualFolderOpen(path, open, animate = true) {
    const folder = this.app.vault.getAbstractFileByPath(path);
    if (!(folder instanceof TFolder) || !folder.path) return;
    const views = new Set([this]);
    this.plugin.forEachView(view => { if (!view.disposed) views.add(view); });
    for (const view of views) {
      view.cancelActiveFileScroll();
      if (open) {
        if (this.plugin.settings.autoCloseOtherFolders !== false)
          view.collapseUnrelatedActiveFolders(path, true, false);
        // Open from the root down, materializing lazy child rows as needed.
        view.expandParentsOf(path, true, animate, false);
      } else {
        view.setFolderOpen(path, false, animate, false);
      }
      view.refreshFoldToggleButton();
    }
    this.plugin.queueSave();
  }

  setFolderOpen(path, open, animate = true, persist = true, refresh = true) {
    const instance = this.folderByPath.get(path);
    if (!instance) return;
    if (open) {
      this.plugin.expandedPaths.add(path);
      this.renderedExpandedPaths.add(path);
    } else {
      this.plugin.expandedPaths.delete(path);
      this.renderedExpandedPaths.delete(path);
    }
    if (open) this.mountFolder(instance);
    instance.row.setAttribute('aria-expanded', String(open));
    instance.row.parentElement.classList.toggle('is-expanded', open);
    instance.branch.inert = !open;
    instance.branch.setAttribute('aria-hidden', String(!open));
    if (!animate) {
      instance.branch.classList.toggle('is-open', open);
    } else if (open) {
      // Materialize a formerly closed branch before the next animation frame.
      this.requestFrame(() => {
        if (this.plugin.expandedPaths.has(path)) instance.branch.classList.add('is-open');
      });
    } else {
      instance.branch.classList.remove('is-open');
    }
    if (refresh) this.refreshFoldToggleButton();
    if (persist) this.plugin.queueSave();
  }

  collapseAll(persist=true) {
    const views = new Set([this]);
    this.plugin.forEachView?.(view => { if (!view.disposed) views.add(view); });
    this.plugin.expandedPaths.clear();
    for (const view of views) {
      view.cancelActiveFileScroll();
      for (const path of Array.from(view.folderByPath.keys())) view.setFolderOpen(path, false, false, false, false);
      view.renderedExpandedPaths.clear();
      view.refreshFoldToggleButton();
    }
    if(persist)this.plugin.queueSave();
  }

  expandParentsOf(path, includeSelf = false, animate = false, persist = true) {
    let changed = false;
    for (const folderPath of ancestorFolders(path, includeSelf)) {
      // Multiple VTN views share the setting, not their individual DOM. A
      // parent already opened in another view must also open in this one.
      if (!this.plugin.expandedPaths.has(folderPath) ||
          (this.renderedExpandedPaths && !this.renderedExpandedPaths.has(folderPath))) {
        this.setFolderOpen(folderPath, true, animate, false);
        changed = true;
      }
    }
    if (changed && persist) this.plugin.queueSave();
    return changed;
  }

  collapseUnrelatedActiveFolders(filePath, includeSelf = false, persist = true) {
    // Do not traverse the Vault or scan all DOM rows: inspect only expanded
    // paths. The per-view set keeps several VTN leaves visually consistent.
    const required = new Set(ancestorFolders(filePath, includeSelf));
    const candidates = new Set([...this.plugin.expandedPaths, ...this.renderedExpandedPaths]);
    let changed = false;
    for (const path of candidates) {
      if (required.has(path)) continue;
      const instance = this.folderByPath.get(path);
      if (instance && this.renderedExpandedPaths.has(path)) {
        // No individual tree rebuild, no animation frames per collapsed row.
        this.setFolderOpen(path, false, false, false, false);
      } else {
        this.plugin.expandedPaths.delete(path);
        this.renderedExpandedPaths.delete(path);
      }
      changed = true;
    }
    if (changed) {
      this.refreshFoldToggleButton();
      if (persist) this.plugin.queueSave();
    }
    return changed;
  }

  // A Weblink modal may have been dismissed before the next note opens.
  // Remember its branch independently from the transient row selection.
  closePreviousWeblinkBranch(nextPath) {
    const previous = this.previousWeblinkPath;
    if (!previous || previous === nextPath) return;
    this.previousWeblinkPath = null;
    const required = new Set(ancestorFolders(nextPath));
    let changed = false;
    for (const path of ancestorFolders(previous).reverse()) {
      if (required.has(path)) continue;
      if (!this.plugin.expandedPaths.has(path) && !this.renderedExpandedPaths.has(path)) continue;
      if (this.folderByPath.has(path)) this.setFolderOpen(path, false, false, false, false);
      else { this.plugin.expandedPaths.delete(path); this.renderedExpandedPaths.delete(path); }
      changed = true;
    }
    if (changed) { this.refreshFoldToggleButton(); this.plugin.queueSave(); }
  }

  syncActive(file, reveal = true, modalNotification = false) {
    if (this.disposed) return;
    const actualView = this.app.workspace.activeLeaf?.view;
    clearStaleWeblinkProperties(actualView);
    if (!modalNotification) {
      // getActiveFile() can still name a hidden native tab while a navigator
      // owns focus. Never restore that historical selection after dismissal.
      if (this.activeVnModalPath && file?.path !== this.activeVnModalPath) return;
      if (actualView && (!isVaultFile(actualView.file) || actualView.file.path !== file?.path)) return;
    }
    const previousPath = this.activePath;
    if (isVaultFile(file)) {
      this.closePreviousWeblinkBranch(file.path);
      this.activePath = file.path;
    }
    else if (file !== null && file !== undefined) return;
    if (this.activePath && this.activePath !== previousPath) this.clearPinnedFolderReveal();
    if (!this.activePath) return;
    const fileStillExists = this.app.vault.getAbstractFileByPath(this.activePath);
    if (!isVaultFile(fileStillExists)) { this.activePath = null; }
    const changed = this.activePath !== previousPath;
    if (changed) this.cancelActiveFileScroll(); // deduplicate file-open / active-leaf-change
    // During startup, manual searching or with the option disabled, only
    // refresh the selection; never expand or scroll the physical tree.
    // The preceding Weblink-branch cleanup is a separate explicit behavior.
    if (this.folderSectionExpanded !== false && this.activePath && changed && reveal && this.plugin.settings.autoRevealActive && !this.searchQuery) {
      const closedOthers = this.plugin.settings.autoCollapseInactiveFolders
        ? this.collapseUnrelatedActiveFolders(this.activePath) : false;
      const openedParents = this.expandParentsOf(this.activePath, false, false);
      // Closing an unrelated branch can move the target row too; measure
      // only after the existing folder animation has settled.
      this.queueActiveFileScroll(this.activePath, openedParents || closedOthers);
    }
    this.refreshHighlights();
  }

  // A VN modal is a transient editor: after dismissal it no longer owns an
  // active note. Clear only the matching selection (tree and pinned rows).
  // Never collapse folders, change the scroll position, or touch native tabs.
  clearClosedVnModalSelection(path) {
    if (this.activeVnModalPath === path) this.activeVnModalPath = null;
    if (this.disposed || typeof path !== 'string' || this.activePath !== path) return;
    this.cancelActiveFileScroll();
    this.activePath = null;
    this.refreshHighlights();
    // Closing with Escape can cause Obsidian to restore keyboard focus to the
    // original VTN button *after* the VN modal-closed event has run. The file
    // is no longer selected, but :focus-visible then draws a blue outline.
    // Clear only that transient restored focus; normal keyboard navigation,
    // file selections and the native Tab/Split pathways remain untouched.
    this.releaseClosedModalFileFocus(path);
  }

  // A closed native Bases tab or its separate pop-out no longer represents
  // an active file. Clear only that .base selection in BOTH pinned and tree
  // rows. A duplicate still-open Bases leaf is checked by the caller.
  clearClosedBaseSelection(path) {
    if (this.disposed || typeof path !== 'string' ||
        !path.toLowerCase().endsWith('.base') || this.activePath !== path) return;
    this.cancelActiveFileScroll();
    this.activePath = null;
    this.refreshHighlights();
    this.releaseClosedModalFileFocus(path);
  }

  releaseClosedModalFileFocus(path) {
    this.pendingModalFocusCleanup?.();
    const doc = this.rootEl?.ownerDocument;
    if (!doc || !this.rootEl) return;
    const isDismissedFileButton = (element) => {
      if (!element || !this.rootEl?.contains(element)) return false;
      const row = element.closest?.('button.vtn-file-row, button.vtn-pin-row, button.vtn-result');
      if (!row) return false;
      if (row.dataset.filePath === path) return true;
      return row.classList.contains('vtn-pin-row') &&
        !vtnIsCommandPin(row.dataset.pinPath) && !vtnIsFolderPin(row.dataset.pinPath) && vtnPinTargetPath(row.dataset.pinPath) === path;
    };
    const blurMatchingFocus = () => {
      const focused = doc.activeElement;
      if (!this.disposed && isDismissedFileButton(focused)) focused.blur();
    };
    let timer = null;
    const cleanup = () => {
      doc.removeEventListener('focusin', onFocusIn, true);
      if (timer !== null) clearTimeout(timer);
      if (this.pendingModalFocusCleanup === cleanup) this.pendingModalFocusCleanup = null;
    };
    const onFocusIn = (event) => {
      if (!this.disposed && isDismissedFileButton(event.target)) {
        event.target.blur();
        cleanup();
      }
    };
    this.pendingModalFocusCleanup = cleanup;
    // Install first: the native Modal can restore focus after onClose().
    doc.addEventListener('focusin', onFocusIn, true);
    blurMatchingFocus();
    // One bounded fallback for a restoration without a focusin event (e.g.
    // keyboard focus is retained through a DOM reparenting). No polling.
    this.requestFrame(blurMatchingFocus);
    timer = setTimeout(() => {
      blurMatchingFocus();
      cleanup();
    }, 450);
  }

  cancelActiveFileScroll() {
    this.autoRevealToken++;
    if (this.autoRevealTimer !== null) {
      clearTimeout(this.autoRevealTimer);
      this.autoRevealTimer = null;
    }
  }

  queueActiveFileScroll(path, openedParents = false) {
    const token = this.autoRevealToken;
    // One geometry check per genuine file switch; zero work on editor updates.
    // If collapsed parents were opened, await their existing CSS expansion
    // before measuring, otherwise the row would move after scrolling.
    const check = () => this.requestFrame(() => {
      if (token !== this.autoRevealToken || this.activePath !== path ||
          !this.plugin.settings.autoRevealActive || this.searchQuery ||
          this.plugin.restoringLayout || !this.scrollEl || !this.treeWrap ||
          this.treeWrap.hidden) return;
      const row = this.rowByPath.get(path)?.values().next().value;
      if (!row || !row.isConnected) return;
      const scroller = this.scrollEl;
      if (scroller.clientHeight <= 0) return; // hidden sidebar tab
      const visible = scroller.getBoundingClientRect();
      const target = row.getBoundingClientRect();
      if (target.height <= 0 || visible.height <= 0) return;
      // Already comfortably visible: no write, no animated repositioning.
      const margin = Math.min(16, Math.max(0, (visible.height - target.height) / 3));
      if (target.top >= visible.top + margin && target.bottom <= visible.bottom - margin) return;
      const centerDelta = (target.top + target.bottom - visible.top - visible.bottom) / 2;
      if (Math.abs(centerDelta) < 2) return;
      const reducedMotion = scroller.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      scroller.scrollTo({ top: scroller.scrollTop + centerDelta, behavior: reducedMotion ? 'auto' : 'smooth' });
    });
    if (openedParents) {
      // Only one cancellable timer, only when a file switch expands folders.
      this.autoRevealTimer = setTimeout(() => {
        this.autoRevealTimer = null;
        if (token === this.autoRevealToken) check();
      }, this.plugin.settings.animationMs + 32);
    } else check();
  }

  refreshHighlights() {
    for (const row of this.pinnedList?.querySelectorAll('.vtn-pin-row') || []) {
      const key = row.dataset.pinPath;
      const active = !vtnIsCommandPin(key) && !vtnIsCollectionPin(key) && !row.classList.contains('vtn-pin-missing') &&
        (vtnIsFolderPin(key) ? vtnPinTargetPath(key) === this.revealedPinFolderPath
          : key === this.activePath);
      if (row.classList.contains('is-active') !== active) row.classList.toggle('is-active',active);
      if (active && row.getAttribute('aria-current') !== 'page') row.setAttribute('aria-current','page');
      if (!active && row.hasAttribute('aria-current')) row.removeAttribute('aria-current');
    }
    for (const [path, rows] of this.rowByPath) {
      const active = path === this.activePath;
      for (const row of rows) {
        // Avoid redundant class/attribute writes on every file-open and
        // active-leaf-change event. Even no-op DOM writes can invalidate styles.
        if (row.classList.contains('is-active') !== active) {
          row.classList.toggle('is-active', active);
        }
        const current = row.getAttribute('aria-current');
        if (active) {
          if (current !== 'page') row.setAttribute('aria-current', 'page');
        } else if (current !== null) {
          row.removeAttribute('aria-current');
        }
      }
    }
  }

  async openFile(path, evt) {
    // A new user action takes precedence over the short-lived focus cleanup
    // from an earlier, dismissed modal.
    this.pendingModalFocusCleanup?.();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!isVaultFile(file)) return;
    const newLeaf = evt && (evt.metaKey || evt.ctrlKey) ? 'tab' : (evt && evt.shiftKey ? 'split' : false);
    if (!newLeaf && vnVtnIsBaseFile(file) && vtnCanOpenBasePopout(this.app.workspace) &&
        !this.plugin.settings.baseTabPaths.includes(file.path)) {
      await this.plugin.openBase(file);
      return;
    }
    try {
      if (!newLeaf && await vtnTryOpenInVnModal(this.app,this.plugin,file)) {
        this.activePath=file.path;
        this.refreshHighlights();
        return;
      }
      const workspace = this.app.workspace;
      // Ordinary clicks go to the same native right-side editor as VN.
      // Cmd/Ctrl and Shift preserve Obsidian's explicit new-tab/split action.
      // Without an open VN root view, VTN keeps its independent native routing.
      const leaf = newLeaf ? workspace.getLeaf(newLeaf)
        : (vnVtnResolveEditorLeaf(workspace, null, true) || workspace.getLeaf(false));
      if (leaf) {
        const webLink = await vtnOpenFileWithWeblinkReading(this.app, leaf, file, true);
        if (webLink === true) this.previousWeblinkPath = file.path;
        if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(leaf);
        if (typeof workspace.setActiveLeaf === 'function') workspace.setActiveLeaf(leaf, { focus: true });
      }
      this.activePath = file.path;
      this.refreshHighlights();
    } catch (error) {
      console.error('[Vault Tree Navigator] Konnte die Datei nicht öffnen:', error);
      new Notice(uiText("ui.could-not-open-this-file-in-obsidian"));
    }
  }

  onSearchChanged(immediate = false) {
    this.cancelActiveFileScroll(); // searching is deliberate manual navigation
    if (this.searchDebounce != null) clearTimeout(this.searchDebounce);
    const apply = () => {
      if (this.disposed) return;
      const wasSearching=Boolean(this.searchQuery);
      this.searchQuery = normalizeSearch(this.searchInput.value);
      const searching=Boolean(this.searchQuery);
      this.searchResults.hidden = this.searchScroll.hidden = !searching;
      if(searching!==wasSearching){
        this.rootEl.classList.toggle('is-searching',searching);
        this.applySectionStates();
      }
      if (this.searchQuery) this.renderSearchResults();
      else {
        this.searchResults.replaceChildren();
      }
    };
    if (immediate) apply();
    else this.searchDebounce = setTimeout(apply, 90);
  }

  renderSearchResults() {
    this.searchResults.replaceChildren();
    if (!this.searchQuery) return;
    const matches = [];
    for (const entry of this.app.vault.getAllLoadedFiles()) {
      if (!(entry instanceof TFolder) && !isVaultFile(entry)) continue;
      if (!entry.path) continue;
      const name = entry instanceof TFolder ? entry.name : (isMarkdownFile(entry) ? entry.basename : entry.name);
      const label = normalizeSearch(name);
      const path = normalizeSearch(entry.path);
      if (label.includes(this.searchQuery) || path.includes(this.searchQuery)) {
        matches.push({ entry, name, score: label.startsWith(this.searchQuery) ? 0 : label.includes(this.searchQuery) ? 1 : 2 });
      }
    }
    matches.sort((a, b) => a.score - b.score || collator.compare(a.name, b.name) || collator.compare(a.entry.path, b.entry.path));
    if (!matches.length) {
      this.searchResults.appendChild(node('div', 'vtn-empty', uiText("ui.no-suitable-folders-or-files")));
      return;
    }
    const heading = node('div', 'vtn-result-count', uiText("ui.hits", {0: (matches.length), 1: (matches.length > MAX_RESULTS ? ` · erste ${MAX_RESULTS}` : '')}));
    this.searchResults.appendChild(heading);
    for (const match of matches.slice(0, MAX_RESULTS)) {
      const folder = match.entry instanceof TFolder;
      const row = node('button', 'vtn-result');
      row.type = 'button';
      if (!folder) row.dataset.filePath = match.entry.path;
      const iconEl = node('span', 'vtn-result-icon');
      setIcon(iconEl, folder ? 'folder' : fileKindIcon(match.entry));
      const textEl = node('span', 'vtn-result-text');
      textEl.appendChild(node('span', 'vtn-result-name', match.name));
      textEl.appendChild(node('span', 'vtn-result-path', match.entry.path));
      row.append(iconEl, textEl);
      if (folder) {
        row.dataset.folderPath = match.entry.path;
        this.updateFolderProtectionBadge(row);
        const total = this.folderFileCounts.get(match.entry.path) || 0;
        if (total > 0) {
          const countEl = node('span', 'vtn-folder-count', String(total));
          countEl.setAttribute('aria-hidden', 'true');
          row.appendChild(countEl);
          row.appendChild(node('span', 'vtn-sr-only', uiText("ui.notes-web-links-and-bases-including-subfolders", {0: (total)})));
        }
      }
      this.attachMoveDragSource(row, match.entry.path);
      if (!folder) {
        row.classList.toggle('is-active', this.activePath === match.entry.path);
        row.addEventListener('contextmenu', (evt) => this.showFileMenu(evt, match.entry.path, row));
        row.addEventListener('keydown', (evt) => {
          if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) this.showFileMenu(evt, match.entry.path, row);
        });
        row.addEventListener('click', (evt) => {
          this.clearPinnedFolderReveal();
          if (!(evt.metaKey || evt.ctrlKey || evt.shiftKey)) {
            this.clearSearchAndReveal(match.entry.path, false);
          }
          void this.openFile(match.entry.path, evt);
        });
      } else {
        row.classList.add('vtn-folder-row');
        this.attachMoveDropTarget(row, match.entry.path);
        row.addEventListener('click', () => {
          this.clearPinnedFolderReveal();
          this.clearSearchAndReveal(match.entry.path, true);
        });
        row.addEventListener('contextmenu', (evt) => this.showFolderMenu(evt, match.entry.path, row));
        row.addEventListener('keydown', (evt) => {
          if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) this.showFolderMenu(evt, match.entry.path, row);
        });
      }
      this.searchResults.appendChild(row);
    }
  }

  clearSearchAndReveal(path, isFolder) {
    this.setFolderSectionExpanded(true);
    this.cancelActiveFileScroll();
    this.searchInput.value = '';
    this.onSearchChanged(true);
    if (isFolder) this.setManualFolderOpen(path, true, false);
    else this.expandParentsOf(path, false, false);
    this.requestFrame(() => {
      const instance = isFolder ? this.folderByPath.get(path) : null;
      const row = isFolder ? instance?.row : this.rowByPath.get(path)?.values().next().value;
      if (row) { row.scrollIntoView({ block: 'nearest' }); row.focus({ preventScroll: true }); }
    });
  }

  vaultSummary() {
    const files = this.app.vault.getAllLoadedFiles();
    const folderCount = files.filter((f) => f instanceof TFolder && f.path).length;
    const noteCount = files.filter(isMarkdownFile).length;
    const attachmentCount = files.filter((f) => isVaultFile(f) && !isMarkdownFile(f)).length;
    return uiText("ui.folders-notes-attachments", {0: (folderCount), 1: (noteCount), 2: (attachmentCount)});
  }
}

class VaultTreeNavigatorSettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName(uiText("ui.templates-and-web-links")).setDesc(uiText("ui.shared-defaults-for-overview-and-collections")).addButton(button=>button.setButtonText(uiText("ui.open-defaults")).onClick(()=>this.plugin.suiteOpenDefaults?.()));
    new Setting(containerEl)
      .setName(uiText("ui.import-browser-bookmarks"))
      .setDesc(uiText("ui.analyze-chrome-firefox-and-edge-bookmark-exports"))
      .addButton(button => button.setButtonText(uiText("ui.import-html")).onClick(() => this.plugin.openBookmarkImporter()));
    new Setting(containerEl)
      .setName(uiText("ui.local-obsidian-trash"))
      .setDesc(vtnUsesLocalTrash(this.app)
        ? uiText("ui.active-the-retractable-trash-view-appears-underneath")
        : uiText("ui.not-active-under-obsidian-files-links-deleted"));
    new Setting(containerEl).setName(uiText("ui.bases-in-separate-windows")).setDesc(uiText("ui.on-desktop-bases-open-in-a-separate"));
    new Setting(containerEl)
      .setName(uiText("ui.folder-animation-duration"))
      .setDesc(uiText("ui.a-short-smooth-animation-when-expanding-or"))
      .addDropdown((drop) => {
        for (const [value, labelKey] of [
          ['160', 'overview.folderAnimation.fast'],
          ['240', 'overview.folderAnimation.standard'],
          ['320', 'overview.folderAnimation.gentle'],
        ]) {
          drop.addOption(value, uiText(labelKey, {duration: value}));
        }
        drop.setValue(String(this.plugin.settings.animationMs));
        drop.onChange(async (value) => {
          this.plugin.settings.animationMs = Number(value);
          for (const leaf of this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            const view = leaf.view;
            if (view instanceof VaultTreeView && view.rootEl) {
              view.rootEl.style.setProperty('--vtn-motion-ms', `${value}ms`);
            }
          }
          await this.plugin.saveSettings();
        });
      });
  }

  renderFolderSettings(containerEl) {
    containerEl.createEl('h3',{text:uiText("folders.tree")});
    new Setting(containerEl)
      .setName(uiText("ui.show-active-file-in-the-folder-tree"))
      .setDesc(uiText("ui.expand-parent-folders-as-needed-when-the"))
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.autoRevealActive)
        .onChange(async (value) => {
          this.plugin.settings.autoRevealActive = value;
          if (!value) this.plugin.forEachView((view) => view.cancelActiveFileScroll());
          await this.plugin.saveSettings();
        }));
    new Setting(containerEl)
      .setName(uiText("ui.collapse-other-folders-when-opening-a-folder"))
      .setDesc(uiText("ui.collapse-other-branches-when-opening-a-folder"))
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.autoCloseOtherFolders)
        .onChange(async (value) => {
          this.plugin.settings.autoCloseOtherFolders = value;
          await this.plugin.saveSettings();
        }));
    new Setting(containerEl)
      .setName(uiText("ui.collapse-other-folders-when-switching-files"))
      .setDesc(uiText("ui.when-the-active-file-changes-keep-its"))
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.autoCollapseInactiveFolders)
        .onChange(async (value) => {
          this.plugin.settings.autoCollapseInactiveFolders = value;
          await this.plugin.saveSettings();
        }));
    containerEl.createEl('h3',{text:uiText("folders.restore")});
    new Setting(containerEl)
      .setName(uiText("ui.destination-folder-for-restored-files"))
      .setDesc(uiText("ui.vault-relative-folder-for-example-wiederhergestellt-it"))
      .addText((text) => text
        .setPlaceholder('Wiederhergestellt')
        .setValue(this.plugin.settings.trashRestoreFolder)
        .onChange(async (value) => {
          if (!vtnValidRestoreFolder(value)) return; // Do not persist incomplete paths while typing.
          this.plugin.settings.trashRestoreFolder = value;
          await this.plugin.saveSettings();
        }));
  }
}

// Shared implementation; retain each module's native Obsidian API bindings.
const {exclusiveInstall,exclusiveReferences,EXCLUSIVE_ASSET_COORDINATOR_KEY} = require('../asset-ownership.cjs')({TFile,TFolder,Notice});





module.exports = class VaultTreeNavigatorPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.exclusiveAssetOwnership = exclusiveInstall(this);
    // Always start folded; expansion remains interactive during this session.
    // Do not restore last session's expandedPaths from data.json.
    this.expandedPaths = new Set(this.suiteResumePresentation?this.settings.expandedPaths:[]);
    // Obsidian may emit file-open/active-leaf-change events while restoring its
    // layout. Those events must not expand folders before startup completes.
    this.restoringLayout = true;
    this.saveTimer = null;
    this.refreshTimer = null;
    this.activationPromise = null;
    this.updateInProgress = false;
    this.moveInProgress = false;
    this.pendingFolderReveal = null;
    this.filesDockSizingState = null;
    this.filesDockSizingTimer = null;
    this.basePopoutEscapeBindings = new Map();
    this.closedBaseSelectionTimer = null;
    // Keep a durable, non-destructive index outside the Vault's .trash folder.
    this.trashOrderIndex = vtnTrashOrderImport(this.settings.trashChronology);
    this.trashOrderScanned = false;
    this.trashOrderPending = [];
    this.trashOrderTimer = null;
    this.trashOrderRetryTimer = null;
    this.trashOrderQueue = Promise.resolve();

    this.registerView(VIEW_TYPE, (leaf) => new VaultTreeView(leaf, this));
    const ribbonIcon = this.addRibbonIcon(OVERVIEW_ICON, uiText("ui.open-overview"), () => { void this.activateView(true); });
    if (ribbonIcon) {
      // addRibbonIcon's standard aria-label triggers an immediate Obsidian
      // tooltip. Keep the icon accessible without adding a hover popup.
      ribbonIcon.classList.add('vtn-ribbon');
      ribbonIcon.removeAttribute('aria-label');
      ribbonIcon.removeAttribute('title');
      addAccessibleName(ribbonIcon, uiText("ui.open-overview"));
    }
    this.addCommand({ id: 'open-navigator', name: uiText("ui.open-overview"), callback: () => { void this.activateView(true); } });
    this.addCommand({ id: 'create-folder', name: uiText("ui.create-folder"), callback: () => this.openNewFolder() });
    this.addCommand({ id: 'create-note', name: uiText("ui.create-note"), callback: () => this.openNewNote() });
    this.addCommand({id:'audit-exclusive-note-assets',name:uiText("ui.check-for-shared-attachments"),callback:()=>{
      void this.exclusiveAssetOwnership.audit(false).then(result=>
        new Notice(result.before ? uiText("ui.asset-check-multiple-referenced-files-found", {0: (result.before)}) :
          uiText("ui.asset-verification-no-multiple-referenced-files-found"),10000))
        .catch(error=>new Notice(uiText("ui.attachment-check-failed", {0: (error.message)}),10000));
    }});
    this.addCommand({id:'repair-exclusive-note-assets',name:uiText("ui.repair-shared-attachments-by-making-separate-copies"),callback:()=>{
      void this.exclusiveAssetOwnership.audit(true).then(result=>
        new Notice(uiText("ui.asset-repair-own-copies-multiple-links-remain", {0: (result.fixed), 1: (result.remaining)})+
          (result.problems.length ? uiText("ui.notes-could-not-be-changed", {0: (result.problems.length)}) : ''),12000))
        .catch(error=>new Notice(uiText("ui.attachment-repair-failed", {0: (error.message)}),12000));
    }});
    this.addCommand({ id: 'create-weblink', name: uiText("ui.create-web-link"), callback: () => this.openNewWeblink() });
    this.addCommand({ id: 'import-browser-bookmarks', name: uiText("ui.import-browser-bookmarks"), callback: () => this.openBookmarkImporter() });
    this.addCommand({ id: 'collapse-all', name: uiText("ui.collapse-folder-tree"), callback: () => this.forEachView((view) => view.setFolderSectionExpanded(false)) });
    this.addSettingTab(new VaultTreeNavigatorSettingsTab(this.app, this));

    this.registerEvent(this.app.vault.on('create', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      // Native Obsidian, LMS and VTN deletions emit the same Vault event.
      // A delete event alone does not prove the file reached local .trash:
      // only a subsequent verified trash scan can give it a deletion date.
      this.scheduleTrashOrderCapture(file);
      for (const key of ['basePopoutPaths', 'baseTabPaths']) {
        const previous = this.settings[key];
        this.settings[key] = previous.filter(path =>
          path !== file.path && !(file instanceof TFolder && path.startsWith(file.path + '/')));
        if (this.settings[key].length !== previous.length) this.queueSave();
      }
      if (file instanceof TFolder) {
        for (const path of [...this.expandedPaths]) {
          if (path === file.path || path.startsWith(file.path + '/')) this.expandedPaths.delete(path);
        }
        this.queueSave();
      }
      this.scheduleRefresh();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      const noteDefault = this.settings.newNoteDefaultFolder;
      if (typeof noteDefault === 'string' &&
          (noteDefault === oldPath ||
           (file instanceof TFolder && noteDefault.startsWith(oldPath + '/')))) {
        this.settings.newNoteDefaultFolder = file.path + noteDefault.slice(oldPath.length);
        this.queueSave();
      }
      const configuredTemplate = this.settings.newNoteTemplatePath;
      if (typeof configuredTemplate === 'string' && (configuredTemplate === oldPath ||
          (file instanceof TFolder && configuredTemplate.startsWith(oldPath + '/')))) {
        this.settings.newNoteTemplatePath = file.path + configuredTemplate.slice(oldPath.length);
        this.queueSave();
      }
      for (const key of ['basePopoutPaths', 'baseTabPaths']) {
        const previous = this.settings[key];
        const migrated = previous.map(path => path === oldPath ||
          (file instanceof TFolder && path.startsWith(oldPath + '/'))
          ? file.path + path.slice(oldPath.length) : path);
        if (migrated.some((path, i) => path !== previous[i])) {
          this.settings[key] = migrated;
          this.queueSave();
        }
      }
      if (file instanceof TFolder) {
        this.expandedPaths = new Set(migrateExpandedPaths([...this.expandedPaths], oldPath, file.path));
        this.queueSave();
      }
      this.forEachView((view) => {
        if (view.previousWeblinkPath === oldPath) view.previousWeblinkPath = file.path;
        else if (file instanceof TFolder && view.previousWeblinkPath?.startsWith(oldPath + '/'))
          view.previousWeblinkPath = file.path + view.previousWeblinkPath.slice(oldPath.length);
        if (view.activePath === oldPath) view.activePath = file.path;
        else if (file instanceof TFolder && view.activePath?.startsWith(oldPath + '/')) {
          view.activePath = file.path + view.activePath.slice(oldPath.length);
        }
        if (view.revealedPinFolderPath === oldPath ||
            (file instanceof TFolder && view.revealedPinFolderPath?.startsWith(oldPath + '/'))) {
          view.revealedPinFolderPath = file.path + view.revealedPinFolderPath.slice(oldPath.length);
        }
      });
      const nextPins=vtnMigratedPinPaths(this.settings.pinnedPaths,oldPath,file.path,file instanceof TFolder);
      if (nextPins.some((p,i)=>p!==this.settings.pinnedPaths[i])) {
        this.settings.pinnedPaths=nextPins;this.queueSave();
      }
      this.forEachView(view => view.pinIconCache.clear());
      this.scheduleRefresh();
    }));
    // Final modal identity wins over transient native layout events.
    this.registerEvent(this.app.workspace.on('visual-navigator:modal-opened', (path, isWeblink) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!isVaultFile(file)) return;
      this.forEachView(view => {
        view.activeVnModalPath = path;
        view.syncActive(file, !this.restoringLayout, true);
        if (isWeblink === true) view.previousWeblinkPath = path;
      });
    }));
    // End the passive-event guard on both dismissal and explicit tab transfer.
    this.registerEvent(this.app.workspace.on('visual-navigator:modal-session-ended', path => {
      this.forEachView(view => { if (view.activeVnModalPath === path) view.activeVnModalPath = null; });
    }));
    // Dismissal clears only the modal selection; explicit tab opening retains it.
    this.registerEvent(this.app.workspace.on('visual-navigator:modal-closed', (path) =>
      this.forEachView((view) => view.clearClosedVnModalSelection(path))));
    this.registerEvent(this.app.workspace.on('file-open', (file) =>
      this.forEachView((view) => view.syncActive(file, !this.restoringLayout))));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
      this.refreshMobileFooterState();
      const file = this.app.workspace.getActiveFile();
      if (file) this.forEachView((view) => view.syncActive(file, !this.restoringLayout));
    }));
    this.registerEvent(this.app.workspace.on('layout-change', () => {
      this.refreshMobileFooterState();
      this.scheduleFilesDockWidth();
      this.scheduleClosedBaseSelectionCheck();
    }));
    const dockWin=this.app.workspace.rootSplit?.containerEl?.ownerDocument?.defaultView;
    if (dockWin) this.registerDomEvent(dockWin, 'resize', () => this.scheduleFilesDockWidth());
    this.app.workspace.onLayoutReady(() => {
      void this.initializeFoldedTree().finally(() => this.scheduleFilesDockWidth());
    });
  }

  refreshMobileFooterState() {
    for(const drawer of [this.app.workspace.leftSplit,this.app.workspace.rightSplit]) {
      const root=drawer?.containerEl;if(!root?.classList)continue;
      const content=root.querySelector('.workspace-drawer-active-tab-content');
      if(content && root.ownerDocument.body.classList.contains('is-mobile') && typeof MutationObserver==='function') {
        this.mobileFooterObservers ||= new Map();
        const previous=this.mobileFooterObservers.get(drawer);
        if(previous?.content!==content) {
          previous?.observer.disconnect();
          const observer=new MutationObserver(()=>this.refreshMobileFooterState());
          observer.observe(content,{childList:true});
          this.mobileFooterObservers.set(drawer,{content,observer});
        }
      }
      const active=drawer.children?.[drawer.currentTab];
      const nativeVault=root.querySelector('.workspace-drawer-header-switcher select');
      const compact=root.ownerDocument.body.classList.contains('is-mobile') &&
        active?.view?.getViewType?.()===VIEW_TYPE && !!active.view.mobileFooter?.isConnected &&
        !!nativeVault && typeof drawer.selectTab==='function';
      root.classList.toggle('vtn-mobile-footer-active',compact);
    }
  }

  // Obsidian does not guarantee a final file-open(null) when a Bases
  // view/tab is detached. Reconcile once after a real layout change, after
  // WorkspaceLeaf detachment has completed. Never affect Markdown, VN modals,
  // pinned folders, or a Base that remains open elsewhere.
  scheduleClosedBaseSelectionCheck() {
    if (!this.app.workspace?.iterateAllLeaves ||
        !this.app.workspace?.getLeavesOfType?.(VIEW_TYPE)?.some(leaf =>
          typeof leaf.view?.activePath === 'string' &&
          leaf.view.activePath.toLowerCase().endsWith('.base'))) return;
    if (this.closedBaseSelectionTimer !== null) clearTimeout(this.closedBaseSelectionTimer);
    this.closedBaseSelectionTimer = setTimeout(() => {
      this.closedBaseSelectionTimer = null;
      const workspace = this.app.workspace;
      this.forEachView(view => {
        const path = view.activePath;
        if (typeof path === 'string' && path.toLowerCase().endsWith('.base') &&
            !vtnHasOpenBaseLeaf(workspace, path)) view.clearClosedBaseSelection(path);
      });
    }, 100);
  }

  scheduleFilesDockWidth() { this.suiteDesktopLayout?.schedule(); }
  applyFilesDockWidth() { this.suiteDesktopLayout?.apply(); }

  scheduleTrashOrderCapture(file) {
    if (!vtnUsesLocalTrash(this.app) || !file || typeof file.path!=='string' ||
        file.path.startsWith(VTN_TRASH_ROOT+'/')) return;
    const at=Date.now();
    this.trashOrderPending.push({path:file.path,folder:file instanceof TFolder,at});
    // Retain only short-lived event hints; the inventory still checks each
    // actual file independently and never creates phantom deleted entries.
    this.trashOrderPending=this.trashOrderPending.filter(e=>at-e.at<10000).slice(-VTN_TRASH_ORDER_LIMIT);
    if (this.trashOrderTimer) clearTimeout(this.trashOrderTimer);
    if (this.trashOrderRetryTimer) clearTimeout(this.trashOrderRetryTimer);
    this.trashOrderTimer=setTimeout(()=>{
      this.trashOrderTimer=null;
      void this.updateTrashOrderAndViews();
      // Some native trash operations complete after their Vault delete event.
      this.trashOrderRetryTimer=setTimeout(()=>{
        this.trashOrderRetryTimer=null;
        void this.updateTrashOrderAndViews();
      },1500);
    },450);
  }

  scanTrashChronologically() {
    const process=async()=>{
      const physical=await vtnScanLocalTrash(this.app.vault.adapter);
      const entries=physical.entries.filter(entry=>!vtnTrashMetadata(entry));
      const scan={...physical,entries,hiddenMetadataCount:physical.entries.length-entries.length};
      const now=Date.now();
      this.trashOrderPending=this.trashOrderPending.filter(e=>now-e.at<10000);
      const {index,changed}=vtnTrackTrashOrder(this.trashOrderIndex,scan.entries,
        this.trashOrderPending,now,this.trashOrderScanned,scan.truncated);
      this.trashOrderIndex=index;
      if (!scan.truncated) this.trashOrderScanned=true;
      if (changed) {
        this.settings.trashChronology=vtnTrashOrderExport(index);
        this.queueSave();
      }
      return {...scan,entries:vtnSortTrashByDeletion(scan.entries,index)};
    };
    // Serialize scans: simultaneous view updates and delete events must never
    // allow a stale read to overwrite more recent deletion timestamps.
    const run=this.trashOrderQueue.catch(()=>{}).then(process);
    this.trashOrderQueue=run.catch(()=>{});
    return run;
  }

  async updateTrashOrderAndViews() {
    if (!vtnUsesLocalTrash(this.app)) return;
    try {
      const scan=await this.scanTrashChronologically();
      this.forEachView(view=>{
        view.setMobileTrashCount?.(String(vtnTrashDisplayEntries(scan).length)+(scan.truncated?'+':''));
        if (view.trashExpanded && !view.trashLoading) void view.refreshTrash();
      });
    } catch(error) {
      console.warn('[Vault Tree Navigator] Papierkorb-Zeitindex konnte nicht aktualisiert werden:',error);
    }
  }

  forEachView(callback) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof VaultTreeView) callback(leaf.view);
    }
  }

  async initializeFoldedTree() {
    // Restore VTN's view first; layout restoration can fire file-open events.
    try {
      await this.activateView(false);
    } finally {
      // Start collapsed on EVERY reload, irrespective of stored expandedPaths
      // and transient focus events during the workspace restore.
      if(!this.suiteResumePresentation)this.expandedPaths.clear();
      this.forEachView((view) => {
        view.rebuild();
        if (view.trashExpanded) void view.refreshTrash();
        view.syncActive(this.app.workspace.getActiveFile(), false);
      });
      this.restoringLayout = false;
    }
  }

  async activateView(reveal) {
    const pick=type=>{
      const w=this.app.workspace,all=w.getLeavesOfType(type);
      const doc=w.rootSplit?.containerEl?.ownerDocument || (typeof document!=='undefined'?document:null);
      return doc?.body?.classList.contains('is-mobile')?all.find(leaf=>leaf.getRoot?.()===w.leftSplit):all[0];
    };
    if (this.activationPromise) {
      await this.activationPromise;
      if (reveal) {
        const leaf = pick(VIEW_TYPE);
        if (leaf) await this.app.workspace.revealLeaf(leaf);
      }
      this.app.workspace.trigger?.('vault-tree-navigator:view-ready');
      return;
    }
    this.activationPromise = (async () => {
      const workspace = this.app.workspace;
      // Remove only obsolete copies of our own view made by older mobile
      // close handling. Keep the canonical Files drawer and every user note.
      const mobile=workspace.rootSplit?.containerEl?.ownerDocument?.body?.classList.contains('is-mobile');
      const legacy=mobile?workspace.getLeavesOfType(VIEW_TYPE).filter(l=>l.getRoot?.()===workspace.rootSplit):[];
      const wasLegacyActive=legacy.includes(workspace.activeLeaf);
      let leaf = pick(VIEW_TYPE);
      let created = false;

      // Place our tab beside the native file explorer, rather than splitting
      // the left sidebar vertically (the unwanted layout in 0.1.0).
      const explorer = pick('file-explorer');
      const tabs = explorer && explorer.parent;
      const createTab = () => tabs && typeof workspace.createLeafInParent === 'function'
        ? workspace.createLeafInParent(tabs, tabs.children.length)
        : workspace.getLeftLeaf(false);

      if (leaf && tabs && leaf.parent !== tabs && typeof workspace.createLeafInParent === 'function') {
        // Migrate an existing 0.1.0 view: create the replacement successfully
        // before detaching only our former lower-sidebar leaf.
        let replacement = null;
        try {
          replacement = workspace.createLeafInParent(tabs, tabs.children.length);
          if (!replacement) throw new Error(uiText("ui.could-not-create-the-top-sidebar-tab"));
          await replacement.setViewState({ type: VIEW_TYPE, active: true });
          leaf.detach();
          leaf = replacement;
          created = true;
        } catch (error) {
          if (replacement) replacement.detach();
          console.error('[Vault Tree Navigator] Konnte die Ansicht nicht in die obere Tab-Leiste verschieben:', error);
        }
      }

      if (!leaf) {
        leaf = createTab();
        if (!leaf) return;
        created = true;
        await leaf.setViewState({ type: VIEW_TYPE, active: true });
      }
      if(leaf?.view?.getViewType?.()===VIEW_TYPE && (!mobile || leaf.getRoot?.()===workspace.leftSplit)) {
        if(reveal || created || wasLegacyActive)await workspace.revealLeaf(leaf);
        for(const old of legacy)if(old!==leaf)old.detach();
      }
      this.scheduleFilesDockWidth();
      workspace.trigger?.('vault-tree-navigator:view-ready');
    })();
    try { await this.activationPromise; }
    finally { this.activationPromise = null; }
  }

  openNewFolder(parentPath = '', sourceView = null) {
    new VaultTreeNewFolderModal(this.app, this, parentPath, sourceView).open();
  }

  openNewNote(parentPath = null, sourceView = null) {
    new VaultTreeNewNoteModal(this.app, this, parentPath, sourceView).open();
  }

  openNewWeblink(parentPath = null, sourceView = null) {
    new VaultTreeNewWeblinkModal(this.app, this, parentPath, sourceView).open();
  }

  openBookmarkImporter() {
    new VaultTreeBookmarkImportModal(this.app, this).open();
  }

  refreshPins() { this.forEachView(view => view.applySectionStates()); }

  refreshCollectionPins() {
    this.forEachView(view => {
      for (const row of view.pinnedList?.querySelectorAll('.vtn-pin-collection') ?? []) {
        view.updateCollectionPin(row);
      }
    });
  }

  isCollectionPinned(id) {
    return this.settings.pinnedPaths.includes(VTN_COLLECTION_PIN_PREFIX + id);
  }

  setCollectionPinned(id, pinned) {
    const key = VTN_COLLECTION_PIN_PREFIX + id;
    if (!pinned) {
      this.unpinFile(key);
      return;
    }
    if (vtnValidPinPath(key) && this.suiteCollectionName?.(id)) this.addPin(key);
  }

  async openCollectionPin(key) {
    if (!this.settings.pinnedPaths.includes(key)) return;
    const id = vtnCollectionId(key);
    if (!this.suiteCollectionName?.(id)) {
      new Notice(uiText('ui.collection-no-longer-available'));
      this.refreshCollectionPins();
      return;
    }
    await this.suiteOpenCollection?.(id);
  }

  async pinFile(path) {
    const entry = this.app.vault.getAbstractFileByPath(path);
    const key = vtnPinKey(entry);
    if (!key || !vtnValidPinPath(key)) {
      new Notice(uiText("ui.only-existing-folders-notes-web-links-and"));
      return false;
    }
    return this.addPin(key);
  }

  addPin(key) {
    if (this.settings.pinnedPaths.includes(key)) return false;
    if (this.settings.pinnedPaths.length >= VTN_PIN_LIMIT) {new Notice(uiText("ui.up-to-150-pinned-items"));return false;}
    this.settings.pinnedPaths=[...this.settings.pinnedPaths,key];
    this.settings.pinnedExpanded=true;
    this.settings.sectionExpanded={pinned:true,folders:false,search:false,trash:false};
    this.settings.sectionActive='pinned';
    this.refreshPins();this.queueSave();
    return true;
  }

  async pinCommand(id) {
    const command=vtnRegisteredCommands(this.app).find(c=>c.id===id);
    if(!command){new Notice(uiText("ui.this-command-is-currently-unavailable"));return false;}
    const key=VTN_COMMAND_PIN_PREFIX+id;
    if(this.settings.pinnedPaths.includes(key))return false;
    if(this.settings.pinnedPaths.length>=VTN_PIN_LIMIT){new Notice(uiText("ui.up-to-150-pinned-items"));return false;}
    this.settings.pinnedCommandLabels={...this.settings.pinnedCommandLabels,[id]:command.name};
    return this.addPin(key);
  }

  setPinnedCommandAlias(key,value) {
    if(!vtnIsCommandPin(key) || !this.settings.pinnedPaths.includes(key) || typeof value!=='string')return false;
    const alias=value.trim();if(alias.length>120){new Notice(uiText("ui.the-display-name-can-be-up-to"));return false;}
    const aliases={...this.settings.pinnedCommandAliases},id=vtnCommandId(key);
    if(alias)aliases[id]=alias;else delete aliases[id];
    this.settings.pinnedCommandAliases=aliases;this.refreshPins();this.queueSave();return true;
  }

  async runPinnedCommand(key) {
    const id=vtnCommandId(key);
    if(!this.settings.pinnedPaths.includes(key) || !vtnRegisteredCommands(this.app).some(c=>c.id===id)){
      new Notice(uiText("ui.this-command-is-currently-unavailable-check-whether"));this.refreshPins();return false;
    }
    try{
      const result=await this.app.commands.executeCommandById(id);
      if(result===false){new Notice(uiText("ui.this-command-cannot-run-in-the-current"));return false;}
      return true;
    }catch{new Notice(uiText("ui.could-not-run-the-command"));return false;}
  }

  unpinFile(path) {
    if (!this.settings.pinnedPaths.includes(path)) return;
    this.settings.pinnedPaths=this.settings.pinnedPaths.filter(p => p !== path);
    this.settings.pinnedCommandLabels=vtnCommandLabels(this.settings.pinnedCommandLabels,this.settings.pinnedPaths);
    this.settings.pinnedCommandAliases=vtnCommandLabels(this.settings.pinnedCommandAliases,this.settings.pinnedPaths,120);
    this.refreshPins();this.queueSave();
  }

  reorderPin(source,target,after=false) {
    const previous=this.settings.pinnedPaths;
    const next=vtnMovePin(previous,source,target,after);
    if (next.every((p,i)=>p===previous[i])) return;
    this.settings.pinnedPaths=next;
    this.refreshPins();this.queueSave();
  }

  revealCreatedFolder(path, sourceView = null) {
    // Expand real ancestors only; never change active document selection.
    for (const parent of ancestorFolders(path, false)) this.expandedPaths.add(parent);
    this.queueSave();
    this.pendingFolderReveal = { path, sourceView };
    this.scheduleRefresh();
  }

  revealMovedEntry(path, isFolder, sourceView = null) {
    for (const parent of ancestorFolders(path, false)) this.expandedPaths.add(parent);
    this.queueSave();
    this.pendingFolderReveal = { path, sourceView, isFile: !isFolder };
    this.scheduleRefresh();
  }

  scheduleRefresh() {
    // Keep true trailing debounce (120 ms after the last event), but register
    // only one timer during a flood of Vault create events. The callback may
    // re-arm once after the flood rather than cancelling thousands of timers.
    this.refreshLastRequestedAt = performance.now();
    if (this.refreshTimer != null) return;
    const fire = () => {
      const remaining = 120 - (performance.now() - this.refreshLastRequestedAt);
      if (remaining > 0) {
        this.refreshTimer = setTimeout(fire, Math.max(1, Math.ceil(remaining)));
        return;
      }
      this.refreshTimer = null;
      const reveal = this.pendingFolderReveal;
      this.pendingFolderReveal = null;
      this.forEachView((view) => {
        view.rebuild();
        view.syncActive(this.app.workspace.getActiveFile(), false);
        if (reveal && (!reveal.sourceView || reveal.sourceView === view)) {
          if (reveal.isFile) view.clearSearchAndReveal(reveal.path, false);
          else view.revealCreatedFolder(reveal.path);
        }
      });
    };
    this.refreshTimer = setTimeout(fire, 120);
  }

  queueSave() {
    if (this.updateInProgress) return;
    if (this.saveTimer != null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveSettings();
    }, 300);
  }

  async loadSettings() {
    const loaded = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
    if (!Array.isArray(this.settings.expandedPaths)) this.settings.expandedPaths = [];
    this.settings.pinnedPaths = vtnNormalizePinnedPaths(this.settings.pinnedPaths);
    this.settings.pinnedCommandLabels = vtnCommandLabels(this.settings.pinnedCommandLabels,this.settings.pinnedPaths);
    this.settings.pinnedCommandAliases = vtnCommandLabels(this.settings.pinnedCommandAliases,this.settings.pinnedPaths,120);
    this.settings.sectionExpanded=vtnSectionStates(this.settings);
    if(!['pinned','folders','search','trash'].includes(this.settings.sectionActive))
      this.settings.sectionActive=Object.keys(this.settings.sectionExpanded).find(key=>this.settings.sectionExpanded[key])||'pinned';
    this.settings.pinnedExpanded=this.settings.sectionExpanded.pinned;
    this.settings.mobilePinnedPanePercent=vtnNormalizeMobilePanePercent(this.settings.mobilePinnedPanePercent);
    if (![160, 240, 320].includes(this.settings.animationMs)) this.settings.animationMs = 240;
    this.settings.autoRevealActive = this.settings.autoRevealActive !== false;
    this.settings.autoCollapseInactiveFolders = this.settings.autoCollapseInactiveFolders !== false;
    this.settings.autoCloseOtherFolders = this.settings.autoCloseOtherFolders !== false;
    this.settings.openWithVnModal = this.settings.openWithVnModal === true;
    if (!['auto','manual','off'].includes(this.settings.filesDockWidthMode))
      this.settings.filesDockWidthMode='auto';
    for (const key of ['filesDockWidthNormal','filesDockWidthModal']) {
      if (!Number.isSafeInteger(this.settings[key]) || this.settings[key]<160 || this.settings[key]>500)
        this.settings[key]=DEFAULT_SETTINGS[key];
    }
    // Preserve a syntactically valid missing path, so the user can fix it in settings.
    // Invalid settings should also fail closed rather than creating blank notes.
    if (this.settings.newNoteDefaultFolder !== null &&
        (typeof this.settings.newNoteDefaultFolder !== 'string' ||
         this.settings.newNoteDefaultFolder.startsWith('/') ||
         this.settings.newNoteDefaultFolder.endsWith('/')))
      this.settings.newNoteDefaultFolder = null;
    if (this.settings.newNoteTemplatePath !== null && this.settings.newNoteTemplatePath !== undefined &&
        typeof this.settings.newNoteTemplatePath !== 'string') this.settings.newNoteTemplatePath = '';
    if (!vtnValidRestoreFolder(this.settings.trashRestoreFolder))
      this.settings.trashRestoreFolder = DEFAULT_SETTINGS.trashRestoreFolder;
    // Keep a syntactically valid persisted path even if the folder cannot yet
    // be resolved during startup. Real existence is checked on dialog opening.
    if (!vtnWeblinkFolderPathValid(this.settings.webLinkDefaultFolder))
      this.settings.webLinkDefaultFolder = DEFAULT_SETTINGS.webLinkDefaultFolder;
    for (const key of ['basePopoutPaths', 'baseTabPaths']) {
      this.settings[key] = [...new Set((Array.isArray(this.settings[key]) ? this.settings[key] : [])
        .filter(path => typeof path === 'string' && path.toLowerCase().endsWith('.base')))];
    }
    if (!Number.isSafeInteger(this.settings.basePopoutWidth) || this.settings.basePopoutWidth < 500 ||
        this.settings.basePopoutWidth > 6000) this.settings.basePopoutWidth = DEFAULT_SETTINGS.basePopoutWidth;
    this.settings.basePopoutCloseOnEscape = this.settings.basePopoutCloseOnEscape !== false;
    if (!Number.isSafeInteger(this.settings.basePopoutHeight) || this.settings.basePopoutHeight < 350 ||
        this.settings.basePopoutHeight > 4000) this.settings.basePopoutHeight = DEFAULT_SETTINGS.basePopoutHeight;
  }

  async setBasePopout(path, enabled) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!vnVtnIsBaseFile(file)) return;
    const tabs = new Set(this.settings.baseTabPaths);
    if (enabled) tabs.delete(file.path);
    else tabs.add(file.path);
    this.settings.baseTabPaths = [...tabs];
    // Keep the old explicit choice consistent for older Suite versions.
    const popouts = new Set(this.settings.basePopoutPaths);
    if (enabled) popouts.add(file.path);
    else popouts.delete(file.path);
    this.settings.basePopoutPaths = [...popouts];
    await this.saveSettings();
    new Notice(enabled ? uiText("ui.base-will-open-in-a-separate-window", {0: (file.basename)})
      : uiText("ui.base-will-open-in-the-tab", {0: (file.basename)}));
  }

  registerBasePopoutEscape(leaf) {
    const doc = leaf?.view?.containerEl?.ownerDocument;
    const win = doc?.defaultView;
    if (!win || !this.basePopoutEscapeBindings ||
        !this.app.workspace?.rootSplit?.containerEl?.ownerDocument ||
        doc === this.app.workspace.rootSplit.containerEl.ownerDocument) return;
    const previous = this.basePopoutEscapeBindings.get(win);
    if (previous?.leaf === leaf) return; // Reopening the same Base is idempotent.
    previous?.cleanup();
    const onKeyDown = event => {
      if (!suiteDefault(this,'baseEscape') ||
          !vtnBasePopoutMayCloseOnEscape(event, leaf, this.app.workspace, doc)) return;
      event.preventDefault();
      event.stopPropagation();
      win.close(); // Electron/Obsidian owns pop-out window lifecycle.
    };
    const selectedBasePath = leaf?.view?.file?.path;
    const cleanup = () => {
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('pagehide', onPageHide);
      if (this.basePopoutEscapeBindings?.get(win)?.cleanup === cleanup)
        this.basePopoutEscapeBindings.delete(win);
    };
    const onPageHide = () => {
      // Closing a pop-out can precede Obsidian's layout-change event. Ignore
      // its own closing document when checking for another open Base leaf.
      if (typeof selectedBasePath === 'string' &&
          !vtnHasOpenBaseLeaf(this.app.workspace, selectedBasePath, doc)) {
        this.forEachView(view => view.clearClosedBaseSelection(selectedBasePath));
      }
      cleanup();
    };
    // Window bubble phase runs after Base handlers on the document/controls.
    win.addEventListener('keydown', onKeyDown);
    win.addEventListener('pagehide', onPageHide);
    this.basePopoutEscapeBindings.set(win, { leaf, cleanup });
  }

  openBase(file) {
    this.baseOpenQueue = (this.baseOpenQueue || Promise.resolve()).catch(() => {})
      .then(async () => {
        const leaf = await vnVtnOpenBasePopout(this.app, file, baseWindowSize(this));
        this.registerBasePopoutEscape(leaf);
        return leaf;
      })
      .catch(error => {
        console.error('[Vault Tree Navigator] Base-Pop-out:',error);
        new Notice(error?.message || uiText("ui.base-could-not-be-opened-in-the"));
      });
    return this.baseOpenQueue;
  }

  saveSettings() {
    this.settings.expandedPaths = [...this.expandedPaths].sort(collator.compare);
    // Several UI actions and the debounced tree persistence can save at once.
    // Queue immutable snapshots so an older write cannot finish after a newer
    // default-folder change and silently overwrite it on disk.
    const snapshot = {
      ...this.settings,
      expandedPaths: [...this.settings.expandedPaths],
      sectionExpanded:{...this.settings.sectionExpanded},
      basePopoutPaths: [...this.settings.basePopoutPaths],
      baseTabPaths: [...this.settings.baseTabPaths],
      pinnedPaths: [...this.settings.pinnedPaths],
      pinnedCommandLabels: {...this.settings.pinnedCommandLabels},
      pinnedCommandAliases: {...this.settings.pinnedCommandAliases},
      trashChronology:vtnTrashOrderExport(this.trashOrderIndex || new Map()),
    };
    const pending = (this.settingsSavePromise || Promise.resolve())
      .catch(error => { console.error('[Vault Tree Navigator] Vorheriger Speichervorgang fehlgeschlagen:', error); })
      .then(() => this.saveData(snapshot));
    this.settingsSavePromise = pending;
    return pending;
  }

  async onunload() {
    for (const binding of [...(this.basePopoutEscapeBindings?.values() || [])])
      binding.cleanup();
    this.basePopoutEscapeBindings?.clear();
    if (this.closedBaseSelectionTimer !== null) clearTimeout(this.closedBaseSelectionTimer);
    this.closedBaseSelectionTimer = null;
    if (this.filesDockSizingTimer != null) clearTimeout(this.filesDockSizingTimer);
    this.filesDockSizingTimer=null;
    this.filesDockSizingState=null;
    if (this.trashOrderTimer) clearTimeout(this.trashOrderTimer);
    if (this.trashOrderRetryTimer) clearTimeout(this.trashOrderRetryTimer);
    await this.trashOrderQueue.catch(()=>{});
    if (this.saveTimer != null) clearTimeout(this.saveTimer);
    if (this.refreshTimer != null) clearTimeout(this.refreshTimer);
    await this.saveSettings();
    for(const record of this.mobileFooterObservers?.values()||[])record.observer.disconnect();
    this.mobileFooterObservers?.clear();
    for(const drawer of [this.app.workspace.leftSplit,this.app.workspace.rightSplit])drawer?.containerEl?.classList.remove('vtn-mobile-footer-active');
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }
};

// Optional, versioned Category Manager API. Never write CAT/SUB in VTN.
function vtnOpenCategoriesForNote(app, path) {
  const file = app?.vault?.getAbstractFileByPath?.(path);
  if (!isMarkdownFile(file)) {
    new Notice(uiText("ui.the-selected-markdown-note-is-no-longer"));
    return false;
  }
  const cm = app?.plugins?.getPlugin?.('category-manager') || app?.plugins?.plugins?.['category-manager'];
  const api = cm?.api;
  if (!api || api.version < 2 || !Array.isArray(api.managedProperties) ||
      !api.managedProperties.includes('CAT') || !api.managedProperties.includes('SUB') ||
      typeof api.openForFile !== 'function') {
    new Notice(uiText("ui.categories-are-currently-unavailable-restart-pkm-suite"));
    return false;
  }
  try {
    Promise.resolve(api.openForFile(file)).catch(error => {
      console.error('[VTN] CM-Kategorisierung fehlgeschlagen:', error);
      new Notice(uiText("ui.could-not-open-categories-2"));
    });
    return true;
  } catch (error) {
    console.error('[VTN] CM-Kategorisierung fehlgeschlagen:', error);
    new Notice(uiText("ui.could-not-open-categories-2"));
    return false;
  }
}

// Pure accessors for targeted regression tests; not invoked by Obsidian.
module.exports.__test = { vtnTrashDisplayEntries, vtnTrashFolderSnapshot, vtnRestoreLocalTrashFile, VaultTreeRestoreTrashModal, VaultTreeCommandAliasModal, vtnIsCommandPin, vtnCommandId, vtnRegisteredCommands, vtnOpenCategoriesForNote, vtnModalSiblingNotePaths, vtnTryOpenInVnModal, vtnTrashOrderKey, vtnTrashOrderImport, vtnTrashOrderExport, vtnTrashEventMatch, vtnTrackTrashOrder, vtnSortTrashByDeletion,  vtnNormalizeNewNoteTemplatePath, vtnReadNewNoteTemplate, VaultTreeNewNoteModal, ancestorFolders, vtnIsFolderPin, vtnPinTargetPath, vtnPinKey, vtnCountFolderFiles, vtnPermanentlyEmptyLocalTrash, vtnScanLocalTrash, vtnTrashSignature, VaultTreePermanentTrashModal,  vtnValidPinPath, vtnNormalizePinnedPaths, vtnMovePin, vtnMigratedPinPaths, vtnPinnableFile, VaultTreePinPickerModal, vtnBookmarkFolderHints, vtnBookmarkParse, vtnBookmarkPathPart, vtnBookmarkSubpath, vtnBookmarkFolderModel, vtnBookmarkPlan, vtnBookmarkExistingLinks, VaultTreeBookmarkImportModal, vnVtnIsBaseFile, vnVtnOpenBasePopout, vtnBasePopoutMayCloseOnEscape, VaultTreeView, vtnWeblinkUrl, vtnWeblinkFolder, vtnWeblinkFolderPathValid, vtnWeblinkFolders, VaultTreeNewWeblinkModal, vtnParseWeblink, vtnOpenFileWithWeblinkReading, vnVtnCaptureMarkdownMode };
