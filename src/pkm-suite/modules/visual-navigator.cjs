'use strict';
const {parseDocument, isMap, isScalar, isSeq} = require('yaml');
const {addWeblinkDisplay} = require('../weblink-display.cjs');
const { descriptionKey, weblinkNoteMarkdown, editWeblinkMarkdown } = require('../weblink-markdown.cjs');
const { menuBounds } = require('../menu-bounds.cjs');
const { attachmentFolder: vnVtnAssetFolder, isNoteLocalAttachment: vnVtnOwnedMoveSource, attachmentFolderOrNull, attachmentFolder: folderCleanupTargetFolder, assertOrdinaryFileTarget } = require('../attachment-location.cjs');
const {nativeDeletion,deleteFile:deleteUserFile}=require('../native-delete.cjs');
const {getDefault: suiteDefault, setDefault: saveSuiteDefault, baseWindowSize, readNoteTemplate}=require('../shared-defaults.cjs');
const {mobileNoteForm}=require('../mobile-note-form.cjs');
const {ModalToc}=require('../modal-toc.cjs');
const {formatTitle,installCopyGuard}=require('../title-hyphenation.cjs');
const {expandWeblinkProperties,clearStaleWeblinkProperties}=require('../weblink-properties.cjs');
const {openMobileWeblink}=require('../mobile-weblink.cjs');
const { normalizeTag } = require('../note-tags.cjs');
const {normalizeNoteBackdrop,changeNoteBackdrop:editNoteBackdrop,applyNoteBackdrop,clearNoteBackdrop}=require('../backdrop.cjs');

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


const { getLanguage, Plugin, PluginSettingTab, Setting, ItemView, TFile, TFolder, Menu, Modal, Notice,
  SuggestModal, setIcon, parseYaml, getFrontMatterInfo, Platform, Scope,
} = require('obsidian');
const uiText = require('../localization.cjs').createUiTranslator(getLanguage);

function vnIsMobile() {
  return Platform?.isMobile === true || (typeof document !== 'undefined' && document.body?.classList.contains('is-mobile'));
}

// Base-only pop-out navigation. Reuse an existing desktop popout for this
// exact physical file, even when it was created by the other independent
// navigator. Never move/detach an existing root editor or the VN layout.
function vnVtnIsBaseFile(file) {
  return file instanceof TFile && file.extension.toLowerCase() === 'base';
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

// Shared VN/VTN asset ownership policy v1.0.2 (identical source in both plugins).
// Resolve the configured attachment folder READ-ONLY. getNewFileParent() with
// a synthetic .png path asks Obsidian for a file creator and can emit an error;
// getAvailablePathForAttachment() may create a missing directory. Neither API
// is appropriate for inspection. Actual writes keep using Obsidian's attachment
// API with their separate collision and safety checks.

const VIEW_TYPE = 'visual-navigator-view';
const SCHEMA_VERSION = 1;
const MAX_DEPTH = 3;
const SORT_MODES = new Set(['manual', 'title', 'modified', 'created']);
const NAVIGATION_SORT_MODES = new Set(['manual', 'title', 'notes']);
// Palette identifiers, not arbitrary CSS from data.json, are persisted. The
// 8 muted colors are used for a subtle strip and a theme-aware tinted surface.
const CONTAINER_COLORS = Object.freeze({
  blue: { label: uiText("ui.blue"), hex: '#779dc4' },
  green: { label: uiText("ui.green"), hex: '#80a58c' },
  teal: { label: uiText("ui.teal"), hex: '#72a6a7' },
  purple: { label: uiText("ui.purple"), hex: '#a097be' },
  rose: { label: uiText("ui.rose"), hex: '#c18e9e' },
  amber: { label: 'Sand', hex: '#c7aa74' },
  slate: { label: uiText("ui.slate"), hex: '#8796a7' },
  orange: { label: uiText("ui.terracotta"), hex: '#c2947e' },
});
function normalizeContainerColor(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CONTAINER_COLORS, value) ? value : null;
}
// Classify the configuration, not the currently resolved number of cards. An
// empty or missing folder still counts as a folder-backed source.
function vnManualCollection(item){return !!item&&item.kind==='collection'&&Array.isArray(item.source?.paths)&&!collectionFolderSources(item).length&&!collectionPropertyFilters(item).length&&collectionPoolMode(item)!=='vault';}
function vnManualLinkTarget(item) {
  return vnManualCollection(item) && !item.source.propertyFilters?.length;
}
function vnCollectionPath(store, item) {
  const names = [item.name], seen = new Set([item.id]);
  for (let parent = store.get(item.parentId); parent && !seen.has(parent.id); parent = store.get(parent.parentId)) {
    seen.add(parent.id);
    names.unshift(parent.name);
  }
  return names.join(' / ');
}

function vnCopyTargets(store, fromId, paths) {
  if (store.get(fromId)?.kind !== 'collection' || !paths.length) return [];
  const chosen = uniquePaths(paths);
  return store.data.containers
    .filter(item => item.id !== fromId && vnManualLinkTarget(item) &&
      chosen.some(path => !item.source.paths.includes(path)))
    .map(item => ({id:item.id, name:item.name, fullPath:vnCollectionPath(store,item), count:item.source.paths.length}))
    .sort((a,b) => a.fullPath.localeCompare(b.fullPath,'de',{numeric:true}));
}

function vnLinkToCollection(picker, fromId, paths, toId) {
  picker.collectionId = toId;
  let added = 0;
  return vnSaveCollectionSource(picker, store => {
    const visiblePaths = vnCollectionLinkPaths(picker.plugin,store,fromId,paths);
    added = store.duplicateNoteLinks(fromId,visiblePaths,toId);
    if (!added) throw Error(uiText('collections.linkFailed'));
  }).then(saved => saved ? added : 0);
}

function vnCollectionLinkPaths(plugin, store, fromId, paths) {
  const source = store.get(fromId);
  const {app} = plugin;
  const categoryApi = vnCategoryApi(app);
  return uniquePaths(paths).filter(path => collectionMatchesMarkdownFile(
    source, app.vault.getFileByPath(path), app.metadataCache, store.data.propertyExcludedFolders, categoryApi
  ) === true);
}

function containerSourceType(item) {
  if (!item || item.kind !== 'collection') return 'none';
  const manual = Array.isArray(item.source?.paths) && item.source.paths.length > 0;
  const folders = Array.isArray(item.source?.folders) && item.source.folders.length > 0;
  const properties = collectionPropertyFilters(item).length > 0;
  return manual && folders ? 'mixed'
    : folders ? 'folder' : manual ? 'manual' : properties ? 'property' : 'none';
}

function normalizeSort(input) {
  return { mode: SORT_MODES.has(input?.mode) ? input.mode : 'manual', direction: input?.direction === 'desc' ? 'desc' : 'asc' };
}

// Navigation sorting changes only the *display order* of siblings. The
// underlying array in data.json remains in its original manual order.
function normalizeNavigationSort(input) {
  return {
    mode: NAVIGATION_SORT_MODES.has(input?.mode) ? input.mode : 'manual',
    direction: input?.direction === 'desc' ? 'desc' : 'asc',
  };
}
function sortContainerSiblings(siblings, sort, noteCount = () => 0) {
  const {mode, direction} = normalizeNavigationSort(sort);
  if (mode === 'manual') return siblings.slice();
  const sign = direction === 'desc' ? -1 : 1;
  // ES stable sort keeps the saved manual position for exact ties.
  return siblings.slice().sort((a, b) => {
    if (mode === 'title') return sign * a.name.localeCompare(b.name, 'de', {sensitivity: 'base', numeric: true});
    return sign * (noteCount(a) - noteCount(b));
  });
}

// 0.1.241: Clicking a group opens the first descendant collection in the
// *displayed* tree order. Use the same sibling sorter and already cached note
// counts as renderNavigation, including nested groups. Never resolve note
// contents or scan the Vault just to choose a collection.
function vnFirstCollectionInGroup(store, groupId, statsFor) {
  const visited = new Set();
  const walk = (parentId) => {
    if (visited.has(parentId)) return null;
    visited.add(parentId);
    const siblings = sortContainerSiblings(store.children(parentId),
      store.data.navigationSort, item => statsFor(item).notes);
    for (const item of siblings) {
      if (item.kind === 'collection') return { collectionId: item.id, groups: [] };
      if (item.kind === 'node') {
        const nested = walk(item.id);
        if (nested) return { collectionId: nested.collectionId, groups: [item.id, ...nested.groups] };
      }
    }
    return null;
  };
  return walk(groupId);
}

// Preserve the native full-row click and accordion behavior. A second click
// on an open group still collapses it; an empty group behaves as before.
// The return value tells the view whether to retain its existing soft scroll
// for newly expanded groups.
function vnActivateContainerClick(store, item, hasChildren, statsFor, mobile = false) {
  if (mobile && item.kind === 'node') {
    // Select only the tapped phone group; never select a child or open its preview.
    store.data.selectedId = item.id;
    if (!hasChildren) return false;
    if (store.data.expanded.includes(item.id)) { store.collapseSubtree(item.id); store.data.selectedId = item.id; return false; }
    store.expandGroup(item.id);
    return true;
  }
  store.data.selectedId = item.id;
  if (!hasChildren) return false;
  if (store.data.expanded.includes(item.id)) {
    store.collapseSubtree(item.id);
    return false;
  }
  store.expandGroup(item.id);
  const first = vnFirstCollectionInGroup(store, item.id, statsFor);
  if (first) {
    for (const groupId of first.groups) store.expandGroup(groupId);
    store.data.selectedId = first.collectionId;
  }
  return true;
}

// A collection's manual card order is a presentation choice, not a source list.
// It works equally for linked notes, folder results and live Property queries.
function sortCollectionCards(files, collection, modifiedTimes) {
  const base = sortNoteFiles(files, collection?.sort, modifiedTimes);
  if (normalizeSort(collection?.sort).mode !== 'manual') return base;
  const saved = uniquePaths(Array.isArray(collection?.cardOrder) ? collection.cardOrder : []);
  const newestFirst=(a,b)=>(Number(b.stat?.ctime)||0)-(Number(a.stat?.ctime)||0);
  if (!saved.length) {
    // Explicit links retain their source order; dynamic results start newest-first.
    const dynamic=collectionFolderSources(collection).length || collectionPropertyFilters(collection).length || collectionPoolMode(collection)==='vault';
    return dynamic?base.slice().sort(newestFirst):base;
  }
  const positions=new Map(saved.map((path,i)=>[path,i]));
  const added=base.filter(file=>!positions.has(file.path)).sort(newestFirst);
  const ordered=base.filter(file=>positions.has(file.path)).sort((a,b)=>positions.get(a.path)-positions.get(b.path));
  return [...added,...ordered];
}
function cardSortLabel(sort) {
  const {mode,direction}=normalizeSort(sort);
  if(mode==='manual')return uiText("ui.manual");
  if(mode==='title')return uiText(direction==='desc'?"ui.title-z-a":"ui.title-a-z");
  if(mode==='modified')return direction==='desc'?uiText("ui.recently-modified"):uiText("ui.least-recently-modified");
  return uiText(direction==='desc'?"ui.newest-first":"ui.oldest-first");
}

function sortNoteFiles(files, sort, modifiedTimes) {
  const { mode, direction } = normalizeSort(sort);
  if (mode === 'manual') return files.slice();
  const sign = direction === 'desc' ? -1 : 1;
  return files.slice().sort((a, b) => {
    let result = 0;
    if (mode === 'title') result = a.basename.localeCompare(b.basename, 'de', { sensitivity: 'base', numeric: true });
    else if (mode === 'modified') result = (modifiedTimes?.get(a.path) ?? a.stat?.mtime ?? 0) - (modifiedTimes?.get(b.path) ?? b.stat?.mtime ?? 0);
    else result = (a.stat?.ctime ?? 0) - (b.stat?.ctime ?? 0);
    return result * sign || a.path.localeCompare(b.path, 'de');
  });
}

// A compact browser drag image avoids snapshotting a 500px, image-backed card.
// No card content or preview is reconstructed during pointer movement.
function compactCardDragImage(doc, title) {
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = 230;
    canvas.height = 40;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#2d3640';
    ctx.beginPath();
    ctx.roundRect?.(0, 0, 230, 40, 7);
    if (ctx.roundRect) ctx.fill(); else ctx.fillRect(0, 0, 230, 40);
    ctx.font = '15px sans-serif';
    ctx.fillStyle = '#ffffff';
    let label = String(title || uiText("ui.move-note"));
    while (ctx.measureText(label).width > 202 && label.length > 4) label = label.slice(0, -2) + '…';
    ctx.fillText(label, 14, 25);
    canvas.className = 'ovn-drag-image';
    doc.body.append(canvas);
    return canvas;
  } catch (_) { return null; }
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp']);

function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
}

// Delayed VN help labels: deliberate 2-second stationary pointer hover.
// Do not use native `title`: browser timings vary and can interrupt normal work.
const VN_TOOLTIP_DELAY_MS = 2000;
function installDelayedVnTooltips(root) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  let target = null;
  let timer = null;
  let popup = null;
  let lastX = 0;
  let lastY = 0;
  function hide() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (popup) { popup.remove(); popup = null; }
    target = null;
  }
  function triggerFor(node) {
    const found = node?.closest?.('[data-ovn-tooltip]');
    if (!found || !root.contains(found) || !found.isConnected) return null;
    if (found.disabled || found.hidden || found.closest('[hidden]')) return null;
    // Text-labeled buttons already explain themselves. On narrow panes the
    // visible text may be CSS-hidden; only then is the icon hint relevant.
    for (const label of found.querySelectorAll('.ovn-sort-label, .ovn-select-label')) {
      if (label.getClientRects().length) return null;
    }
    return found;
  }
  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!target?.isConnected || !root.isConnected || popup) return;
      const label = target.getAttribute('data-ovn-tooltip');
      if (!label) return;
      const tip = doc.createElement('div');
      tip.className = 'ovn-delayed-tooltip';
      tip.setAttribute('role', 'tooltip');
      tip.textContent = label;
      doc.body.append(tip);
      const bounds = target.getBoundingClientRect();
      const w = Math.max(0, win?.innerWidth || doc.documentElement.clientWidth);
      const h = Math.max(0, win?.innerHeight || doc.documentElement.clientHeight);
      const size = tip.getBoundingClientRect();
      const x = Math.max(8, Math.min((bounds.left + bounds.right - size.width) / 2, w - size.width - 8));
      const below = bounds.bottom + 8;
      const y = below + size.height <= h - 8 ? below : Math.max(8, bounds.top - size.height - 8);
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
      popup = tip;
    }, VN_TOOLTIP_DELAY_MS);
  }
  function onOver(event) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    const next = triggerFor(event.target);
    if (next === target) return;
    hide();
    if (!next) return;
    target = next;
    lastX = event.clientX;
    lastY = event.clientY;
    schedule();
  }
  function onOut(event) {
    if (target && target.contains(event.relatedTarget)) return;
    hide();
  }
  function onMove(event) {
    if (!target) return;
    if (Math.hypot(event.clientX - lastX, event.clientY - lastY) < 5) return;
    const next = triggerFor(event.target);
    if (next !== target) { hide(); return; }
    if (popup) { popup.remove(); popup = null; }
    lastX = event.clientX;
    lastY = event.clientY;
    schedule();
  }
  root.addEventListener('pointerover', onOver);
  root.addEventListener('pointerout', onOut);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerdown', hide);
  root.addEventListener('keydown', hide);
  root.addEventListener('scroll', hide, true);
  win?.addEventListener('resize', hide);
  doc.addEventListener('visibilitychange', hide);
  return {
    hide,
    dispose() {
      hide();
      root.removeEventListener('pointerover', onOver);
      root.removeEventListener('pointerout', onOut);
      root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerdown', hide);
      root.removeEventListener('keydown', hide);
      root.removeEventListener('scroll', hide, true);
      win?.removeEventListener('resize', hide);
      doc.removeEventListener('visibilitychange', hide);
    },
  };
}

// The two SVGs follow the sketch: arrows converge onto the midline to
// collapse, and move away from it to expand. Purely presentational only.
function renderGlobalFoldIcon(glyph, collapse) {
  const doc = glyph.ownerDocument;
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const segments = collapse
    ? ['M12 2v6 M9 5l3 3 3-3', 'M4 12h16', 'M12 22v-6 M9 19l3-3 3 3']
    : ['M12 8V2 M9 5l3-3 3 3', 'M4 12h16', 'M12 16v6 M9 19l3 3 3-3'];
  for (const d of segments) {
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  glyph.replaceChildren(svg);
}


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

function openSectionInfoPopover(trigger, heading, paragraphs) {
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

function iconButton(name, label, callback, className = '') {
  const button = el('button', `ovn-icon-button ${className}`.trim());
  button.type = 'button';
  button.setAttribute('data-ovn-tooltip', label);
  // Screenreader label without Obsidian's hover popup. The icon is a separate
  // node so changing it does not remove the accessible label.
  const glyph = el('span', 'ovn-toolbar-glyph');
  glyph.setAttribute('aria-hidden', 'true');
  setIcon(glyph, name);
  const description = el('span', 'ovn-sr-only', label);
  description.id = `ovn-button-label-${makeId()}`;
  button.setAttribute('aria-labelledby', description.id);
  button.append(glyph, description);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    callback(event);
  });
  return button;
}

// Use Obsidian's accessible DOM menu implementation. The body-level host
// must cover the entire viewport: a zero-sized parent causes the popup to
// close as soon as the pointer leaves its tiny hitbox on macOS.
// The transparent host receives pointer events to bridge the distance between
// the trigger and the menu. A click outside the menu dismisses it.
function visualMenu(doc) {
  const menu = new Menu();
  menu.setUseNativeMenu(false);
  const host = doc.createElement('div');
  host.className = 'ovn-menu-host';
  doc.body.append(host);
  menu.setParentElement(host);
  host.addEventListener('pointerdown', (event) => {
    if (event.target !== host) return;
    event.preventDefault();
    event.stopPropagation();
    menu.hide();
  });
  menu.onHide(() => host.remove());
  return menu;
}

// Toolbar and container context actions use a shared stable DOM menu.
// On macOS Obsidian Menu.showAtMouseEvent could dismiss after a brief delay.
// This menu closes only on an explicit selection,
// a pointerdown outside, Escape, or view teardown. It never closes on hover.
function anchoredActionMenu(doc, trigger, actions, options = {}) {
  const popup = el('div', `ovn-action-menu ${options.context ? 'is-context-menu' : 'is-plus-menu'}`);
  popup.setAttribute('role', 'menu');
  if(options.selection)popup.classList.add('ovn-selection-menu');
  const entries = [];
  const mobileWindow = doc.body.classList.contains('is-mobile') ? doc.defaultView : null;
  let closed = false;
  let onClose = () => {};
  const dismiss = () => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    mobileWindow?.removeEventListener('resize', onResize);
    popup.remove();
    onClose();
  };
  for (const action of actions) {
    if (action.separator) {
      const separator = el('div', 'ovn-action-menu-separator');
      separator.setAttribute('role', 'separator');
      popup.append(separator);
      continue;
    }
    const item = el('button', 'ovn-action-menu-item');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    if (action.disabled) {
      item.disabled = true;
      item.setAttribute('aria-disabled', 'true');
    }
    if (action.icon) {
      const glyph = el('span', 'ovn-action-menu-icon');
      setIcon(glyph, action.icon);
      item.append(glyph);
    }
    item.append(el('span', 'ovn-action-menu-title', action.title));
    item.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (action.disabled) return;
      dismiss();
      action.run();
    });
    popup.append(item);
    if (!action.disabled) entries.push(item);
  }
  const onResize = () => dismiss();
  const onOutside = (event) => {
    // Do not remove the menu when the pointer moves between trigger and popup.
    if (popup.contains(event.target) || trigger.contains(event.target)) return;
    dismiss();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      trigger.focus();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && entries.length) {
      event.preventDefault();
      const index = entries.indexOf(doc.activeElement);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      entries[(index + delta + entries.length) % entries.length].focus();
    } else if (event.key === 'Tab') {
      // Native tab navigation may move focus outside. Treat it as dismissal.
      dismiss();
    }
  };
  doc.body.append(popup);
  // Measure after mounting. Prefer alignment to the right edge of the '+'
  // button and flip above it if the available space below is insufficient.
  const anchor = trigger.getBoundingClientRect();
  const bounds = menuBounds(popup);
  // Context menus open at the actual right-click coordinates; toolbar
  // dropdowns stay anchored to the '+' button's right edge.
  const left = options.context ? options.x : anchor.right - bounds.width;
  const top = options.context
    ? (options.y + bounds.height + 4 <= bounds.bottom
      ? options.y + 4 : options.y - bounds.height - 4)
    : (anchor.bottom + bounds.height + 6 <= bounds.bottom
      ? anchor.bottom + 6 : anchor.top - bounds.height - 6);
  bounds.place(left, top);
  doc.addEventListener('pointerdown', onOutside, true);
  doc.addEventListener('keydown', onKeyDown, true);
  mobileWindow?.addEventListener('resize', onResize);
  // First item receives keyboard focus; no mouseleave timeout is registered.
  entries[0]?.focus();
  return {
    element: popup,
    trigger,
    close: dismiss,
    setOnClose(callback) { onClose = callback; },
  };
}

function makeId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `ovn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`;
}

function uniquePaths(paths) {
  return [...new Set(paths.filter((p) => typeof p === 'string' && p.length > 0))];
}

// A folder is a dynamic source, never another visible virtual container.
// Keep folder paths separate from manually managed note links. No cached file
// list is persisted: a folder's Markdown content is resolved from the Vault.
function normalizeFolderSources(folders) {
  const results = [];
  const seen = new Set();
  for (const source of (Array.isArray(folders) ? folders : [])) {
    if (!source || typeof source.path !== 'string') continue;
    const path = source.path.replace(/^\/+|\/+$/g, ''); // '' means Vault root
    if (path.includes('\\') || path.split('/').includes('..')) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    const excludedFolders = normalizeFolderExcludedPaths(normalizePropertyExcludedFolders(source.excludedFolders)
      .filter(folder => folder !== path && (!path || folder.startsWith(`${path}/`))));
    results.push({ path, recursive: source.recursive === true, excludedFolders });
  }
  return results;
}
// Native YAML list-property filters: only criteria are stored, never results.
// Each configured value is OR-matched; filters are kept as an array so a
// later version can explicitly introduce combinations of different fields.
// Backwards-compatible property-condition grammar. Old {property,values}
// entries are positive OR-of-values conditions; no migration is needed.
const PROPERTY_OPERATORS = new Set(['contains','not_contains','exists','missing','empty','no_properties']);
// A single source for dialog operators and the human-readable query summary.
const PROPERTY_OPERATOR_LABELS = [
  ['contains', uiText("ui.contains-any-of-the-values")],
  ['not_contains', uiText("ui.contains-none-of-the-values")],
  ['exists', uiText("ui.property-exists")],
  ['missing', uiText("ui.property-is-missing")],
  ['empty', uiText("ui.property-is-empty")],
  ['no_properties', uiText("ui.no-properties")],
];
function normalizeFilterOperator(input) {
  return PROPERTY_OPERATORS.has(input) ? input : 'contains';
}
function filterNeedsValues(operator) {
  return operator === 'contains' || operator === 'not_contains';
}
function propertyFilterDescription(condition) {
  const op = normalizeFilterOperator(condition.operator);
  if (op === 'no_properties') return uiText("ui.no-properties");
  const field = condition.property;
  if (op === 'exists') return uiText('collections.filterExists', {field});
  if (op === 'missing') return uiText('collections.filterMissing', {field});
  if (op === 'empty') return uiText('collections.filterEmpty', {field});
  return `${field}: ${op === 'not_contains' ? uiText("ui.contains-none-of-the") : uiText("ui.contains-one-of")} ${ovnFilterDisplayedValues(condition).join(uiText('collections.filterOr'))}`
    + (op === 'not_contains' && condition.includeMissing ? uiText("ui.including-missing-property") : '');
}
// Read-only catalogue integration. VN never maintains a second CAT/SUB catalogue
// and never changes CM data. A saved SUB reference contains its immutable CM ID,
// plus a display snapshot for notes which have not yet received technical IDs.
function ovnFilterCatalog(app) {
  const api = vnCategoryApi(app);
  if (!api || typeof api.getCatalog !== 'function') return null;
  try {
    const catalog = api.getCatalog();
    return catalog && Array.isArray(catalog.categories) ? catalog : null;
  } catch (_) { return null; }
}
function ovnValidCatRef(ref) {
  return ref && typeof ref.id==='string' && ref.id.length>0 && ref.id.length<=180 &&
    typeof ref.name==='string' && ref.name.length>0 && ref.name.length<=200 &&
    [ref.id,ref.name].every(value=>value.trim()===value && !/[\r\n\x00-\x1f]/.test(value));
}
function ovnBindCategoryFilters(app, filters) {
  const normalized=normalizePropertyFilters(filters), api=vnCategoryApi(app);
  if (api?.categoryFilterVersion>=1 && typeof api.resolveCategoryFilters==='function') {
    try {
      const next=normalizePropertyFilters(api.resolveCategoryFilters(normalized));
      if(next.length!==normalized.length || next.some((rule,i)=>rule.property!==normalized[i].property ||
        (!['CAT','SUB'].includes(rule.property) && JSON.stringify(rule)!==JSON.stringify(normalized[i]))))return normalized;
      return next;
    }
    catch (error) { console.warn('[VN] Kategorienfilter konnten nicht abgeglichen werden:',error); }
  }
  return normalized;
}
// Generic read-only fallback when CM is absent/older. No second catalogue or
// hierarchy implementation; explicit stored IDs still take precedence over names.
function ovnCategoryPropertyState(data, property) {
  const names=Object.keys(data).filter(key=>key.trim().toLocaleLowerCase('de')===property.toLocaleLowerCase('de'));
  if(names.length>1)return {error:true};
  if(!names.length)return {exists:false,values:[]};
  const raw=data[names[0]],values=raw==null||raw===''?[]:Array.isArray(raw)?raw:[raw];
  return values.every(value=>typeof value==='string')?{exists:true,values}:{error:true};
}
function ovnCategoryFallbackMatches(data, filter) {
  const property=filter.property.trim().toLocaleUpperCase('de'), op=normalizeFilterOperator(filter.operator);
  const state=ovnCategoryPropertyState(data,property);
  if(state.error)return false;
  if(op==='exists')return state.exists;
  if(op==='missing')return !state.exists;
  if(op==='empty')return state.exists && !state.values.length;
  if(!state.exists)return op==='not_contains' && filter.includeMissing===true;
  const cats=ovnCategoryPropertyState(data,'CM_CAT_IDS'),subs=ovnCategoryPropertyState(data,'CM_SUB_IDS');
  if(cats.error || subs.error || cats.exists!==subs.exists)return false;
  if(cats.exists){
    const catValues=ovnCategoryPropertyState(data,'CAT'),subValues=ovnCategoryPropertyState(data,'SUB');
    if(catValues.error||subValues.error||catValues.values.length!==cats.values.length||subValues.values.length!==subs.values.length||
      new Set(cats.values).size!==cats.values.length||new Set(subs.values).size!==subs.values.length)return false;
  }
  const refs=property==='CAT'?(filter.cmCatRefs||[]):(filter.cmSubRefs||[]);
  if(!Array.isArray(refs)||refs.some(ref=>property==='CAT'?!ovnValidCatRef(ref):!ovnValidSubRef(ref)))return false;
  const ids=property==='CAT'?cats:subs;
  const key=value=>String(value).trim().toLocaleLowerCase('de');
  const byId=refs.some(ref=>{
    if(ids.exists)return ids.values.includes(ref.id);
    if(!state.values.some(value=>key(value)===key(ref.name)))return false;
    if(property==='CAT')return true;
    const owner=ovnCategoryPropertyState(data,'CAT');
    return !owner.error && owner.values.length===1 && key(owner.values[0])===key(ref.cat);
  });
  const refNames=new Set(refs.map(ref=>key(ref.name)));
  const byName=(filter.values||[]).filter(value=>!refNames.has(key(value)))
    .some(value=>state.values.some(name=>key(name)===key(value)));
  const match=byId||byName;
  return op==='not_contains'?!match:match;
}
function ovnDropCategoryValue(rule,value) {
  rule.values.delete(value);
  if(rule.property==='CAT')for(const [id,ref] of rule.cmCatRefs || [])
    if(ref.name===value)rule.cmCatRefs.delete(id);
}

function ovnValidSubRef(x) {
  return x && typeof x.id === 'string' && x.id.length > 0 && x.id.length <= 180 &&
    typeof x.name === 'string' && x.name.length > 0 && x.name.length <= 200 &&
    typeof x.cat === 'string' && x.cat.length > 0 && x.cat.length <= 200 &&
    [x.id, x.name, x.cat].every(v => v.trim() === v && !/[\r\n\x00-\x1f]/.test(v));
}
function ovnFilterDisplayedValues(condition) {
  return [...new Set([...(condition.values || []), ...(condition.cmCatRefs || []).map(r=>r.name)]), ...(condition.cmSubRefs || []).map(r => `${r.name} (${r.cat})`)];
}
function ovnFilterPruneSubs(conditions) {
  const catRule = conditions.find(r => r.property === 'CAT' && normalizeFilterOperator(r.operator) === 'contains');
  if (!catRule) return;
  for (const rule of conditions) if (rule.property === 'SUB' && rule.cmSubRefs) {
    for (const [id, ref] of rule.cmSubRefs) if (!catRule.values.has(ref.cat)) rule.cmSubRefs.delete(id);
  }
}
function ovnFilterCategorySubs(catalog, catValues, hasCatRule) {
  const names = new Set(catValues || []);
  return (catalog?.categories || []).filter(cat => !hasCatRule || names.has(cat.name))
    .slice().sort((a,b) => a.name.localeCompare(b.name,'de'));
}
// Restore an existing CAT/SUB query into the compact chooser without losing
// legacy SUB labels. Older saved queries used SUB.values, whereas the new
// chooser selects CM_SUB_IDS. Resolve a legacy label ONLY if exactly one SUB
// with that label belongs to one of the saved CATs. Otherwise stay in the
// advanced editor and preserve the original query verbatim.
function ovnRestoreCompactCategoryState(conditions, catalog) {
  if (!catalog || !Array.isArray(catalog.categories)) return null;
  // Saved rules use arrays; the dialog's editable draft uses Sets.
  // Flatten their values, never the collection object itself.
  const valuesOf=rule=>rule ? [...(rule.values||[])] : [];
  if(catalog.identityMode==='names-v1'){
    const rules=(conditions||[]).filter(r=>['CAT','SUB'].includes(r.property));if(rules.some(r=>normalizeFilterOperator(r.operator)!=='contains')||rules.filter(r=>r.property==='CAT').length>1||rules.filter(r=>r.property==='SUB').length>1)return null;
    const cats=new Set(rules.filter(r=>r.property==='CAT').flatMap(valuesOf)),subs=new Map(),all=catalog.categories.flatMap(c=>c.subs.map(sub=>({...sub,cat:c.name}))).concat((catalog.unassignedSubs||[]).map(sub=>({...sub,cat:uiText("ui.more-sub-values")})));
    for(const name of rules.filter(r=>r.property==='SUB').flatMap(valuesOf)){const sub=all.find(s=>s.name.toLocaleLowerCase('de')===name.toLocaleLowerCase('de'))||{id:'name-sub:'+name.toLocaleLowerCase('de'),name,cat:uiText("ui.more-sub-values")};subs.set(sub.id,sub);}return{cats,subs,upgraded:false};
  }
  const rules=(conditions || []).filter(r=>r.property==='CAT'||r.property==='SUB');
  const catRules=rules.filter(r=>r.property==='CAT');
  const subRules=rules.filter(r=>r.property==='SUB');
  if(catRules.length>1 || subRules.length>1 || rules.some(r=>normalizeFilterOperator(r.operator)!=='contains'))return null;
  const catNames=new Set(valuesOf(catRules[0]));
  const catRefs=catRules[0]?.cmCatRefs instanceof Map ? [...catRules[0].cmCatRefs.values()] : (catRules[0]?.cmCatRefs || []);
  for(const ref of catRefs){
    const current=catalog.categories.find(cat=>cat.id===ref.id);
    if(!ovnValidCatRef(ref)||!current)return null;
    catNames.delete(ref.name);catNames.add(current.name);
  }
  const catMap=new Map(catalog.categories.map(cat=>[cat.name,cat]));
  // Do not silently drop a saved CAT that has been removed or renamed.
  if([...catNames].some(name=>!catMap.has(name)))return null;
  if(subRules.length && !catRules.length)return null;
  const refs=new Map();
  let upgraded=false;
  const subRule=subRules[0];
  if(subRule){
    const byId=new Map();
    for(const cat of catalog.categories)for(const sub of cat.subs||[]){
      if(typeof sub.id==='string')byId.set(sub.id,{id:sub.id,name:sub.name,cat:cat.name});
    }
    const originalRefs=subRule.cmSubRefs instanceof Map
      ? [...subRule.cmSubRefs.values()] : [...(subRule.cmSubRefs||[])];
    for(const ref of originalRefs){
      if(!ovnValidSubRef(ref))return null;
      const current=byId.get(ref.id);
      // A deleted ID or changed parent cannot be guessed from its old label.
      if(!current || !catNames.has(current.cat))return null;
      refs.set(current.id,current);
    }
    for(const name of valuesOf(subRule)){
      const candidates=[];
      for(const catName of catNames){
        const cat=catMap.get(catName);
        for(const sub of cat.subs||[])if(sub.name===name && typeof sub.id==='string'){
          candidates.push({id:sub.id,name:sub.name,cat:catName});
        }
      }
      if(candidates.length!==1 || !ovnValidSubRef(candidates[0]))return null;
      refs.set(candidates[0].id,candidates[0]);
      upgraded=true;
    }
  }
  return {cats:catNames,subs:refs,upgraded};
}
// CAT/SUB is an optional compact filter interface layered over the native
// property query model. Empty generic placeholder rows never block a simple
// CAT query; meaningful non-CM conditions are preserved.
function ovnComposeCategoryQuery(conditions, chosenCatNames, chosenSubRefs, catalog = null) {
  if(catalog?.identityMode==='names-v1'){const result=(conditions||[]).filter(r=>!['CAT','SUB'].includes(r.property)&&(!filterNeedsValues(r.operator)||r.values?.size));if(chosenCatNames?.size)result.push({property:'CAT',values:new Set(chosenCatNames),operator:'contains',includeMissing:false,query:''});if(chosenSubRefs?.size)result.push({property:'SUB',values:new Set([...chosenSubRefs.values()].map(s=>s.name)),operator:'contains',includeMissing:false,query:''});return result;}
  const cats = new Set(chosenCatNames || []);
  const subs = [...(chosenSubRefs || new Map()).values()].filter(ovnValidSubRef)
    .filter(ref => cats.has(ref.cat));
  const extras = (conditions || []).filter(rule => rule.property !== 'CAT' && rule.property !== 'SUB')
    .filter(rule => !filterNeedsValues(rule.operator) || rule.values?.size || rule.cmSubRefs?.size);
  const result = [...extras];
  if (cats.size) result.push({property:'CAT',values:new Set(cats),
    cmCatRefs:new Map((catalog?.categories || []).filter(cat=>cats.has(cat.name)).map(cat=>[cat.id,{id:cat.id,name:cat.name}])),
    cmSubRefs:new Map(),operator:'contains',includeMissing:false,query:''});
  if (subs.length) result.push({property:'SUB',values:new Set(),cmSubRefs:new Map(subs.map(ref => [ref.id,{...ref}])),operator:'contains',includeMissing:false,query:''});
  return result;
}
function normalizePropertyFilters(raw) {
  if (!Array.isArray(raw)) return [];
  const results = [];
  const seen = new Set();
  for (const item of raw.slice(0, 20)) {
    const operator = normalizeFilterOperator(item?.operator);
    let field = operator === 'no_properties' ? '__all__'
      : typeof item?.property === 'string' ? item.property.trim() : '';
    if (['cat','sub'].includes(field.toLocaleLowerCase('de'))) field=field.toLocaleUpperCase('de');
    if (!validPropertyName(field) || seen.has(field.toLocaleLowerCase())) continue;
    const values = [...new Set((Array.isArray(item.values) ? item.values : [])
      .filter(value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 200 && !/[\r\n\x00-\x1F]/.test(value)))].slice(0, 100);
    const cmSubRefs = field === 'SUB' && filterNeedsValues(operator)
      ? [...new Map((Array.isArray(item.cmSubRefs) ? item.cmSubRefs : [])
        .filter(ovnValidSubRef).map(r => [r.id, {id:r.id,name:r.name,cat:r.cat}])).values()].slice(0,100)
      : [];
    const cmCatRefs = field==='CAT' && filterNeedsValues(operator)
      ? [...new Map((Array.isArray(item.cmCatRefs)?item.cmCatRefs:[]).filter(ovnValidCatRef).map(ref=>[ref.id,{id:ref.id,name:ref.name}])).values()].slice(0,100) : [];
    if (filterNeedsValues(operator) && !values.length && !cmSubRefs.length && !cmCatRefs.length) continue;
    seen.add(field.toLocaleLowerCase());
    const condition = { property: field, values: filterNeedsValues(operator) ? values : [] };
    if (cmSubRefs.length) condition.cmSubRefs = cmSubRefs;
    if (cmCatRefs.length) condition.cmCatRefs = cmCatRefs;
    if (operator !== 'contains') condition.operator = operator;
    if (operator === 'not_contains' && item?.includeMissing === true) condition.includeMissing = true;
    results.push(condition);
  }
  return results;
}
function collectionPropertyFilters(collection) {
  // Manual links are explicit membership. Preserve legacy criteria in storage,
  // but never hide a manually linked note behind an inaccessible filter.
  if(collection?.source?.paths?.length)return [];
  return collection?.kind === 'collection' ? (collection.source?.propertyFilters || []) : [];
}
// Retain old serialized modes for compatibility; actual sources determine scope.
const POOL_MODES = new Set(['vault', 'sources']);
function normalizePoolMode(value, hasQuery = false) {
  return POOL_MODES.has(value) ? value : (hasQuery ? 'vault' : 'sources');
}
function collectionPoolMode(collection) {
  // Physical sources are authoritative; an old query flag must not turn a
  // folder collection into an unrestricted Vault query.
  if (!collectionPropertyFilters(collection).length || collection?.source?.paths?.length ||
      collectionFolderSources(collection).length) return 'sources';
  return 'vault';
}
// The exclusion list applies ONLY to automatically resolved property-query results.
// Direct manual links and explicit folder sources are never filtered by it.
function normalizePropertyExcludedFolders(raw) {
  const result = [], seen = new Set();
  for (const value of (Array.isArray(raw) ? raw : [])) {
    if (typeof value !== 'string') continue;
    const path = value.replace(/^\/+|\/+$/g, '');
    if (!path || path.includes('\\') || path.split('/').some(x => !x || x === '.' || x === '..') || /[\x00-\x1F]/.test(path)) continue;
    if (!seen.has(path)) { result.push(path); seen.add(path); }
  }
  return result;
}
// Recursive folder exclusions are minimal: a parent already excludes all
// descendants. Keep unrelated exclusions in their original display order.
function normalizeFolderExcludedPaths(paths) {
  return paths.filter(path => !paths.some(parent => parent !== path && path.startsWith(`${parent}/`)));
}
function isExcludedPropertyPath(path, excludedFolders) {
  return excludedFolders.some(folder => path.startsWith(folder + '/'));
}
// One collator per plugin load, not one Intl options object per comparison.
// Its ordering matches path.localeCompare(other, 'de', {sensitivity:'base', numeric:true}).
const navigationPathCollator = new Intl.Collator('de', { sensitivity: 'base', numeric: true });

// Ignore scalar Properties; only native YAML lists of strings qualify.
// A metadataCache miss is temporary and will be refreshed on metadata events.
function propertyFilterMatches(frontmatter, filter, categoryApi = null) {
  if (!filter || typeof filter.property !== 'string') return false;
  const operator = normalizeFilterOperator(filter.operator);
  const data = frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
  if (['cat','sub'].includes(filter.property.trim().toLocaleLowerCase('de'))) {
    if(categoryApi?.categoryFilterVersion>=1 && typeof categoryApi.matchesCategoryFilter==='function') {
      try { return categoryApi.matchesCategoryFilter(data,filter)===true; } catch (_) { return false; }
    }
    return ovnCategoryFallbackMatches(data,filter);
  }
  if (operator === 'no_properties') {
    // Obsidian adds metadataCache position tracking to frontmatter. It is not
    // a user Property and must never disqualify a truly property-free note.
    return !Object.keys(data).some(key => key !== 'position');
  }
  const names = Object.keys(data).filter(k => k.toLocaleLowerCase() === filter.property.toLocaleLowerCase());
  // Preserve strict case-sensitivity for real property names. Never silently
  // treat CAT and cat as the same field or match an ambiguous duplicate.
  if (names.length > 1 || (names.length === 1 && names[0] !== filter.property)) return false;
  const exists = names.length === 1;
  if (operator === 'exists') return exists;
  if (operator === 'missing') return !exists;
  if (!exists) return operator === 'not_contains' && filter.includeMissing === true;
  const value = Object.getOwnPropertyDescriptor(data, filter.property)?.value;
  if (operator === 'empty') return value == null || value === '' || (Array.isArray(value) && value.length === 0);
  if (!validListValues(value)) return false;
  const matchesNames = Array.isArray(filter.values) && filter.values.some(v => value.includes(v));
  return operator === 'not_contains' ? !matchesNames : matchesNames;
}
// An entire query is an AND of list-property conditions. Each condition
// matches any one of its configured values (OR). One-field v0.1.36 filters
// retain identical behavior. Exclude folders before checking YAML metadata.
function resolvePropertyNotes(filters, vault, metadataCache, cache = new Map(), excludedFolders = [], categoryApi = null) {
  const conditions = Array.isArray(filters) ? filters : (filters ? [filters] : []);
  if (!conditions.length) return [];
  const excluded = normalizePropertyExcludedFolders(excludedFolders);
  const key = JSON.stringify([conditions.map(x => [x.property, x.values, x.cmSubRefs || [], x.cmCatRefs || [], x.operator || 'contains', x.includeMissing === true]), excluded]);
  if (cache.has(key)) return cache.get(key);
  const results = [];
  if (metadataCache?.getFileCache) for (const file of vault.getMarkdownFiles()) {
    if (isExcludedPropertyPath(file.path, excluded)) continue;
    const cacheEntry = metadataCache.getFileCache(file);
    if (!cacheEntry) continue; // Not loaded yet ≠ missing frontmatter.
    const frontmatter = cacheEntry.frontmatter;
    if (conditions.every(condition => propertyFilterMatches(frontmatter, condition, categoryApi))) results.push(file);
  }
  results.sort((a,b) => navigationPathCollator.compare(a.path, b.path));
  cache.set(key, results);
  return results;
}

function collectionFolderSources(collection) {
  return collection?.kind === 'collection' ? (collection.source?.folders || []) : [];
}
function folderSourceConflicts(collection,path) {
  return collectionFolderSources(collection).some(source=>path===''?source.path!=='':source.path==='');
}
// Check ONE Markdown note against a collection without rescanning/sorting its
// entire pool. null means the metadata index is not ready: fail safe by doing
// the ordinary full refresh rather than treating an unknown note as absent.
// Mirrors resolveCollectionPool/resolveCollectionNotes source and YAML rules.
function collectionMatchesMarkdownFile(collection, file, metadataCache, excludedFolders, categoryApi = null) {
  if (!collection || collection.kind !== 'collection' || !(file instanceof TFile) ||
      file.extension.toLowerCase() !== 'md') return false;
  const path = file.path;
  if (collectionPoolMode(collection) === 'vault') {
    if (isExcludedPropertyPath(path, excludedFolders)) return false;
  } else {
    const manual = (collection.source?.paths || []).includes(path);
    const folder = collectionFolderSources(collection).some(source => {
      const prefix = source.path ? `${source.path}/` : '';
      if (!path.startsWith(prefix)) return false;
      const relative = path.slice(prefix.length);
      return !!relative && (source.recursive || !relative.includes('/')) &&
        !folderSourceExcludesNote(source, path);
    });
    if (!manual && !folder) return false;
  }
  const filters = collectionPropertyFilters(collection);
  if (!filters.length) return true;
  const cache = metadataCache?.getFileCache?.(file);
  if (!cache) return null;
  return filters.every(rule => propertyFilterMatches(cache.frontmatter, rule, categoryApi));
}
// A cache is shared within a navigation or cards render, so two containers
// pointing to the same folder do not traverse it twice in that render.
function folderSourceExcludesNote(source, notePath) {
  return source.recursive === true && (source.excludedFolders || []).some(
    folder => notePath.startsWith(`${folder}/`));
}
function resolveFolderNotes(source, vault, cache = new Map()) {
  const key = JSON.stringify([source.path, source.recursive, source.excludedFolders || []]);
  if (cache.has(key)) return cache.get(key);
  const root = source.path === '' ? vault.getRoot() : vault.getAbstractFileByPath(source.path);
  if (!(root instanceof TFolder)) {
    const missing = { files: [], missing: true };
    cache.set(key, missing);
    return missing;
  }
  const files = [];
  const excluded = new Set(source.recursive ? (source.excludedFolders || []) : []);
  const visit = (folder) => {
    for (const child of folder.children || []) {
      if (child instanceof TFile && ['md', 'base'].includes(child.extension.toLowerCase())) files.push(child);
      else if (source.recursive && child instanceof TFolder && !excluded.has(child.path)) visit(child);
    }
  };
  visit(root);
  files.sort((a,b) => navigationPathCollator.compare(a.path, b.path));
  const result = { files, missing: false };
  cache.set(key, result);
  return result;
}
// A pool is either all eligible Vault Markdown notes or ONE explicit source
// type: manual links OR dynamic physical folder sources.
// Global exclusions apply to the vault-wide pool ONLY. Manually selected
// sources bypass exclusions, but NEVER bypass a property query.
function resolveCollectionPool(collection, vault, folderCache = new Map(), excludedFolders = []) {
  if (!collection || collection.kind !== 'collection') return { files: [], missingFolders: [] };
  const mode = collectionPoolMode(collection);
  const paths = new Set();
  const files = [];
  const add = (file) => {
    if (file instanceof TFile && ['md', 'base'].includes(file.extension.toLowerCase()) &&
        !paths.has(file.path)) {
      paths.add(file.path); files.push(file);
    }
  };
  if (mode === 'vault') {
    const excluded = normalizePropertyExcludedFolders(excludedFolders);
    for (const file of vault.getMarkdownFiles()) {
      if (!isExcludedPropertyPath(file.path, excluded)) add(file);
    }
    files.sort((a,b) => navigationPathCollator.compare(a.path, b.path));
    return { files, missingFolders: [], mode };
  }
  // Explicit manual links and selected physical folder sources may include
  // compact Base shortcuts. The vault-wide pool stays Markdown-only.
  for (const path of collection.source.paths || []) add(vault.getAbstractFileByPath(path));
  const missingFolders = [];
  for (const source of collectionFolderSources(collection)) {
    const result = resolveFolderNotes(source, vault, folderCache);
    if (result.missing) missingFolders.push(source.path);
    for (const file of result.files) add(file);
  }
  return { files, missingFolders, mode };
}
// Empty-state descriptions follow the actual sources and filter results.
function collectionEmptyHint(collection, state, vault, metadataCache, excludedFolders = [], categoryApi = null) {
  const { unavailable = 0, missingFolders = [], poolCount = 0 } = state;
  if (unavailable) return uiText("ui.some-linked-files-are-no-longer-present");
  if (missingFolders.length) return uiText("ui.at-least-one-associated-folder-is-not");
  const sources = collectionFolderSources(collection);
  const filters = collectionPropertyFilters(collection);
  const vaultMode = collectionPoolMode(collection) === 'vault';
  if (!vaultMode && !sources.length && !(collection.source?.paths || []).length) {
    return uiText("ui.this-collection-is-still-empty-you-can");
  }
  if (filters.length && poolCount > 0) return uiText("ui.no-notes-match-the-set-property-filters-2");
  if (sources.length && poolCount === 0) return uiText("ui.there-are-currently-no-matching-files-in");
  if (filters.length) return uiText("ui.no-notes-match-the-set-property-filters");
  return uiText("ui.this-collection-doesn-t-currently-contain-any");
}

// Live provenance for ONE displayed note card in ONE collection.
// Source types are exclusive; property filters are independent conditions.
// Reading only: never modifies paths, Markdown or saved container membership.
function matchingCardOrigins(collection, file, metadataCache, categoryApi = null) {
  const none = { folders: [], manual: false, propertyFilters: [] };
  if (!collection || collection.kind !== 'collection' || !(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return none;
  const path = file.path;
  const vaultPool = collectionPoolMode(collection) === 'vault';
  const folders = (vaultPool ? [] : collectionFolderSources(collection)).filter(source => {
    const prefix = source.path ? `${source.path}/` : '';
    if (!path.startsWith(prefix)) return false;
    const relative = path.slice(prefix.length);
    return !!relative && (source.recursive || !relative.includes('/')) && !folderSourceExcludesNote(source, path);
  }).map(source => source.path);
  const conditions = collectionPropertyFilters(collection);
  const frontmatter = conditions.length ? metadataCache?.getFileCache?.(file)?.frontmatter : null;
  const propertyFilters = conditions.length && frontmatter &&
    conditions.every(condition => propertyFilterMatches(frontmatter, condition, categoryApi)) ? conditions : [];
  return { folders, manual: !vaultPool && !folders.length && (collection.source?.paths || []).includes(path), propertyFilters };
}

// Only VN-created copies receive a persistent, immutable origin record.
// A matching folder name or a matching image hash alone is NOT provenance.
function normalizeManagedCoverCopies(records) {
  const result=[], seen=new Set();
  for (const row of Array.isArray(records)?records:[]) {
    if (!row || typeof row.notePath!=='string' || !row.notePath.endsWith('.md') ||
        typeof row.path!=='string' || !assetPathIsSafe(row.path) ||
        typeof row.sha256!=='string' || !/^[0-9a-f]{64}$/i.test(row.sha256) ||
        !Number.isSafeInteger(row.size) || row.size<=0 || row.size>ASSET_COPY_LIMIT ||
        !Number.isFinite(row.ctime) || !Number.isFinite(row.mtime) ||
        seen.has(row.path)) continue;
    seen.add(row.path);
    result.push({notePath:row.notePath,path:row.path,size:row.size,
      sha256:row.sha256.toLowerCase(),ctime:row.ctime,mtime:row.mtime});
  }
  return result;
}
function cardOriginFolderLabel(path) {
  return path ? path.split('/').pop() : 'Vault';
}
function cardOriginPropertyDescription(filters) {
  return filters.map(propertyFilterDescription).join(' · ');
}

function resolveCollectionNotes(collection, vault, folderCache = new Map(), metadataCache = null, propertyCache = new Map(), excludedFolders = [], categoryApi = null) {
  // This cache is local to ONE navigation calculation, never persisted across
  // metadata/vault events. Duplicated content containers often have identical
  // pools and property filters; evaluating their full Vault scans repeatedly
  // needlessly blocks the editor when Obsidian updates metadata.
  const source = collection?.source || {};
  const key = JSON.stringify([collectionPoolMode(collection), source.paths || [],
    collectionFolderSources(collection),
    collectionPropertyFilters(collection), normalizePropertyExcludedFolders(excludedFolders)]);
  if (propertyCache?.has?.(key)) return propertyCache.get(key);
  const pool = resolveCollectionPool(collection, vault, folderCache, excludedFolders);
  const conditions = collectionPropertyFilters(collection);
  const result = !conditions.length ? { ...pool, poolCount: pool.files.length } : {
    ...pool,
    files: pool.files.filter(file => {
      // Bases from an explicitly selected folder are navigation shortcuts,
      // not Markdown documents: do not apply YAML-property conditions to them.
      if (vnVtnIsBaseFile(file)) return true;
      if (!metadataCache?.getFileCache) return false;
      const cacheEntry = metadataCache.getFileCache(file);
      if (!cacheEntry) return false; // Avoid false missing/empty matches before cache readiness.
      return conditions.every(condition => propertyFilterMatches(cacheEntry.frontmatter, condition, categoryApi));
    }),
    poolCount: pool.files.length,
  };
  // Explicit manual links and folder sources (including their Base cards)
  // belong ONLY to the selected-sources pool. A vault-wide property query
  // must not secretly reintroduce manual Base shortcuts.
  propertyCache?.set?.(key, result);
  return result;
}

// A missing standard must never silently select the Vault root. The empty
// string is reserved for a root folder explicitly chosen by the user.
function normalizeNewNoteDefaultFolder(path) {
  if (path === null || path === undefined) return null;
  if (typeof path !== 'string' || path.startsWith('/') || path.includes('\\') ||
      (path !== '' && path.split('/').some(part => !part || part === '.' || part === '..')))
    return null;
  return path;
}

// Template is a real vault Markdown file, not an embedded data.json copy.
// Null intentionally preserves the old behavior: create an empty note.
function normalizeNewNoteTemplatePath(path) {
  if (typeof path !== 'string' || !path.toLowerCase().endsWith('.md') ||
      path.startsWith('/') || path.includes('\\') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return path;
}

async function vnReadNewNoteTemplate(vault, configuredPath) {
  const path = normalizeNewNoteTemplatePath(configuredPath);
  if (configuredPath === null || configuredPath === undefined) return '';
  if (!path) throw new Error(uiText("ui.the-stored-template-path-is-invalid-please-select-a"));
  const file = vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md')
    throw new Error(uiText("ui.the-default-template-was-not-found-please-select-a", [path]));
  try { return await readNoteTemplate(vault,file); }
  catch (_) { throw new Error(uiText("ui.the-standard-template-could-not-be-read-no-note", [path])); }
}

// Usable minimum values for MANUAL widths; intentionally independent from
// automatic display-size presets. Allow the user's 180px files and 300px VN
// columns on a MacBook, without imposing the old 200/310px legacy clamps.
const VN_MANUAL_WIDTH_LIMITS = Object.freeze({
  filesWidth: [160, 500], navWidth: [220, 540], previewWidth: [260, 950],
});

// Default for a new VN configuration. An explicitly selected mode is always
// respected. Older installations with only the legacy enabled flag retain
// their intentional old choice (manual / Obsidian standard).
// Per-vault sizing defaults preserve prior base dimensions, with fluid grid widths.
const VN_CARD_DISPLAY_MODES = Object.freeze({
  compact: 'collections.cardMode.imageTitle',
  text: 'ui.with-text',
  full: 'collections.cardMode.allDetails',
});
function vnNormalizeCardDisplayModes(data={}) {
  const raw=data.cardDisplayModes||{},valid=value=>Object.hasOwn(VN_CARD_DISPLAY_MODES,value);
  return {desktop:valid(raw.desktop)?raw.desktop:(data.showCardOrigins===false?'text':'full'),mobile:valid(raw.mobile)?raw.mobile:'compact'};
}
function vnPreviewCategoryValues(frontmatter) {
  return Object.fromEntries(['CAT','SUB'].map(key=>{const state=ovnCategoryPropertyState(frontmatter||{},key);return [key,state.error?null:state.values];}));
}
function createCardCategoryLine(frontmatter) {
  const values=vnPreviewCategoryValues(frontmatter),row=el('div','ovn-card-categories');
  for(const key of ['CAT','SUB']){const group=el('span','ovn-card-category');group.append(el('strong','',key+': '),el('span','',values[key]===null?uiText("ui.invalid-value"):values[key].join(' · ')||'—'));row.append(group);}
  return row;
}
function createCardDetails(app,file,collection) {
  const details=el('div','ovn-card-details');
  const origins=matchingCardOrigins(collection,file,app.metadataCache,vnCategoryApi(app));
  if(!origins.folders.length)origins.folders=[file.parent?.path??file.path.split('/').slice(0,-1).join('/')];
  const origin=createCardOriginLine(origins);if(origin)details.append(origin);
  details.append(createCardCategoryLine(app.metadataCache.getFileCache(file)?.frontmatter));return details;
}
const VN_CARD_SIZE_DEFAULTS = Object.freeze({cardWidth: 300, cardImageHeight: 150});
// Desktop breakpoints use the ResizeObserver's preview content width, not the screen.
const VN_DESKTOP_COLUMN_DEFAULTS = Object.freeze({2:480,3:720,4:960});
function vnNormalizeDesktopCardMinimum(value){return typeof value==='number'&&Number.isFinite(value)?Math.max(180,Math.min(600,Math.round(value))):280;}
function vnDesktopPreviewColumns(width,data={}){
  const proposed=data.desktopCardLayout==='width'?vnResponsiveCardColumns(width,data.cardWidth):vnDesktopCardColumns(width,data.desktopCardColumns);
  const minimum=vnNormalizeDesktopCardMinimum(data.desktopCardMinWidth);
  return Math.max(1,Math.min(proposed,Math.floor((width+15+0.001)/(minimum+15))||1));
}
function vnNormalizeDesktopColumns(value) {
  const result={};let previous=0;
  for(const columns of [2,3,4]) {
    const raw=value?.[columns],minimum=Math.max(columns*160,previous+1),maximum=2400-(4-columns);
    result[columns]=Math.max(minimum,Math.min(maximum,typeof raw==='number'&&Number.isFinite(raw)?Math.round(raw):VN_DESKTOP_COLUMN_DEFAULTS[columns]));
    previous=result[columns];
  }
  return result;
}
function vnDesktopCardColumns(width, thresholds) {
  if(!Number.isFinite(width)||width<=0)return 1;
  const limits=vnNormalizeDesktopColumns(thresholds);
  if(width<limits[4])return width>=limits[3]?3:width>=limits[2]?2:1;
  // Continue the user's four-column density on wide panes, without a fixed
  // column cap. Keep at least 160px per added card plus the actual 15px gap.
  const step=Math.max(175,limits[4]/4);
  const proposed=4+Math.floor((width-limits[4]+0.001)/step);
  const readable=Math.max(4,Math.floor((width+15+0.001)/175));
  return Math.min(proposed,readable);
}
// Responsive Karten: 300 px ist ein Ziel, keine starre Mindestbreite.
// Nur die tatsächlich verfügbare Innenbreite der Vorschau zählt. Bis zu 20 %
// Kompression sind erlaubt, aber unter 220 px darf keine Karte fallen.
// Unter allen lesbaren Spaltenzahlen bevorzugen wir die Größe, die dem
// Benutzerwert am nächsten kommt. So werden 5 x 248 px bei 1300 px NICHT
// gegen 4 x 314 px erzwungen, während 2 x 243 px bei 500 px möglich sind.
function vnResponsiveCardColumns(availableWidth, preferredWidth, gap = 15) {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return 1;
  const preferred = vnNormalizeCardSize(preferredWidth, 'cardWidth');
  const minimum = Math.max(220, preferred * 0.8);
  const max = Math.max(1, Math.floor((availableWidth + gap + 0.001) / (minimum + gap)));
  let best = 1, bestPenalty = Infinity;
  for (let columns = 1; columns <= max; columns++) {
    const cardWidth = (availableWidth - (columns - 1) * gap) / columns;
    if (cardWidth + 0.001 < minimum) continue;
    const penalty = Math.abs(cardWidth - preferred);
    if (penalty < bestPenalty - 0.001 ||
        (Math.abs(penalty - bestPenalty) <= 0.001 && columns > best)) {
      best = columns;
      bestPenalty = penalty;
    }
  }
  return best;
}

const VN_CARD_SIZE_LIMITS = Object.freeze({cardWidth: [240, 900], cardImageHeight: [100, 360]});
function vnNormalizeCardSize(value, key) {
  const fallback = VN_CARD_SIZE_DEFAULTS[key];
  const limits = VN_CARD_SIZE_LIMITS[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(limits[0], Math.min(limits[1], Math.round(value))) : fallback;
}

// Passive legacy storage value only; staged mobile pages have no height split.
function vnNormalizeMobilePanePercent(value) {
  return typeof value==='number' && Number.isFinite(value)?Math.max(30,Math.min(65,Math.round(value))):45;
}

// Actual preview-area CSS pixels, never physical screen pixels.
function vnNormalizeMobileColumnMinWidth(value) {
  return typeof value==='number' && Number.isFinite(value)
    ? Math.max(304,Math.min(480,Math.round(value))) : 304;
}
function vnAddMobileColumnWidthSetting(containerEl,plugin,refresh) {
  return new Setting(containerEl)
    .setName(uiText("ui.mobile-minimum-width-for-two-columns"))
    .setDesc(uiText("ui.available-preview-width-in-css-pixels-304"))
    .addSlider(slider=>slider.setLimits(304,480,8)
      .setValue(vnNormalizeMobileColumnMinWidth(plugin.store.data.mobileTwoColumnMinWidth))
      .setDynamicTooltip().setInstant(false).onChange(async value=>{
        const normalized=vnNormalizeMobileColumnMinWidth(value),data=plugin.store.data;
        const old=data.mobileTwoColumnMinWidth;
        if (normalized===old) return;
        data.mobileTwoColumnMinWidth=normalized;plugin.applyCardSizingToViews();
        try {await plugin.persist(true);} catch (_) {
          data.mobileTwoColumnMinWidth=old;plugin.applyCardSizingToViews();refresh();
        }
      }));
}

const VN_DEFAULT_WORKSPACE_WIDTHS_MODE = 'auto';
function vnNormalizeWorkspaceWidthsMode(raw) {
  if (['auto', 'manual', 'off'].includes(raw?.workspaceWidthsMode)) return raw.workspaceWidthsMode;
  if (raw?.workspaceWidthsEnabled === true) return 'manual';
  if (raw?.workspaceWidthsEnabled === false) return 'off';
  return VN_DEFAULT_WORKSPACE_WIDTHS_MODE;
}

class NavigationStore {
  constructor(raw) {
    this.data = NavigationStore.normalize(raw);
  }

  static normalize(raw) {
    if (!raw || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.containers)) {
      return { schemaVersion: SCHEMA_VERSION, containers: [], expanded: [], selectedId: null, desktopLayoutMode: 'auto', desktopManualWidths: null, navWidth: 330, workspaceWidthsEnabled: true, workspaceWidthsMode: VN_DEFAULT_WORKSPACE_WIDTHS_MODE, filesWidth: 300, previewWidth: 520, modalWorkspaceWidthsMode: 'auto', modalFilesWidth: 350, modalNavWidth: 400, basePopoutWidth: 1440, basePopoutHeight: 900, navigationSort: normalizeNavigationSort(), groupExpandMode: 'siblings', trash: [], propertyFields: [], querySelectableFields: null, propertyExcludedFolders: [], showCardOrigins: true, cardDisplayModes: vnNormalizeCardDisplayModes(), noteCardOpenMode: 'modal', weblinkOpenMode: 'modal', lmsOptionalNoticeShown: false, noteBackdrop: normalizeNoteBackdrop(), modalWidthPercent: VN_MODAL_SIZE_DEFAULTS.widthPercent, modalHeightPercent: VN_MODAL_SIZE_DEFAULTS.heightPercent, modalMaxWidthPx: VN_MODAL_SIZE_DEFAULTS.maxWidthPx, desktopCardLayout: 'breakpoints', desktopCardMinWidth: 280, desktopCardColumns: vnNormalizeDesktopColumns(), cardWidth: VN_CARD_SIZE_DEFAULTS.cardWidth, mobileTwoColumns: true, mobileTwoColumnsDefaultApplied: true, mobileHideNavbarInNavigator: true, mobileTwoColumnMinWidth: 304, mobileCollectionsPercent: 45, cardImageHeight: VN_CARD_SIZE_DEFAULTS.cardImageHeight, globalPropertyFilters: [], managedCoverCopies: [], newNoteDefaultFolder: null, newNoteTemplatePath: null, newWeblinkDefaultFolder: null };
    }
    const known = new Set();
    const containers = [];
    for (const c of raw.containers) {
      if (!c || typeof c.id !== 'string' || !c.id || known.has(c.id)) continue;
      known.add(c.id);
      containers.push({
        id: c.id,
        name: typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 160) : uiText("ui.unnamed"),
        kind: c.kind === 'node' ? 'node' : 'collection',
        color: normalizeContainerColor(c.color),
        parentId: typeof c.parentId === 'string' ? c.parentId : null,
        source: { kind: 'manual', paths: uniquePaths(c.source && Array.isArray(c.source.paths) ? c.source.paths : []), folders: normalizeFolderSources(c.source?.folders), propertyFilters: normalizePropertyFilters(c.source?.propertyFilters), poolMode: normalizePoolMode(c.source?.poolMode, normalizePropertyFilters(c.source?.propertyFilters).length > 0) },
        sort: normalizeSort(c.sort),
        cardOrder: uniquePaths(Array.isArray(c.cardOrder) ? c.cardOrder : []),
      });
    }
    const byId = new Map(containers.map((c) => [c.id, c]));
    const depthOf = (id, seen = new Set()) => {
      const c = byId.get(id);
      if (!c || seen.has(id)) return 99;
      if (c.parentId === null) return 1;
      seen.add(id);
      return depthOf(c.parentId, seen) + 1;
    };
    for (const c of containers) {
      if (c.parentId !== null && (!byId.has(c.parentId) || byId.get(c.parentId).kind !== 'node' || depthOf(c.id) > MAX_DEPTH)) {
        c.parentId = null;
      }
      if (c.kind === 'node') { c.source.paths = []; c.source.folders = []; c.source.propertyFilters = []; c.source.poolMode = 'sources'; c.cardOrder = []; }
    }
    // A second pass protects imported/corrupt data against cycles or excessive depth.
    for (const c of containers) {
      if (depthOf(c.id) > MAX_DEPTH || (c.kind === 'node' && depthOf(c.id) >= MAX_DEPTH)) c.parentId = null;
    }
    const expanded = [...new Set(Array.isArray(raw.expanded) ? raw.expanded : [])]
      .filter((id) => byId.has(id) && byId.get(id).kind === 'node');
    // Trash entries are separate snapshots, never active containers.
    // Old v1 data.json files without this optional field remain compatible.
    const trash = [];
    const usedTrashIds = new Set();
    for (const entry of (Array.isArray(raw.trash) ? raw.trash : [])) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || usedTrashIds.has(entry.id)) continue;
      if (entry.type === 'container' && Array.isArray(entry.containers) && entry.containers.length) {
        const snapshots = [];
        const seen = new Set();
        for (const record of entry.containers) {
          const c = record?.container;
          if (!c || typeof c.id !== 'string' || !c.id || seen.has(c.id)) continue;
          seen.add(c.id);
          snapshots.push({ index: Number.isInteger(record.index) && record.index >= 0 ? record.index : containers.length,
            container: { id: c.id, name: String(c.name || 'Unbenannt').slice(0, 160),
              kind: c.kind === 'node' ? 'node' : 'collection',
              color: normalizeContainerColor(c.color),
              parentId: typeof c.parentId === 'string' ? c.parentId : null,
              source: { kind: 'manual', paths: uniquePaths(Array.isArray(c.source?.paths) ? c.source.paths : []), folders: normalizeFolderSources(c.source?.folders), propertyFilters: normalizePropertyFilters(c.source?.propertyFilters), poolMode: normalizePoolMode(c.source?.poolMode, normalizePropertyFilters(c.source?.propertyFilters).length > 0) }, sort: normalizeSort(c.sort), cardOrder: uniquePaths(Array.isArray(c.cardOrder) ? c.cardOrder : []) } });
        }
        if (!snapshots.length) continue;
        trash.push({ id: entry.id, type: 'container', deletedAt: Number.isFinite(entry.deletedAt) ? entry.deletedAt : 0,
          label: String(entry.label || snapshots[0].container.name), rootId: String(entry.rootId || snapshots[0].container.id),
          containers: snapshots.sort((a,b)=>a.index-b.index), expanded: Array.isArray(entry.expanded) ? entry.expanded.filter(x=>seen.has(x)) : [] });
      } else if (entry.type === 'links' && Array.isArray(entry.links) && entry.links.length) {
        // Former note exclusions are obsolete; keep genuine removed links only.
        const links = entry.links.filter(x=>x && x.hidden!==true && typeof x.collectionId==='string' && typeof x.path==='string' && x.path.length)
          .map(x=>({collectionId:x.collectionId, path:x.path, index:Number.isInteger(x.index)&&x.index>=-1?x.index:0}));
        if (!links.length) continue;
        trash.push({ id: entry.id, type: 'links', deletedAt: Number.isFinite(entry.deletedAt) ? entry.deletedAt : 0,
          label: String(entry.label || uiText("ui.note-links-2")), links });
      } else continue;
      usedTrashIds.add(entry.id);
    }
    const workspaceWidthsMode = vnNormalizeWorkspaceWidthsMode(raw);
    return {
      schemaVersion: SCHEMA_VERSION,
      desktopLayoutMode: raw.desktopLayoutMode === 'manual' ? 'manual' : 'auto',
      desktopManualWidths: raw.desktopManualWidths && !Array.isArray(raw.desktopManualWidths) &&
        ['filesWidth','navWidth'].every(key=>Number.isFinite(raw.desktopManualWidths[key]))
        ? Object.fromEntries(['filesWidth','navWidth'].map(key=>[key,Math.round(Math.max(VN_MANUAL_WIDTH_LIMITS[key][0],Math.min(VN_MANUAL_WIDTH_LIMITS[key][1],raw.desktopManualWidths[key])))])) : null,
      containers,
      expanded,
      selectedId: byId.has(raw.selectedId) ? raw.selectedId : null,
      navWidth: Number.isFinite(raw.navWidth) ? Math.max(VN_MANUAL_WIDTH_LIMITS.navWidth[0], Math.min(VN_MANUAL_WIDTH_LIMITS.navWidth[1], Math.round(raw.navWidth))) : 320,
      // Automatic is the default for new/missing configurations. Preserve
      // explicit auto/manual/off choices and older enabled/disabled flags.
      workspaceWidthsMode,
      workspaceWidthsEnabled: workspaceWidthsMode !== 'off',
      filesWidth: Number.isFinite(raw.filesWidth) ? Math.max(VN_MANUAL_WIDTH_LIMITS.filesWidth[0], Math.min(VN_MANUAL_WIDTH_LIMITS.filesWidth[1], Math.round(raw.filesWidth))) : 300,
      previewWidth: Number.isFinite(raw.previewWidth) ? Math.max(VN_MANUAL_WIDTH_LIMITS.previewWidth[0], Math.min(VN_MANUAL_WIDTH_LIMITS.previewWidth[1], Math.round(raw.previewWidth))) : 520,
      // Modal widths are independent from all ordinary-editor preferences.
      modalWorkspaceWidthsMode: ['auto','manual','off'].includes(raw.modalWorkspaceWidthsMode)
        ? raw.modalWorkspaceWidthsMode : 'auto',
      modalFilesWidth: Number.isFinite(raw.modalFilesWidth)
        ? Math.max(160, Math.min(500, Math.round(raw.modalFilesWidth))) : 350,
      modalNavWidth: Number.isFinite(raw.modalNavWidth)
        ? Math.max(260, Math.min(540, Math.round(raw.modalNavWidth))) : 400,
      // Base pop-out size is stored independently of VTN and applied only on new windows.
      basePopoutWidth: Number.isSafeInteger(raw.basePopoutWidth) && raw.basePopoutWidth >= 500 && raw.basePopoutWidth <= 6000 ? raw.basePopoutWidth : 1440,
      basePopoutHeight: Number.isSafeInteger(raw.basePopoutHeight) && raw.basePopoutHeight >= 350 && raw.basePopoutHeight <= 4000 ? raw.basePopoutHeight : 900,
      navigationSort: normalizeNavigationSort(raw.navigationSort),
      // Default to sibling accordion behavior for new/unconfigured Vaults.
      // Preserve an explicit legacy multiple selection on existing Vaults.
      groupExpandMode: raw.groupExpandMode === 'multiple' ? 'multiple' : 'siblings',
      trash,
      propertyFields: normalizePropertyFields(raw.propertyFields),
      querySelectableFields: normalizeQuerySelectableFields(raw.querySelectableFields),
      propertyExcludedFolders: normalizePropertyExcludedFolders(raw.propertyExcludedFolders),
      globalPropertyFilters: normalizePropertyFilters(raw.globalPropertyFilters),
      showCardOrigins: raw.showCardOrigins !== false,
      cardDisplayModes: vnNormalizeCardDisplayModes(raw),
      // Explicit opt-in: existing vaults and unrecognized values preserve tab opening.
      noteCardOpenMode: raw.noteCardOpenMode === 'tab' ? 'tab' : 'modal',
      weblinkOpenMode: raw.weblinkOpenMode === 'tab' ? 'tab' : 'modal',
      lmsOptionalNoticeShown: raw.lmsOptionalNoticeShown === true,
      ...(raw.noteBackdrop===undefined?{}:{noteBackdrop:normalizeNoteBackdrop(raw.noteBackdrop)}),
      modalWidthPercent: vnNormalizeModalPercent(raw.modalWidthPercent, VN_MODAL_SIZE_DEFAULTS.widthPercent),
      modalHeightPercent: vnNormalizeModalPercent(raw.modalHeightPercent, VN_MODAL_SIZE_DEFAULTS.heightPercent),
      modalMaxWidthPx: vnNormalizeModalMaxWidthPx(raw.modalMaxWidthPx),
      // Retain historical values without using them to size current dialogs.
      ...(raw.propertyModalWidthPercent===undefined?{}:{propertyModalWidthPercent:raw.propertyModalWidthPercent}),
      ...(raw.propertyModalMaxWidthPx===undefined?{}:{propertyModalMaxWidthPx:raw.propertyModalMaxWidthPx}),
      mobileTwoColumns: raw.mobileTwoColumnsDefaultApplied === true ? raw.mobileTwoColumns !== false : true,
      mobileTwoColumnsDefaultApplied: true,
      mobileHideNavbarInNavigator: raw.mobileHideNavbarInNavigator !== false,
      mobileTwoColumnMinWidth: vnNormalizeMobileColumnMinWidth(raw.mobileTwoColumnMinWidth),
      mobileCollectionsPercent: vnNormalizeMobilePanePercent(raw.mobileCollectionsPercent),
      desktopCardLayout: raw.desktopCardLayout==='width'?'width':'breakpoints',
      desktopCardMinWidth: vnNormalizeDesktopCardMinimum(raw.desktopCardMinWidth),
      desktopCardColumns: vnNormalizeDesktopColumns(raw.desktopCardColumns),
      cardWidth: vnNormalizeCardSize(raw.cardWidth, 'cardWidth'),
      cardImageHeight: vnNormalizeCardSize(raw.cardImageHeight, 'cardImageHeight'),
      newNoteDefaultFolder: normalizeNewNoteDefaultFolder(raw.newNoteDefaultFolder),
      newNoteTemplatePath: normalizeNewNoteTemplatePath(raw.newNoteTemplatePath),
      newWeblinkDefaultFolder: normalizeNewNoteDefaultFolder(raw.newWeblinkDefaultFolder),
      managedCoverCopies: normalizeManagedCoverCopies(raw.managedCoverCopies),
    };
  }

  get(id) { return this.data.containers.find((c) => c.id === id) || null; }
  setPropertyExcludedFolders(paths) {
    const next = normalizePropertyExcludedFolders(paths);
    if (JSON.stringify(next) === JSON.stringify(this.data.propertyExcludedFolders)) return false;
    this.data.propertyExcludedFolders = next;
    return true;
  }
  setContainerColor(id, value) {
    const item = this.get(id);
    if (!item || (value !== null && normalizeContainerColor(value) !== value)) return false;
    if (item.color === value) return false;
    item.color = value;
    return true;
  }
  children(parentId = null) { return this.data.containers.filter((c) => c.parentId === parentId); }
  setNavigationSort(mode, direction = 'asc') {
    if (!NAVIGATION_SORT_MODES.has(mode)) return false;
    const next = normalizeNavigationSort({mode, direction});
    const current = normalizeNavigationSort(this.data.navigationSort);
    if (next.mode === current.mode && (next.mode === 'manual' || next.direction === current.direction)) return false;
    this.data.navigationSort = next;
    return true;
  }
  depth(id) {
    let current = this.get(id);
    let depth = 0;
    const seen = new Set();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      depth++;
      current = current.parentId === null ? null : this.get(current.parentId);
    }
    return current ? 99 : depth;
  }
  subtreeIds(id) {
    const ids = new Set();
    const walk = (nodeId) => {
      if (ids.has(nodeId)) return;
      ids.add(nodeId);
      for (const child of this.children(nodeId)) walk(child.id);
    };
    walk(id);
    return ids;
  }
  // A path in data.json is not necessarily an existing vault note. Count
  // resolvable Markdown files for badges; retain stale references in storage
  // so a temporarily missing or moved note cannot silently lose its link.
  // If no resolver is supplied, count stored paths (pure model compatibility).
  contentStats(id, isUsablePath, folderPathsForCollection, propertyPathsForCollection, visiblePathsForCollection) {
    const withMissing = typeof isUsablePath === 'function';
    if (!withMissing) isUsablePath = () => true;
    const root = this.get(id);
    if (!root) return withMissing
      ? { notes: 0, missing: 0, directChildren: 0 }
      : { notes: 0, directChildren: 0 };
    const paths = new Set();
    const descendants = root.kind === 'collection' ? new Set([id]) : this.subtreeIds(id);
    for (const container of this.data.containers) {
      if (descendants.has(container.id) && container.kind === 'collection') {
        if (typeof visiblePathsForCollection === 'function') {
          for (const path of visiblePathsForCollection(container)) paths.add(path);
        } else {
          for (const path of container.source.paths) paths.add(path);
          if (typeof folderPathsForCollection === 'function') {
            for (const path of folderPathsForCollection(container)) paths.add(path);
          }
          if (typeof propertyPathsForCollection === 'function') {
            for (const path of propertyPathsForCollection(container)) paths.add(path);
          }
        }
      }
    }
    let notes = 0, missing = 0;
    for (const path of paths) {
      if (isUsablePath(path)) notes++;
      else missing++;
    }
    const stats = { notes, directChildren: root.kind === 'node' ? this.children(id).length : 0 };
    if (withMissing && typeof visiblePathsForCollection === 'function') {
      const missingManual = new Set();
      for (const container of this.data.containers) {
        if (descendants.has(container.id) && container.kind === 'collection') {
          for (const path of container.source.paths) if (!isUsablePath(path)) missingManual.add(path);
        }
      }
      missing = missingManual.size;
    }
    if (withMissing) stats.missing = missing;
    return stats;
  }
  // Only opening a group can close others. Collections, selection-only clicks
  // and the global expand-all action do not invoke this policy.
  expandGroup(id) {
    const item = this.get(id);
    if (!item || item.kind !== 'node' || !this.children(id).length || this.data.expanded.includes(id)) return false;
    if (this.data.groupExpandMode === 'siblings') {
      // Match by parentId, not by depth globally: other parent branches stay open.
      // Remove descendant expansion states as a manual subtree collapse would.
      const opened = new Set(this.data.expanded);
      const siblingIds = new Set(this.children(item.parentId)
        .filter(sibling => sibling.id !== id && sibling.kind === 'node' && opened.has(sibling.id))
        .map(sibling => sibling.id));
      if (siblingIds.size) {
        // One ID index and at most MAX_DEPTH ancestor steps per expanded group;
        // unlike repeated subtree traversals, this stays linear in large trees.
        const byId = new Map(this.data.containers.map(container => [container.id, container]));
        this.data.expanded = this.data.expanded.filter(groupId => {
          let current = byId.get(groupId);
          for (let depth = 0; current && depth <= MAX_DEPTH; depth++) {
            if (siblingIds.has(current.id)) return false;
            current = byId.get(current.parentId);
          }
          return true;
        });
      }
    }
    this.data.expanded.push(id);
    return true;
  }
  collapseSubtree(id) {
    const ids = this.subtreeIds(id);
    this.data.expanded = this.data.expanded.filter((expandedId) => !ids.has(expandedId));
    this.clearSelectionIfCollapsed();
  }
  // A collapsed parent must not remain visually selected; neither may a
  // currently selected child become an invisible selection after collapse.
  // Visible top-level leaf/collection selections remain untouched.
  clearSelectionIfCollapsed() {
    const selected = this.get(this.data.selectedId);
    if (!selected) return false;
    const expanded = new Set(this.data.expanded);
    if (selected.kind === 'node' && this.children(selected.id).length && !expanded.has(selected.id)) {
      this.data.selectedId = null;
      return true;
    }
    let ancestorId = selected.parentId;
    const visited = new Set();
    while (ancestorId && !visited.has(ancestorId)) {
      visited.add(ancestorId);
      if (!expanded.has(ancestorId)) {
        this.data.selectedId = null;
        return true;
      }
      ancestorId = this.get(ancestorId)?.parentId;
    }
    return false;
  }
  subtreeHeight(id) {
    const descendants = this.children(id);
    return 1 + (descendants.length ? Math.max(...descendants.map((c) => this.subtreeHeight(c.id))) : 0);
  }
  canParent(id, parentId) {
    const moving = this.get(id);
    if (!moving) return false;
    if (parentId === null) return this.subtreeHeight(id) <= MAX_DEPTH;
    const parent = this.get(parentId);
    if (!parent || parent.kind !== 'node') return false;
    if (moving.kind === 'node' && this.depth(parentId) >= MAX_DEPTH - 1) return false;
    if (this.subtreeIds(id).has(parentId)) return false;
    return this.depth(parentId) + this.subtreeHeight(id) <= MAX_DEPTH;
  }
  add(kind, name, parentId = null) {
    if (!['node', 'collection'].includes(kind)) throw new Error(uiText("ui.invalid-navigation-type"));
    if (parentId !== null && (!this.get(parentId) || this.get(parentId).kind !== 'node' || this.depth(parentId) >= MAX_DEPTH || (kind === 'node' && this.depth(parentId) >= MAX_DEPTH - 1))) {
      throw new Error(uiText("ui.no-undercontainer-is-possible-at-this-point"));
    }
    const item = { id: makeId(), name: name.trim(), kind, parentId, color: null, source: { kind: 'manual', paths: [], folders: [], propertyFilters: [], poolMode: 'sources' }, sort: normalizeSort(), cardOrder: [] };
    if (!item.name) throw new Error(uiText("ui.name-of-the-group-or-collection-is-missing"));
    this.data.containers.push(item);
    if (parentId && !this.data.expanded.includes(parentId)) this.data.expanded.push(parentId);
    this.data.selectedId = item.id;
    return item;
  }
  // Copy a virtual container and its entire subtree beside the original.
  // Never copy vault files: note paths are duplicated as references only.
  // A fresh ID is issued for every copied container. Preserve manual note
  // order, sort mode, and unresolved paths without touching the originals.
  duplicateContainer(id) {
    const original = this.get(id);
    if (!original) return null;
    const descendants = this.subtreeIds(id);
    const originals = this.data.containers.filter((c) => descendants.has(c.id));
    const usedIds = new Set(this.data.containers.map((c) => c.id));
    const newIdByOldId = new Map();
    for (const item of originals) {
      let next;
      do { next = makeId(); } while (usedIds.has(next));
      usedIds.add(next);
      newIdByOldId.set(item.id, next);
    }
    const siblingNames = new Set(this.children(original.parentId).map((c) => c.name));
    let name = `${original.name} (Kopie)`;
    for (let n = 2; siblingNames.has(name); n++) name = `${original.name} (Kopie ${n})`;
    const copies = originals.map((item) => ({
      id: newIdByOldId.get(item.id),
      name: item.id === id ? name : item.name,
      kind: item.kind,
      color: normalizeContainerColor(item.color),
      parentId: item.id === id ? original.parentId : newIdByOldId.get(item.parentId),
      source: { kind: 'manual', paths: [...item.source.paths], folders: collectionFolderSources(item).map(f => ({...f})), propertyFilters: normalizePropertyFilters(collectionPropertyFilters(item)), poolMode: collectionPoolMode(item) },
      sort: normalizeSort(item.sort),
      cardOrder: [...(item.cardOrder || [])],
    }));
    // Global storage ordering also supplies each sibling's manual order.
    const originalIndex = this.data.containers.indexOf(original);
    this.data.containers.splice(originalIndex + 1, 0, ...copies);
    const opened = new Set(this.data.expanded);
    for (const item of originals) {
      if (opened.has(item.id) && item.kind === 'node') this.data.expanded.push(newIdByOldId.get(item.id));
    }
    this.data.selectedId = newIdByOldId.get(id);
    return this.get(this.data.selectedId);
  }
  move(id, parentId) {
    if (!this.canParent(id, parentId)) return false;
    const item = this.get(id);
    item.parentId = parentId;
    const idx = this.data.containers.indexOf(item);
    this.data.containers.splice(idx, 1);
    this.data.containers.push(item);
    if (parentId && !this.data.expanded.includes(parentId)) this.data.expanded.push(parentId);
    return true;
  }
  // Move ONLY a virtual container (with its existing subtree) to a precise
  // sibling position. All collection sources, note paths and vault files stay
  // untouched. The optional display order snapshots an active automatic sort
  // before switching to manual mode, so a drop keeps the order users saw.
  moveContainerAt(id, parentId, relativeId = null, after = false, displayOrder = null) {
    const moving = this.get(id);
    if (!moving || !this.canParent(id, parentId)) return false;
    const relative = relativeId === null ? null : this.get(relativeId);
    if (relativeId !== null && (!relative || relative.id === id || relative.parentId !== parentId)) return false;
    const originals = this.data.containers;
    let ordered = originals;
    if (Array.isArray(displayOrder) && displayOrder.length === originals.length &&
        new Set(displayOrder).size === originals.length) {
      const map = new Map(originals.map(c => [c.id, c]));
      if (displayOrder.every(key => map.has(key))) ordered = displayOrder.map(key => map.get(key));
    }
    const visibleSiblings = ordered.filter(c => c.parentId === parentId);
    const withoutMoving = visibleSiblings.filter(c => c.id !== id);
    const targetIndex = relative ? withoutMoving.indexOf(relative) + (after ? 1 : 0) : withoutMoving.length;
    if (targetIndex < 0 || (moving.parentId === parentId &&
        visibleSiblings.findIndex(c => c.id === id) === targetIndex)) return false;
    const next = ordered.filter(c => c.id !== id);
    // For an empty target group, append to global order. Only siblings' order
    // matters, so descendants can remain at their original array positions.
    let insertIndex = next.length;
    if (relative) insertIndex = next.indexOf(relative) + (after ? 1 : 0);
    moving.parentId = parentId;
    next.splice(insertIndex, 0, moving);
    this.data.containers = next;
    if (parentId && !this.data.expanded.includes(parentId)) this.data.expanded.push(parentId);
    if (normalizeNavigationSort(this.data.navigationSort).mode !== 'manual')
      this.data.navigationSort = {mode:'manual',direction:'asc'};
    return true;
  }
  reorder(id, delta) {
    const item = this.get(id);
    if (!item) return false;
    const siblings = this.children(item.parentId);
    const pos = siblings.indexOf(item);
    const neighbor = siblings[pos + delta];
    if (!neighbor) return false;
    const a = this.data.containers.indexOf(item);
    const b = this.data.containers.indexOf(neighbor);
    [this.data.containers[a], this.data.containers[b]] = [this.data.containers[b], this.data.containers[a]];
    return true;
  }
  // Deletion is reversible: store the complete virtual subtree and original
  // positions in the plugin's data.json before removing it from navigation.
  remove(id) {
    const root = this.get(id);
    if (!root) return 0;
    const ids = this.subtreeIds(id);
    const containers = this.data.containers.map((container, index) => ({container, index}))
      .filter(entry => ids.has(entry.container.id))
      .map(entry => ({ index: entry.index, container: JSON.parse(JSON.stringify(entry.container)) }));
    const entry = {id: makeId(), type:'container', deletedAt:Date.now(), label:root.name, rootId:id,
      containers, expanded:this.data.expanded.filter(e=>ids.has(e))};
    this.data.trash.push(entry);
    this.lastTrashId = entry.id;
    this.data.containers = this.data.containers.filter(c=>!ids.has(c.id));
    this.data.expanded = this.data.expanded.filter(e=>!ids.has(e));
    if (ids.has(this.data.selectedId)) this.data.selectedId = null;
    return ids.size;
  }
  addNote(id, path) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || collectionFolderSources(item).length || collectionPropertyFilters(item).length || collectionPoolMode(item) === 'vault') return false;
    if (item.source.paths.includes(path)) return false;
    item.source.paths.unshift(path);
    return true;
  }
  addFolderSource(id, path, recursive = false) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || typeof path !== 'string' || item.source.paths.length) return false;
    const folders = normalizeFolderSources([{path, recursive}]);
    if (folders.length !== 1) return false;
    if (folderSourceConflicts(item,folders[0].path)) return false;
    if (collectionFolderSources(item).some(f => f.path === folders[0].path)) return false;
    item.source.folders.push(folders[0]);
    item.source.poolMode = 'sources';
    return true;
  }
  updateFolderSource(id, path, recursive) {
    const item = this.get(id);
    const folder = collectionFolderSources(item).find(f => f.path === path);
    if (!folder || folder.recursive === !!recursive) return false;
    folder.recursive = !!recursive;
    return true;
  }
  setFolderSourceExclusions(id, path, excludedFolders) {
    const item = this.get(id);
    const source = collectionFolderSources(item).find(folder => folder.path === path);
    if (!source) return false;
    const normalized = normalizeFolderSources([{...source, excludedFolders}])[0].excludedFolders;
    if (JSON.stringify(source.excludedFolders || []) === JSON.stringify(normalized)) return false;
    source.excludedFolders = normalized;
    return true;
  }
  removeFolderSource(id, path) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection') return false;
    const before = collectionFolderSources(item).length;
    item.source.folders = item.source.folders.filter(f=>f.path !== path);
    if(item.source.folders.length!==before)item.source.poolMode=collectionFolderSources(item).length||!collectionPropertyFilters(item).length?'sources':'vault';
    return item.source.folders.length !== before;
  }
  // Multiple independent list fields are AND-combined, values within a field OR-combined.
  setPropertyFilters(id, conditions) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || item.source.paths.length || !Array.isArray(conditions) || !conditions.length || conditions.length > 20) return false;
    const normalized = normalizePropertyFilters(conditions);
    if (normalized.length !== conditions.length) return false; // reject duplicate/invalid fields rather than silently dropping rules
    if (JSON.stringify(collectionPropertyFilters(item)) === JSON.stringify(normalized)) return false;
    item.source.propertyFilters = normalized;
    return true;
  }
  // Conditions never replace the selected physical source. Keep the former
  // argument for callers, but derive the scope from the assigned folders.
  setPropertyQuery(id, conditions, poolMode) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || item.source.paths.length || !Array.isArray(conditions) || !conditions.length || conditions.length > 20 || !POOL_MODES.has(poolMode)) return false;
    poolMode=collectionFolderSources(item).length?'sources':'vault';
    const normalized = normalizePropertyFilters(conditions);
    if (normalized.length !== conditions.length) return false;
    if (JSON.stringify(collectionPropertyFilters(item)) === JSON.stringify(normalized) && collectionPoolMode(item) === poolMode) return false;
    item.source.propertyFilters = normalized;
    item.source.poolMode = poolMode;
    return true;
  }
  // Backward-compatible entry for existing extensions/tests.
  setPropertyFilter(id, property, values) {
    return this.setPropertyFilters(id, [{property, values}]);
  }
  removePropertyFilter(id) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || !collectionPropertyFilters(item).length) return false;
    item.source.propertyFilters = [];
    // Do not retain an inactive vault-wide pool after removing the query.
    item.source.poolMode = 'sources';
    return true;
  }
  setNoteSort(id, mode, direction = 'asc') {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || !SORT_MODES.has(mode)) return false;
    item.sort = normalizeSort({ mode, direction });
    return true;
  }
  // Reorder visible cards from ANY source without changing the source pool.
  // The saved order can also contain temporarily filtered-out note paths.
  // Such hidden positions are retained for when the query matches again.
  moveNote(id, movingPath, targetPath, after, visiblePaths) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || movingPath === targetPath) return false;
    const visible = uniquePaths(Array.isArray(visiblePaths) ? visiblePaths : []);
    if (!visible.includes(movingPath) || !visible.includes(targetPath)) return false;
    const next = visible.filter((p) => p !== movingPath);
    const at = next.indexOf(targetPath) + (after ? 1 : 0);
    next.splice(at, 0, movingPath);
    const oldOrder = uniquePaths(Array.isArray(item.cardOrder) ? item.cardOrder : []);
    const known = new Set(oldOrder);
    const full = [...oldOrder, ...visible.filter(path => !known.has(path))];
    const onScreen = new Set(visible);
    let i = 0;
    const nextOrder = full.map(path => onScreen.has(path) ? next[i++] : path);
    if (next.join('\0') === visible.join('\0') && normalizeSort(item.sort).mode === 'manual') return false;
    item.cardOrder = nextOrder;
    item.sort = normalizeSort();
    return true;
  }
  // Batch mutations are atomic at store level; a single commit persists all
  // changes together. No Markdown file is created, altered or deleted.
  // Only explicitly stored individual links can be removed here.
  // Dynamic folder/filter cards stay governed by their sources.
  removeNotes(id, paths) {
    const item = this.get(id);
    if (!vnManualCollection(item)||!item.source.paths.length) return 0;
    const unique = uniquePaths(paths).filter(path => /\.(?:md|base)$/i.test(path) &&
      item.source.paths.includes(path));
    if (!unique.length) return 0;
    // Removed individual references remain recoverable in virtual trash.
    const links = unique.map(path => ({collectionId:id, path,
      index:item.source.paths.indexOf(path)}));
    const entry = {id:makeId(), type:'links', deletedAt:Date.now(),
      label: links.length===1 ? links[0].path.split('/').pop() : uiText("ui.note-links", {0: (links.length)}), links};
    this.data.trash.push(entry);
    this.lastTrashId = entry.id;
    const selected = new Set(unique);
    item.source.paths = item.source.paths.filter(path => !selected.has(path));
    item.cardOrder = (item.cardOrder || []).filter(path => !selected.has(path));
    return links.length;
  }

  // Empty content without removing the container hierarchy or any Vault files.
  // Removing dynamic sources is essential: otherwise new scans refill the cards.
  clearContainerContents(id) {
    const container = this.get(id);
    if (!container) return 0;
    const ids = container.kind === 'collection' ? new Set([id]) : this.subtreeIds(id);
    let cleared = 0;
    for (const item of this.data.containers) {
      if (!ids.has(item.id) || item.kind !== 'collection') continue;
      const src = item.source;
      const hasContent = src.paths.length || src.folders.length ||
        src.propertyFilters.length || src.poolMode !== 'sources' || item.cardOrder.length;
      if (!hasContent) continue;
      src.paths = [];
      src.folders = [];
      src.propertyFilters = [];
      src.poolMode = 'sources';
      item.cardOrder = [];
      cleared++;
    }
    return cleared;
  }
  // One atomic trash entry for a deletion spanning multiple collections,
  // e.g. "Alle fehlenden Verknüpfungen" in a structural container.
  removeLinkReferences(references) {
    const groups=new Map();
    for (const ref of references) {
      if (!ref || typeof ref.collectionId!=='string' || typeof ref.path!=='string') continue;
      if (!groups.has(ref.collectionId)) groups.set(ref.collectionId,new Set());
      groups.get(ref.collectionId).add(ref.path);
    }
    const links=[];
    for (const [id,paths] of groups) {
      const item=this.get(id);
      if (!item || item.kind!=='collection') continue;
      item.source.paths.forEach((path,index)=>{
        if (paths.has(path)) links.push({collectionId:id,path,index});
      });
    }
    if (!links.length) return 0;
    const entry={id:makeId(), type:'links', deletedAt:Date.now(),
      label: links.length===1 ? links[0].path.split('/').pop() : uiText("ui.note-links", {0: (links.length)}), links};
    this.data.trash.push(entry);
    this.lastTrashId=entry.id;
    for (const [id,paths] of groups) {
      const item=this.get(id);
      if (item?.kind==='collection') item.source.paths=item.source.paths.filter(path=>!paths.has(path));
    }
    return links.length;
  }
  duplicateNoteLinks(fromId, paths, toId) {
    const source = this.get(fromId);
    const target = this.get(toId);
    if (source?.kind !== 'collection' || !vnManualLinkTarget(target) || fromId === toId) return 0;
    const existing = new Set(target.source.paths);
    let added = 0;
    for (const path of paths) {
      if (existing.has(path) || !/\.md$/i.test(path)) continue;
      target.source.paths.push(path);
      existing.add(path);
      added++;
    }
    return added;
  }
  removeNote(id, path) { return this.removeNotes(id, [path]) > 0; }
  trashEntry(id) { return this.data.trash.find(x=>x.id===id) || null; }
  // No partial restoration: if a target collection is missing, keep the entry
  // in the trash and ask the user to restore its parent first.
  restoreTrash(id) {
    const entry = this.trashEntry(id);
    if (!entry) return {ok:false, reason:uiText("ui.no-more-entry-in-the-trash")};
    if (entry.type === 'links') {
      for (const link of entry.links) {
        const target = this.get(link.collectionId);
        if (!target || target.kind !== 'collection') return {ok:false, reason:uiText("ui.an-original-collection-is-missing-please-restore")};
        if (link.index >= 0 && (collectionFolderSources(target).length || collectionPropertyFilters(target).length || collectionPoolMode(target) === 'vault')) return {ok:false, reason:uiText("ui.the-destination-collection-uses-folders-or-property")};
      }
      const byTarget = new Map();
      for (const link of entry.links) {
        if (!byTarget.has(link.collectionId)) byTarget.set(link.collectionId, []);
        byTarget.get(link.collectionId).push(link);
      }
      let restored = 0;
      for (const [collectionId, links] of byTarget) {
        const collection = this.get(collectionId);
        for (const link of links.sort((a,b)=>a.index-b.index)) {
          if (link.index >= 0 && !collection.source.paths.includes(link.path)) {
            collection.source.paths.splice(Math.min(link.index, collection.source.paths.length),0,link.path);
          }
          restored++;
        }
      }
      this.data.trash = this.data.trash.filter(x=>x.id!==id);
      if (this.lastTrashId===id) this.lastTrashId=null;
      return {ok:true, restored};
    }
    if (entry.type === 'container') {
      const ids = new Set(entry.containers.map(x=>x.container.id));
      if (entry.containers.some(x=>this.get(x.container.id))) return {ok:false, reason:uiText("ui.a-navigation-element-with-the-same-internal")};
      const rootSnapshot = entry.containers.find(x=>x.container.id===entry.rootId);
      if (!rootSnapshot) return {ok:false, reason:uiText("ui.navigational-protection-is-incomplete")};
      if (entry.containers.some(x => x.container?.kind === 'collection' &&
        x.container.source?.paths?.length && (x.container.source?.folders?.length || collectionPropertyFilters(x.container).length || collectionPoolMode(x.container)==='vault')))
        return {ok:false, reason:uiText("ui.the-backup-contains-an-earlier-collection-with")};
      const root = rootSnapshot.container;
      const originalParent = root.parentId;
      const parent = originalParent===null ? null : this.get(originalParent);
      // If the old parent no longer exists or its depth has changed, restore
      // the complete subtree at the root to preserve its 3-level structure.
      const depthInSnapshot = (id, visited=new Set()) => {
        if (visited.has(id)) return 99;
        visited.add(id);
        const node = entry.containers.find(x=>x.container.id===id)?.container;
        if (!node) return 0;
        if (id===entry.rootId) return 1;
        return 1+depthInSnapshot(node.parentId,visited);
      };
      const height = Math.max(...entry.containers.map(x=>depthInSnapshot(x.container.id)));
      if (height>MAX_DEPTH) return {ok:false, reason:uiText("ui.the-secured-structure-exceeds-the-maximum-three")};
      const useOldParent = parent && parent.kind==='node' && this.depth(parent.id)+height<=MAX_DEPTH;
      const newRootParent = useOldParent ? parent.id : null;
      for (const record of entry.containers) {
        const copy = JSON.parse(JSON.stringify(record.container));
        if (copy.id===entry.rootId) copy.parentId=newRootParent;
        this.data.containers.splice(Math.min(record.index,this.data.containers.length),0,copy);
      }
      for (const expandedId of entry.expanded) if (ids.has(expandedId) && !this.data.expanded.includes(expandedId)) this.data.expanded.push(expandedId);
      if (newRootParent && !this.data.expanded.includes(newRootParent)) this.data.expanded.push(newRootParent);
      this.data.selectedId=entry.rootId;
      this.data.trash=this.data.trash.filter(x=>x.id!==id);
      if (this.lastTrashId===id) this.lastTrashId=null;
      return {ok:true, restored:entry.containers.length, movedToRoot:originalParent!==newRootParent};
    }
    return {ok:false, reason:uiText("ui.unknown-trash-entry")};
  }
  deleteTrashEntry(id) {
    const before=this.data.trash.length;
    this.data.trash=this.data.trash.filter(x=>x.id!==id);
    if (this.lastTrashId===id) this.lastTrashId=null;
    return before!==this.data.trash.length;
  }
  emptyTrash() {
    const count=this.data.trash.length;
    this.data.trash=[];
    this.lastTrashId=null;
    return count;
  }
  // Repair a stale reference in place, preserving note order and all other
  // containers. If the destination is already linked, deduplicate the result.
  replaceNote(id, oldPath, newPath) {
    const item = this.get(id);
    if (!item || item.kind !== 'collection' || !item.source.paths.includes(oldPath)) return false;
    if (typeof newPath !== 'string' || !newPath.toLowerCase().endsWith('.md')) return false;
    item.source.paths = uniquePaths(item.source.paths.map((p) => p === oldPath ? newPath : p));
    item.cardOrder = uniquePaths((item.cardOrder || []).map((p) => p === oldPath ? newPath : p));
    return true;
  }
  // Return actual unresolved references (not just counts). For a structure
  // container, visit its descendant content containers; never mutate data.
  missingLinks(id, isUsablePath) {
    const container = this.get(id);
    if (!container) return [];
    const ids = container.kind === 'collection' ? new Set([id]) : this.subtreeIds(id);
    const missing = [];
    for (const child of this.data.containers) {
      if (child.kind !== 'collection' || !ids.has(child.id)) continue;
      for (const path of child.source.paths) {
        if (!isUsablePath(path)) missing.push({ collectionId: child.id, collectionName: child.name, path });
      }
    }
    return missing;
  }
  // Track physical renames only. No link, cover or asset is changed here.
  renameManagedCoverPath(oldPath,newPath,isFolder) {
    let changed=false;
    const rewrite=path=>path===oldPath || (isFolder && path.startsWith(oldPath+'/'))
      ? newPath+path.slice(oldPath.length) : path;
    for(const row of this.data.managedCoverCopies){
      const note=rewrite(row.notePath), image=rewrite(row.path);
      if(note!==row.notePath||image!==row.path){row.notePath=note;row.path=image;changed=true;}
    }
    return changed;
  }
  deleteManagedCoverPath(path,isFolder) {
    const before=this.data.managedCoverCopies.length;
    this.data.managedCoverCopies=this.data.managedCoverCopies.filter(row=>
      ![row.notePath,row.path].some(p=>p===path || (isFolder && p.startsWith(path+'/'))));
    return before!==this.data.managedCoverCopies.length;
  }
  renameVaultPath(oldPath, newPath, isFolder) {
    let changed = false;
    for (const item of this.data.containers) {
      if (item.kind !== 'collection') continue;
      const next = item.source.paths.map((path) => {
        if (path === oldPath || (isFolder && path.startsWith(`${oldPath}/`))) {
          changed = true;
          return newPath + path.slice(oldPath.length);
        }
        return path;
      });
      item.source.paths = uniquePaths(next);
      item.cardOrder = uniquePaths((item.cardOrder || []).map((entry) => {
        if (entry === oldPath || (isFolder && entry.startsWith(`${oldPath}/`))) {
          changed = true;
          return newPath + entry.slice(oldPath.length);
        }
        return entry;
      }));
      if (isFolder) for (const source of collectionFolderSources(item)) {
        if (source.path === oldPath || source.path.startsWith(oldPath + '/')) {
          source.path = newPath + source.path.slice(oldPath.length);
          changed = true;
        }
        const exclusions = (source.excludedFolders || []).map(path => {
          if (path === oldPath || path.startsWith(oldPath + '/')) {
            changed = true;
            return newPath + path.slice(oldPath.length);
          }
          return path;
        });
        source.excludedFolders = normalizeFolderSources([{...source, excludedFolders: exclusions}])[0].excludedFolders;
      }
    }
    if (isFolder) this.data.propertyExcludedFolders = normalizePropertyExcludedFolders(
      this.data.propertyExcludedFolders.map(path => {
        if (path === oldPath || path.startsWith(oldPath + '/')) {
          changed = true;
          return newPath + path.slice(oldPath.length);
        }
        return path;
      }));
    // Renaming a physical note/folder must also update references already in
    // the trash; otherwise restoration would revive obsolete paths.
    const rewrite = (path) => {
      if (path === oldPath || (isFolder && path.startsWith(`${oldPath}/`))) {
        changed = true;
        return newPath + path.slice(oldPath.length);
      }
      return path;
    };
    for (const entry of this.data.trash) {
      if (entry.type === 'links') for (const link of entry.links) link.path = rewrite(link.path);
      if (entry.type === 'container') for (const record of entry.containers) {
        if (record.container.kind === 'collection') {
          record.container.source.paths = uniquePaths(record.container.source.paths.map(rewrite));
          record.container.cardOrder = uniquePaths((record.container.cardOrder || []).map(rewrite));
          if (isFolder) for (const source of collectionFolderSources(record.container)) {
            source.path = rewrite(source.path);
            source.excludedFolders = normalizeFolderSources([{...source,
              excludedFolders: (source.excludedFolders || []).map(rewrite)}])[0].excludedFolders;
          }
        }
      }
    }
    return changed;
  }
  deleteVaultPath(path, isFolder) {
    let changed = false;
    for (const item of this.data.containers) {
      if (item.kind !== 'collection') continue;
      const next = item.source.paths.filter((p) => p !== path && !(isFolder && p.startsWith(`${path}/`)));
      if (next.length !== item.source.paths.length) changed = true;
      item.source.paths = next;
      const remaining = (item.cardOrder || []).filter((p) => p !== path && !(isFolder && p.startsWith(`${path}/`)));
      if (remaining.length !== (item.cardOrder || []).length) changed = true;
      item.cardOrder = remaining;
      // Keep excluded folder paths when a folder disappears: an excluded
      // location may later be restored, and its exclusion must persist.
    }
    return changed;
  }
}


// Native YAML LIST properties: never infer parent/child relationships and
// never persist property values in the navigator's own data.json.
function validPropertyName(name) {
  return typeof name === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_ -]{0,79}$/u.test(name.trim())
    && !['__proto__', 'constructor', 'prototype', 'position'].includes(name.trim().toLowerCase());
}
function normalizePropertyFields(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .filter(validPropertyName).map((x) => x.trim()))].slice(0, 100);
}
// null preserves the original behavior: all discovered fields are offered.
// An explicit list is only a UI preference for property QUERY dialogs; it
// never changes stored queries, their results, or note properties.
function normalizeQuerySelectableFields(raw) {
  return raw === null || raw === undefined ? null : normalizePropertyFields(raw);
}
function querySelectableFields(discovered, configured) {
  const allowlist = normalizeQuerySelectableFields(configured);
  const choices = allowlist === null ? discovered : allowlist;
  return [...new Set(choices)].sort((a,b) => a.localeCompare(b,'de'));
}
function vaultPropertyFieldNames(app, configured = []) {
  const names = new Set(normalizePropertyFields(configured).filter(name => name !== '__all__'));
  for (const file of app.vault.getMarkdownFiles?.() || []) {
    const fm = app.metadataCache?.getFileCache?.(file)?.frontmatter;
    if (!fm || typeof fm !== 'object') continue;
    for (const name of Object.keys(fm)) if (validPropertyName(name) && name !== '__all__') names.add(name);
  }
  return [...names].sort((a,b) => a.localeCompare(b, 'de'));
}
function validListValues(raw) {
  return Array.isArray(raw) && raw.every((v) => typeof v === 'string');
}
function listPropertyState(frontmatter, property) {
  const fields = frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
  const names = Object.keys(fields).filter((key) => key.toLocaleLowerCase() === property.toLocaleLowerCase());
  // A case mismatch is ambiguous and must not create a second YAML property.
  if (names.length > 1 || (names.length === 1 && names[0] !== property))
    return { error: uiText("ui.property-name-differs-in-upper-lower-case") };
  if (!names.length) return { exists: false, values: [] };
  const raw = Object.getOwnPropertyDescriptor(fields, property)?.value;
  if (!validListValues(raw)) return { error: uiText("ui.the-existing-property-is-not-a-mere") };
  return { exists: true, values: [...raw] };
}
function normalizeRequestedPropertyValues(value) {
  const incoming = Array.isArray(value) ? value : [value];
  if (incoming.length < 1 || incoming.length > 100) throw new Error(uiText("ui.please-select-1-to-100-property-values"));
  const unique = [];
  for (const entry of incoming) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 200 || /[\r\n\x00-\x1F]/.test(entry))
      throw new Error(uiText("ui.invalid-property-value-max-200-characters-no-control-characters"));
    const exact = entry.trim();
    if (!unique.includes(exact)) unique.push(exact);
  }
  return unique;
}
function nextPropertyValues(before, operation, requested) {
  const values = normalizeRequestedPropertyValues(requested);
  if (operation === 'add') return [...before, ...values.filter(value => !before.includes(value))];
  if (operation === 'remove') return before.filter(item => !values.includes(item));
  throw new Error(uiText("ui.unknown-property-operation"));
}
function exactArrayEqual(a, b) { return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v,i) => v === b[i]); }
function parseNoteFrontmatter(text) {
  // Only a YAML header at the beginning of the file is relevant. For files
  // without a header Obsidian can create one when processFrontMatter writes.
  const match = String(text).match(/^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/);
  if (!match) return {};
  const parsed = parseYaml(match[1]);
  if (parsed == null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(uiText("ui.yaml-frontmatter-is-not-a-property-object"));
  return parsed;
}
async function previewPropertyChange(app, notePaths, property, operation, value) {
  // Compatibility-only legacy path: never bypass the central CM hierarchy.
  if (vnIsManagedCategoryField(property)) throw new Error(uiText("ui.cat-sub-are-edited-in-the-category-area"));
  if (!validPropertyName(property)) throw new Error(uiText("ui.invalid-property-name"));
  if (!['add','remove'].includes(operation)) throw new Error(uiText("ui.invalid-operation"));
  const values = normalizeRequestedPropertyValues(value);
  const rows = [];
  for (const path of uniquePaths(notePaths)) {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      rows.push({ path, status: 'skipped', message: uiText("ui.note-could-not-be-found") }); continue;
    }
    try {
      const frontmatter = parseNoteFrontmatter(await app.vault.cachedRead(file));
      const before = listPropertyState(frontmatter, property);
      if (before.error) { rows.push({ path, status: 'skipped', message: before.error }); continue; }
      const after = nextPropertyValues(before.values, operation, values);
      rows.push({ path, status: exactArrayEqual(before.values, after) ? 'unchanged' : 'change',
        exists: before.exists, before: before.values, after });
    } catch (error) {
      rows.push({ path, status: 'skipped', message: uiText("ui.could-not-read-yaml", {0: (error.message)}) });
    }
  }
  // Keep the legacy single-value shape, while preserving a normalized array
  // for safe multi-value application and optimistic conflict detection.
  return { property, operation, value: values.length === 1 ? values[0] : values, values, rows };
}
// Existing list values are suggestions from native Vault metadata, never a
// second category catalogue. Reading the cache avoids a full disk scan when
// opening the dialog in a large vault. Missing selected-file caches can be
// supplemented by reading those few files only.
async function collectVaultPropertySuggestions(app, paths, configuredFields = []) {
  const names = new Set(normalizePropertyFields(configuredFields).filter(name=>!vnIsInternalPropertyField(name)));
  const sets = new Map();
  const capture = (frontmatter) => {
    if (!frontmatter || typeof frontmatter !== 'object') return;
    for (const [key, raw] of Object.entries(frontmatter)) {
      if (vnIsInternalPropertyField(key) || !validPropertyName(key) || !(validListValues(raw) || typeof raw === 'string')) continue;
      const values = typeof raw === 'string' ? [raw] : raw;
      names.add(key);
      if (!sets.has(key)) sets.set(key, new Set());
      const set = sets.get(key);
      for (const value of values) {
        if (value && value.length <= 200 && !/[\r\n\x00-\x1F]/.test(value)) set.add(value);
      }
    }
  };
  const cached = new Set();
  for (const file of app.vault.getMarkdownFiles?.() || []) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') continue;
    const frontmatter = app.metadataCache?.getFileCache?.(file)?.frontmatter;
    if (frontmatter) { capture(frontmatter); cached.add(file.path); }
  }
  for (const path of uniquePaths(paths)) {
    if (cached.has(path)) continue;
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') continue;
    try { capture(parseNoteFrontmatter(await app.vault.cachedRead(file))); }
    catch (_) { /* Preview reports invalid YAML before any write. */ }
  }
  const values = new Map([...sets].map(([field, items]) =>
    [field, [...items].sort((a, b) => a.localeCompare(b, 'de'))]));
  return { fields: [...names].sort((a, b) => a.localeCompare(b, 'de')), values };
}

class PropertyPreviewConflict extends Error {}
async function applyPropertyPreview(app, preview) {
  // Recheck at commit: a proposal may predate the CM-only ownership rule.
  if (vnIsManagedCategoryField(preview?.property)) throw new Error(uiText("ui.cat-sub-are-edited-in-the-category-area"));
  const result = { changed: 0, unchanged: 0, skipped: 0, errors: [] };
  for (const row of preview.rows) {
    if (row.status !== 'change') {
      result[row.status === 'unchanged' ? 'unchanged' : 'skipped']++;
      if (row.status === 'skipped') result.errors.push(`${row.path}: ${row.message}`);
      continue;
    }
    const file = app.vault.getAbstractFileByPath(row.path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      result.skipped++; result.errors.push(uiText("ui.note-no-longer-available-4", [row.path])); continue;
    }
    try {
      await app.fileManager.processFrontMatter(file, (frontmatter) => {
        const live = listPropertyState(frontmatter, preview.property);
        if (live.error || live.exists !== row.exists || !exactArrayEqual(live.values, row.before)) {
          throw new PropertyPreviewConflict(uiText("ui.property-was-changed-after-preview-not-overwritten"));
        }
        const next = nextPropertyValues(live.values, preview.operation, preview.values || preview.value);
        if (!exactArrayEqual(next, row.after)) throw new PropertyPreviewConflict(uiText("ui.preview-is-no-longer-current"));
        // No deletes/format conversions: an empty List is still a native List.
        frontmatter[preview.property] = next;
      });
      result.changed++;
    } catch (error) {
      result.skipped++; result.errors.push(`${row.path}: ${error.message}`);
    }
  }
  return result;
}

// Display the actual frontmatter of one selected note. This is informational:
// never select values implicitly or write anything while rendering.
function displayPropertyValue(raw) {
  if (raw === null || raw === undefined || raw === '') return '(leer)';
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? uiText("ui.invalid-date") : raw.toISOString().slice(0, 10);
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  try { return JSON.stringify(raw) ?? String(raw); }
  catch (_) { return uiText("ui.value-not-displayable"); }
}

// 0.1.42: Standalone, draft-based property editing for exactly one Markdown note.
// Only true string YAML sequences are editable.
function strictFrontmatterFromText(text) {
  const raw = String(text).replace(/^\uFEFF/, '');
  // An entirely empty but properly closed YAML header is valid.
  if (/^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.test(raw)) return {};
  if (/^---[ \t]*(?:\r?\n|$)/.test(raw) &&
      !/^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.test(String(text))) {
    throw new Error(uiText("ui.the-yaml-header-is-not-complete-the-note-remains"));
  }
  return parseNoteFrontmatter(text);
}
function typedPropertySnapshot(frontmatter, field) {
  const matches = Object.keys(frontmatter || {}).filter(key => key.toLocaleLowerCase('de') === field.toLocaleLowerCase('de'));
  if (matches.length > 1 || (matches.length === 1 && matches[0] !== field))
    throw new PropertyPreviewConflict(uiText("ui.field-name-different-upper-case-or-double-field", [field]));
  if (!matches.length) return { exists: false, kind: 'missing', values: [] };
  const raw = Object.getOwnPropertyDescriptor(frontmatter, field)?.value;
  if (typeof raw === 'string') return { exists: true, kind: 'text-scalar', values: [raw] };
  if (!validListValues(raw)) return { exists: true, kind: 'other', raw };
  return { exists: true, kind: 'text-list', values: [...raw] };
}
// Read-only identity comparison for properties of any YAML type. Unrelated
// imported values are not converted merely because the modal was opened.
function equalYamlValues(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (depth > 32 || a === null || b === null || typeof a !== typeof b) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x,i) => equalYamlValues(x,b[i],depth+1));
  if (!a || !b || typeof a !== 'object') return false;
  const ak=Object.keys(a).sort(), bk=Object.keys(b).sort();
  return exactArrayEqual(ak,bk) && ak.every(key => equalYamlValues(a[key],b[key],depth+1));
}
function strictSnapshotEqual(a, b) {
  if (a.exists !== b.exists || a.kind !== b.kind) return false;
  if (a.kind === 'missing' || a.kind === 'text-list' || a.kind === 'text-scalar') return exactArrayEqual(a.values,b.values);
  return a.kind === 'other' && equalYamlValues(a.raw,b.raw);
}
function singleNoteDiff(original, rows) {
  const changes = [];
  for (const row of rows) {
    if (vnIsManagedCategoryField(row.name)) continue; // CM exclusively owns CAT/SUB writes.
    if (!row.editable && !row.canRemove) continue;
    const before = typedPropertySnapshot(original, row.name);
    const afterExists = !row.removed;
    if (before.kind === 'other' && afterExists) continue; // untouched complex value
    if (before.kind === 'other' && !afterExists) {
      changes.push({field:row.name,before,afterExists:false,after:null});
      continue;
    }
    if (before.exists === afterExists && (!afterExists || exactArrayEqual(before.values, row.values))) continue;
    changes.push({ field: row.name, before, afterExists, after: afterExists ? [...row.values] : null });
  }
  return changes;
}
async function applySingleNotePropertyDraft(app, path, original, rows) {
  const changes = singleNoteDiff(original, rows);
  if (!changes.length) return { changed: 0 };
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') throw new Error(uiText("ui.the-note-is-no-longer-available-2"));
  // Check current disk state before processFrontMatter, AND again inside its
  // mutation callback (covers asynchronous changes between read and write).
  const fresh = strictFrontmatterFromText(await app.vault.read(file));
  for (const item of changes) {
    if (!strictSnapshotEqual(item.before, typedPropertySnapshot(fresh, item.field)))
      throw new PropertyPreviewConflict(uiText("ui.conflict-in-property-changed-since-opening", [item.field]));
  }
  await app.fileManager.processFrontMatter(file, (frontmatter) => {
    for (const item of changes) {
      if (!strictSnapshotEqual(item.before, typedPropertySnapshot(frontmatter, item.field)))
        throw new PropertyPreviewConflict(uiText("ui.conflict-in-property-changed-during-saving", [item.field]));
    }
    for (const item of changes) {
      if (item.afterExists) frontmatter[item.field] = [...item.after];
      else delete frontmatter[item.field];
    }
  });
  return { changed: changes.length };
}

// Optional CM API v2. VN never caches plugin objects or duplicates CAT/SUB
// assignment rules; Category Manager remains independently installable.
function vnIsManagedCategoryField(name) {
  return typeof name === 'string' && ['cat', 'sub', 'cm_cat_ids', 'cm_sub_ids'].includes(name.trim().toLocaleLowerCase('de'));
}
function vnIsInternalPropertyField(name) {
  return typeof name === 'string' && ['cm_cat_ids','cm_sub_ids','__all__'].includes(name.trim().toLocaleLowerCase('de'));
}
function vnCategoryApi(app) {
  const cm = app.plugins?.getPlugin?.('category-manager') || app.plugins?.plugins?.['category-manager'];
  const api = cm?.api;
  if (!api || api.version < 2 || !Array.isArray(api.managedProperties) ||
      !api.managedProperties.includes('CAT') || !api.managedProperties.includes('SUB') ||
      typeof api.openForFile !== 'function' || typeof api.openForFiles !== 'function') return null;
  return api;
}
function vnOpenCategoryEditor(modal, paths, options = {}) {
  if (modal.busy || modal.working) return;
  const api = vnCategoryApi(modal.app);
  if (!api || (options.ensureFields && !api.supportsEmptyProperties)) {
    new Notice(options.ensureFields ? uiText("ui.categories-are-currently-unavailable-restart-pkm-suite")
      : uiText("ui.the-category-area-is-currently-not-available"));
    return;
  }
  const files = [];
  for (const path of paths) {
    const file = modal.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      new Notice(uiText("ui.note-no-longer-exists") + path); return;
    }
    files.push(file);
  }
  const go = () => {
    modal.allowClose = true;
    modal.close();
    Promise.resolve().then(() => files.length === 1 && !options.ensureFields
      ? api.openForFile(files[0]) : api.openForFiles(files, options))
      .catch(error => { console.error('[VN] Category Manager API failed:', error); new Notice(uiText("ui.could-not-open-categories")); });
  };
  const pending = typeof modal.hasPending === 'function' ? modal.hasPending() : typeof modal.isDirty === 'function' ? modal.isDirty()
    : typeof modal.edits === 'function' && modal.edits().length > 0;
  if (pending) new ConfirmDialog(modal.app, uiText("ui.unstored-properties"),
    uiText("ui.the-other-property-changes-are-not-yet"),
    go, uiText("ui.discard-and-open-cat-sub")).open();
  else go();
}
function vnCategoryAccess(modal, paths) {
  const area = el('div', 'ovn-category-manager-access');
  area.append(el('strong', '', 'CAT / SUB'));
  const actions = el('div', 'ovn-category-manager-actions');
  const button = el('button', 'ovn-category-manager-button', uiText("ui.assigning-values"));
  button.type = 'button';
  button.addEventListener('click', () => vnOpenCategoryEditor(modal, paths));
  const empty = el('button', 'ovn-category-empty-button', uiText("ui.without-values"));
  empty.type = 'button';
  empty.addEventListener('click', () => vnOpenCategoryEditor(modal, paths, { ensureFields: ['CAT','SUB'] }));
  actions.append(button, empty);
  area.append(actions, el('div', 'ovn-single-property-muted',
    uiText("ui.assign-cat-and-sub-for-the-selected")));
  return area;
}


// 0.1.43 – Independent batch edit plan using the same YAML text-list contract
// as the shared property model. Never normalize existing persisted values.
function normalizeBatchEdits(edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error(uiText("ui.no-changes-selected"));
  if (edits.some(e => vnIsManagedCategoryField(e?.field)))
    throw new Error(uiText("ui.cat-sub-are-edited-in-the-category-area"));
  if (edits.length > 100) throw new Error(uiText("ui.too-many-properties-in-one-operation"));
  const seen = new Set();
  return edits.map(edit => {
    const field = edit.field;
    if (!validPropertyName(field) || (!edit.deleteField && ['aliases','cssclasses'].includes(field.toLocaleLowerCase('de'))))
      throw new Error(uiText("ui.invalid-change-of-value-for-property", [field]));
    const lower = field.toLocaleLowerCase('de');
    if (seen.has(lower)) throw new Error(uiText("ui.dual-feature-action", [field]));
    seen.add(lower);
    if (edit.deleteField) return {field, deleteField:true, adds:[], removes:[], ensure:false};
    // Normalize tag input like Obsidian tags; other property values stay exact.
    const adds = [...new Set(edit.adds || [])].map(value => lower === 'tags' ? normalizeTag(value) : value);
    if (adds.some(value => typeof value !== 'string' || !value.trim() || value.length > 200 || /[\r\n\x00-\x1F]/.test(value)))
      throw new Error(uiText("ui.invalid-values-to-be-added-for", [field]));
    const removes = [...new Set(edit.removes || [])];
    if (removes.some(value => typeof value !== 'string')) throw new Error(uiText("ui.invalid-existing-values-for", [field]));
    const key = lower === 'tags' ? batchTagKey : value => value;
    if (adds.some(value => removes.some(removed => key(value) === key(removed))))
      throw new Error(uiText("ui.contradictory-values-for", [field]));
    if (!adds.length && !removes.length && !edit.ensure) throw new Error(uiText("ui.empty-property-action", [field]));
    return {field, adds, removes, deleteField:false, ensure: Boolean(edit.ensure)};
  });
}
function batchTagKey(value) {
  return normalizeTag(value)?.toLocaleLowerCase() ?? value;
}

function batchPropertyValues(snapshot, field) {
  if (field.toLocaleLowerCase('de') !== 'tags') return snapshot.values ?? null;
  if (snapshot.kind === 'other') return snapshot.raw == null ? [] : null;
  const values = snapshot.kind === 'text-scalar'
    ? snapshot.values[0].split(/[\s,]+/u).filter(Boolean) : snapshot.values;
  return values.every(value => !value.trim() || normalizeTag(value)) ? values : null;
}

function planBatchNotePropertyEdits(frontmatter, edits) {
  // Defensive guard even if this helper is called without normalizeBatchEdits.
  if (!Array.isArray(edits) || edits.some(edit => vnIsManagedCategoryField(edit?.field)))
    throw new Error(uiText("ui.cat-sub-are-edited-in-the-category-area"));
  const changes = [];
  for (const edit of edits) {
    const before = typedPropertySnapshot(frontmatter, edit.field);
    if (edit.deleteField) {
      if (before.exists) changes.push({field:edit.field,before,afterExists:false,after:null});
      continue;
    }
    const values = batchPropertyValues(before, edit.field);
    if (!values) {
      // Ensuring a property's existence must not alter an already existing
      // null/number/date/boolean/complex YAML value. Value edits stay blocked.
      if (edit.ensure && !edit.adds.length && !edit.removes.length) continue;
      throw new PropertyPreviewConflict(uiText("ui.existing-value-is-not-a-text-value-or-a", [edit.field]));
    }
    if (!before.exists && !edit.adds.length && !edit.ensure) continue;
    const key = edit.field.toLocaleLowerCase('de') === 'tags' ? batchTagKey : value => value;
    const removals = new Set(edit.removes.map(key));
    const after = values.filter(value => !removals.has(key(value)));
    const remaining = new Set(after.map(key));
    for (const value of edit.adds) {
      if (remaining.has(key(value))) continue;
      after.push(value);
      remaining.add(key(value));
    }
    // A scalar is preserved when no substantive value change is requested;
    // only an explicit list edit converts it into an independent text list.
    if (!before.exists || !exactArrayEqual(after,values))
      changes.push({field:edit.field,before,afterExists:true,after});
  }
  return changes;
}
async function previewBatchNotePropertyEdits(app, paths, rawEdits) {
  const edits = normalizeBatchEdits(rawEdits);
  const rows = [];
  for (const path of uniquePaths(paths)) {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      rows.push({path,status:'skipped',message:uiText("ui.the-note-is-no-longer-available")});continue;
    }
    try {
      const fm = strictFrontmatterFromText(await app.vault.read(file));
      const changes = planBatchNotePropertyEdits(fm,edits);
      rows.push({path,status:changes.length?'change':'unchanged',changes});
    } catch (error) {
      rows.push({path,status:'skipped',message:error.message});
    }
  }
  return {edits,rows};
}
async function applyBatchNotePropertyPreview(app, proposal) {
  // An old or forged preview must not bypass managed-field restrictions.
  if (proposal?.edits?.some(edit => vnIsManagedCategoryField(edit?.field)) ||
      proposal?.rows?.some(row => row?.changes?.some(change => vnIsManagedCategoryField(change?.field))))
    throw new Error(uiText("ui.cat-sub-are-edited-in-the-category-area"));
  const result={changed:0,unchanged:0,skipped:0,errors:[]};
  for (const row of proposal.rows) {
    if (row.status !== 'change') {
      result[row.status==='unchanged'?'unchanged':'skipped']++;
      if (row.status==='skipped') result.errors.push(`${row.path}: ${row.message}`);
      continue;
    }
    const file = app.vault.getAbstractFileByPath(row.path);
    if (!(file instanceof TFile) || file.extension.toLowerCase()!=='md') {
      result.skipped++;result.errors.push(uiText("ui.note-no-longer-available-4", [row.path]));continue;
    }
    try {
      const liveBefore = strictFrontmatterFromText(await app.vault.read(file));
      for (const change of row.changes) {
        if (!strictSnapshotEqual(change.before,typedPropertySnapshot(liveBefore,change.field)))
          throw new PropertyPreviewConflict(uiText("ui.changed-since-the-preview", [change.field]));
      }
      await app.fileManager.processFrontMatter(file, frontmatter => {
        // Verify ALL fields before writing ANY within this file.
        for (const change of row.changes) {
          if (!strictSnapshotEqual(change.before,typedPropertySnapshot(frontmatter,change.field)))
            throw new PropertyPreviewConflict(uiText("ui.changed-during-storage", [change.field]));
        }
        for (const change of row.changes) {
          if (change.afterExists) frontmatter[change.field]=[...change.after];
          else delete frontmatter[change.field];
        }
      });
      result.changed++;
    } catch (error) {
      result.skipped++;result.errors.push(`${row.path}: ${error.message}`);
    }
  }
  return result;
}

// Batch mode deliberately shares the single-note editor's property-row/chip
// and value-picker structure, but applies explicit operations to ALL selected
// notes and retains mandatory preview → explicit apply confirmation.
class MultiNotePropertiesModal extends Modal {
  constructor(app, plugin, paths) {
    super(app);
    this.plugin=plugin;
    this.paths=uniquePaths(paths);
    this.singleNote=this.paths.length===1;
    this.noteStates=[];
    this.rows=[];
    this.suggestions={fields:[],values:new Map()};
    this.activePicker=null;
    this.search='';
    this.pickerScroll=0;
    this.preview=null;
    this.working=false;
    this.loaded=false;
    this.allowClose=false;
    this.categorySession=null;this.categoryQueries={CAT:'',SUB:''};
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-properties-modal','ovn-single-property-modal','ovn-multi-property-modal');
    this.contentEl.replaceChildren();
    const title=el('h3','',uiText("ui.properties"));title.tabIndex=-1;const heading=el('div','ovn-properties-heading vn-vtn-section-info-title-group');heading.append(title,makeSectionInfoButton(uiText("ui.properties"),button=>this.showPropertiesInfo(button)));this.contentEl.append(heading);
    const file=this.singleNote?this.app.vault.getAbstractFileByPath(this.paths[0]):null;
    this.contentEl.append(el('div','ovn-single-note-title',this.singleNote?(file instanceof TFile?file.basename:this.paths[0]):uiText("ui.notes-are-selected", {0: (this.paths.length)})));
    if(this.singleNote)this.contentEl.append(el('div','ovn-single-note-path',this.paths[0]));
    this.contentEl.append(el('div','ovn-single-note-path',uiText("ui.main-categories-cat-and-subcategories-select-or")));
    this.categoryHost=el('div','ovn-category-batch-area');this.contentEl.append(this.categoryHost);
    this.rowsHost=el('div','ovn-single-property-rows');
    this.rowsHost.append(el('div','ovn-single-property-muted',uiText("ui.properties-are-loaded")));
    this.contentEl.append(this.rowsHost);
    this.fieldArea=el('div','ovn-single-add-property-area');this.contentEl.append(this.fieldArea);
    this.categoryResetArea=el('div','ovn-category-reset-row');this.contentEl.append(this.categoryResetArea);
    this.status=el('div','ovn-single-property-status');this.status.setAttribute('role','status');
    this.operationStatus=el('div','ovn-property-operation-status');this.operationStatus.setAttribute('role','alert');this.contentEl.append(this.operationStatus);
    this.details=el('div','ovn-property-preview-list');this.contentEl.append(this.details);
    const actions=el('div','ovn-modal-actions');
    const cancel=el('button','',uiText("dialog.close"));cancel.addEventListener('click',()=>{if(!this.working)this.close();});
    this.applyButton=el('button','mod-cta',uiText("ui.making-changes"));this.applyButton.disabled=true;this.applyButton.hidden=true;
    this.applyButton.addEventListener('click',()=>this.check());
    actions.append(cancel,this.applyButton);const footer=el('div','ovn-properties-footer');footer.append(this.status,actions);this.contentEl.append(footer);
    this.load().catch(error=>{this.operationStatus.textContent=uiText("ui.could-not-load-properties", {0: (error.message)});
      this.rowsHost.replaceChildren(el('div','ovn-property-warning',uiText("ui.no-changes-were-made")));});
    title.focus({preventScroll:true});
  }
  showPropertiesInfo(button){
    if(this.propertiesInfo?.trigger===button){this.propertiesInfo.close();return;}
    this.propertiesInfo?.close();
    const popup=openSectionInfoPopover(button,uiText("ui.properties"),[
      uiText("ui.assign-or-deselect-main-categories-cat-and"),
      this.singleNote?uiText("ui.a-check-mark-shows-that-the-value"):uiText("ui.a-check-mark-means-assigned-to-all"),
      uiText("ui.sub-shows-values-for-selected-categories-show"),
      uiText("ui.create-missing-cat-sub-fields-adds-empty"),
      uiText("ui.reset-changes-only-takes-back-the-pre"),
      uiText("ui.make-changes-shows-a-preview-with-confirmation")
    ]);this.propertiesInfo=popup;popup.setOnClose(()=>{if(this.propertiesInfo===popup)this.propertiesInfo=null;});
  }
  onClose(){this.propertiesInfo?.close();this.propertiesInfo=null;}
  // Re-read the on-disk state after a partial batch commit. A fresh preview
  // without a fresh chip summary otherwise shows stale "Hinzufügen" markers.
  async refreshNoteStates() {
    const states=[];
    for (const path of this.paths) {
      const file=this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.extension.toLowerCase()!=='md') {states.push({path,error:uiText("ui.notice-missing")});continue;}
      try {states.push({path,frontmatter:strictFrontmatterFromText(await this.app.vault.read(file))});}
      catch(error) {states.push({path,error:error.message});}
    }
    this.noteStates=states;
  }
  async load() {
    await this.refreshNoteStates();
    const api=vnCategoryApi(this.app);
    if(api?.propertyBatchVersion===1&&typeof api.createPropertyBatch==='function'){
      try{this.categorySession=await api.createPropertyBatch(this.paths);}catch(error){this.categoryError=error.message;}
    }
    if(!this.contentEl.isConnected)return;
    this.renderCategorySelection();
    const states=this.noteStates;
    const allNames=new Map();
    for (const {frontmatter} of states) if(frontmatter)for(const [name,raw] of Object.entries(frontmatter)){
      if (!validPropertyName(name) || vnIsInternalPropertyField(name)||(this.categorySession&&vnIsManagedCategoryField(name)))continue;
      if (!allNames.has(name)) allNames.set(name,{name, list:false, other:false});
      const row=allNames.get(name);
      if (validListValues(raw))row.list=true;
      else if(typeof raw==='string')row.scalar=true;
      else row.other=true;
    }
    this.rows=[...allNames.values()].map(row=>({
      name:row.name,editable:validPropertyName(row.name) && !vnIsManagedCategoryField(row.name),
      valuesEditable: !vnIsManagedCategoryField(row.name) &&
        (row.name.toLocaleLowerCase('de') === 'tags' ||
         Boolean(row.list || row.scalar) && !['aliases','cssclasses'].includes(row.name.toLocaleLowerCase('de'))),
      readOnly:!(row.list || row.scalar),added:false,ensure:false,deleteField:false,adds:new Set(),removes:new Set(),
    }));
    this.loaded=true;
    this.renderRows();this.renderFieldArea();
    try {
      this.suggestions=await collectVaultPropertySuggestions(this.app,this.paths,this.plugin.store.data.propertyFields||[]);
      if(this.contentEl.isConnected){this.renderRows();this.renderFieldArea();}
    }catch(error){this.operationStatus.textContent=uiText("ui.value-suggestions-unavailable", {0: (error.message)});}
  }
  summary(row) {
    const counts=new Map();let present=0, incompatible=0, missing=0;
    for (const state of this.noteStates) {
      if(!state.frontmatter)continue;
      let snapshot;
      try{snapshot=typedPropertySnapshot(state.frontmatter,row.name);}
      catch(_){incompatible++;continue;}
      if(!snapshot.exists){missing++;continue;}
      const values = batchPropertyValues(snapshot, row.name);
      if (!values) { incompatible++; continue; }
      present++;
      for (const value of new Set(values)) counts.set(value,(counts.get(value)||0)+1);
    }
    return {counts,present,incompatible,missing};
  }
  edits() {
    return this.rows.filter(r=>r.editable && (r.deleteField||r.ensure||r.adds.size||r.removes.size))
      .map(r=>({field:r.name,deleteField:r.deleteField,ensure:r.ensure,adds:[...r.adds],removes:[...r.removes]}));
  }
  hasPending(){return this.edits().length>0||this.categorySession?.hasChanges()===true;}
  categoryToken(){return this.categorySession?.token()||'';}
  additionalPlan(edits){const normalized=edits.length?normalizeBatchEdits(edits):[];return{signature:JSON.stringify(normalized),plan:fm=>normalized.length?planBatchNotePropertyEdits(fm,normalized):[]};}
  renderCategorySelection(){
    const area=this.categoryHost;if(!area)return;
    const positions=Object.fromEntries([...area.querySelectorAll('[data-category-list]')].map(node=>[node.dataset.categoryList,node.scrollTop]));area.replaceChildren();this.categoryResetArea?.replaceChildren();const host=el('div','ovn-category-batch-host');area.append(host);
    if(!this.categorySession){host.append(vnCategoryAccess(this,this.paths));if(this.categoryError)host.append(el('div','ovn-property-warning',this.categoryError));return;}
    const state=this.categorySession.snapshot();
    const reset=el('button','ovn-category-batch-reset',uiText("ui.reset-changes"));reset.type='button';reset.disabled=this.working||!this.categorySession.hasChanges();reset.onclick=()=>{this.categorySession.reset();this.renderCategorySelection();this.invalidate();};
    const option=el('label','ovn-category-create-empty'),empty=el('input');empty.type='checkbox';empty.checked=Boolean(state.emptyFields.CAT&&state.emptyFields.SUB);empty.indeterminate=Boolean(state.emptyFields.CAT)!==Boolean(state.emptyFields.SUB);empty.disabled=this.working;
    empty.onchange=()=>{if(this.working)return;try{this.categorySession.ensure('CAT',empty.checked);this.categorySession.ensure('SUB',empty.checked);this.renderCategorySelection();this.invalidate();this.categoryHost.querySelector('.ovn-category-create-empty input')?.focus({preventScroll:true});}catch(error){this.operationStatus.textContent=error.message;}};
    option.append(empty,el('span','',uiText("ui.create-missing-cat-sub-fields")));
    if(state.blocked.length)host.append(el('div','ovn-property-warning',state.blocked.length+uiText("ui.note-s-are-not-clearly-assigned-or")));
    const panes=el('div','ovn-category-batch-panes');host.append(panes);
    for(const key of ['CAT','SUB']){
      const pane=el('section','ovn-category-batch-pane');const paneHead=el('div','ovn-category-pane-head');paneHead.append(el('strong','',key==='CAT'?uiText("ui.categories-cat-2"):uiText("ui.subcategories-sub-2")));pane.append(paneHead);if(key==='SUB'&&state.nameBased){const toggle=el('button','ovn-category-batch-all-subs',this.showAllCategorySubs?uiText("ui.associated-displays"):uiText("ui.show-all-of-them"));toggle.type='button';toggle.onclick=()=>{this.showAllCategorySubs=!this.showAllCategorySubs;this.renderCategorySelection();};paneHead.append(toggle);}
      const search=el('input','ovn-category-batch-search');search.type='search';search.placeholder=key+uiText("ui.searching");search.setAttribute('aria-label',this.singleNote?key+uiText("ui.search-for"):key+uiText("ui.search-for-multiple-selections"));search.value=this.categoryQueries[key];pane.append(search);
      const list=el('div','ovn-category-batch-list');list.dataset.categoryList=key;pane.append(list);panes.append(pane);
      const visibleCats=new Set(state.CAT.filter(row=>state.nameBased?row.projected>0:row.count||row.projected).map(row=>row.id));
      const choices=key==='SUB'?(state.nameBased?state.SUB.filter(row=>this.showAllCategorySubs||visibleCats.has(row.categoryId)||row.projected>0):state.SUB.filter(row=>visibleCats.has(row.categoryId))):state.CAT;
      let group=null;
      for(const choice of choices){
        if(key==='SUB'&&group!==choice.categoryId){group=choice.categoryId;const heading=el('strong','ovn-category-batch-group',choice.categoryName);list.append(heading);}
        const row=el('div','ovn-category-batch-choice');row.dataset.categoryId=choice.id;row.dataset.categoryKey=key;row.dataset.search=(choice.name+' '+(choice.categoryName||'')).toLocaleLowerCase('de');
        const label=el('label','ovn-category-batch-label'),checkbox=el('input');checkbox.type='checkbox';checkbox.checked=choice.projected===state.total;checkbox.indeterminate=choice.projected>0&&choice.projected<state.total;checkbox.disabled=this.working;checkbox.setAttribute('aria-label',key+': '+choice.name+(key==='SUB'&&!state.nameBased?' — '+choice.categoryName:''));
        checkbox.onchange=()=>{if(this.working)return;try{this.categorySession.set(key,choice.id,checkbox.checked);this.renderCategorySelection();this.invalidate();[...this.categoryHost.querySelectorAll('[data-category-list="'+key+'"] .ovn-category-batch-choice')].find(row=>row.dataset.categoryId===choice.id)?.querySelector('input')?.focus({preventScroll:true});}catch(error){this.operationStatus.textContent=error.message;}};
        label.append(checkbox,el('span','',choice.name));row.append(label);
        list.append(row);
      }
      if(!choices.length)list.append(el('div','ovn-single-property-muted',key==='SUB'?uiText("ui.select-a-cat-to-see-its-sub"):uiText("ui.there-are-no-categories-in-the-catalogue")));
      if(state.nameBased){const createRow=el('div','ovn-name-new-value');const input=el('input');input.type='text';input.maxLength=160;input.placeholder=key==='CAT'?uiText("ui.new-main-category"):uiText("ui.new-subcategory");input.setAttribute('aria-label',input.placeholder);const add=el('button','',uiText("ui.adding"));add.type='button';add.onclick=()=>{try{this.categorySession.create(key,input.value);this.renderCategorySelection();this.invalidate();}catch(error){this.operationStatus.textContent=error.message;}};createRow.append(input,add);pane.append(createRow);}
      const filter=()=>{this.categoryQueries[key]=search.value;const query=search.value.trim().toLocaleLowerCase('de');for(const row of list.querySelectorAll('.ovn-category-batch-choice'))row.hidden=Boolean(query&&!row.dataset.search.includes(query));for(const heading of list.querySelectorAll('.ovn-category-batch-group')){let node=heading.nextElementSibling,shown=false;while(node&&!node.classList.contains('ovn-category-batch-group')){if(!node.hidden)shown=true;node=node.nextElementSibling;}heading.hidden=!shown;}};search.oninput=filter;filter();list.scrollTop=positions[key]||0;
    }
    const options=el('section','ovn-category-extra-options');options.append(el('h4','',uiText("ui.more-options")),option);host.append(options);
    if(!this.categoryResetArea){this.categoryResetArea=el('div','ovn-category-reset-row');area.after(this.categoryResetArea);}
    this.categoryResetArea.replaceChildren(reset);
  }
  // A missing value on an INVALID imported note is not a pending editable
  // omission. Never offer a button that repeatedly plans an impossible write.
  eligibleMissing(row,value) {
    let missing=0, blocked=0;
    for(const state of this.noteStates){
      if(!state.frontmatter){blocked++;continue;}
      try{
        const snap=typedPropertySnapshot(state.frontmatter,row.name);
        const values = batchPropertyValues(snap, row.name);
        if (!values) blocked++;
        else if (row.name.toLocaleLowerCase('de') === 'tags'
          ? !values.some(existing => batchTagKey(existing) === batchTagKey(value))
          : !values.includes(value)) missing++;
      }catch(_){blocked++;}
    }
    return {missing,blocked};
  }
  // An excluded import must be actionable: open its real Markdown file for
  // manual repair. Never attempt to repair malformed YAML automatically.
  showSkipped(rows) {
    for(const item of rows){
      const line=el('div','ovn-property-preview-row');
      line.append(el('strong','',item.path));
      line.append(el('small','ovn-property-warning',uiText("ui.skipped-2", {0: (item.message||item.error||uiText("ui.unreadable-properties"))})));
      const open=el('button','ovn-multi-edit-skipped',uiText("ui.editing-in-the-editor"));
      open.type='button';
      open.addEventListener('click',()=>this.openSkippedNote(item.path));
      line.append(open);
      this.details.append(line);
    }
  }
  async openSkippedNote(path,discardPending=false) {
    if(this.working)return;
    const file=this.app.vault.getAbstractFileByPath(path);
    if(!(file instanceof TFile) || file.extension.toLowerCase()!=='md'){
      this.operationStatus.textContent=uiText("ui.note-not-found-no-files-changed", {0: (path)});
      return;
    }
    if(this.hasPending() && !discardPending){
      new ConfirmDialog(this.app,uiText("ui.rejected-changes-in-advance"),
        uiText("ui.editing-the-affected-note-directly-in-obsidian"),
        ()=>this.openSkippedNote(path,true),uiText("ui.discard-and-open-the-note")).open();
      return;
    }
    // The card selection is owned by the VN view and is deliberately not
    // cleared. After correcting YAML the user can reopen batch editing.
    this.allowClose=true;
    this.close();
    await this.plugin.openNote(file);
  }
  invalidate() {
    this.preview=null;this.details.replaceChildren();this.operationStatus.textContent='';
    const pending=this.hasPending();
    this.applyButton.disabled=this.working||!this.loaded||!pending;
    this.applyButton.hidden=!pending;
    this.status.textContent=pending?uiText("ui.changes-noted"):uiText("ui.no-changes-noted");
    if(!pending)this.showSkipped(this.noteStates.filter(state=>!state.frontmatter).map(state=>({path:state.path,message:state.error||uiText("ui.properties-not-legible")})));
  }
  renderRows() {
    const scroll=this.rowsHost.querySelector('.ovn-single-value-options')?.scrollTop ?? this.pickerScroll;
    this.pickerScroll=scroll;
    this.rowsHost.replaceChildren();
    const shown=this.rows.filter(r=>!r.deleteField);
    for(const row of shown){
      const summary=this.summary(row);
      const line=el('div','ovn-single-property-row');
      line.append(el('strong','ovn-single-property-name',row.name));
      const content=el('div','ovn-single-property-content');
      if(vnIsManagedCategoryField(row.name)) {
        content.append(el('span','ovn-single-type-label',uiText("tab.category-manager")));
        const names=[...summary.counts.entries()].map(([value,count])=>`${value} (${count}/${this.paths.length})`);
        content.append(el('span','ovn-single-readonly-value',names.length ? names.join(' · ') : uiText("ui.no-values")));
      }else if(!row.valuesEditable){
        content.append(el('span','ovn-single-type-label',uiText("ui.no-text-value-or-text-list")));
        content.append(el('div','ovn-single-property-muted',uiText("ui.values-of-this-data-type-are-not")));
      }else{
        const values=el('div','ovn-single-value-chips');
        const items=[...summary.counts.entries()].filter(([value])=>!row.removes.has(value));
        if(!items.length&&!row.adds.size)values.append(el('span','ovn-single-property-muted',uiText("ui.no-values")));
        for(const [value,n] of items){
          const chip=el('span','ovn-single-value-chip');
          chip.append(el('span','ovn-single-chip-text',value));
          if(row.adds.has(value))chip.append(el('span','ovn-multi-pending',uiText("ui.missing-supplements-noted")));
          else if(n<this.paths.length){
            const eligible=this.eligibleMissing(row,value);
            if(eligible.missing){
              const fill=el('button','ovn-multi-fill-button',uiText("ui.missing-supplements"));fill.type='button';
              fill.setAttribute('aria-label',uiText("ui.add-to-other-selected-notes", {0: (value)}));
              fill.addEventListener('click',()=>{
                row.removes.delete(value);row.adds.add(value);
                this.renderRows();
              });
              chip.append(fill);
            }else if(eligible.blocked){
              chip.append(el('span','ovn-multi-count',uiText("ui.not-editable", {0: (eligible.blocked)})));
            }
          }
          const remove=el('button','ovn-single-chip-remove');remove.type='button';
          remove.setAttribute('aria-label',this.singleNote?uiText("ui.remove-value-from", {0: (value), 1: (row.name)}):uiText("ui.remove-value-from-on-all-notes", {0: (value), 1: (row.name)}));setIcon(remove,'x');
          remove.addEventListener('click',()=>{
            row.adds.delete(value);row.removes.add(value);this.renderRows();
          });chip.append(remove);values.append(chip);
        }
        for(const value of row.adds)if(!summary.counts.has(value)){
          const chip=el('span','ovn-single-value-chip');chip.append(el('span','ovn-single-chip-text',value),el('span','ovn-multi-pending',uiText("ui.adding")));
          const remove=el('button','ovn-single-chip-remove');remove.type='button';setIcon(remove,'x');
          remove.setAttribute('aria-label',uiText("ui.undo-adding", {0: (value)}));
          remove.addEventListener('click',()=>{row.adds.delete(value);this.renderRows();});chip.append(remove);values.append(chip);
        }
        const add=el('button','ovn-single-add-value',uiText("ui.add-value"));add.type='button';
        add.setAttribute('aria-expanded',String(this.activePicker===row.name));
        add.addEventListener('click',()=>{this.activePicker=this.activePicker===row.name?null:row.name;
          this.search='';this.pickerScroll=0;this.renderRows();this.rowsHost.querySelector('.ovn-single-picker-search')?.focus({preventScroll:true});});
        values.append(add);content.append(values);
        if(row.removes.size){
          const pending=el('div','ovn-multi-removals');
          for(const value of row.removes){
            const undo=el('button','ovn-multi-undo',uiText("ui.remove", {0: (value)}));undo.type='button';
            undo.addEventListener('click',()=>{row.removes.delete(value);this.renderRows();});pending.append(undo);
          }
          content.append(pending);
        }
        if(summary.incompatible)content.append(el('div','ovn-multi-note-warning',uiText("ui.note-s-with-a-different-data-type", {0: (summary.incompatible)})));
        if(this.activePicker===row.name)this.drawPicker(row,content,summary);
      }
      // An existing property may be missing from only SOME selected notes.
      // Adding a value is not required: an empty native YAML list is useful
      // for CAT/SUB and can be populated later in Obsidian.
      if(row.editable && summary.missing > 0 && !row.adds.size && !row.removes.size){
        const ensure=el('button','ovn-multi-ensure-button',row.ensure
          ? uiText("ui.create-empty-property-in-note-s-pre", {0: (summary.missing)})
          : uiText("ui.create-note-s-in-without-value", {0: (summary.missing)}));
        ensure.type='button';
        ensure.setAttribute('aria-pressed',String(Boolean(row.ensure)));
        ensure.addEventListener('click',()=>{row.ensure=!row.ensure;this.renderRows();});
        content.append(ensure);
      }
      line.append(content);
      if(row.editable){
        const menuArea=el('div','ovn-single-row-actions');
        const menu=el('button','ovn-single-menu-trigger');menu.type='button';setIcon(menu,'ellipsis');
        menu.setAttribute('aria-label',uiText("ui.more-actions", {0: (row.name)}));
        menuArea.append(menu);
        const panel=el('div','ovn-single-row-menu');panel.hidden=true;
        const deleteField=el('button','',this.singleNote?uiText("ui.remove-property-from-this-note"):uiText("ui.remove-property-from-all-notes"));deleteField.type='button';
        deleteField.addEventListener('click',()=>{
          row.deleteField=true;row.adds.clear();row.removes.clear();row.ensure=false;
          if(this.activePicker===row.name)this.activePicker=null;
          this.renderRows();this.renderFieldArea();
        });panel.append(deleteField);
        menu.setAttribute('aria-expanded','false');
        menu.addEventListener('click',()=>{
          panel.hidden=!panel.hidden;
          menu.setAttribute('aria-expanded',String(!panel.hidden));
        });
        // The action panel participates in the row grid instead of being an
        // absolute overlay clipped by Obsidian's scrolling modal content.
        line.append(menuArea,panel);
      }
      this.rowsHost.append(line);
    }
    const deleted=this.rows.filter(r=>r.deleteField);
    if(deleted.length){
      const bar=el('div','ovn-multi-deleted-fields');
      for(const row of deleted){const undo=el('button','ovn-multi-undo',uiText("ui.remove-property-reverse", {0: (row.name)}));
        undo.type='button';undo.addEventListener('click',()=>{row.deleteField=false;this.renderRows();this.renderFieldArea();});bar.append(undo);}
      this.rowsHost.append(bar);
    }
    this.invalidate();
  }
  drawPicker(row,content,summary) {
    const picker=el('div','ovn-single-picker');picker.append(el('div','ovn-single-picker-heading',uiText("ui.add-value-s-for", {0: (row.name)})));
    const input=el('input','ovn-text-input ovn-single-picker-search');input.type='search';input.maxLength=200;input.autocomplete='off';
    input.placeholder=uiText("ui.find-or-enter-a-value");input.value=this.search;picker.append(input);
    const options=el('div','ovn-single-value-options');picker.append(options);
    const populate=()=>{
      const oldScroll=options.scrollTop;options.replaceChildren();
      const all=[...new Set([...(this.suggestions.values.get(row.name)||[]),...summary.counts.keys(),...row.adds])];
      const typed=this.search.toLocaleLowerCase('de');
      const matches=all.filter(v=>v.toLocaleLowerCase('de').includes(typed));
      for(const value of matches.slice(0,100)){
        const active=row.adds.has(value);
        const btn=el('button',`ovn-single-value-option${active?' is-selected':''}`);btn.type='button';
        btn.setAttribute('aria-pressed',String(active));
        btn.append(el('span','ovn-single-option-check',active?'✓':''),el('span','',value));
        const n=summary.counts.get(value)||0;
        if(n)btn.append(el('span','ovn-multi-count',uiText("ui.from-2", {0: (n), 1: (this.paths.length)})));
        btn.addEventListener('click',()=>{
          if(active)row.adds.delete(value);
          else {row.removes.delete(value);row.adds.add(value);}
          this.pickerScroll=options.scrollTop;this.renderRows();this.rowsHost.querySelector('.ovn-single-picker-search')?.focus({preventScroll:true});
        });options.append(btn);
      }
      const newValue=this.search.trim();
      if(newValue && !all.includes(newValue)){
        const create=el('button','ovn-single-new-value',uiText("ui.add-new-value", {0: (newValue)}));create.type='button';
        create.addEventListener('click',()=>{
          try {
            const clean = row.name.toLocaleLowerCase('de') === 'tags'
              ? normalizeTag(newValue) : normalizeRequestedPropertyValues([newValue])[0];
            if (!clean) throw new Error(uiText("ui.invalid-tag-avoid-spaces-commas-and-empty"));
            row.adds.add(clean);
            row.removes.delete(clean);
          }
          catch(error){this.operationStatus.textContent=error.message;return;}
          this.search='';this.pickerScroll=0;this.renderRows();this.rowsHost.querySelector('.ovn-single-picker-search')?.focus({preventScroll:true});
        });options.append(create);
      }
      if(!matches.length&&!newValue)options.append(el('div','ovn-single-property-muted',uiText("ui.no-known-values-yet-re-create-here")));
      if(matches.length>100)options.append(el('div','ovn-single-property-muted',uiText("ui.find-more-values-about-the-search")));
      options.scrollTop=oldScroll||this.pickerScroll;
    };
    input.addEventListener('input',()=>{this.search=input.value;this.pickerScroll=0;populate();options.scrollTop=0;});
    input.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();this.activePicker=null;this.renderRows();}
      if(event.key==='Enter'){event.preventDefault();options.querySelector('.ovn-single-new-value')?.click();}
    });
    populate();options.scrollTop=this.pickerScroll;content.append(picker);
  }
  renderFieldArea() {
    this.fieldArea.replaceChildren();
    const add=el('button','ovn-single-field-trigger',uiText("ui.add-property"));add.type='button';this.fieldArea.append(add);
    const panel=el('div','ovn-single-field-picker');panel.hidden=true;
    const search=el('input','ovn-text-input');search.type='search';search.maxLength=80;
    search.placeholder=uiText("ui.find-a-property-or-enter-a-new");
    const options=el('div','ovn-single-field-options');panel.append(search,options);this.fieldArea.append(panel);
    const fill=()=>{
      options.replaceChildren();const query=search.value.trim();
      for(const name of ['CAT','SUB'].filter(n=>n.toLocaleLowerCase('de').includes(query.toLocaleLowerCase('de')))){
        const option=el('button','ovn-single-field-option',name+uiText("ui.assign-values-or-create-empty"));option.type='button';
        option.addEventListener('click',()=>{if(this.categorySession){this.categorySession.ensure(name.toUpperCase(),true);this.renderCategorySelection();this.invalidate();}else vnOpenCategoryEditor(this,this.paths,{ensureFields:[name]});});options.append(option);
      }
      const existingLower=new Set(this.rows.map(r=>r.name.toLocaleLowerCase('de')));
      const all=[...new Set(['tags', ...this.suggestions.fields])].filter(name=>validPropertyName(name)&&!existingLower.has(name.toLocaleLowerCase('de'))&&
        !vnIsManagedCategoryField(name) && !['aliases','cssclasses'].includes(name.toLocaleLowerCase('de')));
      const list=all.filter(name=>name.toLocaleLowerCase('de').includes(query.toLocaleLowerCase('de')));
      const insert=(name)=>{
        if(this.rows.some(row=>row.name.toLocaleLowerCase('de')===name.toLocaleLowerCase('de')))return;
        this.rows.push({name,editable:true,valuesEditable:true,added:true,ensure:true,deleteField:false,adds:new Set(),removes:new Set()});
        this.renderRows();this.renderFieldArea();
      };
      for(const name of list.slice(0,50)){
        const option=el('button','ovn-single-field-option',name);option.type='button';
        option.addEventListener('click',()=>insert(name));options.append(option);
      }
      if(query && validPropertyName(query)&&!vnIsInternalPropertyField(query)&&!vnIsManagedCategoryField(query)&&!existingLower.has(query.toLocaleLowerCase('de'))&&
         !all.some(n=>n.toLocaleLowerCase('de')===query.toLocaleLowerCase('de'))&&
         !['aliases','cssclasses'].includes(query.toLocaleLowerCase('de'))){
        const create=el('button','ovn-single-new-value',uiText("ui.new-list-property-without-creating-values", {0: (query)}));create.type='button';
        create.addEventListener('click',()=>insert(query));options.append(create);
      }
      if(!options.childElementCount)options.append(el('div','ovn-single-property-muted',uiText("ui.no-other-list-properties")));
    };
    search.addEventListener('input',fill);
    search.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();panel.hidden=true;}
      if(event.key==='Enter'){event.preventDefault();options.querySelector('button')?.click();}
    });
    add.addEventListener('click',()=>{panel.hidden=!panel.hidden;if(!panel.hidden){fill();search.focus({preventScroll:true});}});
  }
  // One clear action: build a read-only plan, show an explicit confirmation
  // when actual writes are possible, then apply ONLY the safe rows. No
  // mandatory second "check" button and no cycle on skipped imports.
  async check() {
    if(this.working||!this.loaded||!this.hasPending())return;
    const raw=this.edits(),categoryToken=this.categoryToken();
    this.working=true;this.applyButton.disabled=true;
    this.details.replaceChildren();this.operationStatus.textContent=uiText("ui.preparing-changes");
    try{
      const category=this.categorySession?.hasChanges()===true;
      const proposal=category?await this.categorySession.preview(this.additionalPlan(raw)):await previewBatchNotePropertyEdits(this.app,this.paths,raw);
      proposal.edits=raw.length?normalizeBatchEdits(raw):[];proposal.category=category;proposal.categoryToken=categoryToken;
      if(JSON.stringify(raw)!==JSON.stringify(this.edits())||categoryToken!==this.categoryToken())return;
      this.preview=proposal;
      const changed=proposal.rows.filter(row=>row.status==='change');
      const skipped=proposal.rows.filter(row=>row.status==='skipped');
      const unchanged=proposal.rows.filter(row=>row.status==='unchanged');
      this.details.replaceChildren();
      this.showSkipped(skipped);
      if(!changed.length){
        // Nothing will be written: clear the futile operation instead of
        // directing the user back into another identical preview cycle.
        for(const row of this.rows){row.adds.clear();row.removes.clear();row.ensure=false;row.deleteField=false;}
        this.categorySession?.reset();
        await this.refreshNoteStates();await this.categorySession?.load();
        if(!this.contentEl.isConnected)return;
        this.renderCategorySelection();this.renderRows();this.renderFieldArea();
        this.details.replaceChildren();this.showSkipped(skipped);
        this.operationStatus.textContent=skipped.length?uiText("ui.some-notes-are-not-editable-please-check"):'';
        this.preview=null;
      }else{
        this.operationStatus.textContent=uiText("ui.notes-to-change-already-match-skipped-notes", {0: (changed.length), 1: (unchanged.length), 2: (skipped.length)});
        for(const item of changed){
          const line=el('div','ovn-property-preview-row');line.append(el('strong','',item.path));
          for(const action of item.changes){
            const before=action.before.exists
              ? (action.before.kind==='other'?displayPropertyValue(action.before.raw):action.before.values.join(' · '))
              : uiText("ui.property-missing");
            const after=action.afterExists?(action.after.length?action.after.join(' · '):uiText("ui.empty-list")):uiText("ui.property-removed");
            line.append(el('small','',`${action.field}: ${before} → ${after}`));
          }
          this.details.append(line);
        }
        new ConfirmDialog(this.app,uiText("ui.change-properties"),
          uiText("ui.change-note-s-leave-unchanged-and-skip", {0: (changed.length), 1: (unchanged.length), 2: (skipped.length)}),
          ()=>this.apply(),uiText("ui.making-changes")).open();
      }
    }catch(error){this.preview=null;this.operationStatus.textContent=uiText("ui.could-not-prepare-changes", {0: (error.message)});}
    finally{
      this.working=false;
      this.applyButton.disabled=!this.loaded||!this.hasPending();
      this.applyButton.hidden=!this.hasPending();this.renderCategorySelection();
    }
  }
  close() {
    if(this.working && !this.allowClose) return;
    if(!this.allowClose && this.hasPending()) {
      new ConfirmDialog(this.app,uiText("ui.unstored-changes"),
        this.singleNote?uiText("ui.the-planned-changes-to-this-note-have"):uiText("ui.the-planned-changes-to-the-selected-notes"),
        ()=>{this.allowClose=true;this.close();},uiText("ui.discarding-changes")).open();
      return;
    }
    super.close();
  }
  async apply() {
    if(this.working||!this.preview)return;
    const proposal=this.preview;
    const planned=proposal.rows.filter(r=>r.status==='change').length;
    if(!planned)return;
    // Never apply a proposal after the user has changed its edit instructions.
    if(JSON.stringify(proposal.edits)!==JSON.stringify(this.edits().length?normalizeBatchEdits(this.edits()):[])||proposal.categoryToken!==this.categoryToken()){
      this.preview=null;this.operationStatus.textContent=uiText("ui.the-selection-changed-try-again");return;
    }
    this.working=true;this.applyButton.disabled=true;
    this.operationStatus.textContent=uiText("ui.saving-applicable-changes-notes-that-cannot-be");
    try {
      const result=proposal.category?await this.categorySession.apply(proposal,this.additionalPlan(this.edits())):await applyBatchNotePropertyPreview(this.app,proposal);
      if(result.changed){
        const fields=proposal.edits.filter(e=>!e.deleteField).map(e=>e.field);
        if(fields.length){const next=normalizePropertyFields([...this.plugin.store.data.propertyFields,...fields]);
          if(JSON.stringify(next)!==JSON.stringify(this.plugin.store.data.propertyFields)){
            this.plugin.store.data.propertyFields=next;
            try{await this.plugin.persist();}
            catch(error){result.errors.push(uiText("ui.field-proposals-could-not-be-stored-in-un-settings", [error.message]));}
          }
        }
      }
      this.plugin.previews.clear();this.plugin.refreshCards();
      // Expected exclusions are NOT write failures. Treat them separately.
      const excluded=proposal.rows.filter(r=>r.status==='skipped');
      const failures=result.errors.filter(message=>!excluded.some(item=>message===`${item.path}: ${item.message}`));
      // Values displayed in the chips must reflect the new on-disk state.
      for(const row of this.rows){row.adds.clear();row.removes.clear();row.ensure=false;row.deleteField=false;}
      try{await this.refreshNoteStates();await this.categorySession?.load();this.renderCategorySelection();this.renderRows();this.renderFieldArea();}
      catch(error){failures.push(uiText("ui.saved-properties-could-not-be-reloaded", [error.message]));}
      this.details.replaceChildren();this.showSkipped(excluded);
      for(const failure of failures)this.details.append(el('div','ovn-property-warning',failure));
      const message=uiText("ui.changed-already-matched-skipped", [result.changed, result.unchanged, result.skipped]);
      this.operationStatus.textContent=failures.length
        ? uiText("ui.partially-completed-failed-files-have-not-been", {0: (message)})
        : uiText("ui.completed", {0: (message)});
      new Notice(uiText("ui.pkm-suite-properties", {0: (message)}));
      if(!result.skipped&&!failures.length){this.allowClose=true;this.close();}
    }catch(error){this.operationStatus.textContent=uiText("ui.edit-failed", {0: (error.message)});}
    finally{this.preview=null;this.working=false;this.applyButton.disabled=!this.loaded||!this.hasPending();this.applyButton.hidden=!this.hasPending();this.renderCategorySelection();}
  }

}


class VisualNavigatorSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  renderWindowSettings(containerEl) {
    containerEl.createEl('h3', {text:uiText("ui.editor-dialog")});
    for(const [key,field,labelKey,descriptionKey,min,max,step] of [
      ['widthPercent','modalWidthPercent','windows.editorWidth','windows.editorWidthHelp',VN_MODAL_MIN_PERCENT,VN_MODAL_MAX_PERCENT,1],
      ['heightPercent','modalHeightPercent','windows.editorHeight','windows.editorHeightHelp',VN_MODAL_MIN_PERCENT,VN_MODAL_MAX_PERCENT,1],
      ['maxWidthPx','modalMaxWidthPx','windows.editorMaxWidth','windows.editorMaxWidthHelp',...VN_MODAL_MAX_WIDTH_PX_LIMITS,50]
    ])new Setting(containerEl).setName(uiText(labelKey)).setDesc(uiText(descriptionKey)).addSlider(slider=>slider
      .setLimits(min,max,step).setValue(this.plugin.store.data[field]).setDynamicTooltip()
      .onChange(value=>void this.plugin.changeModalSize(key,value)));
    const defaults=normalizeNoteBackdrop(),sliders=new Map();let toggle;
    const update=()=>{const current=normalizeNoteBackdrop(this.plugin.store.data.noteBackdrop);toggle?.setValue(current.enabled);for(const[key,slider]of sliders)slider.setDisabled(!current.enabled).setValue(current[key]);};
    const save=async(key,value)=>{try{await this.plugin.changeNoteBackdrop(key,value);}catch(error){new Notice(uiText("ui.window-background-not-stored")+error.message,10000);}finally{update();}};
    const custom=new Setting(containerEl).setName(uiText("ui.window-backdrop")).setDesc(uiText("ui.dim-the-background-behind-a-dialog-when"));
    custom.settingEl.dataset.noteBackdropControl='enabled';custom.addToggle(control=>{toggle=control;control.setValue(normalizeNoteBackdrop(this.plugin.store.data.noteBackdrop).enabled).onChange(async value=>{control.setDisabled(true);try{await save('enabled',value);}finally{control.setDisabled(false);}});});
    for(const [key,labelKey,scaleKey] of [
      ['brightness','windows.backdropBrightness','ui.0-black-100-white'],
      ['opacity','windows.backdropOpacity','windows.backdropOpacityScale'],
    ]){
      const row=new Setting(containerEl).setName(uiText(labelKey))
        .setDesc(uiText('windows.backdropDefault',{value:defaults[key],scale:uiText(scaleKey)}));row.settingEl.dataset.noteBackdropControl=key;
      row.addSlider(slider=>{sliders.set(key,slider);slider.setLimits(0,100,1).setDynamicTooltip().onChange(value=>save(key,value));});
    }
    update();
  }
  display() {
    const {containerEl} = this;
    containerEl.empty();
    containerEl.createEl('h3', {text: uiText("tab.visual-navigator")});
    // Stack just THIS control, not Obsidian's other settings. The native
    // Setting DOM normally places the long dropdown beside its description,
    // shrinking the text to an unreadably narrow column at large UI font sizes.
    const groupExpandDescription = mode => uiText(mode === 'multiple'
      ? 'collections.groupExpand.multipleHelp'
      : 'collections.groupExpand.siblingsHelp');
    const groupExpandSetting = new Setting(containerEl)
      .setName(uiText("ui.opening-groups"))
      .setDesc(groupExpandDescription(this.plugin.store.data.groupExpandMode))
      .addDropdown(dropdown => dropdown
        .addOption('siblings', uiText("ui.collapse-other-groups-automatically"))
        .addOption('multiple', uiText("ui.keep-multiple-groups-open"))
        .setValue(this.plugin.store.data.groupExpandMode)
        .onChange(async mode => {
          const data = this.plugin.store.data;
          const previous = data.groupExpandMode;
          if (previous === mode || !['multiple', 'siblings'].includes(mode)) return;
          data.groupExpandMode = mode;
          try {
            await this.plugin.persist(true);
            groupExpandSetting.descEl.textContent = groupExpandDescription(mode);
          } catch (_) {
            data.groupExpandMode = previous;
            this.display();
          }
          // Existing expansion state is intentionally untouched. The selected
          // behavior takes effect on the next manual opening of a group.
        }));
    groupExpandSetting.settingEl.addClass('ovn-group-expand-setting');
    // Name -> selection -> explanation: preserve the native description node
    // and its semantics; only reorder it inside this one Die Sammlungsansicht setting.
    groupExpandSetting.descEl.addClass('ovn-group-expand-description');
    groupExpandSetting.settingEl.appendChild(groupExpandSetting.descEl);
    new Setting(containerEl).setName(uiText("ui.templates-and-web-links")).setDesc(uiText("ui.shared-defaults-for-overview-and-collections")).addButton(button=>button.setButtonText(uiText("ui.open-defaults")).onClick(()=>this.plugin.suiteOpenDefaults?.()));
    new Setting(containerEl).setName(uiText("tab.columns")).setDesc(uiText("ui.shared-widths-for-overview-collections-and-note")).addButton(button=>button.setButtonText(uiText("ui.open-desktop-column-settings")).onClick(()=>this.plugin.suiteOpenDesktopLayout?.()));
    containerEl.createEl('h3', {text: uiText("ui.attachment-check")});
    new Setting(containerEl)
      .setName(uiText("ui.check-attachments-in-a-folder"))
      .setDesc(uiText("ui.choose-a-vault-folder-and-check-for"))
      .addButton(button => button.setButtonText(uiText("ui.check-folder"))
        .onClick(() => new FolderAttachmentsPickerModal(this.app, this.plugin).open()));
    containerEl.createEl('h3', {text: uiText("ui.note-cards")});
    new Setting(containerEl).setName(uiText("ui.mobile-two-preview-columns")).setDesc(uiText("ui.by-default-show-two-cards-side-by")).addToggle(toggle=>toggle.setValue(this.plugin.store.data.mobileTwoColumns===true).onChange(async value=>{const old=this.plugin.store.data.mobileTwoColumns;this.plugin.store.data.mobileTwoColumns=value;this.plugin.applyCardSizingToViews();try{await this.plugin.persist(true);}catch(_){this.plugin.store.data.mobileTwoColumns=old;this.plugin.applyCardSizingToViews();this.display();}}));
    vnAddMobileColumnWidthSetting(containerEl,this.plugin,()=>this.display());
    new Setting(containerEl).setName(uiText("ui.desktop-minimum-card-width")).setDesc(uiText("ui.default-280-px-range-180-600-px"))
      .addText(text=>{text.setValue(String(vnNormalizeDesktopCardMinimum(this.plugin.store.data.desktopCardMinWidth)));const input=text.inputEl;input.type='number';input.min='180';input.max='600';input.step='10';input.setAttribute('aria-label',uiText("ui.desktop-minimum-card-width"));input.addEventListener('change',async()=>{
        const value=Number(input.value),old=this.plugin.store.data.desktopCardMinWidth;if(!input.value.trim()||!Number.isInteger(value)||value<180||value>600){input.value=String(vnNormalizeDesktopCardMinimum(old));new Notice(uiText("ui.enter-a-minimum-width-from-180-to"));return;}
        this.plugin.store.data.desktopCardMinWidth=value;this.plugin.applyCardSizingToViews();try{await this.plugin.persist(true);}catch(error){this.plugin.store.data.desktopCardMinWidth=old;input.value=String(vnNormalizeDesktopCardMinimum(old));this.plugin.applyCardSizingToViews();new Notice(error.message);}
      });input.addEventListener('keydown',event=>{if(event.key==='Enter')input.blur();});});
    new Setting(containerEl).setName(uiText("ui.mobile-hide-the-obsidian-toolbar-in-collections")).setDesc(uiText("ui.hide-the-global-bottom-toolbar-while-collections")).addToggle(toggle=>toggle.setValue(this.plugin.store.data.mobileHideNavbarInNavigator!==false).onChange(async value=>{if(!await vnSetMobileNavigationHidden(this.plugin,value))this.display();}));
    new Setting(containerEl).setName(uiText("ui.desktop-preview-columns")).setDesc(uiText("ui.column-count-uses-the-inner-width-of"))
      .addDropdown(dropdown=>dropdown.addOption('breakpoints',uiText("ui.use-adjustable-width-thresholds")).addOption('width',uiText("ui.use-preferred-card-width-previous-behavior"))
        .setValue(this.plugin.store.data.desktopCardLayout).onChange(async value=>{
          if(!['breakpoints','width'].includes(value))return;
          const old=this.plugin.store.data.desktopCardLayout;this.plugin.store.data.desktopCardLayout=value;this.plugin.applyCardSizingToViews();
          try{await this.plugin.persist(true);}catch(_){this.plugin.store.data.desktopCardLayout=old;this.plugin.applyCardSizingToViews();}this.display();
        }));
    if(this.plugin.store.data.desktopCardLayout!=='width')for(const columns of [2,3,4]) {
      const limits=vnNormalizeDesktopColumns(this.plugin.store.data.desktopCardColumns);
      new Setting(containerEl).setName(uiText("ui.desktop-columns-from", {0: (columns)})).setDesc(uiText("ui.minimum-preview-width-in-css-pixels-minimum"))
        .addText(text=>{
          text.setValue(String(limits[columns]));const input=text.inputEl;input.type='number';input.step='1';input.min=String(columns===2?320:limits[columns-1]+1);input.max=String(columns===4?2400:limits[columns+1]-1);
          input.setAttribute('aria-label',uiText("ui.desktop-columns-from", {0: (columns)}));
          input.addEventListener('change',async()=>{
            const value=Number(input.value),current=vnNormalizeDesktopColumns(this.plugin.store.data.desktopCardColumns);
            const min=columns===2?320:Math.max(columns*160,current[columns-1]+1),max=columns===4?2400:current[columns+1]-1;
            if(!input.value.trim()||!Number.isInteger(value)||value<min||value>max){input.value=String(current[columns]);new Notice(uiText("ui.allowed-range-px", {0: (min), 1: (max)}));return;}
            const old=this.plugin.store.data.desktopCardColumns;this.plugin.store.data.desktopCardColumns={...current,[columns]:value};this.plugin.applyCardSizingToViews();
            try{await this.plugin.persist(true);}catch(_){this.plugin.store.data.desktopCardColumns=old;this.plugin.applyCardSizingToViews();new Notice(uiText("ui.could-not-save-column-widths"));}this.display();
          });
        });
    }
    // Preferred width determines the responsive column count; cards then
    // expand equally to occupy the whole available preview area.
    const addCardSizeSetting = (name, desc, key) => new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addSlider(slider => slider
        .setLimits(VN_CARD_SIZE_LIMITS[key][0], VN_CARD_SIZE_LIMITS[key][1], key === 'cardWidth' ? 10 : 2)
        .setValue(this.plugin.store.data[key])
        .setDynamicTooltip()
        .setInstant(false)
        .onChange(async value => {
          const normalized = vnNormalizeCardSize(value, key);
          const oldValue = this.plugin.store.data[key];
          if (normalized === oldValue) return;
          this.plugin.store.data[key] = normalized;
          this.plugin.applyCardSizingToViews();
          try { await this.plugin.persist(true); }
          catch (_) {
            this.plugin.store.data[key] = oldValue;
            this.plugin.applyCardSizingToViews();
            this.display();
          }
        }));
    if(this.plugin.store.data.desktopCardLayout==='width')addCardSizeSetting(uiText('collections.preferredCardWidth'),
      uiText('collections.preferredCardWidthHelp'),
      'cardWidth');
    addCardSizeSetting(uiText('collections.previewImageHeight'),
      uiText('collections.previewImageHeightHelp'),
      'cardImageHeight');
    new Setting(containerEl)
      .setName(uiText("ui.use-default-card-dimensions"))
      .setDesc(uiText("ui.set-the-preferred-width-and-preview-image"))
      .addButton(button => button.setButtonText(uiText("ui.apply-300-150-px")).onClick(async () => {
        const data = this.plugin.store.data;
        const previous = { cardWidth: data.cardWidth, cardImageHeight: data.cardImageHeight };
        data.cardWidth = VN_CARD_SIZE_DEFAULTS.cardWidth;
        data.cardImageHeight = VN_CARD_SIZE_DEFAULTS.cardImageHeight;
        this.plugin.applyCardSizingToViews();
        try { await this.plugin.persist(true); this.display(); }
        catch (_) {
          Object.assign(data, previous);
          this.plugin.applyCardSizingToViews();
          new Notice(uiText("ui.could-not-save-card-dimensions"));
          this.display();
        }
      }));
    containerEl.createEl('h3', {text: uiText("ui.property-queries")});
    new Setting(containerEl)
      .setName(uiText("ui.choose-properties-for-queries"))
      .setDesc(uiText("ui.choose-which-properties-appear-under-select-in"))
      .addButton(button => button
        .setButtonText(uiText("ui.choose-properties"))
        .onClick(() => new QueryFieldsModal(this.app, this.plugin).open()));
    new Setting(containerEl)
      .setName(uiText("ui.exclude-folders-from-property-queries"))
      .setDesc(uiText("ui.applies-to-all-dynamic-property-queries-including"))
      .addButton(button => button
        .setButtonText(uiText("ui.manage-exclusions"))
        .onClick(() => new PropertyExcludedFoldersModal(this.app, this.plugin).open()));
  }
}

// Color is a navigational annotation only: it never changes a Markdown file
// or the source type inferred from the link/folder configuration.
// Persistent query field choices. Do not reuse propertyFields (used by the
// property editors), and never mutate a saved filter when editing this list.
class QueryFieldsModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.allFields = [];
    this.showAll = plugin.store.data.querySelectableFields === null;
    this.selected = new Set(plugin.store.data.querySelectableFields || []);
    this.searchText = '';
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-query-fields-modal');
    this.allFields = vaultPropertyFieldNames(this.app, [
      ...this.plugin.store.data.propertyFields,
      ...(this.plugin.store.data.querySelectableFields || []),
      ...this.plugin.store.data.containers.flatMap(c=>collectionPropertyFilters(c).map(f=>f.property)),
    ]);
    this.render();
  }
  onClose() { this.contentEl.replaceChildren(); }
  render() {
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.choose-properties-for-queries")));
    this.contentEl.append(el('p','ovn-source-hint',
      uiText("ui.determine-which-properties-the-query-editor-offers")));
    const all = el('label', 'ovn-filter-pool-option');
    const allCheckbox = el('input'); allCheckbox.type='checkbox'; allCheckbox.checked=this.showAll;
    allCheckbox.addEventListener('change',()=>{ this.showAll=allCheckbox.checked; this.render(); });
    all.append(allCheckbox,el('span','',uiText("ui.offer-all-found-properties-standard")));
    this.contentEl.append(all);
    const search = el('input','ovn-text-input');search.type='search';
    search.placeholder=uiText("ui.search-properties");search.value=this.searchText;
    search.setAttribute('aria-label',uiText("ui.search-properties-2"));search.disabled=this.showAll;
    this.contentEl.append(search);
    const list = el('div','ovn-query-fields-list');
    list.setAttribute('role','group');list.setAttribute('aria-label',uiText("ui.available-properties"));
    const count=el('p','ovn-filter-hint');
    const paint=()=>{
      list.replaceChildren();
      const matches=this.allFields.filter(name=>name.toLocaleLowerCase('de').includes(this.searchText.toLocaleLowerCase('de')));
      count.textContent=this.showAll
        ? uiText("ui.known-properties-are-offered", {0: (this.allFields.length)})
        : uiText("ui.selected-visible-in-the-list", {0: (this.selected.size), 1: (matches.length)});
      for (const field of matches) {
        const row=el('label','ovn-filter-option');
        const cb=el('input'); cb.type='checkbox'; cb.checked=this.showAll || this.selected.has(field);cb.disabled=this.showAll;
        cb.addEventListener('change',()=>{
          if(cb.checked)this.selected.add(field);else this.selected.delete(field);
          count.textContent=uiText("ui.properties-selected", {0: (this.selected.size)});
        });
        row.append(cb,el('span','',field));list.append(row);
      }
      if(!matches.length)list.append(el('span','ovn-filter-empty',uiText("ui.no-suitable-properties-were-found")));
    };
    search.addEventListener('input',()=>{this.searchText=search.value;paint();});
    this.contentEl.append(count,list);
    const controls=el('div','ovn-modal-actions');
    const cancel=el('button','',uiText("calendar.cancel"));cancel.type='button';cancel.addEventListener('click',()=>this.close());
    const save=el('button','mod-cta',uiText("ui.save-choices"));save.type='button';
    const error=el('p','ovn-form-error');error.setAttribute('role','alert');
    save.addEventListener('click',()=>{
      const next=this.showAll ? null : normalizePropertyFields([...this.selected]);
      if(next !== null && !next.length) {
        error.textContent=uiText("ui.select-at-least-one-property-or-enable");return;
      }
      this.plugin.store.data.querySelectableFields=next;
      void this.plugin.persist();
      this.close();
    });
    controls.append(cancel,save);this.contentEl.append(error,controls);
    paint();
  }
}

class ContainerColorModal extends Modal {
  constructor(app, plugin, containerId) {
    super(app);
    this.plugin = plugin;
    this.containerId = containerId;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-color-modal');
    this.contentEl.replaceChildren();
    const container = this.plugin.store.get(this.containerId);
    if (!container) { this.close(); return; }
    this.contentEl.append(el('h3', '', uiText(container.kind === 'node' ? 'collections.groupColor' : 'collections.collectionColor', {name: container.name})));
    const options = el('div', 'ovn-color-options');
    const addOption = (key, label, hex) => {
      const option = el('button', 'ovn-color-option');
      option.type = 'button';
      const selected = (container.color || null) === key;
      if (selected) option.classList.add('is-active');
      const swatch = el('span', `ovn-color-swatch ${hex ? '' : 'is-default'}`.trim());
      if (hex) swatch.style.setProperty('--ovn-swatch-color', hex);
      else setIcon(swatch, 'minus');
      option.append(swatch, el('span', 'ovn-color-label', label));
      if (selected) {
        const check = el('span', 'ovn-color-selected');
        setIcon(check, 'check');
        option.append(check);
      }
      option.addEventListener('click', () => {
        if (this.plugin.store.setContainerColor(this.containerId, key)) this.plugin.commit();
        this.close();
      });
      options.append(option);
    };
    addOption(null, uiText("ui.default"), null);
    for (const [key, entry] of Object.entries(CONTAINER_COLORS)) addOption(key, entry.label, entry.hex);
    this.contentEl.append(options);
    const footer = el('div', 'ovn-modal-actions');
    const close = el('button', '', uiText("dialog.close"));
    close.addEventListener('click', () => this.close());
    footer.append(close);
    this.contentEl.append(footer);
  }
}

class TextPrompt extends Modal {
  constructor(app, title, initial, onSubmit) {
    super(app);
    this.titleText = title;
    this.initial = initial || '';
    this.onSubmit = onSubmit;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3', '', this.titleText));
    const input = el('input', 'ovn-text-input');
    input.type = 'text';
    input.value = this.initial;
    input.maxLength = 160;
    input.placeholder = uiText("ui.label");
    this.contentEl.append(input);
    const footer = el('div', 'ovn-modal-actions');
    const cancel = el('button', '', uiText("calendar.cancel"));
    const save = el('button', 'mod-cta', uiText("ui.apply"));
    cancel.addEventListener('click', () => this.close());
    const commit = () => {
      const value = input.value.trim();
      if (!value) { input.focus(); return; }
      this.close();
      this.onSubmit(value);
    };
    save.addEventListener('click', commit);
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } });
    footer.append(cancel, save);
    this.contentEl.append(footer);
    input.focus();
    input.select();
  }
}

class ConfirmDialog extends Modal {
  constructor(app, title, message, onConfirm, confirmLabel = uiText("ui.delete-group-or-collection")) {
    super(app);
    this.confirmLabel = confirmLabel;
    this.titleText = title;
    this.message = message;
    this.onConfirm = onConfirm;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3', '', this.titleText), el('p', '', this.message));
    const footer = el('div', 'ovn-modal-actions');
    const cancel = el('button', '', uiText("calendar.cancel"));
    const deleteButton = el('button', 'mod-warning', this.confirmLabel);
    cancel.addEventListener('click', () => this.close());
    deleteButton.addEventListener('click', () => { this.close(); this.onConfirm(); });
    footer.append(cancel, deleteButton);
    this.contentEl.append(footer);
  }
}

// Reversible deletion applies ONLY to navigation metadata, never vault files.
class TrashModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin=plugin; }
  onOpen() { this.modalEl.classList.add('ovn-modal','ovn-trash-modal'); this.render(); }
  render() {
    this.contentEl.replaceChildren();
    const trash=this.plugin.store.data.trash;
    this.contentEl.append(el('h3','',vnIsMobile()?uiText("ui.collections-trash"):uiText("ui.trash")));
    this.contentEl.append(el('p','ovn-trash-explanation',
      uiText("ui.removed-groups-collections-and-note-links-appear") +
      uiText("ui.the-entries-will-remain-until-you-restore")));
    if (!trash.length) this.contentEl.append(el('p','ovn-trash-empty',uiText("ui.the-trash-is-empty")));
    else {
      const list=el('div','ovn-trash-list');
      for (const entry of [...trash].reverse()) {
        const row=el('div','ovn-trash-row');
        const info=el('div','ovn-trash-info');
        info.append(el('strong','',entry.type==='container' ? (entry.containers.find(x => x.container.id === entry.rootId)?.container.kind === 'node' ? uiText("ui.group") : uiText("ui.collection")) + entry.label : uiText("ui.note-link")+entry.label));
        const details=entry.type==='container'
          ? uiText("ui.navigation-element-including-the-subordinate-elements", [entry.containers.length, entry.containers.length === 1 ? '' : 'e'])
          : uiText("ui.link", [entry.links.length, entry.links.length===1?'':uiText('grammar.pluralSuffix.en'), [...new Set(entry.links.map(x=>this.plugin.store.get(x.collectionId)?.name||uiText("ui.collection-not-available")))].join(', ')]);
        info.append(el('small','',details));
        const date=entry.deletedAt ? new Date(entry.deletedAt).toLocaleString('de-AT') : '';
        if (date) info.append(el('small','ovn-trash-time',date));
        const actions=el('div','ovn-trash-actions');
        const restore=el('button','',uiText("ui.restore"));
        restore.type='button';
        restore.addEventListener('click',()=>{
          const result=this.plugin.store.restoreTrash(entry.id);
          if (!result.ok) { new Notice(result.reason); return; }
          this.plugin.commit();
          this.render();
          new Notice(result.movedToRoot?uiText("ui.restored-at-top-navigation-level"):uiText("ui.restored-2"));
        });
        const erase=el('button','ovn-trash-delete',uiText("ui.delete-definitively-2"));
        erase.type='button';
        erase.addEventListener('click',()=>new ConfirmDialog(this.app,uiText("ui.delete-the-entry-definitively"),
          uiText("ui.irrevocably-removed-from-the-un-paper-basket", {0: (entry.label)}),()=>{
            if (this.plugin.store.deleteTrashEntry(entry.id)) this.plugin.commit();
            this.render();
          },uiText("ui.delete-definitively")).open());
        actions.append(restore,erase);row.append(info,actions);list.append(row);
      }
      this.contentEl.append(list);
    }
    const footer=el('div','ovn-modal-actions');
    if (trash.length) {
      const empty=el('button','ovn-trash-clear',uiText("ui.empty-trash"));
      empty.type='button';
      empty.addEventListener('click',()=>new ConfirmDialog(this.app,uiText("ui.wastebasket-finally-empty-2"),
        uiText("ui.permanently-delete-items-from-the-collections-trash", {0: (this.plugin.store.data.trash.length)}),()=>{
          if (this.plugin.store.emptyTrash()) this.plugin.commit();
          this.render();
        },uiText("ui.empty-trash-2")).open());
      footer.append(empty);
    }
    const close=el('button','',uiText("dialog.close"));close.type='button';close.addEventListener('click',()=>this.close());
    footer.append(close);this.contentEl.append(footer);
  }
}

// Select a vault Markdown note as the default source for NEW notes only.
// Do not copy this template into the plugin data or modify its file.
class NotePicker extends Modal {
  constructor(app, plugin, collectionId, linked = false) {
    super(app);this.plugin=plugin;this.collectionId=collectionId;
    this.folder='';this.query='';this.limit=100;this.selected=new Set();this.linked=linked;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-note-picker');
    this.contentEl.append(el('h3','',uiText("ui.linking-existing-notes")));
    this.contentEl.append(el('p','ovn-source-hint',uiText("ui.open-folders-or-search-throughout-the-vault")));
    const tabs=el('div','ovn-picker-tabs');this.tabButtons=new Map();
    for(const [linked,label]of [[false,uiText("ui.select-notes")],[true,uiText("ui.managing-links")]]){
      const button=el('button','',label);button.type='button';button.onclick=()=>{if(this.sourceSaving)return;this.linked=linked;this.render();};tabs.append(button);this.tabButtons.set(linked,button);
    }
    this.search=el('input','ovn-picker-search');this.search.type='search';this.search.placeholder=uiText("ui.search-for-titles-or-paths-across-the");
    const searchField = el('label','ovn-picker-search-field');
    searchField.append(el('span','ovn-sr-only',uiText("ui.search-notes")),this.search);
    this.search.oninput=()=>{this.query=this.search.value;this.limit=100;this.render();};
    this.breadcrumb=el('div','ovn-picker-breadcrumb');this.list=el('div','ovn-picker-list');
    this.error=el('p','ovn-form-error');this.error.setAttribute('role','alert');
    const footer=el('div','ovn-modal-actions');this.count=el('span','ovn-picker-count');this.count.setAttribute('role','status');
    const cancel=el('button','',uiText("dialog.close"));cancel.type='button';cancel.onclick=()=>this.close();
    this.save=el('button','mod-cta',uiText("ui.linking-selection"));this.save.type='button';this.save.onclick=()=>this.linkSelection();
    footer.append(this.count,cancel,this.save);this.contentEl.append(tabs,searchField,this.breadcrumb,this.list,this.error,footer);this.render();
  }
  render() {
    this.list.replaceChildren();this.breadcrumb.replaceChildren();
    for(const [linked,button]of this.tabButtons||[])button.setAttribute('aria-pressed',String(linked===this.linked));
    const collection=this.plugin.store.get(this.collectionId);
    if(!collection||collection.kind!=='collection'){this.error.textContent=uiText("ui.the-collection-no-longer-exists");this.save.disabled=true;return;}
    const manual=!collectionFolderSources(collection).length&&!collectionPropertyFilters(collection).length&&collectionPoolMode(collection)!=='vault';
    this.save.hidden=this.linked;this.save.disabled=!manual||!this.selected.size||this.sourceSaving;
    this.count.textContent=this.selected.size+uiText("ui.selected");
    if(!manual&&!this.linked){this.list.append(el('p','ovn-source-hint',uiText("ui.this-collection-uses-folders-or-property-filters")));return;}
    const assigned=new Set(collection.source.paths),q=this.query.trim().toLocaleLowerCase('de');
    if(this.linked){
      this.breadcrumb.textContent=uiText("ui.linkages-in")+collection.name+'“';
      for(const path of collection.source.paths.filter(path=>!q||path.toLocaleLowerCase('de').includes(q))){
        const row=el('div','ovn-picker-row');const label=el('span','ovn-picker-file');label.append(el('strong','',path.split('/').pop().replace(/\.md$/i,'')),el('small','ovn-suggestion-path',path));
        const remove=el('button','',uiText("ui.removal"));remove.type='button';remove.append(el('span','ovn-sr-only',' '+path));remove.disabled=this.sourceSaving;
        remove.onclick=async()=>{if(await vnSaveCollectionSource(this,store=>{if(!store.removeNotes(this.collectionId,[path]))throw Error(uiText("ui.linkage-no-longer-exists"));})){this.selected.delete(path);this.render();}};
        row.append(label,remove);this.list.append(row);
      }
      if(!this.list.children.length)this.list.append(el('p','',uiText("ui.no-suitable-individual-links")));
      return;
    }
    const files=this.app.vault.getMarkdownFiles().slice().sort((a,b)=>a.basename.localeCompare(b.basename,'de')||a.path.localeCompare(b.path,'de'));
    const prefix=this.folder?this.folder+'/':'';
    if(this.folder||q){
      const root=el('button','',uiText("ui.all-folders"));root.type='button';root.onclick=()=>{this.folder='';this.query='';this.search.value='';this.limit=100;this.render();};this.breadcrumb.append(root);
    }else{const root=el('span','ovn-picker-location',uiText("ui.all-folders"));root.setAttribute('aria-current','location');this.breadcrumb.append(root);}
    if(this.folder){
      if(this.folder.includes('/')){const up=el('button','',uiText("ui.superior-folder"));up.type='button';up.onclick=()=>{this.folder=this.folder.split('/').slice(0,-1).join('/');this.query='';this.search.value='';this.limit=100;this.render();};this.breadcrumb.append(up);}
      const location=el('span','ovn-picker-location',this.folder);location.setAttribute('aria-current','location');this.breadcrumb.append(location);
    }
    if(!q){
      const folders=new Map();for(const file of files){if(!file.path.startsWith(prefix))continue;const rest=file.path.slice(prefix.length);if(rest.includes('/')){const name=rest.split('/')[0];folders.set(name,(folders.get(name)||0)+1);}}
      for(const [name,n]of [...folders].sort(([a],[b])=>a.localeCompare(b,'de'))){const button=el('button','ovn-picker-folder','');button.type='button';const glyph=el('span');setIcon(glyph,'folder');button.append(glyph,el('span','',name),el('small','',String(n)));button.onclick=()=>{this.folder=prefix+name;this.limit=100;this.render();};this.list.append(button);}
    }
    const matching=files.filter(file=>q?file.path.toLocaleLowerCase('de').includes(q):file.path.startsWith(prefix)&&!file.path.slice(prefix.length).includes('/'));
    for(const file of matching.slice(0,this.limit)){
      const row=el('label','ovn-picker-row'),check=el('input');check.type='checkbox';check.checked=this.selected.has(file.path);check.disabled=assigned.has(file.path)||this.sourceSaving;
      const label=el('span','ovn-picker-file');label.append(el('strong','',file.basename),el('small','ovn-suggestion-path',file.path));if(assigned.has(file.path))label.append(el('small','',uiText("ui.already-linked")));
      row.classList.toggle('is-checked',check.checked);
      check.onchange=()=>{if(check.checked)this.selected.add(file.path);else this.selected.delete(file.path);row.classList.toggle('is-checked',check.checked);this.count.textContent=this.selected.size+uiText("ui.selected");this.save.disabled=!this.selected.size;};row.append(check,label);this.list.append(row);
    }
    if(matching.length>this.limit){const more=el('button','',uiText("ui.show-more-notes")+(matching.length-this.limit)+')');more.type='button';more.onclick=()=>{this.limit+=100;this.render();};this.list.append(more);}
    if(!this.list.children.length)this.list.append(el('p','',uiText("ui.no-suitable-notes")));
  }
  async linkSelection() {
    if(this.sourceSaving||!this.selected.size)return;
    const paths=[...this.selected];this.save.disabled=true;
    const ok=await vnSaveCollectionSource(this,store=>{
      const collection=store.get(this.collectionId);
      if(collectionFolderSources(collection).length||collectionPropertyFilters(collection).length||collectionPoolMode(collection)==='vault')throw Error(uiText("ui.the-collection-now-uses-a-dynamic-source"));
      for(const path of paths){const file=this.app.vault.getAbstractFileByPath(path);if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md')throw Error(uiText("ui.note-no-longer-available")+path);}
      for(const path of paths)if(!collection.source.paths.includes(path)&&!store.addNote(this.collectionId,path))throw Error(uiText("ui.connection-not-possible")+path);
    });
    if(ok){this.selected.clear();this.render();new Notice(uiText("ui.selected-notes-linked"));}else this.save.disabled=false;
  }
  close(){if(!this.sourceSaving)super.close();}
}

// Bases are explicit virtual links, not notes or Property-query records.
class BasePicker extends SuggestModal {
  constructor(app, plugin, collectionId) {
    super(app);
    this.plugin = plugin;
    this.collectionId = collectionId;
    this.setPlaceholder(uiText("ui.search-for-a-base-by-title-or"));
    this.emptyStateText = uiText('collections.noMatchingBases');
    this.limit = 100;
  }
  getSuggestions(query) {
    const collection = this.plugin.store.get(this.collectionId);
    if (!collection || collection.kind !== 'collection' || collectionFolderSources(collection).length || collectionPoolMode(collection) === 'vault') return [];
    const assigned = new Set(collection.source.paths);
    const q = String(query || '').toLocaleLowerCase();
    return this.app.vault.getFiles()
      .filter(file => vnVtnIsBaseFile(file) && !assigned.has(file.path) &&
        (!q || file.path.toLocaleLowerCase().includes(q)))
      .sort((a,b) => a.basename.localeCompare(b.basename,'de'))
      .slice(0,100);
  }
  renderSuggestion(file, element) {
    element.append(el('div','ovn-suggestion-title',file.basename));
    element.append(el('small','ovn-suggestion-path',file.path));
  }
  onChooseSuggestion(file) {
    if (!vnVtnIsBaseFile(file) || this.app.vault.getAbstractFileByPath(file.path) !== file) return;
    if (this.plugin.store.addNote(this.collectionId,file.path)) {
      this.plugin.commit();
      new Notice(uiText("ui.base-linked", {0: (file.basename)}));
    } else new Notice(uiText("ui.cannot-link-the-note-because-this-collection"));
  }
}

// The warning deliberately identifies the *saved path*, not a guessed cause.
// Only actions explicitly chosen here change navigation data; no Markdown file
// is ever removed by this dialog.
class MissingLinksModal extends Modal {
  constructor(app, plugin, containerId) {
    super(app);
    this.plugin = plugin;
    this.containerId = containerId;
  }
  isValidPath(path) {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && ['md','base'].includes(file.extension.toLowerCase());
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-missing-modal');
    this.render();
  }
  render() {
    this.contentEl.replaceChildren();
    const container = this.plugin.store.get(this.containerId);
    if (!container) { this.close(); return; }
    const missing = this.plugin.store.missingLinks(this.containerId, (p) => this.isValidPath(p));
    this.contentEl.append(el('h3', '', uiText("ui.missing-links", {0: (container.name)})));
    const explanation = el('p', 'ovn-missing-explanation',
      uiText("ui.the-following-saved-note-paths-do-not") +
      uiText("ui.whether-these-notes-have-been-deleted-moved") +
      uiText("ui.here-you-can-reassign-a-note-link"));
    this.contentEl.append(explanation);
    if (missing.length === 0) {
      this.contentEl.append(el('p', 'ovn-missing-done', uiText("ui.there-are-no-missing-links-anymore")));
    } else {
      const list = el('div', 'ovn-missing-list');
      for (const ref of missing) {
        const row = el('div', 'ovn-missing-row');
        const info = el('div', 'ovn-missing-row-info');
        info.append(el('strong', '', ref.path.split('/').pop() || ref.path));
        info.append(el('code', 'ovn-missing-path', ref.path));
        if (container.kind === 'node') info.append(el('small', 'ovn-missing-parent', uiText("ui.collection-2", {0: (ref.collectionName)})));
        const actions = el('div', 'ovn-missing-row-actions');
        const repair = el('button', '', uiText("ui.reassignment"));
        repair.type = 'button';
        repair.addEventListener('click', () => {
          new MissingLinkRepairPicker(this.app, this.plugin, ref, this).open();
        });
        const remove = el('button', '', uiText("ui.into-the-trash"));
        remove.type = 'button';
        remove.addEventListener('click', () => {
          new MissingLinkConfirmModal(this.app,
            uiText("ui.remove-linkage-2"),
            uiText("ui.should-the-stored-link-be-removed-from", [ref.path, ref.collectionName]),
            () => {
              if (this.plugin.store.removeNote(ref.collectionId, ref.path)) this.plugin.commit();
              this.render();
            }).open();
        });
        actions.append(repair, remove);
        row.append(info, actions);
        list.append(row);
      }
      this.contentEl.append(list);
    }
    const footer = el('div', 'ovn-modal-actions');
    if (missing.length > 0) {
      const clear = el('button', 'ovn-clear-missing', uiText("ui.all-missing-links-in-the-trash", {0: (missing.length)}));
      clear.type = 'button';
      clear.addEventListener('click', () => {
        new MissingLinkConfirmModal(this.app,
          uiText("ui.remove-all-missing-links"),
          uiText("ui.move-currently-unresolvable-links-from-this-group-or-collection", [missing.length]),
          () => {
            // Re-evaluate at confirmation time: never delete a recovered link.
            const stale = this.plugin.store.missingLinks(this.containerId, (p) => this.isValidPath(p));
            const removed = this.plugin.store.removeLinkReferences(stale);
            if (removed) this.plugin.commit();
            this.render();
          }).open();
      });
      footer.append(clear);
    }
    const close = el('button', '', uiText("dialog.close"));
    close.type = 'button';
    close.addEventListener('click', () => this.close());
    footer.append(close);
    this.contentEl.append(footer);
  }
}

class MissingLinkConfirmModal extends Modal {
  constructor(app, title, message, onConfirm) {
    super(app);
    this.titleText = title;
    this.message = message;
    this.onConfirm = onConfirm;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3', '', this.titleText), el('p', '', this.message));
    const footer = el('div', 'ovn-modal-actions');
    const cancel = el('button', '', uiText("calendar.cancel"));
    cancel.addEventListener('click', () => this.close());
    const confirm = el('button', 'mod-warning', uiText("ui.into-the-trash"));
    confirm.addEventListener('click', () => { this.close(); this.onConfirm(); });
    footer.append(cancel, confirm);
    this.contentEl.append(footer);
  }
}

// VN 0.1.165: native note trash (single card, physical). Adapted from the
// confirmed LMS 0.19.92 single-note cleanup algorithm. This NEVER writes
// VN's virtual-trash records, and never deletes attachment directories.
const VN_NOTE_TRASH_ATTACHMENT_EXTENSIONS = new Set([
  'png','jpg','jpeg','gif','webp','svg','avif','bmp','heic','heif','tif','tiff',
  'pdf','mp3','m4a','wav','ogg','flac','aiff','mp4','mov','webm','mkv',
  'zip','7z','rar','tar','gz','doc','docx','xls','xlsx','ppt','pptx','epub','txt',
  'ttf','otf','woff','woff2','psd','ai','eps','indd','raw','dng','cr2','nef'
]);
function vnNoteTrashFileStamp(file) {
  return [file?.path, file?.stat?.size, file?.stat?.mtime].join('|');
}
function vnNoteTrashStableHash(value) {
  let hash=2166136261;
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619);
  return (hash>>>0).toString(16);
}
function vnNoteTrashTargetFromLink(raw) {
  if(typeof raw!=='string')return null;
  let text=raw.trim();
  if(!text || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(text))return null;
  text=text.split('#',1)[0].split('|',1)[0].replace(/^<|>$/g,'');
  try {text=decodeURIComponent(text);} catch (_) {return null;}
  return text||null;
}
function vnNoteTrashResolveLink(app, note, raw) {
  const target=vnNoteTrashTargetFromLink(raw);
  if(!target)return null;
  let file=null;
  try {file=app.metadataCache.getFirstLinkpathDest(target,note.path);}catch(_) {}
  // Absolute vault paths in VN cover properties are written explicitly.
  // Do not resolve a nonexistent full path to some other same-named file.
  if(!file && target.includes('/') && !target.startsWith('./') && !target.startsWith('../')) {
    file=app.vault.getAbstractFileByPath(target);
  }
  return file instanceof TFile && file.extension.toLowerCase()!=='md' ? file:null;
}
function vnNoteTrashStoredCover(text) {
  try {
    const info=getFrontMatterInfo(text);
    if(!info.exists)return {value:null,uncertain:false};
    const fm=parseYaml(info.frontmatter);
    if(!fm || typeof fm!=='object' || Array.isArray(fm))return {value:null,uncertain:true};
    const names=Object.keys(fm).filter(name=>name.toLocaleLowerCase()==='cover');
    if(names.length>1)return {value:null,uncertain:true};
    const cover=names.length?fm[names[0]]:null;
    if(cover==null)return {value:null,uncertain:false};
    if(typeof cover!=='string')return {value:null,uncertain:true};
    const found=/^\[\[([^\]\r\n]+)\]\]$/.exec(cover.trim());
    return found?{value:found[1].split('|',1)[0],uncertain:false}:{value:null,uncertain:true};
  }catch(_){return {value:null,uncertain:true};}
}
function vnNoteTrashCachedLinks(cache, text, verifyPositions=false) {
  const entries=[];
  let uncertain=false;
  if(!cache)return {entries,uncertain:true};
  for(const kind of ['embeds','links','frontmatterLinks']) {
    for(const entry of Array.isArray(cache[kind])?cache[kind]:[]) {
      if(kind==='frontmatterLinks' && String(entry?.key||'').toLocaleLowerCase()==='cover')continue;
      if(typeof entry?.link!=='string') {uncertain=true;continue;}
      if(verifyPositions){
        const offset=entry?.position?.start?.offset;
        if(!Number.isInteger(offset) || offset<0 || offset>=text.length ||
          !text.slice(Math.max(0,offset-5),Math.min(text.length,offset+entry.link.length+12)).includes(entry.link)) {
          uncertain=true;continue;
        }
      }
      entries.push(entry.link);
    }
  }
  return {entries,uncertain};
}
function vnNoteTrashSnapshotFiles(app) {
  const all=app.vault.getFiles?.();
  const md=app.vault.getMarkdownFiles?.();
  if(!Array.isArray(all)||!Array.isArray(md))return null;
  const onDisk=all.filter(f=>f instanceof TFile && f.extension.toLowerCase()==='md');
  const paths=new Set(md.map(f=>f.path));
  if(md.length!==onDisk.length || onDisk.some(f=>!paths.has(f.path)))return null;
  return md.sort((a,b)=>a.path.localeCompare(b.path));
}
// Reference-aware note-trash safety check. Match resolved PHYSICAL paths,
// not a bare basename occurring in unrelated Markdown, HTML or Canvas text.
function vnNoteTrashReferenceTokens(text) {
  const found=[];
  if(typeof text!=='string' || !text)return found;
  let hit;
  const wiki=/!?\[\[([^\]\r\n]+)\]\]/g;
  while((hit=wiki.exec(text)))found.push(hit[1]);
  const inline=/!?\[[^\]\r\n]*\]\(\s*(?:<([^>\r\n]+)>|([^\)\r\n]+))\s*\)/g;
  while((hit=inline.exec(text)))found.push(hit[1]||hit[2]);
  const defined=/^\s*\[[^\]\r\n]+\]:\s*(?:<([^>\r\n]+)>|(\S+))/gm;
  while((hit=defined.exec(text)))found.push(hit[1]||hit[2]);
  const tags=/<[a-z][^>\r\n]*>/gi;
  while((hit=tags.exec(text))){
    const attributes=/\b(src|href|poster|data|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let attr;
    while((attr=attributes.exec(hit[0]))){
      const value=attr[2]||attr[3]||attr[4];
      if(attr[1].toLowerCase()==='srcset') {
        for(const part of value.split(',')){
          const token=part.trim().split(/\s+/,1)[0];
          if(token)found.push(token);
        }
      } else found.push(value);
    }
  }
  const css=/url\(\s*(?:"([^"]+)"|'([^']+)'|([^\)]+))\s*\)/gi;
  while((hit=css.exec(text)))found.push(hit[1]||hit[2]||hit[3]);
  return found;
}
async function vnNoteTrashOtherNotesAudit(app, excludedFiles, targets) {
  const candidates=[...targets];
  if(!candidates.length)return {safe:true,reason:'',usage:new Set(),sources:new Map(),signature:''};
  const notes=vnNoteTrashSnapshotFiles(app);
  if(!notes)return {safe:false,reason:uiText("ui.the-markdown-note-index-is-incomplete"),usage:new Set(),sources:new Map(),signature:null};
  const usage=new Set(),sources=new Map(),signature=[];
  const targetPaths=new Set(candidates.map(f=>f.path));
  const targetNames=new Set(candidates.map(f=>f.name.normalize('NFC').toLocaleLowerCase()));
  let uncertain=false;
  const mark=(path,source)=>{
    usage.add(path);
    if(!sources.has(path))sources.set(path,new Set());
    sources.get(path).add(source);
  };
  function check(raw,owner,source,vaultRelative=false){
    const link=vnNoteTrashTargetFromLink(raw);
    if(!link)return;
    let file=null;
    // Canvas file nodes store vault-relative paths, not note-relative links.
    if(vaultRelative)file=app.vault.getAbstractFileByPath(link);
    else file=vnNoteTrashResolveLink(app,owner,raw);
    if(file instanceof TFile){
      if(targetPaths.has(file.path))mark(file.path,source);
      return; // same basename but DIFFERENT physical file is not a reference
    }
    // A broken/unresolvable reference with a matching filename is ambiguous.
    // Keep attachments rather than interpreting it as proof of non-use.
    const basename=link.split('/').pop().normalize('NFC').toLocaleLowerCase();
    if(targetNames.has(basename) || targetPaths.has(link))uncertain=true;
    if(/[{}*]/.test(link))uncertain=true;
  }
  for(const md of notes){
    if(excludedFiles.has(md))continue;
    let text;
    try{text=await app.vault.read(md);}catch(_){uncertain=true;continue;}
    signature.push(md.path+'|'+vnNoteTrashFileStamp(md)+'|'+vnNoteTrashStableHash(text));
    if(!text.trim())continue;
    const cache=app.metadataCache.getFileCache?.(md);
    const entries=vnNoteTrashCachedLinks(cache,text);
    if(entries.uncertain)uncertain=true;
    for(const link of entries.entries)check(link,md,md.path);
    // Parse actual link/embed syntax missed by caches, including HTML and CSS.
    // A casual mention of "03.png" in prose is NOT a file reference.
    for(const link of vnNoteTrashReferenceTokens(text))check(link,md,md.path);
    for(const {file} of exclusiveReferences(app,md,text)){
      if(targetPaths.has(file.path))mark(file.path,md.path);
    }
    const cover=vnNoteTrashStoredCover(text);
    if(cover.uncertain)uncertain=true;
    if(cover.value)check(cover.value,md,md.path);
  }
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if(!Array.isArray(leaves))uncertain=true;
  else for(const leaf of leaves){
    const md=leaf?.view?.file;
    if(!(md instanceof TFile) || excludedFiles.has(md))continue;
    const editor=leaf.view.editor;
    if(typeof editor?.getValue!=='function'){uncertain=true;continue;}
    try {if(editor.getValue()!==await app.vault.read(md))uncertain=true;}
    catch(_){uncertain=true;}
  }
  const canvases=app.vault.getFiles?.().filter(f=>f instanceof TFile && f.extension.toLowerCase()==='canvas');
  if(!Array.isArray(canvases))uncertain=true;
  else for(const canvas of canvases){
    if(excludedFiles.has(canvas))continue;
    if(!Number.isFinite(canvas.stat?.size)||canvas.stat.size>4*1024*1024){uncertain=true;continue;}
    try{
      const content=await app.vault.read(canvas);
      const data=JSON.parse(content);
      if(!Array.isArray(data.nodes)){uncertain=true;continue;}
      signature.push(canvas.path+'|'+vnNoteTrashFileStamp(canvas)+'|'+vnNoteTrashStableHash(content));
      if(typeof data.backgroundImage==='string')check(data.backgroundImage,canvas,canvas.path,true);
      for(const node of data.nodes){
        if(!node || typeof node!=='object'){uncertain=true;continue;}
        if(typeof node.background==='string')check(node.background,canvas,canvas.path,true);
        if(node.type==='file' && typeof node.file==='string')check(node.file,canvas,canvas.path,true);
        else if(node.type==='text' && typeof node.text==='string'){
          for(const link of vnNoteTrashReferenceTokens(node.text))check(link,canvas,canvas.path);
        }else if(node.type==='link' && typeof node.url==='string')check(node.url,canvas,canvas.path);
      }
    }catch(_){uncertain=true;}
  }
  for(const base of app.vault.getFiles().filter(file=>file instanceof TFile && file.extension.toLowerCase()==='base')){
    if(excludedFiles.has(base))continue;
    try{
      const text=await app.vault.read(base);
      signature.push(base.path+'|'+vnNoteTrashFileStamp(base)+'|'+vnNoteTrashStableHash(text));
      const raw=text.normalize('NFC').toLocaleLowerCase();
      for(const asset of candidates){
        const name=asset.name.normalize('NFC').toLocaleLowerCase();
        if(raw.includes(name) || raw.includes(encodeURIComponent(name).toLocaleLowerCase()))mark(asset.path,base.path);
      }
    }catch(_){uncertain=true;}
  }
  return {safe:!uncertain,reason:uncertain?uiText("ui.other-notes-or-canvas-references-are-not-fully-verifiable"):'',
    usage,sources,signature:signature.sort().join('\n')};
}
async function vnNoteTrashAssetPreview(app, file, storedText) {
  const result={deletionMode:nativeDeletion(app).mode,assets:[],retained:[],warnings:[],signature:null,sourceText:storedText};
  const cache=app.metadataCache.getFileCache?.(file);
  const links=vnNoteTrashCachedLinks(cache,storedText,true);
  const cover=vnNoteTrashStoredCover(storedText);
  if(!cache || links.uncertain || cover.uncertain) {
    result.warnings.push(uiText("ui.the-link-index-or-the-cover-property-of-this"));
    return result;
  }
  const found=new Map();
  for(const raw of [...links.entries,...(cover.value?[cover.value]:[])]) {
    const dest=vnNoteTrashResolveLink(app,file,raw);
    if(dest)found.set(dest.path,dest);
  }
  const targets=[];
  for(const dest of found.values()) {
    if(!VN_NOTE_TRASH_ATTACHMENT_EXTENSIONS.has(dest.extension.toLowerCase()) ||
       !vnVtnOwnedMoveSource(app,file.path,dest.path)){
      result.retained.push({path:dest.path,reason:uiText("ui.attachment-ownership-is-unclear-or-the-file")});
    }else targets.push(dest);
  }
  const audit=await vnNoteTrashOtherNotesAudit(app,new Set([file]),targets);
  if(!audit.safe){
    result.warnings.push(audit.reason);
    for(const dest of targets)result.retained.push({path:dest.path,reason:uiText("ui.use-not-fully-testable")});
    return result;
  }
  result.signature=audit.signature;
  for(const dest of targets){
    if(audit.usage.has(dest.path)){
      const sources=[...(audit.sources.get(dest.path)||[])].slice(0,3);
      result.retained.push({path:dest.path,reason:uiText("ui.also-used-elsewhere")+(sources.length?': '+sources.join(', '):'')});
    }
    else result.assets.push({path:dest.path,file:dest,stamp:vnNoteTrashFileStamp(dest)});
  }
  return result;
}

async function vnNoteTrashValidateNote(app,file,expectedPath) {
  if(!(file instanceof TFile) || file.extension.toLowerCase()!=='md' ||
     !app?.vault || typeof app.fileManager?.trashFile!=='function' || typeof app.vault.read!=='function')
    throw new Error(uiText("ui.this-note-cannot-be-safely-moved-to-the-trash"));
  if(file.path!==expectedPath || app.vault.getAbstractFileByPath(expectedPath)!==file)
    throw new Error(uiText("ui.the-note-has-changed-or-is-no-longer-there"));
  const text=await app.vault.read(file);
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if(!Array.isArray(leaves))
    throw new Error(uiText("ui.the-open-editor-views-cannot-be-checked"));
  for(const leaf of leaves) {
    if(leaf?.view?.file!==file)continue;
    const editor=leaf.view.editor;
    if(typeof editor?.getValue!=='function'||editor.getValue()!==text)
      throw new Error(uiText("ui.unsaved-changes-please-save-first-and-try-again"));
  }
  if(file.path!==expectedPath || app.vault.getAbstractFileByPath(expectedPath)!==file ||
     await app.vault.read(file)!==text)
    throw new Error(uiText("ui.the-note-was-changed-during-the-exam-please-start"));
  return text;
}

async function vnNoteTrashCurrentNoteSafely(app,file,expectedPath,preview,allowedAssets=null) {
  const text=await vnNoteTrashValidateNote(app,file,expectedPath);
  if(!preview || text!==preview.sourceText)
    throw new Error(uiText("ui.the-content-of-the-note-has-changed-since-the"));
  const fresh=await vnNoteTrashAssetPreview(app,file,text);
  const compact=p=>JSON.stringify([p.assets.map(a=>[a.path,a.stamp]),
    p.retained.map(x=>[x.path,x.reason]),p.warnings,p.signature]);
  if(compact(fresh)!==compact(preview))
    throw new Error(uiText("ui.linkages-or-attachments-have-changed-please-reopen-the-preview"));
  if(await vnNoteTrashValidateNote(app,file,expectedPath)!==text)
    throw new Error(uiText("ui.the-content-was-changed-during-the-final-exam-please"));
  const deletionMode=preview.deletionMode||nativeDeletion(app).mode;
  // The note always goes first. Never touch assets after a failed note trash.
  await deleteUserFile(app,file,deletionMode);
  const outcome={trashed:[],retained:[...fresh.retained],warnings:[...fresh.warnings]};
  if(!fresh.assets.length)return outcome;
  let audit;
  try {audit=await vnNoteTrashOtherNotesAudit(app,new Set([file]),fresh.assets.map(a=>a.file));}
  catch(error) {
    outcome.warnings.push(uiText("ui.the-verification-of-the-links-has-failed")+(error?.message||error));
    for(const asset of fresh.assets)outcome.retained.push({path:asset.path,reason:uiText("ui.failure-of-verification")});
    return outcome;
  }
  if(!audit.safe || audit.signature!==fresh.signature){
    outcome.warnings.push(uiText("ui.after-moving-the-note-the-link-index-has-changed"));
    for(const asset of fresh.assets)outcome.retained.push({path:asset.path,reason:uiText("ui.verification-not-clear")});
    return outcome;
  }
  for(const asset of fresh.assets){
    if(allowedAssets&&allowedAssets.get(asset.path)!==asset.stamp){outcome.retained.push({path:asset.path,reason:uiText("ui.since-the-preview-changed-or-not-part")});continue;}
    const current=app.vault.getAbstractFileByPath(asset.path);
    if(current!==asset.file || vnNoteTrashFileStamp(current)!==asset.stamp || audit.usage.has(asset.path)){
      outcome.retained.push({path:asset.path,reason:uiText("ui.file-or-reference-changed-since-checking")});continue;
    }
    try {await deleteUserFile(app,current,deletionMode);outcome.trashed.push(asset.path);}
    catch(error){outcome.retained.push({path:asset.path,reason:uiText("ui.deletion-failed")});
      outcome.warnings.push(`${asset.path}: ${error?.message||error}`);}
  }
  return outcome;
}

// Physical vault deletion, separate from VN's reversible virtual link trash.
// The source editor does NOT have to be open; a card is a valid origin.
class VnNoteTrashModal extends Modal {
  constructor(app,plugin,notePath){
    super(app);this.deletion=nativeDeletion(app);this.plugin=plugin;this.expectedPath=notePath;
    this.busy=false;this.preview=null;this.noteFile=null;
  }
  async onOpen(){
    this.modalEl.classList.add('ovn-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.delete-note")));
    this.contentEl.append(el('p','ovn-asset-path',this.expectedPath));
    const summary=el('p','',uiText("ui.checking-linked-attachments-and-other-references"));
    const details=el('div','ovn-asset-summary');
    const error=el('p','ovn-form-error');
    const footer=el('div','ovn-modal-actions');
    const cancel=el('button','',uiText("calendar.cancel"));
    const confirm=el('button','mod-warning',this.deletion.action);
    confirm.disabled=true;
    cancel.addEventListener('click',()=>{if(!this.busy)this.close();});
    footer.append(cancel,confirm);
    this.contentEl.append(summary,details,error,footer);
    try {
      const file=this.app.vault.getAbstractFileByPath(this.expectedPath);
      if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md')
        throw new Error(uiText("ui.the-selected-note-no-longer-exists"));
      const text=await vnNoteTrashValidateNote(this.app,file,this.expectedPath);
      if(!this.contentEl.isConnected)return;
      const preview=await vnNoteTrashAssetPreview(this.app,file,text);
      if(!this.contentEl.isConnected)return;
      preview.deletionMode=this.deletion.mode;this.preview=preview;this.noteFile=file;
      summary.textContent=uiText("ui.the-note-and-attachments-used-only-by", {0: (preview.assets.length)});
      details.append(el('p','',uiText("ui.linked-file-s-are-retained", {0: (preview.retained.length)})));
      // Long inventories should not make the confirmation dialog enormous.
      if(preview.assets.length||preview.retained.length){
        const inventory=el('details','ovn-folder-scan-section');
        inventory.append(el('summary','',uiText("ui.show-file-verification", {0: (preview.assets.length+preview.retained.length)})));
        const content=el('div','ovn-folder-scan-section-body');
        for(const row of preview.assets)content.append(el('div','ovn-asset-path',uiText("ui.recycle-bin", {0: (row.path)})));
        for(const row of preview.retained)content.append(el('div','ovn-asset-path',uiText("ui.keep-2", {0: (row.path), 1: (row.reason)})));
        inventory.append(content);details.append(inventory);
      }
      for(const warning of preview.warnings)details.append(el('p','ovn-form-error',warning));
      details.append(el('p','ovn-asset-hint',
        uiText("ui.other-notes-and-shared-files-are-retained") +
        this.deletion.destination));
      confirm.disabled=false;
    } catch(err) {
      error.textContent=uiText("ui.test-failed")+(err?.message||String(err));
    }
    confirm.addEventListener('click',async()=>{
      if(this.busy||!this.preview||!this.noteFile)return;
      this.busy=true;confirm.disabled=true;cancel.disabled=true;error.textContent='';
      try {
        await this.plugin.suiteAssertCurrent?.();
        const result=await vnNoteTrashCurrentNoteSafely(this.app,this.noteFile,this.expectedPath,this.preview);
        this.close();
        new Notice(uiText("ui.note-and-annex-appendices", {0: (result.trashed.length), 1: (this.deletion.completed)})+
          uiText("ui.annex-s-received", {0: (result.retained.length), 1: (result.warnings.length?uiText("ui.check-notices-suffix"):'')}),10000);
        if(result.warnings.length)console.warn('[Visual Navigator] Notiz-Papierkorb – Dateien vorsichtshalber erhalten:',result);
      } catch(err) {
        const message=err?.message||String(err);
        error.textContent=message;
        new Notice(uiText("ui.note-not-postponed")+message,9000);
      } finally {this.busy=false;confirm.disabled=false;cancel.disabled=false;}
    });
  }
  onClose(){this.contentEl.replaceChildren();}
}

function vnBatchNoteTrashLinkedAssets(app,file,raw){
  // Read the saved Markdown alongside positioned native links. A stale
  // cache entry must not hide an explicitly linked import attachment.
  const references=exclusiveReferences(app,file,raw);
  const files=new Map(references.map(ref=>[ref.file.path,ref.file]));
  const resolvedLinks=new Set(references.map(ref=>vnNoteTrashTargetFromLink(ref.old)));
  const cache=app.metadataCache.getFileCache?.(file);
  const {entries: links}=vnNoteTrashCachedLinks(cache,raw,true);
  const cover=vnNoteTrashStoredCover(raw).value;
  if(cover)links.push(cover);
  for(const link of links){
    if(resolvedLinks.has(vnNoteTrashTargetFromLink(link)))continue;
    const asset=vnNoteTrashResolveLink(app,file,link);
    if(asset)files.set(asset.path,asset);
  }
  return files;
}

async function vnPrepareNotesTrash(app,paths,allFiles=false,localTrash=false){
  if(!Array.isArray(paths)||!paths.length)throw new Error(uiText("ui.please-select-notes-first"));
  const entries=[], candidates=new Map(), retained=new Map();
  const attachmentPreference=app.vault.getConfig?.('attachmentFolderPath');
  const selected=new Set(uniquePaths(paths));
  for(const path of selected){
    const file=app.vault.getAbstractFileByPath(path);
    if(allFiles && file instanceof TFile && file.extension.toLowerCase()!=='md'){
      entries.push({path,file,stamp:vnNoteTrashFileStamp(file)});
      continue;
    }
    const raw=await vnNoteTrashValidateNote(app,file,path);
    entries.push({path,file,raw});
    const folder=attachmentFolderOrNull(app,path);
    for(const asset of vnBatchNoteTrashLinkedAssets(app,file,raw).values()){
      if(selected.has(asset.path))continue;
      const extension=asset.extension.toLowerCase();
      const attachment=localTrash
        ? !['md','canvas','base'].includes(extension)
        : VN_NOTE_TRASH_ATTACHMENT_EXTENSIONS.has(extension);
      if(!attachment)continue;
      const parent=asset.path.slice(0,Math.max(0,asset.path.lastIndexOf('/')));
      if(localTrash || (folder!==null && (parent===folder || (folder && parent.startsWith(folder+'/'))))){
        const candidate=candidates.get(asset.path) || {path:asset.path,file:asset,stamp:vnNoteTrashFileStamp(asset),owners:[]};
        candidate.owners.push(file);
        candidates.set(asset.path,candidate);
      }else retained.set(asset.path,uiText("ui.attachment-ownership-is-unclear-or-the-file"));
    }
  }

  const audit=await vnNoteTrashOtherNotesAudit(app,new Set(entries.map(entry=>entry.file)),
    [...candidates.values()].map(asset=>asset.file));
  const assets=[];
  for(const asset of candidates.values()){
    const reason=!audit.safe ? audit.reason : audit.usage.has(asset.path) ? uiText("ui.also-used-elsewhere") : null;
    if(reason)retained.set(asset.path,reason);
    else {assets.push(asset);retained.delete(asset.path);}
  }
  // Delete selected notes before any directly selected files or discovered attachments.
  entries.sort((a,b)=>Number(a.raw===undefined)-Number(b.raw===undefined));
  return {entries,assets,retained,allFiles,localTrash,signature:audit.signature,deletionMode:nativeDeletion(app).mode,
    attachmentPreference,warning:audit.reason};
}

async function vnAssertTrashEntry(app,entry,noteChangedKey){
  if(entry.raw!==undefined){
    if(await vnNoteTrashValidateNote(app,entry.file,entry.path)!==entry.raw)
      throw new Error(uiText(noteChangedKey)+entry.path);
  }else if(app.vault.getAbstractFileByPath(entry.path)!==entry.file ||
           vnNoteTrashFileStamp(entry.file)!==entry.stamp){
    throw new Error(uiText("bases.selectedFileChanged",{path:entry.path}));
  }
}

async function vnApplyNotesTrash(app,plan,assertCurrent=async()=>{}){
  const result={deleted:[],assets:[],retained:[],errors:[],warnings:[]};
  let moveToTrash=file=>plan.localTrash ? app.vault.trash(file,false) : deleteUserFile(app,file,plan.deletionMode);
  const retained=new Map(plan?.retained);
  const pending=new Map(plan?.assets?.map(asset=>[asset.path,asset]));
  try{
    await assertCurrent();
    if(!plan?.entries?.length)throw new Error(uiText(plan?.allFiles ? "bases.noConfirmedFiles" : "ui.no-confirmed-note-selection"));
    for(const entry of plan.entries){
      await vnAssertTrashEntry(app,entry,"ui.note-changed-since-preview");
    }
    if(plan.localTrash){
      const guard=protectionFor(app);
      if(guard)moveToTrash=await guard.authorizeLocalTrash([
        ...plan.entries.map(entry=>entry.file),...plan.assets.map(asset=>asset.file)
      ]);
      await assertCurrent();
      const fresh=await vnPrepareNotesTrash(app,plan.entries.map(entry=>entry.path),plan.allFiles,true);
      if(fresh.retained.size || fresh.warning || fresh.signature!==plan.signature ||
         fresh.entries.some((entry,index)=>entry.file!==plan.entries[index].file||entry.raw!==plan.entries[index].raw) ||
         fresh.assets.length!==plan.assets.length ||
         fresh.assets.some(asset=>pending.get(asset.path)?.stamp!==asset.stamp || pending.get(asset.path)?.file!==asset.file))
        throw Error(uiText("calendar.deleteAttachmentsChanged"));
    }
    // Check that at least one original owner still resolves to this file.
    // The same Markdown can resolve differently after a vault rename/import.
    const linkedByOwner=new Map();
    if(pending.size){
      for(const entry of plan.entries){
        if(entry.raw!==undefined)linkedByOwner.set(entry.file,vnBatchNoteTrashLinkedAssets(app,entry.file,entry.raw));
      }
    }
    for(const asset of pending.values()){
      if(asset.owners.some(owner=>linkedByOwner.get(owner)?.get(asset.path)===asset.file))continue;
      retained.set(asset.path,uiText("ui.file-or-reference-changed-since-checking"));
      result.warnings.push(uiText("ui.since-the-preview-changed-or-not-part")+': '+asset.path);
      pending.delete(asset.path);
    }
    // Complete the note batch before touching any attachment. If a note
    // fails to move, its attachments (including shared ones) are still live.
    for(const entry of plan.entries){
      await assertCurrent();
      await vnAssertTrashEntry(app,entry,"ui.note-changed-during-deletion-2");
      await moveToTrash(entry.file);
      if(app.vault.getAbstractFileByPath(entry.path))
        throw new Error(uiText("ui.obsidian-couldn-t-delete-the-file-or-folder")+': '+entry.path);
      result.deleted.push(entry.path);
    }
  }catch(error){result.errors.push(error?.message||String(error));}

  if(!result.errors.length && pending.size){
    const changes=[];
    let referencesChanged=false;
    const markChange=file=>{
      if(file instanceof TFolder || (file instanceof TFile && ['md','canvas','base'].includes(file.extension.toLowerCase())))
        referencesChanged=true;
    };
    try{
      for(const event of ['create','modify','delete','rename']){
        if(typeof app.vault.on==='function')changes.push(app.vault.on(event,markChange));
      }
      await assertCurrent();
      const audit=await vnNoteTrashOtherNotesAudit(app,new Set(),[...pending.values()].map(asset=>asset.file));
      for(const asset of pending.values()){
        if(!audit.safe || audit.signature!==plan.signature || referencesChanged ||
           app.vault.getConfig?.('attachmentFolderPath')!==plan.attachmentPreference){
          result.warnings.push(uiText("batchTrash.referencesChanged"));
          break;
        }
        const current=app.vault.getAbstractFileByPath(asset.path);
        if(current!==asset.file || vnNoteTrashFileStamp(current)!==asset.stamp || audit.usage.has(asset.path)){
          retained.set(asset.path,uiText("ui.file-or-reference-changed-since-checking"));
        }else{
          try{
            await moveToTrash(current);
            if(app.vault.getAbstractFileByPath(asset.path))
              throw new Error(uiText("ui.obsidian-couldn-t-delete-the-file-or-folder"));
            result.assets.push(asset.path);
          }catch(error){
            retained.set(asset.path,uiText("ui.deletion-failed"));
            result.warnings.push(`${asset.path}: ${error?.message||error}`);
          }
        }
        pending.delete(asset.path);
      }
    }catch(error){
      result.warnings.push(error?.message||String(error));
    }finally{
      for(const ref of changes)app.vault.offref(ref);
    }
  }
  for(const path of pending.keys())retained.set(path,uiText("ui.verification-not-clear"));
  result.retained=[...retained].map(([path,reason])=>({path,reason}));
  return result;
}
class VnNotesTrashModal extends Modal{
  constructor(app,plugin,paths,onResult,allFiles=false,{localTrash=false}={}){
    super(app);
    this.localTrash=localTrash;
    this.deletion=localTrash
      ? {mode:'local',action:uiText("calendar.trash"),completed:uiText("ui.moved-to-the-obsidian-trash")}
      : nativeDeletion(app);
    this.plugin=plugin;this.paths=[...paths];this.onResult=onResult;this.allFiles=allFiles;this.busy=false;
    this.finished=new Promise(resolve=>{this.finish=resolve;});
  }
  close(){if(!this.busy)super.close();}
  async onOpen(){
    this.modalEl.classList.add('ovn-modal','ovn-notes-trash-modal');const root=this.contentEl;
    const single=this.paths.length===1;
    const fileSelection=this.allFiles && this.paths.some(path=>this.app.vault.getFileByPath(path)?.extension.toLowerCase()!=='md');
    root.append(el('h3','',uiText(this.localTrash ? "calendar.deleteTitle" : fileSelection ? "bases.confirmFileDeletion" : single ? "ui.delete-note" : "ui.delete-selected-notes")));
    const description=this.localTrash
      ? uiText("calendar.deleteConfirm",{title:this.app.vault.getFileByPath(this.paths[0])?.basename||this.paths[0]})
      : uiText(fileSelection ? "bases.fileDeletionWarning" : "ui.the-notes-are-removed-from-the-entire")+this.deletion.destination;
    root.append(el('p','',description));
    if(single)root.append(el('p','ovn-asset-path',this.paths[0]));
    let includeAttachments;
    const status=el('p','',uiText(fileSelection ? "bases.checkingFiles" : "ui.notes-and-related-annexes-shall-be-checked")),inventory=el('details','ovn-folder-scan-section');inventory.append(el('summary','',fileSelection ? uiText("bases.showSelectedFiles",{count:this.paths.length}) : this.paths.length+uiText("ui.show-selected-notes")));
    for(const path of this.paths)inventory.append(el('div','ovn-asset-path',path));
    root.append(status);
    if(!single)root.append(inventory);
    const footer=el('div','ovn-modal-actions'),cancel=el('button','',uiText("calendar.cancel")),confirm=el('button','mod-warning',this.deletion.action);confirm.disabled=true;cancel.onclick=()=>this.close();footer.append(cancel,confirm);root.append(footer);
    try{
      await this.plugin.suiteAssertCurrent?.();
      this.plan=await vnPrepareNotesTrash(this.app,this.paths,this.allFiles,this.localTrash);
      this.plan.deletionMode=this.deletion.mode;
      if(!root.isConnected)return;
      const {entries,assets,retained,warning}=this.plan;
      const updateStatus=()=>{
        const count=includeAttachments?.checked===false?0:assets.length;
        status.textContent=uiText(fileSelection ? "bases.fileDeletionPreview" : "batchTrash.preview",{notes:entries.length,attachments:count,retained:retained.size+assets.length-count});
      };
      if(assets.length){
        if(single&&!this.localTrash){
          const option=el('label','ovn-note-trash-attachments');
          includeAttachments=el('input');
          includeAttachments.type='checkbox';
          includeAttachments.checked=true;
          includeAttachments.addEventListener('change',updateStatus);
          option.append(includeAttachments,el('span','',uiText("batchTrash.includeAttachments")));
          footer.before(option);
        }
        const links=el('details','ovn-folder-scan-section');
        links.append(el('summary','',uiText("ui.view-files-before-deletion")));
        const list=el('div','ovn-folder-scan-section-body');
        for(const asset of assets)list.append(el('div','ovn-asset-path',asset.path));
        links.append(list);
        footer.before(links);
      }
      updateStatus();
      if(warning)footer.before(el('p','ovn-form-error',warning));
      if(this.localTrash && (retained.size||warning)){
        const blocked=el('div','ovn-form-error');
        blocked.append(el('p','',uiText("calendar.deleteAttachmentsBlocked")));
        for(const [path,reason] of retained)blocked.append(el('div','ovn-asset-path',path+' · '+reason));
        footer.before(blocked);
        return;
      }
      confirm.disabled=false;
    }catch(error){status.textContent=uiText("ui.nothing-deleted-yet")+error.message;}
    confirm.onclick=async()=>{
      if(this.busy||!this.plan||confirm.disabled)return;this.busy=true;cancel.disabled=confirm.disabled=true;
      if(includeAttachments)includeAttachments.disabled=true;
      const plan=includeAttachments?.checked===false
        ? {...this.plan, assets:[], retained:new Map([...this.plan.retained,
            ...this.plan.assets.map(asset=>[asset.path,uiText("batchTrash.attachmentsDeselected")])])}
        : this.plan;
      const result=await vnApplyNotesTrash(this.app,plan,()=>this.plugin.suiteAssertCurrent?.());
      this.result=result;
      this.busy=false;
      try{this.onResult?.(result);}catch(error){console.error('[PKM Suite] Papierkorb-Ergebnis anzeigen',error);}
      if(result.errors.length){
        status.textContent=(fileSelection
          ? uiText("bases.fileDeletionFailed",{deleted:result.deleted.length,total:this.plan.entries.length})
          : result.deleted.length+uiText("ui.from")+this.plan.entries.length+uiText("ui.notes-deleted-more-notes-remain"))+result.errors.join(' ');
        if(plan.assets.length)footer.before(el('p','',uiText(fileSelection ? "bases.filesIncomplete" : "batchTrash.notesIncomplete")));
        confirm.hidden=true;cancel.textContent=uiText("dialog.close");cancel.disabled=false;return;
      }
      if(result.warnings.length){
        status.textContent=uiText(fileSelection ? "bases.filesWithWarnings" : "batchTrash.incomplete",{notes:result.deleted.length,attachments:result.assets.length});
        for(const warning of result.warnings)footer.before(el('p','ovn-form-error',warning));
        confirm.hidden=true;cancel.textContent=uiText("dialog.close");cancel.disabled=false;return;
      }
      this.close();
      const completed=fileSelection
        ? uiText("bases.filesDeleted",{count:result.deleted.length,attachments:result.assets.length,action:this.deletion.completed})
        : result.deleted.length+uiText("ui.notes-and")+result.assets.length+uiText("ui.annexes")+this.deletion.completed+'.';
      new Notice(completed+' '+new Set(result.retained.map(x=>x.path)).size+uiText("ui.linked-files-are-retained"));
    };
  }
  onClose(){
    this.contentEl.replaceChildren();
    this.finish(this.result?.deleted.length===this.paths.length);
  }
}

// Weblink files are real Markdown notes. Only a fresh, valid Weblink signature
// permits this dedicated physical-trash action. Ordinary notes and Bases are
// explicitly excluded from batch deletion. No physical assets are bundled.
async function vnWeblinkTrashSnapshot(app, path) {
  const file=app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md')
    throw new Error(uiText("ui.weblink-file-not-found", [path]));
  const text=await vnNoteTrashValidateNote(app,file,path);
  if (!vnParseWeblink(text))
    throw new Error(uiText("ui.no-unchanged-web-link-file", [path]));
  return {file,path,text,stamp:vnNoteTrashFileStamp(file)};
}

class VnWeblinkTrashModal extends Modal {
  constructor(app, plugin, paths) {
    super(app);
    this.plugin=plugin;
    this.paths=uniquePaths(paths);
    this.snapshots=[];
    this.deletion=nativeDeletion(app);
    this.busy=false;
  }
  async onOpen() {
    this.modalEl.classList.add('ovn-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.delete-weblink-files")));
    const summary=el('p','',uiText("ui.check-the-selected-weblink-files"));
    const details=el('div','ovn-asset-summary');
    const error=el('p','ovn-form-error');
    const footer=el('div','ovn-modal-actions');
    const cancel=el('button','',uiText("calendar.cancel"));
    const confirm=el('button','mod-warning',nativeDeletion(this.app).action);
    confirm.disabled=true;
    cancel.addEventListener('click',()=>{if(!this.busy)this.close();});
    footer.append(cancel,confirm);
    this.contentEl.append(summary,details,error,footer);
    try {
      if(!this.paths.length)
        throw new Error(uiText("ui.please-select-at-least-one-web-link"));
      if(nativeDeletion(this.app).mode!==this.deletion.mode)throw Error(uiText("ui.the-deletion-method-has-been-changed-please-open-again"));
      const checked=[];
      for(const path of this.paths) checked.push(await vnWeblinkTrashSnapshot(this.app,path));
      if(!this.contentEl.isConnected)return;
      this.snapshots=checked;
      summary.textContent=uiText(checked.length === 1 ? "ui.delete-one-weblink-file" : "ui.web-link-files-to-delete-using-your", [checked.length]);
      const inventory=el('details','ovn-folder-scan-section');
      inventory.append(el('summary','',uiText("ui.show-files-to-delete", [checked.length])));
      const body=el('div','ovn-folder-scan-section-body ovn-weblink-delete-paths');
      for(const item of checked.slice(0,80))body.append(el('div','ovn-asset-path',item.path));
      if(checked.length>80)body.append(el('div','ovn-asset-hint',uiText("ui.additional-files-selected", {0: (checked.length-80)})));
      inventory.append(body);details.append(inventory);
      confirm.disabled=false;
    } catch(err) {error.textContent=uiText("ui.test-failed")+(err?.message||String(err));}
    confirm.addEventListener('click',async()=>{
      if(this.busy||!this.snapshots.length)return;
      this.busy=true;confirm.disabled=true;cancel.disabled=true;error.textContent='';
      let completed=0;
      try {
        if(nativeDeletion(this.app).mode!==this.deletion.mode)throw Error(uiText("ui.the-deletion-method-has-been-changed-please-open-again"));
        // Validate the entire inventory again BEFORE the first destructive move.
        for(const snap of this.snapshots) {
          const fresh=await vnWeblinkTrashSnapshot(this.app,snap.path);
          if(fresh.file!==snap.file || fresh.text!==snap.text || fresh.stamp!==snap.stamp)
            throw new Error(uiText("ui.file-changed-since-preview", [snap.path]));
        }
        for(const snap of this.snapshots) {
          // The current file may have changed while previous files were moved.
          const fresh=await vnWeblinkTrashSnapshot(this.app,snap.path);
          if(fresh.file!==snap.file || fresh.text!==snap.text || fresh.stamp!==snap.stamp)
            throw new Error(uiText("ui.file-changed-before-moving", [snap.path]));
          await deleteUserFile(this.app,snap.file,this.deletion.mode);
          completed++;
        }
        this.close();
        new Notice(uiText("ui.web-link-files", {0: (completed), 1: (completed===1?'':uiText('grammar.pluralSuffix.en')), 2: (this.deletion.completed)}),7000);
      }catch(err){
        const reason=err?.message||String(err);
        error.textContent=uiText("ui.moved-of", {0: (completed), 1: (this.snapshots.length), 2: (reason)});
        new Notice(uiText("ui.web-link-trash-moved-of", {0: (completed), 1: (this.snapshots.length), 2: (reason)}),10000);
      }finally{this.busy=false;confirm.disabled=false;cancel.disabled=false;}
    });
  }
  onClose(){this.contentEl.replaceChildren();}
}

class MissingLinkRepairPicker extends SuggestModal {
  constructor(app, plugin, entry, owner) {
    super(app);
    this.plugin = plugin;
    this.entry = entry;
    this.owner = owner;
    this.baseLink = String(entry.path).toLowerCase().endsWith('.base');
    this.setPlaceholder(this.baseLink ? uiText("ui.search-substitute-base-by-title-or-path") : uiText("ui.search-for-a-replacement-note-by-title"));
    this.emptyStateText = uiText(this.baseLink ? 'collections.noMatchingBases' : 'collections.noMatchingNotes');
    this.limit = 100;
  }
  getSuggestions(query) {
    const q = String(query).toLocaleLowerCase();
    return (this.baseLink ? this.app.vault.getFiles().filter(vnVtnIsBaseFile) : this.app.vault.getMarkdownFiles())
      .filter((file) => !q || file.path.toLocaleLowerCase().includes(q))
      .sort((a, b) => a.basename.localeCompare(b.basename, 'de'))
      .slice(0, 100);
  }
  renderSuggestion(file, element) {
    element.append(el('div', 'ovn-suggestion-title', file.basename));
    element.append(el('small', 'ovn-suggestion-path', file.path));
  }
  onChooseSuggestion(file) {
    const current = this.app.vault.getAbstractFileByPath(file.path);
    if (!(current instanceof TFile) || current.extension.toLowerCase() !== (this.baseLink ? 'base' : 'md')) {
      new Notice(uiText("ui.the-selected-file-is-no-longer-available"));
      return;
    }
    if (this.plugin.store.replaceNote(this.entry.collectionId, this.entry.path, current.path)) {
      this.plugin.commit();
      new Notice(uiText("ui.link-updated"));
    }
    this.owner.render();
  }
}

// Build the Markdown path from a Vault folder selected in the folder tree.
function newNotePath(folderPath, name) {
  const base = String(name || '').trim();
  if (!base || /[\\/:*?"<>|\u0000-\u001f]/.test(base) || /^\.{1,2}$/.test(base) || base.endsWith('.')) {
    throw new Error(uiText("ui.please-enter-a-valid-notename-without-path-or-special"));
  }
  const filename = /\.md$/i.test(base) ? base : `${base}.md`;
  const folder = String(folderPath || '').replace(/^\/+|\/+$/g, '');
  return folder ? `${folder}/${filename}` : filename;
}

// Keep the folder the user just expanded at the top of the *scrolling tree*,
// not at the top of the modal. Re-rendering a tree with replaceChildren()
// otherwise resets scrollTop and jumps back to the Vault root.
function restoreFolderTreePosition(tree, row, previousScrollTop, alignToTop) {
  if (!row) return;
  const spacer = el('div', 'ovn-folder-scroll-spacer');
  spacer.setAttribute('aria-hidden', 'true');
  tree.append(spacer);
  const paddingTop = parseFloat(getComputedStyle(tree).paddingTop) || 0;
  const targetTop = tree.scrollTop + row.getBoundingClientRect().top
    - tree.getBoundingClientRect().top - tree.clientTop - paddingTop;
  const desiredScrollTop = Math.max(0, alignToTop ? targetTop : previousScrollTop);
  // Near the end of a folder tree there may be insufficient content below the
  // chosen row to scroll it to the top. Add only the necessary, noninteractive
  // trailing space so that even the last nested branch can be aligned.
  const availableScroll = Math.max(0, tree.scrollHeight - tree.clientHeight);
  if (desiredScrollTop > availableScroll) {
    spacer.style.height = `${Math.ceil(desiredScrollTop - availableScroll) + 1}px`;
  }
  tree.scrollTop = desiredScrollTop;
  row.focus({ preventScroll: true });
}

function expandFolderAncestors(expanded, path) {
  expanded.add('');
  while (path) {
    expanded.add(path);
    path = parentFolderOfNote(path);
  }
}

async function createVaultChildFolder(app, parentPath, name) {
  if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.endsWith('.'))
    return {error:uiText('ui.enter-a-valid-folder-name')};
  const {vault} = app;
  const getParent = () => parentPath ? vault.getAbstractFileByPath(parentPath) : vault.getRoot();
  const parent = getParent();
  if (!(parent instanceof TFolder)) return {error:uiText('ui.the-parent-folder-is-no-longer-available')};
  const path = parentPath ? `${parentPath}/${name}` : name;
  if ((parent.children || []).some(child => child.name.toLocaleLowerCase() === name.toLocaleLowerCase()) ||
      vault.getAbstractFileByPath(path))
    return {error:uiText('ui.a-file-or-folder-with-this-name')};
  if (await vault.adapter.exists(path)) return {error:uiText('ui.this-folder-name-is-already-taken-on')};
  if (getParent() !== parent) return {error:uiText('ui.the-parent-folder-changed')};
  await vault.createFolder(path);
  if (!(vault.getAbstractFileByPath(path) instanceof TFolder))
    return {error:uiText('ui.the-folder-was-created-but-could-not')};
  return {path};
}

// Edit the *source configuration* of a collection, not its actual vault
// folders or Markdown files. Both manual links and the VN trash are untouched.
// A single native list-property filter in 0.1.36. Stored criteria are separate
// from manual links and folder sources. No markdown file is ever changed here.
// One query per collection. Different list-Properties are AND-ed; the selected
// values within a single field are OR-ed. Filters only read frontmatter.
// Source forms retain their draft until the real save has succeeded. Check
// sync before mutating, serialize these forms, and roll back only our own
// unchanged source fields on failure (never another concurrent local edit).
function vnSaveCollectionSource(modal,change,{createCollection=false}={}){
  if(modal.sourceSaving)return Promise.resolve(false);
  modal.sourceSaving=true;
  const plugin=modal.plugin;
  const operation=(plugin.sourceSaveQueue||Promise.resolve()).catch(()=>{}).then(async()=>{
    let slots=[], undoCreation;
    try{
      await plugin.suiteAssertCurrent?.();
      const data=plugin.store.data,collection=plugin.store.get(modal.collectionId);
      if(!collection||collection.kind!=='collection')throw Error(uiText("ui.the-collection-no-longer-exists"));
      const targets=[[data,'propertyFields'],[data,'trash'],[plugin.store,'lastTrashId'],[collection,'source'],[collection,'cardOrder']];
      if(createCollection)targets.push([data,'expanded'],[data,'selectedId']);
      slots=targets.map(([object,key])=>({object,key,before:JSON.stringify(object[key])}));
      try{undoCreation=change(plugin.store);}
      finally{for(const slot of slots)slot.after=JSON.stringify(slot.object[slot.key]);}
      await plugin.persist(true);
      // Rendering is no longer part of the write transaction. A view failure
      // must not roll back memory after canonical settings already committed.
      try{plugin.commit({persist:false});}catch(error){console.error('[Visual Navigator] Gespeicherte Quellen anzeigen:',error);}
      return true;
    }catch(error){
      if(createCollection)undoCreation?.();
      for(const slot of slots)if(slot.before!==slot.after&&JSON.stringify(slot.object[slot.key])===slot.after){if(slot.before===undefined)delete slot.object[slot.key];else slot.object[slot.key]=JSON.parse(slot.before);}
      if(modal.error){modal.error.replaceChildren(el('span','',uiText("ui.changes-not-saved")+error.message));
        if(plugin.suiteSyncBlocked&&typeof plugin.openSuiteSyncDialog==='function'){const review=el('button','',uiText("ui.view-pkm-settings"));review.type='button';review.onclick=()=>plugin.openSuiteSyncDialog();modal.error.append(review);}}
      return false;
    }
  }).finally(()=>{modal.sourceSaving=false;});
  plugin.sourceSaveQueue=operation;return operation;
}
class PropertyFilterModal extends Modal {
  constructor(app, plugin, collectionId) {
    super(app);
    this.plugin = plugin;
    this.collectionId = collectionId;
    const saved = ovnBindCategoryFilters(app,collectionPropertyFilters(plugin.store.get(collectionId)));
    this.conditions = (saved.length ? saved : [{property:normalizeQuerySelectableFields(plugin.store.data.querySelectableFields)?.[0] || plugin.store.data.propertyFields?.[0] || '',values:[]}])
      .map(rule => ({property:rule.property,values:new Set(rule.values || []),
        cmCatRefs: new Map((rule.cmCatRefs || []).filter(ovnValidCatRef).map(ref=>[ref.id,{...ref}])),
        cmSubRefs: new Map((rule.cmSubRefs || []).filter(ovnValidSubRef).map(r=>[r.id,{...r}])),
        operator:normalizeFilterOperator(rule.operator),includeMissing:rule.includeMissing === true,query:''}));
    const current = plugin.store.get(collectionId);
    this.poolMode=collectionFolderSources(current).length?'sources':'vault';
    this.suggestions = {fields:[],values:new Map()};
    this.categoryDraft=vnCategoryApi(app)?.createCategoryDraft?.()||null;
    this.newCategoryInputs={};this.newCategoryOpen=null;
    const catalog = ovnFilterCatalog(app);
    const restored = ovnRestoreCompactCategoryState(this.conditions,catalog);
    // A legacy SUB name-only query needs explicit, unambiguous resolution to
    // the current CM ID before entering compact mode. Never discard its values.
    this.cmMode = !!catalog && (!saved.length || ((catalog.identityMode==='names-v1'||saved.some(rule=>rule.property==='CAT'))
      && saved.every(rule=>rule.property==='CAT'||rule.property==='SUB') && !!restored));
    this.cmCats = this.cmMode ? restored.cats : new Set(this.conditions.find(rule=>rule.property==='CAT' && rule.operator==='contains')?.values || []);
    this.cmSubs = this.cmMode ? restored.subs : new Map(this.conditions.find(rule=>rule.property==='SUB' && rule.operator==='contains')?.cmSubRefs || []);
    this.cmLegacyUpgrade = this.cmMode && restored.upgraded;
    if (this.cmMode) this.conditions = ovnComposeCategoryQuery(this.conditions,this.cmCats,this.cmSubs,this.cmCatalog || catalog);
  }
  selectableFields() {
    const discovered=this.cmCatalog ? [...this.suggestions.fields,'CAT','SUB'] : this.suggestions.fields;
    return querySelectableFields(discovered, this.plugin.store.data.querySelectableFields);
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-filter-modal');
    this.installShell();this.render();this.fetchSuggestions();
  }
  installShell() {
    this.shellCleanup?.();
    const modal=this.modalEl,doc=modal.ownerDocument,win=doc.defaultView;
    const nativeHeader=this.titleEl?.parentElement;
    this.filterHeader=nativeHeader?.parentElement===modal?nativeHeader:el('div');
    this.filterHeader.classList.add('ovn-filter-header');
    this.filterTitle=this.titleEl||el('h3');this.filterTitle.classList.add('ovn-filter-title');
    if(this.filterTitle.parentElement!==this.filterHeader)this.filterHeader.append(this.filterTitle);
    if(!this.filterHeader.parentElement)modal.insertBefore(this.filterHeader,this.contentEl);
    this.filterFooter=el('div','ovn-filter-footer');modal.append(this.filterFooter);
    this.contentEl.classList.add('ovn-filter-body');
    let addedClose=null;
    const nativeClose=modal.querySelector('.modal-close-button')||[...modal.querySelectorAll('.modal-header-button')].find(button=>button.querySelector('svg.lucide-x'));
    if(!nativeClose){
      addedClose=el('button','modal-close-button','×');addedClose.type='button';addedClose.setAttribute('aria-label',uiText("ui.close-dialog"));addedClose.onclick=()=>this.close();modal.append(addedClose);
    }
    const closeTarget=nativeClose||addedClose;closeTarget.classList.add('ovn-filter-close');
    let drag=null,x=0,y=0;
    const move=(dx,dy)=>{const r=modal.getBoundingClientRect();x+=Math.max(-r.left,Math.min(dx,win.innerWidth-r.right));y+=Math.max(-r.top,Math.min(dy,win.innerHeight-r.bottom));modal.style.translate=`${x}px ${y}px`;};
    const stop=()=>{drag=null;this.filterHeader.classList.remove('is-dragging');};
    const down=event=>{
      if(event.button!==0||event.target.closest('button,input,select,textarea,a,.clickable-icon,[role=button]'))return;
      event.preventDefault();drag={id:event.pointerId,x:event.clientX,y:event.clientY};
      this.filterHeader.setPointerCapture?.(event.pointerId);this.filterHeader.classList.add('is-dragging');
    };
    const pointer=event=>{if(!drag||drag.id!==event.pointerId)return;move(event.clientX-drag.x,event.clientY-drag.y);drag.x=event.clientX;drag.y=event.clientY;};
    const up=event=>{if(drag?.id===event.pointerId)stop();};
    const resize=()=>move(0,0);
    this.filterHeader.addEventListener('pointerdown',down);doc.addEventListener('pointermove',pointer);doc.addEventListener('pointerup',up);doc.addEventListener('pointercancel',up);win.addEventListener('resize',resize);
    this.shellCleanup=()=>{stop();this.filterHeader.removeEventListener('pointerdown',down);doc.removeEventListener('pointermove',pointer);doc.removeEventListener('pointerup',up);doc.removeEventListener('pointercancel',up);win.removeEventListener('resize',resize);if(this.filterHeader!==nativeHeader)this.filterHeader.remove();this.filterFooter.remove();closeTarget.classList.remove('ovn-filter-close');addedClose?.remove();modal.style.removeProperty('translate');this.shellCleanup=null;};
  }
  onClose() { this.shellCleanup?.();this.contentEl.replaceChildren(); }
  async fetchSuggestions() {
    try {
      const suggestions = await collectVaultPropertySuggestions(this.app, [], this.plugin.store.data.propertyFields);
      if (!this.contentEl.isConnected) return;
      // Filter suggestions only reflect list values actually used in note YAML.
      // Existing selected (possibly now unused) filter values stay visible as chips.
      this.suggestions = suggestions;
      // The compact catalogue does not need per-note value suggestions.
      // Avoid a second DOM rebuild shortly after opening the modal.
      if (this.cmMode) return;
      if (this.conditions.length === 1 && !this.conditions[0].property)
        this.conditions[0].property = this.selectableFields()[0] || '';
      this.render();
    } catch (error) { console.warn('[Visual Navigator] Eigenschaftsvorschläge fehlen:', error); }
  }
  normalizedDraft() {
    const entries = this.conditions.map(rule => ({property:rule.property.trim(),values:[...rule.values],
      cmSubRefs: [...(rule.cmSubRefs || new Map()).values()],
      cmCatRefs: [...(rule.cmCatRefs || new Map()).values()],
      operator:rule.operator,includeMissing:rule.includeMissing}));
    const normalized = normalizePropertyFilters(entries);
    return normalized.length === entries.length && entries.length >= 1 ? normalized : [];
  }
  render() {
    if(!this.filterFooter?.isConnected)this.installShell();
    this.contentEl.replaceChildren();this.filterFooter.replaceChildren();
    this.cmCatalog = this.categoryDraft?vnCategoryApi(this.app).categoryDraftCatalog(this.categoryDraft):ovnFilterCatalog(this.app);
    this.cmSubRefreshers = [];
    const collection = this.plugin.store.get(this.collectionId);
    if (!collection || collection.kind !== 'collection') {
      this.contentEl.append(el('p','',uiText("ui.this-collection-no-longer-exists")));
      return;
    }
    this.filterTitle.textContent=this.cmMode?uiText("ui.filter-notes-by-category"):uiText("ui.filter-notes-by-characteristics");
    if(collection.source.paths.length){
      this.contentEl.append(el('p','ovn-source-hint',uiText("ui.this-collection-contains-individual-links-property-filters")));
      const manage=el('button','',uiText("ui.manage-links"));manage.type='button';manage.onclick=()=>new NotePicker(this.app,this.plugin,collection.id,true).open();
      const close=el('button','',uiText("dialog.close"));close.type='button';close.onclick=()=>this.close();this.contentEl.append(manage,close);return;
    }

    this.poolMode=collectionFolderSources(collection).length?'sources':'vault';
    const poolBox = el('section', 'ovn-filter-pool');
    poolBox.append(el('h4','ovn-field-label',uiText("ui.data-area")),this.renderSourceSummary(collection));
    this.contentEl.append(poolBox);
    // The CAT/SUB editor is one coherent view. Do not expose a second,
    // overlapping "advanced" mode here. Legacy non-CAT queries retain their
    // existing editor, so opening/saving a filter cannot silently drop them.
    if (!this.cmCatalog) this.cmMode = false;
    const active = collectionPropertyFilters(collection);
    // Show SAVED criteria independently of the editable draft. After applying
    // changes, update this summary in place instead of closing the dialog.
    const unresolved=normalizePropertyFilters(this.conditions.map(rule=>({property:rule.property,operator:rule.operator,values:[...rule.values],cmCatRefs:[...(rule.cmCatRefs||new Map()).values()],cmSubRefs:[...(rule.cmSubRefs||new Map()).values()]}))).some(rule=>
      rule.property==='CAT' && this.cmCatalog && ((rule.cmCatRefs||[]).some(ref=>!this.cmCatalog.categories.some(cat=>cat.id===ref.id)) ||
      (rule.values||[]).some(name=>!(rule.cmCatRefs||[]).some(ref=>ref.name===name) && !this.cmCatalog.categories.some(cat=>cat.name===name))));
    if(unresolved)this.contentEl.append(el('p','ovn-property-warning',uiText("ui.a-stored-category-can-no-longer-be")));
    this.activeQueryHost = el('div','ovn-filter-active-host');
    this.contentEl.append(this.activeQueryHost);
    this.renderActiveQuery();
    this.rulesEl = el('div','ovn-filter-rules');
    if (this.cmMode && this.cmCatalog) {
      this.renderCmChooser(this.rulesEl);
    } else {
      this.conditions.forEach((rule,i)=>{
        if (i) this.rulesEl.append(el('div','ovn-filter-join','UND'));
        this.rulesEl.append(this.renderCondition(rule,i));
      });
      const add = el('button','ovn-filter-add-rule',uiText("ui.add-another-condition")); add.type='button';
      add.disabled = this.conditions.length >= 20;
      add.addEventListener('click',()=>{
        if (this.conditions.length >= 20) return;
        const used = new Set(this.conditions.map(x=>x.property.toLocaleLowerCase()));
        const field = this.selectableFields().find(x=>!used.has(x.toLocaleLowerCase())) || '';
        this.conditions.push({property:field,values:new Set(),cmSubRefs:new Map(),operator:'contains',includeMissing:false,query:''});
        this.render();
      });
      this.rulesEl.append(add);
    }
    this.contentEl.append(this.rulesEl);
    this.error = el('p','ovn-form-error'); this.error.setAttribute('role','alert');
    this.savedStatus = el('p','ovn-filter-save-status'); this.savedStatus.setAttribute('role','status');
    const footer = el('div','ovn-modal-actions');
    const close = el('button','',uiText("dialog.close")); close.type='button'; close.addEventListener('click',()=>this.close());
    this.save = el('button','mod-cta',this.cmMode || active.length?uiText("ui.update-filter"):uiText("ui.storage-of-filters"));
    this.save.type='button'; this.save.addEventListener('click',()=>this.saveFilter());
    footer.append(close,this.save);
    this.filterFooter.append(this.error,this.savedStatus,footer);
    this.refreshHits();
  }
  // The source is selected in the collection's folder/link controls.
  renderSourceSummary(collection) {
    const paths=collectionFolderSources(collection).map(source=>source.path||'Vault-Hauptordner');
    return el('div','ovn-filter-source-summary',paths.length?uiText("ui.selected-folders")+paths.join(', '):uiText("ui.entire-vault-without-globally-excluded-folders"));
  }
  syncCmChooser() {
    if(this.cmCatalog?.identityMode!=='names-v1')this.cmSubs = new Map([...this.cmSubs].filter(([,ref])=>this.cmCats.has(ref.cat)));
    this.conditions = ovnComposeCategoryQuery(this.conditions,this.cmCats,this.cmSubs,this.cmCatalog);
    // The summary is the CURRENT selection, not a stale saved snapshot.
    // Persist the selection only when the user presses "Filter aktualisieren".
    this.renderActiveQuery();
    this.refreshHits();
  }
  renderCategoryCreation(pane,tools,key) {
    if(!this.categoryDraft)return;
    const placeholder=uiText(key === 'CAT' ? 'ui.new-main-category' : 'ui.new-subcategory');
    const button=el('button','cmgr-small-add',uiText("ui.new"));button.type='button';
    button.setAttribute('aria-label',uiText(key === 'CAT' ? 'ui.creating-a-new-main-category' : 'ui.create-a-new-subcategory'));button.onclick=()=>{
      this.newCategoryOpen=this.newCategoryOpen===key?null:key;this.render();
      const input=this.contentEl.querySelector('.ovn-filter-new-category input');
      if(input){input.scrollIntoView({block:'nearest'});input.focus({preventScroll:true});}
    };tools.append(button);
    if(this.newCategoryOpen!==key)return;
    const row=el('div','cmgr-add-row ovn-filter-new-category');
    const input=el('input','ovn-text-input');input.type='text';input.maxLength=160;input.placeholder=placeholder;input.value=this.newCategoryInputs[key]||'';
    input.oninput=()=>{this.newCategoryInputs[key]=input.value;};
    const create=()=>{
      if(!input.value.trim())return;
      try {
        const api=vnCategoryApi(this.app),value=api.addCategoryDraftValue(this.categoryDraft,key,input.value,[...this.cmCats]);
        if(key==='CAT')this.cmCats.add(value.name);
        else this.cmSubs.set(value.id,{id:value.id,name:value.name,cat:this.cmCats.size===1?[...this.cmCats][0]:uiText("ui.more-sub-values")});
        this.cmCatalog=api.categoryDraftCatalog(this.categoryDraft);delete this.newCategoryInputs[key];this.newCategoryOpen=null;
        this.syncCmChooser();this.render();
      }catch(error){this.error.textContent=error?.message||String(error);}
    };
    input.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();create();}};
    const submit=el('button','',uiText("ui.settling"));submit.type='button';submit.onclick=create;row.append(input,submit);pane.append(row);
  }
  renderCmChooser(target) {
    const card = el('section','ovn-filter-cm-chooser');
    card.append(el('h4','ovn-filter-cm-chooser-title',uiText("ui.editing-filters")));
    card.append(el('p','ovn-filter-hint',uiText("ui.select-main-categories-cat-and-subcategories-sub")));
    const columns=el('div','ovn-filter-cm-columns');
    const left=el('div','ovn-filter-cm-pane');
    const right=el('div','ovn-filter-cm-pane');
    const catHead=el('strong','ovn-filter-cm-pane-title',uiText("ui.categories-cat"));
    const subHead=el('strong','ovn-filter-cm-pane-title',uiText("ui.subcategories-sub"));
    const catSearch=el('input','ovn-text-input');catSearch.type='search';catSearch.placeholder=uiText("ui.search-cat");
    catSearch.setAttribute('aria-label',uiText("ui.search-categories"));
    const subSearch=el('input','ovn-text-input');subSearch.type='search';subSearch.placeholder=uiText("ui.search-sub");
    subSearch.setAttribute('aria-label',uiText("ui.search-subcategories"));
    const catList=el('div','ovn-filter-cm-values');catList.setAttribute('aria-label',uiText("ui.categories"));
    const subList=el('div','ovn-filter-cm-values');subList.setAttribute('aria-label',uiText("ui.subcategories"));
    const catCount=el('small','ovn-filter-cm-count');
    const subCount=el('small','ovn-filter-cm-count');
    const cats=(this.cmCatalog.categories||[]).slice().sort((a,b)=>a.name.localeCompare(b.name,'de'));
    if(this.cmCatalog.identityMode==='names-v1'){const toggle=el('button','ovn-filter-all-subs',this.cmShowAllSubs?uiText("ui.associated-displays"):uiText("ui.show-all-of-them"));toggle.type='button';toggle.onclick=()=>{this.cmShowAllSubs=!this.cmShowAllSubs;toggle.textContent=this.cmShowAllSubs?uiText("ui.associated-displays"):uiText("ui.show-all-of-them");showSubs();};subHead.append(toggle);}
    const showSubs=()=>{
      subList.replaceChildren();
      const selected=this.cmCatalog.identityMode==='names-v1'?(vnCategoryApi(this.app)?.groupSubsForSelection?.(this.cmCatalog,[...this.cmCats],[...this.cmSubs.keys()],this.cmShowAllSubs)||cats.filter(cat=>this.cmCats.has(cat.name))):cats.filter(cat=>this.cmCats.has(cat.name));
      let total=0;
      for(const cat of selected){
        const match=(cat.subs||[]).slice().sort((a,b)=>a.name.localeCompare(b.name,'de'))
          .filter(sub=>sub.name.toLocaleLowerCase('de').includes(subSearch.value.toLocaleLowerCase('de')));
        if(!match.length)continue;
        const group=el('div','ovn-filter-cm-value-group');
        group.append(el('div','ovn-filter-cm-value-group-title',`${cat.name} · ${cat.subs.length} SUB`));
        for(const sub of match){
          total++;
          const row=el('label','ovn-filter-option');
          const checkbox=el('input');checkbox.type='checkbox';checkbox.checked=this.cmSubs.has(sub.id);
          checkbox.setAttribute('aria-label',this.cmCatalog.identityMode==='names-v1'?'SUB: '+sub.name:uiText("ui.under", {0: (sub.name), 1: (cat.name)}));
          checkbox.addEventListener('change',()=>{
            if(checkbox.checked && this.cmSubs.size>=100){checkbox.checked=false;return;}
            if(checkbox.checked)this.cmSubs.set(sub.id,{id:sub.id,name:sub.name,cat:cat.name});
            else this.cmSubs.delete(sub.id);
            this.syncCmChooser();
            subCount.textContent=uiText("ui.sub-selected", {0: (this.cmSubs.size)});
          });
          row.append(checkbox,el('span','',sub.name));group.append(row);
        }
        subList.append(group);
      }
      if(!selected.length)subList.append(el('div','ovn-filter-empty',uiText("ui.first-on-the-left-select-at-least")));
      else if(!total)subList.append(el('div','ovn-filter-empty',uiText("ui.no-suitable-subcategories")));
      subCount.textContent=uiText("ui.sub-selected", {0: (this.cmSubs.size)});
    };
    const showCats=()=>{
      catList.replaceChildren();
      for(const cat of cats){
        if(!cat.name.toLocaleLowerCase('de').includes(catSearch.value.toLocaleLowerCase('de')))continue;
        const row=el('label','ovn-filter-option');const checkbox=el('input');checkbox.type='checkbox';
        checkbox.checked=this.cmCats.has(cat.name);
        checkbox.setAttribute('aria-label',cat.name);
        checkbox.addEventListener('change',()=>{
          if(checkbox.checked && this.cmCats.size>=100){checkbox.checked=false;return;}
          if(checkbox.checked)this.cmCats.add(cat.name);else this.cmCats.delete(cat.name);
          this.syncCmChooser();catCount.textContent=uiText("ui.cat-selected", {0: (this.cmCats.size)});
          showSubs();
        });
        row.append(checkbox,el('span','',`${cat.name} (${(cat.subs||[]).length})`));catList.append(row);
      }
      if(!catList.children.length)catList.append(el('span','ovn-filter-empty',uiText("ui.no-suitable-main-categories")));
    };
    catSearch.addEventListener('input',showCats);subSearch.addEventListener('input',showSubs);
    const catTools=el('div','cmgr-pane-tools ovn-filter-category-tools');catTools.append(catSearch);
    const subTools=el('div','cmgr-pane-tools ovn-filter-category-tools');subTools.append(subSearch);
    left.append(catHead,catTools);this.renderCategoryCreation(left,catTools,'CAT');left.append(catList,catCount);
    right.append(subHead,subTools);this.renderCategoryCreation(right,subTools,'SUB');right.append(subList,subCount);
    columns.append(left,right);card.append(columns);
    catCount.textContent=uiText("ui.cat-selected", {0: (this.cmCats.size)});
    showCats();showSubs();target.append(card);
  }
  // An empty compact CAT/SUB selection means NO filter. It is a valid
  // selection and must remain saveable even if the previous query had values.
  // Removing it restores the ordinary manual/folder source pool.
  async clearCategoryFilter(statusText = uiText("ui.filter-removed")) {
    this.savedStatus.textContent='';
    if(!await vnSaveCollectionSource(this,store=>{
      if(collectionPropertyFilters(store.get(this.collectionId)).length&&!store.removePropertyFilter(this.collectionId))throw Error(uiText("ui.the-filter-could-not-be-removed"));
    }))return false;
    this.cmCats.clear();this.cmSubs.clear();this.conditions=[];
    this.poolMode='sources';this.render();
    this.savedStatus.textContent=statusText;return true;
  }
  renderActiveQuery() {
    if (!this.activeQueryHost) return;
    this.activeQueryHost.replaceChildren();
    const collection = this.plugin.store.get(this.collectionId);
    const active = collectionPropertyFilters(collection);
    if (!this.cmMode && !active.length) return;
    const panel = el('section','ovn-filter-active');
    const top = el('div','ovn-filter-active-top');
    top.append(el('h4','ovn-filter-active-heading',uiText("ui.current-filter")));
    const details = el('div','ovn-filter-active-conditions');
    const addDetail = (item, name, value) => {
      const line = el('div','ovn-filter-active-detail');
      line.append(el('span','ovn-filter-active-key',`${name}:`),
        el('span','ovn-filter-active-value',value || '–'));
      item.append(line);
    };
    if (this.cmMode) {
      // Always show both CAT and SUB, including an explicit dash for empty
      // selections. Draft selections immediately update the summary.
      addDetail(details,'CAT',[...this.cmCats].join(', ') || '–');
      addDetail(details,'SUB',[...this.cmSubs.values()].map(ref=>this.cmCatalog?.identityMode==='names-v1'?ref.name:`${ref.name} (${ref.cat})`).join(', ') || '–');
    } else {
      active.forEach((rule,index) => {
        if (index) details.append(el('div','ovn-filter-active-join','UND'));
        const card=el('div','ovn-filter-active-condition');
        card.append(el('strong','ovn-filter-active-condition-heading',uiText("ui.condition", {0: (index+1)})));
        const operator=normalizeFilterOperator(rule.operator);
        if (operator !== 'no_properties') addDetail(card,uiText("ui.properties-2"),rule.property);
        if (filterNeedsValues(operator)) { const shown=ovnFilterDisplayedValues(rule); addDetail(card,shown.length===1?uiText("ui.value"):uiText("ui.values"),shown.join(uiText("collections.filterOr"))); }
        addDetail(card,uiText("ui.conditions"),PROPERTY_OPERATOR_LABELS.find(([value])=>value===operator)?.[1] || operator);
        if (operator === 'not_contains' && rule.includeMissing)
          addDetail(card,uiText("ui.missing-property"),uiText("ui.includes"));
        details.append(card);
      });
    }
    // Never show "Filter entfernen" for an already empty CAT/SUB selection.
    const hasSelectedValues = this.cmMode ? this.cmCats.size > 0 || this.cmSubs.size > 0 : active.length > 0;
    if (hasSelectedValues) {
      const remove = el('button','ovn-filter-active-remove',uiText("ui.remove-the-filter"));
      remove.type='button';
      remove.addEventListener('click',()=> new ConfirmDialog(this.app,uiText("ui.remove-filter"),
        this.cmMode
          ? uiText("ui.remove-the-filter-from-the-collection-this", {0: (collection.name)})
          : uiText("ui.remove-the-filter-from-after-that-the", {0: (collection.name)}),
        async()=>{
          const compact=this.cmMode;
          if(await this.clearCategoryFilter()&&!compact)this.close();
        },uiText("ui.remove-filter-2")).open());
      top.append(remove);
    }
    panel.append(top,details);
    this.activeQueryHost.append(panel);
  }
  renderCondition(rule,index) {
    const card = el('div','ovn-filter-rule');
    const title = el('div','ovn-filter-rule-title');
    title.append(el('strong','',uiText("ui.condition", {0: (index+1)})));
    if (this.conditions.length > 1) {
      const remove = el('button','',uiText("ui.removal")); remove.type='button';
      remove.addEventListener('click',()=>{this.conditions.splice(index,1);this.render();});
      title.append(remove);
    }
    card.append(title);
    const comparison = el('div','ovn-filter-comparison');
    const operatorLabel = el('label','ovn-field-label',uiText("ui.select-type-of-filter"));
    const operatorSelect = el('select','ovn-filter-operator');
    operatorSelect.id=`ovn-filter-operator-${makeId()}`;
    operatorLabel.htmlFor=operatorSelect.id;
    operatorSelect.setAttribute('aria-label',uiText("ui.choose-the-type-for-condition", {0: (index+1)}));
    for (const [value,label] of PROPERTY_OPERATOR_LABELS) {
      const option=el('option','',label); option.value=value; operatorSelect.append(option);
    }
    operatorSelect.value=rule.operator || 'contains';
    operatorSelect.addEventListener('change',()=>{rule.operator=operatorSelect.value;this.render();});
    comparison.append(operatorLabel,operatorSelect);
    if (rule.operator === 'no_properties') { card.append(comparison); return card; }
    const fieldLabel = el('label','ovn-field-label',uiText("ui.selecting-the-property"));
    const fieldRow = el('div','ovn-filter-field-row');
    const input = el('input','ovn-text-input'); input.type='text'; input.maxLength=80; input.autocomplete='off';
    input.value=rule.property; input.placeholder=uiText("ui.property-name-e-g-cat");
    const restricted = this.plugin.store.data.querySelectableFields !== null;
    // The picker is authoritative in restricted mode. Existing fields stay
    // visible even if the allowlist was changed after saving a query.
    input.readOnly = restricted;
    if (restricted) input.title=uiText("ui.choose-a-property-using-select");
    input.id=`ovn-filter-rule-${makeId()}`;fieldLabel.htmlFor=input.id;
    input.addEventListener('change',()=>{
      const newField=input.value.trim();
      if (rule.property !== newField) {rule.property=newField;rule.values.clear();rule.cmSubRefs?.clear();rule.cmCatRefs?.clear();rule.query='';this.render();}
    });
    const picker=el('div','ovn-filter-field-picker');
    const select=el('select','ovn-filter-field-select');
    select.setAttribute('aria-label',uiText("ui.select-a-property-for-condition", {0: (index+1)}));
    const blank=el('option','',uiText("ui.select"));blank.value='';select.append(blank);
    const fields=[...new Set([...this.selectableFields(),rule.property].filter(validPropertyName))]
      .sort((a,b)=>a.localeCompare(b,'de'));
    for (const name of fields) {const option=el('option','',name);option.value=name;select.append(option);}
    select.value='';
    select.addEventListener('change',()=>{
      if (select.value && rule.property!==select.value){rule.property=select.value;rule.values.clear();rule.cmSubRefs?.clear();rule.cmCatRefs?.clear();rule.query='';this.render();}
    });
    const pickerLabel=el('span','ovn-filter-field-picker-caption',uiText("ui.select"));
    pickerLabel.setAttribute('aria-hidden','true');
    picker.append(pickerLabel,select);
    fieldRow.append(input,picker);card.append(fieldLabel,fieldRow);
    card.append(comparison);
    if (!filterNeedsValues(rule.operator)) return card;
    card.append(el('label','ovn-field-label',uiText("ui.select-values-of-the-property")));
    const search=el('input','ovn-text-input');search.type='search';search.value=rule.query;
    search.placeholder=uiText("ui.search-values");search.setAttribute('aria-label',uiText("ui.search-values-for-condition", {0: (index+1)}));
    const list=el('div','ovn-filter-options');
    if (this.cmCatalog && (rule.property === 'CAT' || rule.property === 'SUB')) {
      const selectedLabel=el('div','ovn-field-label',uiText("ui.selected-values"));
      const selectedArea=el('div','ovn-filter-selected');
      const note=el('small','ovn-filter-catalog-note',rule.property==='CAT'
        ? uiText("ui.all-cat-values-from-the-category-catalogue")
        : uiText("ui.sub-grouped-by-cat-multiple-selection-with"));
      const refs=rule.cmSubRefs || (rule.cmSubRefs=new Map());
      const selectedCatCondition=()=>this.conditions.find(r=>r.property==='CAT' && r.operator==='contains');
      const redraw=()=>{
        list.replaceChildren();selectedArea.replaceChildren();
        if (rule.property==='SUB') {
          const catRule=selectedCatCondition();
          const allowed=ovnFilterCategorySubs(this.cmCatalog,catRule?.values,!!catRule);
          for(const cat of allowed){
            const group=el('div','ovn-filter-cm-group');
            group.append(el('strong','ovn-filter-cm-heading',`${cat.name} · ${cat.subs.length} SUB`));
            let shown=0;
            for(const sub of (cat.subs || []).slice().sort((a,b)=>a.name.localeCompare(b.name,'de'))){
              if(!sub.name.toLocaleLowerCase('de').includes(rule.query.toLocaleLowerCase('de')))continue;
              const row=el('label','ovn-filter-option');const c=el('input');c.type='checkbox';c.checked=refs.has(sub.id);
              c.addEventListener('change',()=>{
                if(c.checked && (refs.size+rule.values.size)>=100){c.checked=false;this.error.textContent=uiText("ui.up-to-100-values-per-condition");return;}
                if(c.checked)refs.set(sub.id,{id:sub.id,name:sub.name,cat:cat.name});else refs.delete(sub.id);
                redraw();this.refreshHits();
              });
              row.append(c,el('span','',sub.name));group.append(row);shown++;
            }
            if(shown)list.append(group);
          }
          if(!allowed.length)list.append(el('small','ovn-filter-empty',uiText("ui.first-select-cat-values-in-the-cat")));
          else if(!list.children.length)list.append(el('small','ovn-filter-empty',uiText("ui.no-matching-sub-values")));
        }else{
          const cats=(this.cmCatalog.categories||[]).slice().sort((a,b)=>a.name.localeCompare(b.name,'de'));
          for(const cat of cats){
            if(!cat.name.toLocaleLowerCase('de').includes(rule.query.toLocaleLowerCase('de')))continue;
            const row=el('label','ovn-filter-option');const c=el('input');c.type='checkbox';c.checked=rule.values.has(cat.name);
            c.addEventListener('change',()=>{
              if(c.checked && rule.values.size>=100){c.checked=false;this.error.textContent=uiText("ui.up-to-100-values-per-condition");return;}
              if(c.checked){rule.values.add(cat.name);if(!rule.cmCatRefs)rule.cmCatRefs=new Map();rule.cmCatRefs.set(cat.id,{id:cat.id,name:cat.name});}else ovnDropCategoryValue(rule,cat.name);
              ovnFilterPruneSubs(this.conditions); for(const redrawSub of this.cmSubRefreshers)redrawSub();
              redraw();this.refreshHits();
            });
            row.append(c,el('span','',`${cat.name} (${(cat.subs||[]).length})`));list.append(row);
          }
          if(!list.children.length)list.append(el('small','ovn-filter-empty',uiText("ui.no-matching-cat-values")));
        }
        list.classList.toggle('ovn-filter-options-grouped',list.firstElementChild?.classList.contains('ovn-filter-cm-group')===true);
        for(const name of rule.values){
          const chip=el('span','ovn-filter-chip',name);const x=el('button','','×');x.type='button';x.setAttribute('aria-label',uiText("ui.deselect", {0: (name)}));
          x.addEventListener('click',()=>{ovnDropCategoryValue(rule,name);if(rule.property==='CAT')ovnFilterPruneSubs(this.conditions); for(const redrawSub of this.cmSubRefreshers)redrawSub();redraw();this.refreshHits();});
          chip.append(x);selectedArea.append(chip);
        }
        for(const ref of refs.values()){
          const chip=el('span','ovn-filter-chip',`${ref.name} (${ref.cat})`);const x=el('button','','×');x.type='button';
          x.setAttribute('aria-label',uiText("ui.deselect-from", {0: (ref.name), 1: (ref.cat)}));
          x.addEventListener('click',()=>{refs.delete(ref.id);redraw();this.refreshHits();});chip.append(x);selectedArea.append(chip);
        }
        if(!selectedArea.children.length)selectedArea.append(el('span','ovn-filter-empty',uiText("ui.no-values-selected-yet")));
      };
      if(rule.property==='SUB')this.cmSubRefreshers.push(redraw);
      search.addEventListener('input',()=>{rule.query=search.value;redraw();});
      card.append(note,search,list,selectedLabel,selectedArea);
      if (rule.operator === 'not_contains') {
        const option=el('label','ovn-filter-pool-option ovn-filter-include-missing');
        const checkbox=el('input');checkbox.type='checkbox';checkbox.checked=rule.includeMissing;
        checkbox.addEventListener('change',()=>{rule.includeMissing=checkbox.checked;this.refreshHits();});
        option.append(checkbox,el('span','',uiText("ui.also-include-notes-without-this-property")));card.append(option);
      }
      redraw();return card;
    }
    const selectedLabel=el('div','ovn-field-label',uiText("ui.selected-values"));
    const selectedArea=el('div','ovn-filter-selected');
    const repaintSelected=()=>{
      selectedArea.replaceChildren();
      for(const value of rule.values){
        const chip=el('span','ovn-filter-chip',value);const x=el('button','','×');x.type='button';
        x.setAttribute('aria-label',uiText("ui.deselect-value", {0: (value)}));
        x.addEventListener('click',()=>{ovnDropCategoryValue(rule,value);paint();});
        chip.append(x);selectedArea.append(chip);
      }
      if(!rule.values.size) selectedArea.append(el('span','ovn-filter-empty',uiText("ui.no-values-selected-yet")));
      this.refreshHits();
    };
    const paint=()=>{
      list.replaceChildren();
      const values=this.suggestions.values.get(rule.property)||[];
      const matches=values.filter(v=>v.toLocaleLowerCase('de').includes(rule.query.toLocaleLowerCase('de')));
      for(const value of matches.slice(0,150)){
        const row=el('label','ovn-filter-option');const c=el('input');c.type='checkbox';c.checked=rule.values.has(value);
        c.addEventListener('change',()=>{
          if (c.checked && rule.values.size>=100){c.checked=false;this.error.textContent=uiText("ui.up-to-100-values-per-condition");return;}
          if(c.checked)rule.values.add(value);else ovnDropCategoryValue(rule,value);
          repaintSelected();
        });
        row.append(c,el('span','',value));list.append(row);
      }
      if(!matches.length)list.append(el('span','ovn-filter-empty',values.length?uiText("ui.no-suitable-values"):uiText("ui.no-existing-values")));
      if(matches.length>150)list.append(el('small','ovn-filter-hint',uiText("ui.limit-further-values-through-the-search")));
      repaintSelected();
    };
    search.addEventListener('input',()=>{rule.query=search.value;paint();});
    card.append(search,list);
    card.append(selectedLabel,selectedArea);
    if (rule.operator === 'not_contains') {
      const option=el('label','ovn-filter-pool-option ovn-filter-include-missing');
      const checkbox=el('input');checkbox.type='checkbox';checkbox.checked=rule.includeMissing;
      checkbox.addEventListener('change',()=>{rule.includeMissing=checkbox.checked;this.refreshHits();});
      option.append(checkbox,el('span','',uiText("ui.also-include-notes-without-this-property")));
      card.append(option);
    }
    paint();
    return card;
  }
  refreshHits(){
    if(!this.save)return;
    if(this.savedStatus)this.savedStatus.textContent='';
    const valid=this.normalizedDraft();
    // No CAT selected is a valid empty filter; saving it removes the old
    // query instead of leaving a stale CAT value behind.
    this.save.disabled=this.cmMode && this.cmCatalog ? false : !valid.length;
  }
  async saveFilter(){
    if(this.sourceSaving||this.categorySaving)return;
    this.savedStatus.textContent='';
    this.error.textContent='';
    const collection=this.plugin.store.get(this.collectionId);
    if(!collection || collection.kind!=='collection'){this.error.textContent=uiText("ui.the-collection-no-longer-exists");return;}
    if(collection.source.paths.length){this.error.textContent=uiText("ui.category-filters-do-not-apply-to-manual");return;}
    this.poolMode=collectionFolderSources(collection).length?'sources':'vault';
    if(this.categoryDraft) {
      this.categorySaving=true;this.save.disabled=true;
      try {await vnCategoryApi(this.app).saveCategoryDraft(this.categoryDraft);}
      catch(error){this.error.textContent=error?.message||String(error);return;}
      finally{this.categorySaving=false;this.save.disabled=false;}
    }
    const valid=ovnBindCategoryFilters(this.app,this.normalizedDraft());
    if(this.cmMode && this.cmCatalog && !valid.length && !this.cmCats.size){
      // Empty CAT/SUB is a valid user action. Do not persist a synthetic
      // empty condition: it must mean the collection has no property filter.
      await this.clearCategoryFilter(uiText("ui.filter-updated"));
      return;
    }
    if(!valid.length){this.error.textContent=uiText("ui.complete-all-conditions-before-applying-the-filter");return;}
    const current = collectionPropertyFilters(collection);
    const unchanged = JSON.stringify(normalizePropertyFilters(current)) === JSON.stringify(valid)
      && collectionPoolMode(collection) === this.poolMode;
    if (!unchanged) {
      if(!await vnSaveCollectionSource(this,store=>{
        if(!store.setPropertyQuery(this.collectionId,valid,this.poolMode))throw Error(uiText("ui.filter-or-data-area-is-invalid"));
        store.data.propertyFields=normalizePropertyFields([...valid.map(rule=>rule.property),...store.data.propertyFields]);
      }))return;
    }else if(!await vnSaveCollectionSource(this,()=>{}))return;
    // Keep the form, draft selections, keyboard focus and scroll position.
    // Only the saved-query summary and button caption need an update.
    const currentCatalog=ovnFilterCatalog(this.app);
    const restored=this.cmMode?ovnRestoreCompactCategoryState(valid,currentCatalog):null;
    if(restored){this.cmCats=restored.cats;this.cmSubs=restored.subs;this.cmCatalog=currentCatalog;}
    this.cmLegacyUpgrade=false;
    this.renderActiveQuery();
    this.save.textContent=uiText("ui.update-filter");
    this.savedStatus.textContent=unchanged?uiText("ui.the-filter-is-already-current"):uiText("ui.filter-updated");
  }
}

// Vault-wide exclusions for PROPERTY queries only, independently from links
// and explicitly synchronized physical folders.
class PropertyExcludedFoldersModal extends Modal {
  constructor(app,plugin){
    super(app);this.plugin=plugin;
    this.expandedFolders=new Set(['']);this.selectedFolder=null;
  }
  onOpen(){this.modalEl.classList.add('ovn-modal','ovn-property-exclusions-modal');this.render();}
  onClose(){this.contentEl.replaceChildren();}
  render(){
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.exclude-property-query-folders")));
    this.contentEl.append(el('p','ovn-source-hint',
      uiText("ui.these-folders-including-subfolders-are-excluded-from")));
    const paths=this.plugin.store.data.propertyExcludedFolders;
    const list=el('div','ovn-source-list');
    for(const path of paths){
      const row=el('div','ovn-source-row');
      const label=el('div','ovn-source-details');
      label.append(el('strong','',path));
      if(!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder))
        label.append(el('small','ovn-source-error',uiText("ui.folder-not-found-exclusion-remains-stored")));
      const remove=el('button','',uiText("ui.removal"));remove.type='button';
      remove.addEventListener('click',()=>{
        if(this.plugin.store.setPropertyExcludedFolders(paths.filter(p=>p!==path)))this.plugin.commit();
        this.render();
      });
      row.append(label,remove);list.append(row);
    }
    if(paths.length)this.contentEl.append(list);
    else this.contentEl.append(el('p','ovn-source-hint',uiText("ui.no-folders-excluded-yet")));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.add-folders")));
    const tree=el('div','ovn-folder-tree');tree.setAttribute('role','tree');
    tree.setAttribute('aria-label',uiText("ui.choose-a-folder-to-exclude"));
    const renderTree=(focusedPath=null,alignToTop=false,oldScroll=0)=>{
      tree.replaceChildren();const rows=new Map(),root=this.app.vault.getRoot();
      const visit=(folder,depth)=>{
        const path=folder===root?'':folder.path;
        const children=(folder.children||[]).filter(x=>x instanceof TFolder)
          .sort((a,b)=>a.name.localeCompare(b.name,'de',{sensitivity:'base'}));
        const row=el('button','ovn-folder-option');row.type='button';
        row.style.setProperty('--ovn-folder-depth',String(depth));
        row.setAttribute('role','treeitem');row.setAttribute('aria-selected',String(this.selectedFolder===path));
        if(children.length)row.setAttribute('aria-expanded',String(this.expandedFolders.has(path)));
        if(this.selectedFolder===path)row.classList.add('is-selected');
        const glyph=el('span','ovn-folder-icon');setIcon(glyph,this.expandedFolders.has(path)?'folder-open':'folder');
        row.append(glyph,el('span','ovn-folder-name',path?folder.name:uiText("ui.vault-origin-folder")));
        rows.set(path,row);
        row.addEventListener('click',()=>{
          const scroll=tree.scrollTop;
          // The Vault root is never a valid exclusion, but remains expandable.
          this.selectedFolder=path||null;
          if(children.length){if(this.expandedFolders.has(path))this.expandedFolders.delete(path);else this.expandedFolders.add(path);}
          renderTree(path,children.length>0,scroll);
        });
        tree.append(row);
        if(this.expandedFolders.has(path))for(const child of children)visit(child,depth+1);
      };
      visit(root,0);
      if(focusedPath!==null)restoreFolderTreePosition(tree,rows.get(focusedPath),oldScroll,alignToTop);
    };
    renderTree();this.contentEl.append(tree);
    const error=el('p','ovn-form-error');error.setAttribute('role','alert');this.contentEl.append(error);
    const footer=el('div','ovn-modal-actions');
    const close=el('button','',uiText("dialog.close"));close.type='button';close.addEventListener('click',()=>this.close());
    const add=el('button','mod-cta',uiText("ui.exclude-folders"));add.type='button';
    add.addEventListener('click',()=>{
      const path=this.selectedFolder;
      if(!path){error.textContent=uiText("ui.choose-a-subfolder-the-entire-vault-cannot");return;}
      if(!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)){
        error.textContent=uiText("ui.this-folder-no-longer-exists");return;
      }
      if(paths.includes(path)){error.textContent=uiText("ui.this-folder-is-already-excluded");return;}
      if(this.plugin.store.setPropertyExcludedFolders([...paths,path]))this.plugin.commit();
      this.selectedFolder=null;this.render();
    });
    footer.append(close,add);this.contentEl.append(footer);
  }
}

class FolderSourcesModal extends Modal {
  constructor(app, plugin, collectionId) {
    super(app);
    this.plugin = plugin;
    this.collectionId = collectionId;
    this.selectedFolder = null; // an explicit click may select Vault root ('')
    this.expandedFolders = new Set(['']);
    this.recursive = false;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-folder-sources-modal');
    this.plugin.folderSourcesModal = this;
    this.render();
  }
  onClose() {
    if (this.plugin.folderSourcesModal === this) this.plugin.folderSourcesModal = null;
  }
  render(focusedPath = null) {
    this.contentEl.replaceChildren();
    const collection = this.plugin.store.get(this.collectionId);
    if (!collection || collection.kind !== 'collection') {
      this.contentEl.append(el('p','',uiText("ui.this-collection-no-longer-exists-2")));
      return;
    }
    if(collection.source.paths.length){
      this.contentEl.append(el('p','ovn-source-hint',uiText("ui.this-collection-contains-manual-shortcuts-folder-mappings")));
      const close=el('button','',uiText("dialog.close"));close.type='button';close.onclick=()=>this.close();this.contentEl.append(close);return;
    }
    this.contentEl.append(el('h3','',uiText("ui.folders-for-this-collection")));
    this.contentEl.append(el('div','ovn-field-label ovn-collection-summary-heading',uiText("ui.collection-heading")));
    const collectionSummary = el('div','ovn-source-list');
    const collectionRow = el('div','ovn-source-row ovn-current-collection');
    const collectionName = el('div','ovn-source-details');
    collectionName.append(el('strong','',collection.name));
    const rename = el('button','',uiText("ui.rename"));
    rename.type = 'button';
    rename.addEventListener('click', () => new TextPrompt(this.app, uiText("ui.renamed-collection"), collection.name, name => {
      const current = this.plugin.store.get(this.collectionId);
      if (!current || current.kind !== 'collection' || current.name === name) return;
      current.name = name;
      this.plugin.commit();
      if (this.plugin.folderSourcesModal === this) this.render();
    }).open());
    collectionRow.append(collectionName,rename);
    collectionSummary.append(collectionRow);
    this.contentEl.append(collectionSummary);
    this.contentEl.append(el('p','ovn-source-hint',
      uiText("ui.choose-the-folders-whose-notes-web-links")));
    const sources = collectionFolderSources(collection);
    const manualCount = collection.source.paths.length;
    const hasRoot=sources.some(source=>source.path==='');
    const hasFolders=sources.some(source=>source.path!=='');
    if(hasRoot&&hasFolders)this.contentEl.append(el('p','ovn-source-hint',uiText("ui.vault-and-individual-folders-are-assigned-together")));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.associated-folders")));
    if (sources.length) {
      const list = el('div','ovn-source-list');
      for (const source of sources) {
        const available = source.path === '' ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(source.path);
        const row = el('div','ovn-source-row');
        const label = el('div','ovn-source-details');
        label.append(el('strong','',source.path || uiText("ui.vault-origin-folder")));
        if (!(available instanceof TFolder)) label.append(el('small','ovn-source-error',uiText("ui.folder-not-found-assignment-remains-stored")));
        const scope = el('label','ovn-source-scope');
        const input = el('input'); input.type = 'checkbox'; input.checked = source.recursive;
        input.addEventListener('change',async()=>{
          const checked=input.checked;
          if(await vnSaveCollectionSource(this,store=>{if(!store.updateFolderSource(collection.id,source.path,checked))throw Error(uiText("ui.folder-assignment-could-not-be-changed"));}))this.render();
          else input.checked=source.recursive;
        });
        scope.append(input, el('span','',uiText("ui.include-subfolders")));
        const exclude = el('button','',uiText("ui.exclude-subfolders")); exclude.type='button';
        exclude.disabled = !source.recursive || !(available instanceof TFolder);
        exclude.addEventListener('click',()=>new FolderSourceExclusionsModal(this.app,this.plugin,collection.id,source.path).open());
        const excludedCount = (source.excludedFolders || []).length;
        if (excludedCount) label.append(el('small','ovn-source-hint',
          uiText("ui.subfolder-excluded", {0: (excludedCount)})));
        const remove = el('button','',uiText("ui.removal")); remove.type='button';
        remove.addEventListener('click',()=>{
          new ConfirmDialog(this.app,uiText("ui.remove-assignment"),
            uiText("ui.remove-the-assignment-of-the-folder-to", {0: (source.path || uiText("ui.root-vault-label"))}),async()=>{
              if(await vnSaveCollectionSource(this,store=>{if(!store.removeFolderSource(collection.id,source.path))throw Error(uiText("ui.folder-assignment-could-not-be-removed"));}))this.render();
            },uiText("ui.remove-assignment")).open();
        });
        // Keep each source readable on three distinct rows regardless of modal width.
        const actions = el('div','ovn-source-actions');
        actions.append(exclude,remove);
        row.append(label,scope,actions); list.append(row);
      }
      this.contentEl.append(list);
    } else this.contentEl.append(el('p','ovn-source-hint',uiText("ui.no-folders-assigned-yet")));
    this.contentEl.append(el('div','ovn-field-label',uiText('collections.assignFolder')));
    if(hasRoot&&!hasFolders)this.contentEl.append(el('p','ovn-source-hint',uiText("ui.to-assign-individual-folders-first-remove-the")));
    else if(hasFolders&&!hasRoot)this.contentEl.append(el('p','ovn-source-hint',uiText("ui.vault-is-not-selectable-as-long-as")));
    const canAddSelected=()=>manualCount===0&&this.selectedFolder!==null&&!folderSourceConflicts(collection,this.selectedFolder)&&!collectionFolderSources(collection).some(source=>source.path===this.selectedFolder);
    const tree = el('div','ovn-folder-tree');
    tree.setAttribute('role','tree'); tree.setAttribute('aria-label',uiText("calendar.chooseFolder"));
    const renderTree = (focusedPath = null, alignToTop = false, previousScrollTop = 0) => {
      tree.replaceChildren();
      const renderedRows = new Map();
      const root = this.app.vault.getRoot();
      // The disabled Vault row must never hide the folders beneath it.
      if(hasFolders)this.expandedFolders.add('');
      const visit = (folder, depth) => {
        const path = folder === root ? '' : folder.path;
        const children = (folder.children || []).filter(x=>x instanceof TFolder)
          .sort((a,b)=>a.name.localeCompare(b.name,'de',{sensitivity:'base'}));
        const row = el('button','ovn-folder-option'); row.type='button';
        row.disabled=manualCount>0||folderSourceConflicts(collection,path);
        row.style.setProperty('--ovn-folder-depth',String(depth));
        row.setAttribute('role','treeitem');
        row.setAttribute('aria-selected',String(this.selectedFolder === path));
        if (children.length) row.setAttribute('aria-expanded',String(this.expandedFolders.has(path)));
        if (this.selectedFolder === path) row.classList.add('is-selected');
        renderedRows.set(path, row);
        const glyph=el('span','ovn-folder-icon');
        setIcon(glyph,this.expandedFolders.has(path)?'folder-open':'folder');
        row.append(glyph,el('span','ovn-folder-name',path?folder.name:uiText("ui.vault-origin-folder")));
        row.addEventListener('click',()=>{
          const oldScrollTop = tree.scrollTop;
          this.selectedFolder=path;
          add.disabled=!canAddSelected();
          if (children.length) {
            if (this.expandedFolders.has(path)) this.expandedFolders.delete(path);
            else this.expandedFolders.add(path);
          }
          renderTree(path, children.length > 0, oldScrollTop);
        });
        tree.append(row);
        if (this.expandedFolders.has(path)) for (const child of children) visit(child,depth+1);
      };
      visit(root,0);
      if (focusedPath !== null) {
        restoreFolderTreePosition(tree, renderedRows.get(focusedPath), previousScrollTop, alignToTop);
      }
    };
    this.contentEl.append(tree);
    renderTree(focusedPath, focusedPath !== null);
    const folderActions = el('div', 'ovn-folder-source-create');
    const create = el('button', '', uiText('collections.createFolder'));
    create.type = 'button';
    create.addEventListener('click', () => {
      if (this.sourceSaving) return;
      new CollectionFolderCreationModal(this.app, this.selectedFolder || '', path => {
        if (this.plugin.folderSourcesModal !== this) return;
        expandFolderAncestors(this.expandedFolders, parentFolderOfNote(path));
        this.selectedFolder = path;
        this.render(path);
      }).open();
    });
    folderActions.append(create);
    this.contentEl.append(folderActions);
    const scope = el('label','ovn-source-scope ovn-source-scope-new');
    const scopeInput=el('input'); scopeInput.type='checkbox'; scopeInput.checked=this.recursive;
    scopeInput.addEventListener('change',()=>{this.recursive=scopeInput.checked;});
    scope.append(scopeInput,el('span','',uiText("ui.include-subfolders")));
    this.contentEl.append(scope);
    const error=this.error=el('p','ovn-form-error'); error.setAttribute('role','alert');
    this.contentEl.append(error);
    const actions=el('div','ovn-modal-actions');
    const cancel=el('button','',uiText("dialog.close")); cancel.type='button'; cancel.addEventListener('click',()=>this.close());
    const add=el('button','mod-cta',uiText('collections.assignFolder')); add.type='button';
    add.disabled = !canAddSelected();
    add.addEventListener('click',async()=>{
      if(this.sourceSaving)return;
      error.textContent='';
      if (collection.source.paths.length) { error.textContent=uiText("ui.this-collection-now-uses-manual-links-folders"); return; }
      if (this.selectedFolder === null) { error.textContent=uiText("ui.choose-a-folder-first"); return; }
      const folder = this.selectedFolder === '' ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(this.selectedFolder);
      if (!(folder instanceof TFolder)) { error.textContent=uiText("ui.the-selected-folder-no-longer-exists"); return; }
      if(!await vnSaveCollectionSource(this,store=>{
        if(!store.addFolderSource(collection.id,this.selectedFolder,this.recursive))throw Error(uiText("ui.folders-could-not-be-assigned-vault-and-individual-folders"));
      }))return;
      this.selectedFolder=null;
      this.render();
    });
    actions.append(cancel,add); this.contentEl.append(actions);
  }
}

class CollectionFolderCreationModal extends Modal {
  constructor(app, selectedPath, onCreated) {
    super(app);
    this.selectedPath = selectedPath;
    this.onCreated = onCreated;
  }

  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-collection-create-folder-modal');
    this.contentEl.append(el('h3', '', uiText('collections.createFolder')));
    const form = el('form');
    const folderName = el('label', 'ovn-field-label', uiText('ui.folder-name'));
    const name = el('input', 'ovn-text-input');
    name.type = 'text';
    name.maxLength = 200;
    folderName.append(name);
    const location = el('label', 'ovn-field-label', uiText('collections.parentFolder'));
    const parent = el('select', 'dropdown');
    const root = el('option', '', uiText('ui.root-vault-label'));
    root.value = '';
    parent.append(root);
    const folders = this.app.vault.getAllLoadedFiles().filter(file=>file instanceof TFolder && file.parent);
    folders.sort((a,b)=>a.path.localeCompare(b.path,getLanguage?.(),{numeric:true}));
    for (const folder of folders) {
      const option = el('option','',folder.path);
      option.value = folder.path;
      parent.append(option);
    }
    if (folders.some(folder=>folder.path===this.selectedPath)) parent.value = this.selectedPath;
    parent.disabled = !folders.length;
    location.append(parent);
    const error = el('p', 'ovn-form-error');
    error.setAttribute('role', 'alert');
    const actions = el('div', 'ovn-modal-actions');
    const cancel = el('button', '', uiText('calendar.cancel'));
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const create = el('button', 'mod-cta', uiText('collections.createFolder'));
    create.type = 'submit';
    actions.append(cancel, create);
    form.append(folderName, location, error, actions);
    this.contentEl.append(form);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (this.creating) return;
      this.creating = create.disabled = cancel.disabled = true;
      error.textContent = '';
      let createdPath;
      try {
        const result = await createVaultChildFolder(this.app, parent.value, name.value.trim());
        if (result.error) error.textContent = result.error;
        else createdPath = result.path;
      } catch (failure) {
        error.textContent = uiText('ui.could-not-create-folder', {0:failure.message || String(failure)});
      } finally {
        this.creating = create.disabled = cancel.disabled = false;
      }
      if (createdPath) {
        this.close();
        this.onCreated(createdPath);
      }
    });
    name.focus();
  }

  close() {
    if (!this.creating) super.close();
  }
}

// Same folder-tree controls as "Ordner zuordnen …" and the existing
// property-exclusions picker. Exclusions affect only this one recursive source.
class FolderSourceExclusionsModal extends Modal {
  constructor(app, plugin, collectionId, sourcePath) {
    super(app);
    this.plugin = plugin;
    this.collectionId = collectionId;
    this.sourcePath = sourcePath;
    this.selectedFolder = null;
    this.expandedFolders = new Set([sourcePath]);
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-folder-sources-modal','ovn-property-exclusions-modal');
    this.render();
  }
  onClose() {
    this.contentEl.replaceChildren();
    // The parent "Ordner zuordnen …" modal remains open underneath.
    // Refresh its exclusion counter when it becomes visible again.
    const parent = this.plugin.folderSourcesModal;
    if (parent && parent.collectionId === this.collectionId && parent.contentEl?.isConnected) parent.render();
  }
  render() {
    this.contentEl.replaceChildren();
    const collection = this.plugin.store.get(this.collectionId);
    const source = collectionFolderSources(collection).find(folder => folder.path === this.sourcePath);
    if (!source) { this.contentEl.append(el('p','',uiText("ui.this-assigned-folder-no-longer-exists"))); return; }
    this.contentEl.append(el('h3','',uiText("ui.exclude-subfolders-2")));
    this.contentEl.append(el('p','ovn-source-hint',
      uiText("ui.associated-folder-excluded-folders-and-their-subfolders", {0: (source.path || uiText("ui.root-vault-label"))})));
    const excluded = source.excludedFolders || [];
    if (excluded.length) {
      const list = el('div','ovn-source-list');
      for (const path of excluded) {
        const row = el('div','ovn-source-row');
        const details = el('div','ovn-source-details');
        details.append(el('strong','',path));
        if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder))
          details.append(el('small','ovn-source-error',uiText("ui.folder-not-found-exclusion-remains-stored")));
        const remove = el('button','',uiText("ui.removal")); remove.type='button';
        remove.addEventListener('click',()=>{
          if (this.plugin.store.setFolderSourceExclusions(this.collectionId,this.sourcePath,
            excluded.filter(entry=>entry!==path))) this.plugin.commit();
          this.render();
        });
        row.append(details,remove); list.append(row);
      }
      this.contentEl.append(list);
    } else this.contentEl.append(el('p','ovn-source-hint',uiText("ui.no-subfolders-excluded-yet")));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.select-subfolders")));
    const tree = el('div','ovn-folder-tree');
    tree.setAttribute('role','tree'); tree.setAttribute('aria-label',uiText("ui.choose-a-subfolder-to-exclude"));
    const root = source.path ? this.app.vault.getAbstractFileByPath(source.path) : this.app.vault.getRoot();
    if (root instanceof TFolder) {
      const renderTree = (focusedPath=null,alignToTop=false,oldScroll=0) => {
        tree.replaceChildren(); const rows = new Map();
        const visit = (folder,depth) => {
          const path = folder===this.app.vault.getRoot() ? '' : folder.path;
          const children = (folder.children||[]).filter(child=>child instanceof TFolder)
            .sort((a,b)=>a.name.localeCompare(b.name,'de',{sensitivity:'base'}));
          const row = el('button','ovn-folder-option');row.type='button';
          row.style.setProperty('--ovn-folder-depth',String(depth));
          row.setAttribute('role','treeitem');row.setAttribute('aria-selected',String(this.selectedFolder===path));
          const covered = excluded.some(parent => path === parent || path.startsWith(`${parent}/`));
          // An excluded parent already covers its subtree; do not allow its
          // descendants to be selected as redundant exclusions.
          if (covered) { row.disabled=true; row.setAttribute('aria-disabled','true'); }
          if(children.length && !covered)row.setAttribute('aria-expanded',String(this.expandedFolders.has(path)));
          if(this.selectedFolder===path)row.classList.add('is-selected');
          const glyph=el('span','ovn-folder-icon');
          setIcon(glyph,this.expandedFolders.has(path) && !covered?'folder-open':'folder');
          row.append(glyph,el('span','ovn-folder-name',path?folder.name:uiText("ui.vault-origin-folder")));
          rows.set(path,row);
          row.addEventListener('click',()=>{
            const scroll=tree.scrollTop;
            this.selectedFolder=path===this.sourcePath ? null : path;
            if(children.length){
              if(this.expandedFolders.has(path))this.expandedFolders.delete(path);
              else this.expandedFolders.add(path);
            }
            renderTree(path,children.length>0,scroll);
          });
          tree.append(row);
          if(this.expandedFolders.has(path) && !covered)for(const child of children)visit(child,depth+1);
        };
        visit(root,0);
        if(focusedPath!==null)restoreFolderTreePosition(tree,rows.get(focusedPath),oldScroll,alignToTop);
      };
      renderTree();
    } else tree.append(el('p','ovn-source-error',uiText("ui.source-folder-not-found")));
    this.contentEl.append(tree);
    const error=el('p','ovn-form-error');error.setAttribute('role','alert');this.contentEl.append(error);
    const actions=el('div','ovn-modal-actions');
    const close=el('button','',uiText("dialog.close"));close.type='button';close.addEventListener('click',()=>this.close());
    const add=el('button','mod-cta',uiText("ui.exclude-folders"));add.type='button';
    add.addEventListener('click',()=>{
      const path=this.selectedFolder;
      if(!path || path===source.path){error.textContent=uiText("ui.choose-a-subfolder");return;}
      if(!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)){
        error.textContent=uiText("ui.the-selected-folder-no-longer-exists");return;
      }
      const alreadyExcludedBy = excluded.find(parent => path === parent || path.startsWith(`${parent}/`));
      if(alreadyExcludedBy){error.textContent=uiText("ui.this-subfolder-is-already-excluded-by", {0: (alreadyExcludedBy)});return;}
      const next=normalizeFolderSources([{...source,excludedFolders:[...excluded,path]}])[0].excludedFolders;
      if(!next.includes(path)){error.textContent=uiText("ui.the-folder-is-outside-the-assigned-folder");return;}
      if(this.plugin.store.setFolderSourceExclusions(this.collectionId,this.sourcePath,next))this.plugin.commit();
      this.selectedFolder=null;this.render();
    });
    actions.append(close,add);this.contentEl.append(actions);
  }
}

class NewNoteModal extends Modal {
  constructor(app, plugin, collectionId, defaultFolder = plugin.store.data.newNoteDefaultFolder) {
    super(app);
    this.plugin = plugin;
    this.collectionId = collectionId;
    this.defaultFolder = normalizeNewNoteDefaultFolder(defaultFolder);
    let initialFolder = this.defaultFolder;
    const collection = collectionId != null ? plugin.store.get(collectionId) : null;
    const sources = collectionFolderSources(collection);
    if (sources.length === 1) {
      const assigned = normalizeNewNoteDefaultFolder(sources[0].path);
      const folder = assigned === '' ? app.vault.getRoot() : assigned === null ? null : app.vault.getAbstractFileByPath(assigned);
      if (folder instanceof TFolder) initialFolder = assigned;
    }
    const target = initialFolder === '' ? app.vault.getRoot()
      : (initialFolder === null ? null : app.vault.getAbstractFileByPath(initialFolder));
    this.selectedFolder = target instanceof TFolder ? initialFolder : null;
    this.expandedFolders = new Set(['']);
    this.searchCollapsedFolders = new Set();
    if (this.selectedFolder) {
      this.expandedFolders.add(this.selectedFolder);
      const parts = this.selectedFolder.split('/');
      for (let i = 1; i < parts.length; i++) this.expandedFolders.add(parts.slice(0, i).join('/'));
    }
    this.saving = false;
  }

  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-create-note-modal', 'vnt-note-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3', '', uiText("ui.create-note")));
    const nameLabel = el('label', 'ovn-field-label vnt-note-label vnt-note-name-field', uiText("ui.notename"));
    this.nameInput = el('input', 'ovn-text-input vnt-note-title-input');
    this.nameInput.type = 'text';
    this.nameInput.placeholder = uiText("ui.name-of-the-new-note");
    this.nameInput.maxLength = 200;
    nameLabel.append(this.nameInput);
    this.contentEl.append(nameLabel);
    this.contentEl.append(el('div', 'ovn-field-label vnt-note-label vnt-note-folder-label', uiText("ui.physical-location-in-the-vault")));
    this.searchInput = el('input', 'ovn-text-input vnt-note-search');
    this.searchInput.type = 'search';
    this.searchInput.placeholder = uiText("ui.search-folder-names-or-paths");
    this.searchInput.autocomplete = 'off';
    this.searchInput.spellcheck = false;
    this.searchInput.setAttribute('aria-label', uiText("ui.search-folder-names-or-paths-2"));
    this.searchInput.addEventListener('input', () => {
      this.searchCollapsedFolders.clear();
      this.renderFolders();
    });
    this.contentEl.append(this.searchInput);
    this.folderTree = el('div', 'ovn-folder-tree vnt-note-tree');
    this.folderTree.setAttribute('role', 'tree');
    this.folderTree.setAttribute('aria-label', uiText("calendar.chooseFolder"));
    this.contentEl.append(this.folderTree);
    const summary = el('div', 'vnt-note-summary');
    this.folderSelection = el('div', 'ovn-folder-selection vnt-note-selected');
    summary.append(this.folderSelection);
    const defaultRow = el('div', 'ovn-new-note-default-row vnt-note-default-row');
    this.defaultInfo = el('span', 'ovn-folder-selection vnt-note-default-info');
    this.saveDefaultButton = el('button', '', uiText("ui.set-as-a-standard-folder"));
    this.saveDefaultButton.type = 'button';
    this.saveDefaultButton.addEventListener('click', () => this.saveDefaultFolder());
    defaultRow.append(this.defaultInfo, this.saveDefaultButton);
    summary.append(defaultRow);
    if (this.constructor === NewNoteModal) {
      const templatePath = suiteDefault(this.plugin,'template');
      const templateStatus = el('div', 'ovn-new-note-template-status vnt-note-template-status', templatePath
        ? uiText("ui.standard-template", {0: (templatePath)}) : uiText("ui.standard-template-none-empty-note"));
      summary.append(templateStatus);
    }
    this.contentEl.append(summary);
    this.errorEl = el('p', 'ovn-form-error');
    this.errorEl.setAttribute('role', 'alert');
    this.contentEl.append(this.errorEl);
    const actions = el('div', 'ovn-modal-actions');
    const cancel = el('button', '', uiText("calendar.cancel"));
    this.createButton = el('button', 'mod-cta', uiText("ui.creating-a-note"));
    cancel.addEventListener('click', () => this.close());
    this.createButton.addEventListener('click', () => this.createNote());
    this.nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); this.createNote(); }
    });
    actions.append(cancel, this.createButton);
    this.contentEl.append(actions);
    this.renderFolders();
    if (this.defaultFolder !== null && this.selectedFolder === null)
      this.errorEl.textContent = uiText("ui.the-previous-default-folder-no-longer-exists");
    if(this.constructor===NewNoteModal)this.mobileForm=mobileNoteForm(this,{locale:getLanguage?.(),heading:this.contentEl.querySelector('h3'),footerContent:actions,error:this.errorEl,onBack:()=>cancel.click()});
    if(!this.mobileForm)this.nameInput.focus();
  }

  onClose(){this.mobileForm?.dispose();this.mobileForm=null;}

  renderDefaultFolderStatus() {
    this.defaultInfo.textContent = this.defaultFolder === null
      ? uiText("ui.no-standard-folder-specified")
      : uiText("ui.standard-folder", {0: (this.defaultFolder || uiText("ui.root-vault-label"))});
    this.saveDefaultButton.disabled = this.saving || this.selectedFolder === null ||
      this.selectedFolder === this.defaultFolder;
    this.saveDefaultButton.textContent = this.selectedFolder !== null && this.selectedFolder === this.defaultFolder
      ? uiText("ui.is-the-standard-folder") : uiText("ui.set-as-a-standard-folder");
  }

  async saveDefaultFolder() {
    if (this.saving || this.selectedFolder === null) return;
    const folder = this.selectedFolder === '' ? this.app.vault.getRoot()
      : this.app.vault.getAbstractFileByPath(this.selectedFolder);
    if (!(folder instanceof TFolder)) {
      this.errorEl.textContent = uiText("ui.the-selected-folder-no-longer-exists");
      return;
    }
    this.defaultFolder = this.selectedFolder;
    this.plugin.store.data.newNoteDefaultFolder = this.selectedFolder;
    await this.plugin.persist();
    this.renderDefaultFolderStatus();
    this.errorEl.textContent = '';
  }

  renderFolders(focusedPath = null, alignToTop = false, previousScrollTop = 0) {
    this.folderTree.replaceChildren();
    const renderedRows = new Map();
    const root = this.app.vault.getRoot();
    const query = String(this.searchInput?.value || '').trim().toLocaleLowerCase('de');
    const visible = new Set();
    const searchParents = new Set();
    let matches = 0;
    // Only examine the loaded folder structure when the user actually searches.
    if (query) {
      const folders = [root, ...this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f !== root && f.parent)];
      for (const folder of folders) {
        const path = folder === root ? '' : folder.path;
        if (!(path || uiText("ui.root-vault-label")).toLocaleLowerCase('de').includes(query)) continue;
        matches++;
        let current = folder;
        while (current instanceof TFolder) {
          const currentPath = current === root ? '' : current.path;
          visible.add(currentPath);
          if (current !== folder) searchParents.add(currentPath);
          current = current.parent;
        }
        visible.add('');
      }
      this.folderTree.append(el('p', 'vnt-note-result-count', uiText("ui.suitable-folders", {0: (matches)})));
      if (!matches) this.folderTree.append(el('p', 'vnt-note-empty', uiText("ui.no-suitable-folders")));
    }
    let created = 0;
    const maxRows = 300;
    const render = (folder, depth) => {
      if (created >= maxRows) return;
      const path = folder === root ? '' : folder.path;
      if (query && !visible.has(path)) return;
      const children = (folder.children || [])
        .filter(child => child instanceof TFolder)
        .sort((a, b) => a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }));
      const open = !this.searchCollapsedFolders.has(path) &&
        (this.expandedFolders.has(path) || Boolean(query && searchParents.has(path)));
      const row = el('button', 'ovn-folder-option');
      row.type = 'button';
      row.style.setProperty('--ovn-folder-depth', String(depth));
      row.style.setProperty('--vnt-note-depth', String(depth));
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-selected', String(this.selectedFolder === path));
      if (children.length) row.setAttribute('aria-expanded', String(open));
      if (this.selectedFolder === path) row.classList.add('is-selected');
      renderedRows.set(path, row);
      const glyph = el('span', 'ovn-folder-icon');
      setIcon(glyph, path ? (open ? 'folder-open' : 'folder') : 'hard-drive');
      row.append(glyph, el('span', 'ovn-folder-name', path ? folder.name : uiText("ui.vault-origin-folder")));
      created++;
      row.addEventListener('click', () => {
        const oldScrollTop = this.folderTree.scrollTop;
        this.selectedFolder = path;
        if (children.length) {
          if (query) {
            if (open) this.searchCollapsedFolders.add(path);
            else this.searchCollapsedFolders.delete(path);
          } else if (this.expandedFolders.has(path)) this.expandedFolders.delete(path);
          else this.expandedFolders.add(path);
        }
        this.errorEl.textContent = '';
        this.renderFolders(path, children.length > 0, oldScrollTop);
      });
      this.folderTree.append(row);
      if (open) for (const child of children) render(child, depth + 1);
    };
    if (!query || matches) render(root, 0);
    if (created >= maxRows) this.folderTree.append(el('p', 'vnt-note-result-count',
      uiText("ui.very-many-folders-please-use-the-search")));
    if (focusedPath !== null) restoreFolderTreePosition(this.folderTree, renderedRows.get(focusedPath), previousScrollTop, alignToTop);
    this.folderSelection.textContent = this.selectedFolder === null ? uiText("ui.selected-no-storage-location")
      : uiText("ui.selected-3", {0: (this.selectedFolder || uiText("ui.root-vault-label"))});
    this.createButton.disabled = this.saving || this.selectedFolder === null;
    this.renderDefaultFolderStatus();
  }

  async createNote() {
    if (this.saving) return;
    if (this.selectedFolder === null) {
      this.errorEl.textContent = uiText("ui.choose-a-location-first");
      return;
    }
    let path;
    try {
      path = newNotePath(this.selectedFolder, this.nameInput.value);
    } catch (error) { this.errorEl.textContent = error.message; return; }
    // Physical note creation must also work without an active content container.
    // A content container is only needed for the optional virtual card link.
    const collection = this.collectionId === null ? null : this.plugin.store.get(this.collectionId);
    if (this.collectionId !== null && (!collection || collection.kind !== 'collection')) {
      this.errorEl.textContent = uiText("ui.the-collection-is-no-longer-available");
      return;
    }
    if (this.selectedFolder && !(this.app.vault.getAbstractFileByPath(this.selectedFolder) instanceof TFolder)) {
      this.errorEl.textContent = uiText("ui.the-selected-folder-is-no-longer-available");
      return;
    }
    if (this.app.vault.getAbstractFileByPath(path)) {
      this.errorEl.textContent = uiText("ui.a-note-with-this-name-already-exists");
      return;
    }
    this.saving = true;
    this.createButton.disabled = true;
    this.errorEl.textContent = '';
    try {
      const content = await vnReadNewNoteTemplate(this.app.vault, suiteDefault(this.plugin,'template'));
      // Reading happens before the write: an unreadable/missing template must
      // never leave behind an apparently successful but empty note.
      if (this.app.vault.getAbstractFileByPath(path))
        throw new Error(uiText("ui.a-note-with-this-name-already-exists"));
      assertOrdinaryFileTarget(this.app,path);
      const file = await this.app.vault.create(path, content);
      if (collection && this.plugin.store.addNote(collection.id, file.path)) this.plugin.commit();
      this.close();
      new Notice(uiText("ui.note-created", {0: (file.basename)}));
      if (collection && collectionFolderSources(collection).length &&
          !collectionFolderSources(collection).some(source => {
            const prefix = source.path ? `${source.path}/` : '';
            const relative = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : '';
            return !!relative && (source.recursive || !relative.includes('/')) &&
              !folderSourceExcludesNote(source, file.path);
          })) new Notice(uiText("ui.the-new-note-is-outside-the-assigned"),6000);
      // Respect VN's configured card-opening mode even for newly created
      // notes. The previous unconditional openNote() forced a native tab,
      // made the hidden editor column visible and bypassed the modal.
      // Tab mode keeps its existing focused first-open semantics.
      if (this.plugin.store.data.noteCardOpenMode === 'modal') {
        if (!this.plugin.openNoteInModal(file, null, null, {newNote: true}))
          throw new Error(uiText("ui.the-integrated-modal-editor-could-not-be-opened"));
      } else {
        await this.plugin.openNote(file, true);
      }
    } catch (error) {
      console.error('[Visual Navigator] Note creation failed:', error);
      this.errorEl.textContent = error?.message || uiText("ui.note-could-not-be-created-please-check");
      this.saving = false;
      this.createButton.disabled = false;
    }
  }
}


// A Weblink is a real Markdown note and uses the exact native callout format
// understood by VN and VTN. It has an independent physical default folder.
function vnNormalizeWeblinkUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s<>\u0000-\u001f]/.test(raw)) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (!['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname ||
        parsed.username || parsed.password) return null;
    return parsed.href;
  } catch (_) { return null; }
}

class InsertWeblinkPicker extends Modal {
  constructor(app, files, onSelect, onCreate) {
    super(app);
    this.files = files;
    this.onSelect = onSelect;
    this.onCreate = onCreate;
  }

  onOpen() {
    this.setTitle(uiText('weblink.insert'));
    this.modalEl.classList.add('ovn-weblink-picker');
    const layout = el('div', 'ovn-weblink-picker-layout');
    let display = 'card';
    addWeblinkDisplay(layout, uiText, display, value => { display = value; });
    const search = el('label', 'ovn-weblink-picker-search', uiText('weblink.search'));
    const input = el('input', 'ovn-text-input');
    input.type = 'search';
    input.autocomplete = 'off';
    search.append(input);

    const actions = el('div', 'ovn-weblink-picker-actions');
    const create = el('button', 'mod-cta');
    create.type = 'button';
    const createIcon = el('span', 'ovn-weblink-picker-icon');
    setIcon(createIcon, 'plus');
    create.append(createIcon, document.createTextNode(uiText('ui.create-web-link')));
    create.addEventListener('click', () => { this.close(); this.onCreate(display); });
    actions.append(create);

    const results = el('section', 'ovn-weblink-picker-results');
    const heading = el('h3', '', uiText('weblink.files'));
    const count = el('span', 'ovn-weblink-picker-count');
    count.setAttribute('aria-live', 'polite');
    const header = el('div', 'ovn-weblink-picker-header');
    header.append(heading, count);
    const list = el('div', 'ovn-weblink-picker-list');
    results.append(header, list);
    layout.append(search, actions, results);
    this.contentEl.append(layout);

    const collator = new Intl.Collator(getLanguage() || undefined, {numeric:true,sensitivity:'base'});
    const groups = new Map();
    const sorted = [...this.files].sort((a,b) =>
      collator.compare(a.parent?.path || '', b.parent?.path || '') ||
      collator.compare(a.basename,b.basename));
    for (const file of sorted) {
      const path = file.parent?.path || '/';
      if (!groups.has(path)) groups.set(path, []);
      groups.get(path).push(file);
    }

    const render = () => {
      const terms = input.value.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
      const content = document.createDocumentFragment();
      let matches = 0;
      for (const [path, files] of groups) {
        const visible = files.filter(file => terms.every(term => file.path.toLocaleLowerCase().includes(term)));
        if (!visible.length) continue;
        matches += visible.length;
        const group = el('div', 'ovn-weblink-picker-group');
        const folder = el('h4', 'ovn-weblink-picker-folder');
        const icon = el('span', 'ovn-weblink-picker-icon');
        setIcon(icon, 'folder');
        folder.append(icon, document.createTextNode(path === '/' ? uiText('defaults.root') : path));
        const entries = el('ul', 'ovn-weblink-picker-entries');
        for (const file of visible) {
          const entry = el('li');
          const button = el('button', 'ovn-weblink-picker-file');
          button.type = 'button';
          const glyph = el('span', 'ovn-weblink-picker-icon');
          setIcon(glyph, 'globe');
          button.append(glyph, el('span', '', file.basename));
          button.addEventListener('click', () => { this.close(); this.onSelect(file, display); });
          entry.append(button);
          entries.append(entry);
        }
        group.append(folder, entries);
        content.append(group);
      }
      if (!matches) content.append(el('p', 'ovn-weblink-picker-empty', uiText('weblink.noResults')));
      count.textContent = uiText('weblink.resultCount', {shown:matches,total:this.files.length});
      list.replaceChildren(content);
      list.scrollTop = 0;
    };

    input.addEventListener('input', render);
    render();
    input.focus();
  }
}

class NewWeblinkModal extends NewNoteModal {
  constructor(app, plugin, collectionId, onCreated = null, existing = null) {
    const defaultFolder = suiteDefault(plugin,'weblinkFolder') ?? null;
    const parent = existing?.file.parent;
    super(app, plugin, collectionId, parent ? (parent === app.vault.getRoot() ? '' : parent.path) : defaultFolder);
    this.defaultFolder = normalizeNewNoteDefaultFolder(defaultFolder);
    this.onCreated = onCreated;
    this.existing = existing;
  }
  onOpen() {
    super.onOpen();
    this.modalEl.classList.add('ovn-create-weblink-modal');
    const heading = this.contentEl.querySelector('h3');
    heading.textContent = uiText(this.existing ? 'weblink.edit' : 'ui.create-web-link');
    const label = this.contentEl.querySelector('.ovn-field-label');
    if (label) label.firstChild.textContent = uiText("ui.web-link-title");
    this.nameInput.placeholder = uiText("ui.web-link-title");
    this.createButton.textContent = uiText(this.existing ? 'calendar.save' : 'ui.create-web-link');
    const urlLabel = el('label','ovn-field-label',uiText("ui.web-address-2"));
    this.urlInput = el('input','ovn-text-input');
    this.urlInput.type = 'text';
    this.urlInput.inputMode = 'url';
    this.urlInput.autocomplete = 'url';
    this.urlInput.spellcheck = false;
    this.urlInput.placeholder = 'www.example.com';
    urlLabel.append(this.urlInput, el('small','ovn-weblink-hint',uiText('collections.webLinkProtocolHint')));
    // Place URL above the existing native folder tree and preset control.
    const folderHeading = [...this.contentEl.children].find(child =>
      child.classList?.contains('vnt-note-folder-label'));
    const descriptionLabel = el('label','ovn-field-label',uiText('weblink.description'));
    this.descriptionInput = el('textarea','ovn-text-input');
    this.descriptionInput.rows = 3;
    descriptionLabel.append(this.descriptionInput);
    for (const field of [urlLabel, descriptionLabel])
      this.contentEl.insertBefore(field, folderHeading || null);
    if (this.existing) {
      this.nameInput.value = this.existing.file.basename;
      this.urlInput.value = this.existing.info.url;
      this.descriptionInput.value = this.existing.info.description ?? '';
      this.saveDefaultButton.parentElement.remove();
      this.nameInput.select();
    }
    this.urlInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); void this.createNote(); }
    });
  }
  async saveDefaultFolder() {
    if (this.saving || this.selectedFolder === null) return;
    const folder = this.selectedFolder === '' ? this.app.vault.getRoot()
      : this.app.vault.getAbstractFileByPath(this.selectedFolder);
    if (!(folder instanceof TFolder)) {
      this.errorEl.textContent = uiText("ui.the-selected-folder-no-longer-exists");
      return;
    }
    try {
      await saveSuiteDefault(this.plugin,'weblinkFolder',this.selectedFolder);
      this.defaultFolder = this.selectedFolder;
      this.renderDefaultFolderStatus();
      this.errorEl.textContent = '';
      new Notice(uiText("ui.default-web-link-folder-saved"));
    } catch(error) { this.errorEl.textContent = error.message || uiText("ui.could-not-save-the-default-folder"); }
  }
  async createNote() {
    if (this.saving) return;
    if (this.selectedFolder === null) {
      this.errorEl.textContent = uiText("ui.choose-a-location-first"); return;
    }
    const existingFile = this.existing?.file;
    let path;
    try {
      path = existingFile && this.nameInput.value === existingFile.basename
        ? [this.selectedFolder, existingFile.name].filter(Boolean).join('/')
        : newNotePath(this.selectedFolder,this.nameInput.value);
    }
    catch (error) { this.errorEl.textContent = error.message; return; }
    const address = vnNormalizeWeblinkUrl(this.urlInput?.value);
    if (!address) { this.errorEl.textContent = uiText("ui.enter-a-valid-web-address"); return; }
    const collection = this.collectionId === null ? null : this.plugin.store.get(this.collectionId);
    if (this.collectionId !== null && (!collection || collection.kind !== 'collection')) {
      this.errorEl.textContent = uiText("ui.the-collection-no-longer-exists-2"); return;
    }
    if (this.selectedFolder && !(this.app.vault.getAbstractFileByPath(this.selectedFolder) instanceof TFolder)) {
      this.errorEl.textContent = uiText("ui.the-destination-folder-no-longer-exists"); return;
    }
    const occupied = this.app.vault.getAbstractFileByPath(path);
    if (occupied && occupied !== existingFile) {
      this.errorEl.textContent = uiText("ui.a-file-with-this-name-already-exists"); return;
    }
    const folder = this.selectedFolder === '' ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(this.selectedFolder);
    if (folder instanceof TFolder && (folder.children || []).some(child =>
      child !== existingFile && child.name.toLocaleLowerCase() === path.split('/').pop().toLocaleLowerCase())) {
      this.errorEl.textContent = uiText("ui.a-file-with-this-name-already-exists"); return;
    }
    this.saving = true;
    this.createButton.disabled = true;
    this.errorEl.textContent = '';
    try {
      assertOrdinaryFileTarget(this.app,path,this.existing?.path);
      const description = this.descriptionInput.value.trim();
      if (this.existing) {
        await this.saveWeblink(path, address, description);
        this.saving = false;
        this.close();
        new Notice(uiText('weblink.saved'));
        return;
      }
      const file = await this.app.vault.create(path, weblinkNoteMarkdown(address, description));
      if (collection && this.plugin.store.addNote(collection.id,file.path)) this.plugin.commit();
      this.close();
      new Notice(uiText("ui.web-link-created", {0: (file.basename)}));
      if (collection && collectionFolderSources(collection).length &&
          !collectionFolderSources(collection).some(source => {
            const prefix = source.path ? `${source.path}/` : '';
            const relative = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : '';
            return !!relative && (source.recursive || !relative.includes('/')) &&
              !folderSourceExcludesNote(source, file.path);
          })) new Notice(uiText("ui.the-new-web-link-is-outside-the"),6000);
      this.onCreated?.(file, {url: address, description});
    } catch(error) {
      console.error('[PKM Suite] Weblink:',error);
      this.errorEl.textContent = this.existing ? error.message || uiText('weblink.saveFailed')
        : uiText("ui.could-not-create-the-web-link-check");
      this.saving = false;
      this.createButton.disabled = false;
    }
  }

  close() {
    if (!this.existing || !this.saving) super.close();
  }

  async saveWeblink(destination, address, description) {
    const {file, path, markdown, info} = this.existing;
    let updated;
    try { updated = editWeblinkMarkdown(markdown,info,address,description); }
    catch (_) { throw Error(uiText('weblink.invalidProperties')); }
    const write = async (before, after) => {
      const {vault} = this.app;
      const checkSnapshot = text => {
        if (file.path !== path || vault.getAbstractFileByPath(path) !== file || text !== before)
          throw Error(uiText('weblink.changed'));
      };
      checkSnapshot(await vault.read(file));
      const {view, issue} = assetEditorGuard(this.app,path,before);
      if (issue) throw Error(issue);
      if (before === after) return;
      if (view) {
        const editor = view.editor;
        editor.replaceRange(after,editor.offsetToPos(0),editor.offsetToPos(before.length));
        await view.save();
        if (!sameCoverEditorContent(await vault.read(file),after))
          throw Error(uiText('weblink.changed'));
      } else {
        await vault.process(file,current => {
          checkSnapshot(current);
          if (assetOpenEditors(this.app,path).length) throw Error(uiText('weblink.changed'));
          return after;
        });
      }
    };
    await write(markdown,updated);
    if (destination === path) return;
    try {
      const occupant = this.app.vault.getAbstractFileByPath(destination);
      if (occupant && occupant !== file) throw Error(uiText("ui.a-file-with-this-name-already-exists"));
      if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file)
        throw Error(uiText('weblink.changed'));
      await this.app.fileManager.renameFile(file,destination);
      if (this.app.vault.getAbstractFileByPath(destination) !== file)
        throw Error(uiText('weblink.saveFailed'));
    } catch (error) {
      if (updated !== markdown) {
        try { await write(updated,markdown); }
        catch (_) { throw Error(uiText('weblink.partialSave')); }
      }
      throw error;
    }
  }
}

// A *physical* move changes the path of the real Markdown file. It must never
// be confused with a card reorder or a virtual link operation.
function physicalNoteMovePath(sourcePath, folderPath) {
  if (typeof sourcePath !== 'string' || !sourcePath.toLowerCase().endsWith('.md') ||
      sourcePath.startsWith('/') || sourcePath.includes('\\') ||
      sourcePath.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error(uiText("ui.invalid-note-path"));
  if (typeof folderPath !== 'string' || folderPath.startsWith('/') ||
      folderPath.includes('\\') || (folderPath !== '' && folderPath.split('/').some(part => !part || part === '.' || part === '..')))
    throw new Error(uiText("ui.invalid-destination-folder"));
  const filename = sourcePath.split('/').pop();
  const target = folderPath ? `${folderPath}/${filename}` : filename;
  if (target === sourcePath) throw new Error(uiText("ui.the-note-is-already-in-this-folder"));
  return target;
}

// Obsidian owns real file moves: fileManager.renameFile updates vault file
// bookkeeping and internal links according to the user's Obsidian settings.
// This dialog does not modify YAML, virtual sources, or other Markdown files.

// v0.1.47 – read-only inspection of assets for the selected Markdown note.
// No attachment is moved, copied or edited at this stage. The underscore in
// The target comes from the vault's configured attachment location.
function noteAssetsFolderPath(notePath, folderName = '', app = null) {
  if (app) return vnVtnAssetFolder(app, notePath);
  const slash = String(notePath).lastIndexOf('/');
  return `${slash < 0 ? '' : notePath.slice(0,slash+1)}${folderName}`;
}
// r7: Preserve the exact file identities resolved BEFORE a physical note move.
// Relative links can otherwise lose their meaning after renameFile relocates
// the note (including .css links). Recovery is permitted only for unchanged
// note bytes and identical positioned link tokens; never guess from names.
// v0.1.74 – A cover is a note-owned YAML property, not a visible image in
// the document body. Its link participates in exactly the same asset safety
// checks as other linked files; file paths are resolved by Obsidian.
function noteCoverProperty(frontmatter) {
  if(!frontmatter || typeof frontmatter!=='object' || Array.isArray(frontmatter))return null;
  const names=Object.keys(frontmatter).filter(name=>name.toLocaleLowerCase()==='cover');
  if(names.length!==1)return null;
  return {name:names[0],value:frontmatter[names[0]]};
}
function noteCoverLink(value) {
  if(typeof value!=='string')return null;
  const match=/^\[\[([^\]\r\n]+)\]\]$/.exec(value.trim());
  if(!match)return null;
  const target=match[1].split(/[|#]/,1)[0].trim();
  if(!target || /^(?:https?:|data:|file:|obsidian:|\/\/)/i.test(target))return null;
  try{return decodeURIComponent(target);}catch(_){return null;}
}
function noteCoverFile(app,note,frontmatter) {
  const target=noteCoverLink(noteCoverProperty(frontmatter)?.value);
  if(!target)return null;
  // An explicit Vault-relative path is authoritative. Only fall back to
  // Obsidian's contextual link resolver for relative/name-only paths.
  let file=app.vault.getAbstractFileByPath(target);
  // All covers written by VN contain an explicit Vault-relative path. Do not
  // turn a missing explicit path into a different same-named attachment.
  if(!(file instanceof TFile) && target.includes('/') && !target.startsWith('../') && !target.startsWith('./'))return null;
  if(!(file instanceof TFile))try{file=app.metadataCache.getFirstLinkpathDest(target,note.path);}catch(_){}
  return file instanceof TFile && IMAGE_EXTENSIONS.has(file.extension.toLowerCase()) ? file : null;
}
function positionedCoverEntry(text) {
  // Only match a scalar cover property in the actual initial YAML block.
  // Positions must be verifiable before any automatic link rewrite.
  const match=/^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  if(!match)return null;
  let parsed;
  try{parsed=parseNoteFrontmatter(text);}catch(_){return null;}
  const cover=noteCoverProperty(parsed);
  if(!noteCoverLink(cover?.value))return null;
  const body=match[1], bodyOffset=match[0].indexOf(body);
  const lines=/^([ \t]*cover[ \t]*:[ \t]*)(["']?)(\[\[[^\]\r\n]+\]\])\2[ \t]*(?:#.*)?$/gmi;
  let found=null, line;
  while((line=lines.exec(body))!==null) {
    if(line[3]!==cover.value)continue;
    const start=bodyOffset+line.index+line[1].length+line[2].length;
    if(found)return null; // duplicate/ambiguous mapping
    found={link:noteCoverLink(cover.value),coverProperty:cover.name,position:{start:{offset:start},end:{offset:start+line[3].length}}};
  }
  return found;
}
function cacheWithCoverEntry(cache,text) {
  if(!cache || typeof text!=='string')return cache;
  const cover=positionedCoverEntry(text);
  if(!cover)return cache;
  const previous=Array.isArray(cache.links)?cache.links:[];
  // Obsidian can also report this same YAML cover in frontmatterLinks, whose
  // position is not guaranteed to be the exact [[...]] token. The verified
  // positionedCoverEntry above is canonical for this one property; otherwise
  // a second, differently positioned cache entry falsely blocks a valid move.
  // Keep all OTHER frontmatter links intact and subject to strict checking.
  const frontmatterLinks=Array.isArray(cache.frontmatterLinks)
    ? cache.frontmatterLinks.filter(entry => String(entry?.key||'').toLocaleLowerCase()!=='cover')
    : cache.frontmatterLinks;
  const links=[...previous.filter(x=>x.position?.start?.offset!==cover.position.start.offset),cover];
  return {...cache,links,frontmatterLinks};
}
function movedAssetEntryKey(type,entry) {
  const a=entry?.position?.start?.offset,b=entry?.position?.end?.offset;
  return Number.isInteger(a)&&Number.isInteger(b)&&typeof entry?.link==='string'
    ? `${type}:${a}:${b}:${entry.link}` : null;
}
function captureMovedAssetRecovery(app,note,text) {
  const cache=cacheWithCoverEntry(app.metadataCache.getFileCache(note),text);
  if(!cache||typeof text!=='string')return null;
  const entries=new Map();
  // Record the exact unresolved local links BEFORE the native note move.
  // They may not block other verified attachments if still unchanged, but
  // a newly broken link must never be dismissed as pre-existing.
  const originallyMissing=new Map();
  for(const type of ['embeds','links','frontmatterLinks'])for(const entry of Array.isArray(cache[type])?cache[type]:[]) {
    const key=movedAssetEntryKey(type,entry);
    if(!key)continue;
    const start=entry.position.start.offset,end=entry.position.end.offset;
    if(start<0||end>text.length||end<=start)continue;
    const raw=entry.link.trim();
    if(!raw||/^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(raw))continue;
    let target=raw.split('#',1)[0].split('|',1)[0].replace(/^<|>$/g,'');
    try{target=decodeURIComponent(target);}catch(_){}
    let file=null;
    try{file=app.metadataCache.getFirstLinkpathDest(target,note.path);}catch(_){}
    const token=text.slice(start,end);
    if(!(file instanceof TFile)) {
      // Mirror inspectNoteAssets' local-attachment classification. An ordinary
      // wiki link to a missing Markdown page is not an attachment candidate.
      if(type==='embeds'||/\.(?:png|jpe?g|gif|svg|webp|bmp|avif|pdf|mp3|wav|m4a|mp4|mov|webm|zip|heic|css)$/i.test(target))
        originallyMissing.set(key,{type,entry,token,raw:entry.link.trim()});
      continue;
    }
    if(file.extension.toLowerCase()==='md')continue;
    // Exact source token must be one of the syntaxes our link editor supports.
    if(!parsePositionedAssetLink(text,entry,note.path,file.path))continue;
    entries.set(key,{type,entry,file,path:file.path,token});
  }
  return entries.size||originallyMissing.size?{noteText:text,entries,originallyMissing}:null;
}
function movedAssetEntries(cache,type,recovery) {
  const entries=[...(Array.isArray(cache?.[type])?cache[type]:[])];
  if(recovery){
    const seen=new Set(entries.map(entry=>movedAssetEntryKey(type,entry)));
    for(const [key,record] of recovery.entries)if(record.type===type&&!seen.has(key))entries.push(record.entry);
  }
  return entries;
}
function movedAssetEntryDestination(app,entry,type,note,recovery,rawTarget) {
  const key=movedAssetEntryKey(type,entry);
  const known=key&&recovery?.entries.get(key);
  if(known&&app.vault.getAbstractFileByPath(known.path)===known.file &&
     recovery.noteText.slice(entry.position.start.offset,entry.position.end.offset)===known.token)
    return {file:known.file,recovered:true};
  const originallyMissing=key&&recovery?.originallyMissing?.get(key);
  if(originallyMissing&&recovery.noteText.slice(entry.position.start.offset,entry.position.end.offset)===originallyMissing.token)
    return {file:null,recovered:false,originallyMissing:true};
  let file=null;
  try{file=app.metadataCache.getFirstLinkpathDest(rawTarget,note.path);}catch(_){}
  return {file,recovered:false};
}

function inspectNoteAssets(app, noteFile, folderName = '', recovery = null, sourceText = null, resolvedFolder = null) {
  const folderPath = resolvedFolder === null ? noteAssetsFolderPath(noteFile.path, folderName, app) : resolvedFolder;
  const folder = folderPath ? app.vault.getAbstractFileByPath(folderPath) : app.vault.getRoot();
  const folderExists = folder instanceof TFolder;
  const folderAssets = folderExists ? (folder.children || []).filter(item => item instanceof TFile && item.extension.toLowerCase() !== 'md') : [];
  const cache = cacheWithCoverEntry(app.metadataCache.getFileCache(noteFile),sourceText);
  const links = [];
  const seen = new Set();
  const unresolved = [];
  const newlyUnresolved=[];
  const previouslyUnresolved=[];
  for(const kind of ['embeds','links','frontmatterLinks']) {
    for(const entry of movedAssetEntries(cache,kind,recovery)) {
      const raw = typeof entry?.link === 'string' ? entry.link.trim() : '';
      if(!raw || /^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(raw)) continue;
      const pathPart = raw.split('#',1)[0].split('|',1)[0];
      let target = pathPart.replace(/^<|>$/g,'');
      try { target = decodeURIComponent(target); } catch(_) { /* keep raw link */ }
      const {file,originallyMissing} = movedAssetEntryDestination(app,entry,kind,noteFile,recovery,target);
      if(file instanceof TFile) {
        if(file.extension.toLowerCase() === 'md' || seen.has(file.path)) continue;
        seen.add(file.path);
        links.push({ path:file.path, file, location: (folderPath ? file.path.startsWith(folderPath + '/') : !file.path.includes('/')) ? 'local' : 'external' });
      } else if(kind === 'embeds' || /\.(?:png|jpe?g|gif|svg|webp|bmp|avif|pdf|mp3|wav|m4a|mp4|mov|webm|zip|heic|css)$/i.test(target)) {
        if(!unresolved.includes(raw))unresolved.push(raw);
        const bucket=originallyMissing?previouslyUnresolved:newlyUnresolved;
        if(!bucket.includes(raw))bucket.push(raw);
      }
    }
  }
  // Read-only inspection is often called without the source Markdown text.
  // Cover metadata still needs to count as an existing attachment there.
  const coverProperty=noteCoverProperty(cache?.frontmatter);
  if(coverProperty?.value){
    const cover=noteCoverFile(app,noteFile,cache.frontmatter);
    if(cover && !seen.has(cover.path)){
      seen.add(cover.path);
      links.push({path:cover.path,file:cover,location:(folderPath ? cover.path.startsWith(folderPath+'/') : !cover.path.includes('/'))?'local':'external'});
    } else if(!cover && !unresolved.includes(String(coverProperty.value))){
      unresolved.push(String(coverProperty.value));newlyUnresolved.push(String(coverProperty.value));
    }
  }
  links.sort((a,b)=>a.path.localeCompare(b.path,'de',{sensitivity:'base',numeric:true}));
  const linkedPaths = new Set(links.map(x=>x.path));
  const otherFiles = folderAssets.filter(file=>!linkedPaths.has(file.path));
  return { notePath:noteFile.path, folderPath, folderExists, cacheAvailable:!!cache,
    links, unresolved, previouslyUnresolved, newlyUnresolved, folderAssetCount:folderAssets.length, otherFiles };
}


// v0.1.59 – read-only note information, deliberately distinguishing the
// physical Markdown path from the virtual container hierarchy. Never writes.
function virtualContainerPath(store, containerId) {
  const parts = [];
  const visited = new Set();
  let id = containerId;
  while (id !== null && id !== undefined) {
    const container = store?.get?.(id);
    if (!container || visited.has(container.id)) break;
    visited.add(container.id);
    parts.unshift(container.name);
    id = container.parentId;
  }
  return parts.join(' / ');
}

// A single, deliberately low-height metadata line below the unchanged
// excerpt. The same delayed hints as the toolbar apply to provenance icons.
function createCardOriginLine(origins) {
  if (!origins.folders.length && !origins.manual && !origins.propertyFilters.length) return null;
  const row = el('div', 'ovn-card-origins');
  row.append(el('span', 'ovn-sr-only', uiText("ui.origin-of-the-preview-card")));
  const item = (iconName, text, tooltip) => {
    const chip = el('span', 'ovn-card-origin-item');
    chip.setAttribute('data-ovn-tooltip', tooltip);
    // Native `title` and icon `aria-label` can cause immediate popups in
    // Obsidian. Keep screen-reader context without triggering those popups.
    chip.append(el('span', 'ovn-sr-only', tooltip));
    const icon = el('span', 'ovn-card-origin-icon');
    icon.setAttribute('aria-hidden', 'true');
    setIcon(icon, iconName);
    chip.append(icon);
    if (text) chip.append(el('span', 'ovn-card-origin-name', text));
    row.append(chip);
  };
  if (origins.folders.length) {
    const names = origins.folders.map(cardOriginFolderLabel);
    const label = names[0] + (names.length > 1 ? ` +${names.length - 1}` : '');
    item('folder', label, uiText(origins.folders.length === 1 ? 'collections.originFolder' : 'collections.originFolders', {
      paths: origins.folders.map(path => path || uiText('ui.root-vault-label')).join(', '),
    }));
  }
  if (origins.manual) item('link', '', uiText('collections.originManual'));
  if (origins.propertyFilters.length)
    item('list-filter', '', uiText('collections.originQuery', {query: cardOriginPropertyDescription(origins.propertyFilters)}));
  return row;
}

class NoteInfoModal extends Modal {
  constructor(app, plugin, notePath, containerId) {
    super(app);
    this.plugin = plugin;
    this.notePath = notePath;
    this.containerId = containerId;
  }
  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-note-info-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3', '', uiText("ui.note-information")));
    const file = this.app.vault.getAbstractFileByPath(this.notePath);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      this.contentEl.append(el('p', 'ovn-form-error', uiText("ui.this-note-is-no-longer-available")));
    } else {
      const details = el('div', 'ovn-note-info-details');
      const field = (label, value) => {
        const row = el('div', 'ovn-note-info-field');
        row.append(el('div', 'ovn-note-info-label', label), el('div', 'ovn-note-info-value', value));
        details.append(row);
      };
      field(uiText("ui.note"), file.basename);
      const pathRow = el('div', 'ovn-note-info-field');
      pathRow.append(el('div', 'ovn-note-info-label', uiText("ui.note-location")));
      const pathLine = el('div', 'ovn-note-info-path-line');
      pathLine.append(el('div', 'ovn-note-info-value', file.path));
      const copy = el('button', 'ovn-note-info-copy', uiText("ui.copy-path"));
      copy.type = 'button';
      copy.setAttribute('aria-label', uiText("ui.copy-note-path"));
      copy.addEventListener('click', async () => {
        try {
          if (!globalThis.navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
          await globalThis.navigator.clipboard.writeText(file.path);
          new Notice(uiText("ui.note-path-copied"));
        } catch (_) {
          new Notice(uiText("ui.could-not-copy-note-path"));
        }
      });
      pathLine.append(copy);
      pathRow.append(pathLine);
      details.append(pathRow);
      const container = this.plugin.store.get(this.containerId);
      field(uiText("ui.collection-virtual"), container ? virtualContainerPath(this.plugin.store, this.containerId) : uiText("ui.collection-no-longer-available"));
      if (container?.kind === 'collection') {
        const origins = matchingCardOrigins(container, file, this.app.metadataCache, vnCategoryApi(this.app));
        if (origins.folders.length) field(origins.folders.length === 1 ? uiText("ui.associated-folder") : uiText("ui.associated-folders"), origins.folders.map(path => path || uiText("ui.root-vault-location")).join(' · '));
        if (origins.manual) field(uiText("ui.manual-assignment"), uiText("collections.originManual"));
        if (origins.propertyFilters.length) field(uiText("ui.property-interrogation"), cardOriginPropertyDescription(origins.propertyFilters));
        if (!origins.folders.length && !origins.manual && !origins.propertyFilters.length)
          field(uiText("ui.origin-of-the-preview-card"), uiText("ui.currently-not-clearly-determinable"));
      }
      try {
        const inventory = inspectNoteAssets(this.app, file);
        field(uiText("ui.recognised-annexes"), inventory.cacheAvailable ? String(inventory.links.length) : uiText("ui.not-available-yet"));
        // A manually assigned cover is already part of inventory.links.
        // Identify it separately without counting the same attachment twice.
        if (inventory.cacheAvailable) {
          const cover = noteCoverFile(this.app, file, this.app.metadataCache.getFileCache(file)?.frontmatter);
          if (cover && inventory.links.some(item => item.path === cover.path))
            field(uiText("ui.of-which-thumbnail"), cover.name);
        }
        if (!inventory.cacheAvailable || inventory.unresolved.length) {
          details.append(el('p', 'ovn-note-info-hint',
            inventory.cacheAvailable
              ? uiText("ui.linkage-cannot-be-resolved-the-number-displayed", {0: (inventory.unresolved.length), 1: (inventory.unresolved.length===1?' konnte':'en konnten')})
              : uiText("ui.obsidian-s-link-information-is-not-yet")));
        }
      } catch (_) {
        field(uiText("ui.recognised-annexes"), uiText("ui.not-available-yet"));
        details.append(el('p','ovn-note-info-hint',uiText("ui.could-not-check-attachments-right-now")));
      }
      this.contentEl.append(details);
    }
    const actions = el('div', 'ovn-modal-actions');
    const close = el('button', 'mod-cta', uiText("dialog.close"));
    close.type = 'button';
    close.addEventListener('click', () => this.close());
    actions.append(close);
    this.contentEl.append(actions);
  }
}

// v0.1.50 – Cross-note attachment references and a READ-ONLY organization
// proposal. A link in two notes does not establish exclusive ownership, so
// shared assets MUST be copied and the selected note's links updated in a
// separate, validated write operation. This stage performs NO writes.
function assetReferenceAnalysis(app, noteFile, inventory) {
  const notes = typeof app.vault.getMarkdownFiles === 'function' ? app.vault.getMarkdownFiles() : null;
  const paths = new Set(inventory.links.map(item => item.path));
  const users = new Map(inventory.links.map(item => [item.path,new Set()]));
  const unavailable = [];
  if (!Array.isArray(notes)) return {available:false, complete:false, unavailable:[uiText("ui.note-index-not-available")], users};
  for(const md of notes) {
    if(!(md instanceof TFile) || md.extension.toLowerCase() !== 'md')continue;
    let cache;
    try { cache=app.metadataCache.getFileCache(md); } catch(_) { cache=null; }
    if(!cache) { unavailable.push(md.path); continue; }
    const cover=noteCoverFile(app,md,cache.frontmatter);
    if(cover && paths.has(cover.path))users.get(cover.path).add(md.path);
    for(const type of ['embeds','links','frontmatterLinks']) {
      for(const entry of Array.isArray(cache[type]) ? cache[type] : []) {
        const raw=typeof entry?.link==='string'?entry.link.trim():'';
        if(!raw || /^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(raw)) continue;
        const ref=raw.split('#',1)[0].split('|',1)[0].replace(/^<|>$/g,'');
        let target=ref;
        try{target=decodeURIComponent(ref);}catch(_){}
        let dest=null;
        try{dest=app.metadataCache.getFirstLinkpathDest(target,md.path);}catch(_){}
        if(dest instanceof TFile && paths.has(dest.path)) users.get(dest.path).add(md.path);
      }
    }
  }
  // The selected note's scan already identified these links; record them even
  // if getMarkdownFiles has not indexed it. Unavailable coverage remains visible.
  for(const item of inventory.links)users.get(item.path).add(noteFile.path);
  return {available:true, complete:unavailable.length===0, unavailable, users};
}
function planNoteAssetOrganization(app,noteFile,folderName='',scanned=null,recovery=null,moveContext=false,sourceText=null,resolvedFolder=null) {
  const inventory=scanned || inspectNoteAssets(app,noteFile,folderName,recovery,sourceText,resolvedFolder);
  const usage=assetReferenceAnalysis(app,noteFile,inventory);
  const targetFolder=resolvedFolder === null ? noteAssetsFolderPath(noteFile.path,folderName,app) : resolvedFolder;
  const folder=targetFolder?app.vault.getAbstractFileByPath(targetFolder):app.vault.getRoot();
  const occupied=new Set(folder instanceof TFolder ? (folder.children||[]).map(f=>f.name.toLocaleLowerCase()) : []);
  const rows=[];
  for(const asset of inventory.links) {
    const others=Array.from(usage.users.get(asset.path)||[]).filter(p=>p!==noteFile.path).sort((a,b)=>a.localeCompare(b,'de'));
    const local=asset.location==='local';
    const shared=others.length>0;
    // r8: A moved note may safely copy externally referenced assets even when
    // unrelated Markdown caches are temporarily missing. Such missing caches
    // MUST still prevent deletion of the original, but not a verified copy.
    // If the file is already in the target folder, leave it in place.
    // A moved note receives new, distinct files even if the old asset already
    // happens to lie in its configured target folder. For manual organization,
    // copy shared/external files; a missing index must not assert exclusivity.
    let operation=moveContext?'copy':!usage.complete?'unverified':
      shared?'copy':local?'keep':'move';
    let targetPath=asset.path;
    if(operation==='copy'||operation==='move') {
      let fileName=asset.file.name;
      // Copy within the same attachment folder needs a new name. Existing
      // target collisions also use the selected note's name as a prefix.
      if(occupied.has(fileName.toLocaleLowerCase()) || (local&&operation==='copy'))
        fileName=`${noteFile.basename}--${asset.file.name}`;
      const dot=fileName.lastIndexOf('.');
      let stem=dot>0?fileName.slice(0,dot):fileName;
      let extension=dot>0?fileName.slice(dot):'';
      let candidate=fileName;
      for(let suffix=2;occupied.has(candidate.toLocaleLowerCase());suffix++) candidate=`${stem}-${suffix}${extension}`;
      occupied.add(candidate.toLocaleLowerCase());
      targetPath=targetFolder?`${targetFolder}/${candidate}`:candidate;
    }
    rows.push({sourcePath:asset.path,targetPath,operation,sharedWith:others,
      needsLinkUpdate:operation==='copy',location:asset.location});
  }
  return {inventory,usage,rows,targetFolder};
}

// v0.1.51 – deliberately conservative, copy-only, single-note asset organizer.
// All bytes of an original attachment survive; no destructive move or delete.
// Only cache-position-verified wiki/Markdown inline links may be rewritten.
const ASSET_COPY_LIMIT = 64 * 1024 * 1024; // Avoid loading arbitrarily large videos into memory.
function assetPathIsSafe(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') &&
    !path.includes('\\') && path.split('/').every(p => p && p !== '.' && p !== '..' && !/[\0\r\n]/.test(p));
}
function assetRelativePath(notePath, assetPath) {
  const from = notePath.split('/').slice(0,-1);
  const to = assetPath.split('/');
  while(from.length && to.length && from[0] === to[0]) { from.shift(); to.shift(); }
  return [...from.map(()=> '..'), ...to].join('/');
}
function assetEncodeMarkdownPath(path) {
  return path.split('/').map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, x => '%' + x.charCodeAt(0).toString(16).toUpperCase())).join('/');
}
// Return the exact source span to replace, preserving prefixes, aliases,
// fragments, Markdown alt text, optional title, and surrounding markup.
function parsePositionedAssetLink(source, entry, notePath, targetPath, explicitRelative=false) {
  const pos=entry?.position;
  const start=pos?.start?.offset, end=pos?.end?.offset;
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end>source.length||end<=start) return null;
  const token=source.slice(start,end);
  let match, oldPath, replacement, verifyLink;
  if((match=/^(!?\[\[)([^\]\r\n]+)(\]\])$/.exec(token))) {
    const inner=match[2];
    const divider=inner.search(/[|#]/);
    oldPath=divider<0?inner:inner.slice(0,divider);
    if(!oldPath || /[|\]#]/.test(targetPath))return null;
    replacement=match[1]+targetPath+(divider<0?'':inner.slice(divider))+match[3];
  } else if((match=/^(!?\[[^\]\r\n]*\]\()(<[^>\r\n]*>|(?:\\.|[^()\s])+)(\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?(\))$/.exec(token))) {
    const isAngle=match[2].startsWith('<');
    const link=isAngle?match[2].slice(1,-1):match[2];
    const hash=link.indexOf('#');
    oldPath=hash<0?link:link.slice(0,hash);
    if(!oldPath)return null;
    const relative=assetEncodeMarkdownPath(assetRelativePath(notePath,targetPath));
    // When Obsidian finds an import via fallback, the newly generated path
    // can look identical. Make the intended note-relative location explicit.
    if(explicitRelative&&oldPath===relative)verifyLink='./'+assetRelativePath(notePath,targetPath);
    const destination=(verifyLink?'./'+relative:relative)+(hash<0?'':link.slice(hash));
    replacement=match[1]+(isAngle?`<${destination}>`:destination)+(match[3]||'')+match[4];
  } else return null;
  if(!oldPath||/^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(oldPath))return null;
  let decoded=oldPath;
  try {decoded=decodeURIComponent(decoded);}catch(_){return null;}
  // This is intentionally a strict subset; escaped paths and nested links are
  // not rewritten automatically until tested independently.
  if(decoded.includes('\\'))return null;
  return {start,end,old:token,new:replacement,resolution:decoded,verifyLink};
}
// Frontmatter cache offsets can be relative to a property rather than the note.
function positionedPropertyAssetEdit(text, document, entry, notePath, targetPath) {
  if (!document || typeof entry.key !== 'string') return null;
  let value = document.root.get(entry.key, true);
  if (!value) {
    const indexed = /^(.*)\.(\d+)$/.exec(entry.key);
    if (!indexed) return null;
    const sequence = document.root.get(indexed[1], true);
    if (!isSeq(sequence)) return null;
    value = sequence.items[Number(indexed[2])];
  }
  const matches = [];
  for (const scalar of isSeq(value) ? value.items : [value]) {
    if (!isScalar(scalar) || typeof scalar.value !== 'string' || !scalar.range) continue;
    if (scalar.type !== 'QUOTE_SINGLE' && scalar.type !== 'QUOTE_DOUBLE') continue;
    if (!/^\[\[[^\]\r\n]+\]\]$/.test(scalar.value)) continue;
    const position = {start:{offset:0},end:{offset:scalar.value.length}};
    const edit = parsePositionedAssetLink(scalar.value, {position}, notePath, targetPath);
    if (!edit || edit.resolution !== folderScanLinkTarget(entry.link)) continue;
    const start = document.offset + scalar.range[0], end = document.offset + scalar.range[1];
    const replacement = scalar.type === 'QUOTE_SINGLE'
      ? "'" + edit.new.replace(/'/g, "''") + "'"
      : JSON.stringify(edit.new);
    matches.push({start,end,old:text.slice(start,end),new:replacement,resolution:edit.resolution});
  }
  return matches.length === 1 ? matches[0] : null;
}

function assetPropertyDocument(text) {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  if (!match) return null;
  const parsed = parseDocument(match[1]);
  return !parsed.errors.length && isMap(parsed.contents)
    ? {root:parsed.contents,offset:match[0].indexOf('\n')+1}
    : null;
}

function resolvedByRecovery(edit,entry,type,recovery,dest) {
  const known=recovery?.entries.get(movedAssetEntryKey(type,entry));
  return !!known&&known.file===dest &&
    recovery.noteText.slice(edit.start,edit.end)===known.token &&edit.old===known.token;
}
// Prefer the indexed span. If offsets differ (for example with CRLF), only
// accept the indexed line/column span when it contains Obsidian's exact token.
function currentAssetLinkPosition(text,entry) {
  const pos=entry.position, original=entry.original;
  const start=pos?.start?.offset, end=pos?.end?.offset;
  if (typeof original!=='string' || !original || text.slice(start,end)===original) return pos;
  const lines=[0];
  for(let i=text.indexOf('\n');i>=0;i=text.indexOf('\n',i+1))lines.push(i+1);
  const offset=point=>{
    if(!Number.isInteger(point?.line)||!Number.isInteger(point.col)||point.col<0)return null;
    const begin=lines[point.line];
    if(begin===undefined)return null;
    const value=begin+point.col;
    return value<=(lines[point.line+1]??text.length)?value:null;
  };
  const from=offset(pos?.start), to=offset(pos?.end);
  if(from===null||to===null||text.slice(from,to)!==original)return null;
  return {start:{offset:from},end:{offset:to}};
}

function buildAssetLinkEdits(app,noteFile,text,cache,assetRows,recovery=null,explicitRelative=false) {
  cache=cacheWithCoverEntry(cache,text);
  const destinations=new Map(assetRows.map(row=>[row.sourcePath,row.targetPath]));
  const seen=new Map();
  const counts=new Map(assetRows.map(row=>[row.sourcePath,0]));
  const problems=new Set(), rejected=new Set();
  const properties=(cache?.frontmatterLinks?.length||cache?.links?.some(entry=>entry.coverProperty))
    ? assetPropertyDocument(text) : null;
  for(const type of ['embeds','links','frontmatterLinks']) {
    for(const entry of movedAssetEntries(cache,type,recovery)) {
      const raw=typeof entry?.link==='string'?entry.link.trim():'';
      if(!raw)continue;
      const pathPart=raw.split('#',1)[0].split('|',1)[0].replace(/^<|>$/g,'');
      let decoded=pathPart;
      try{decoded=decodeURIComponent(decoded);}catch(_){}
      const resolved=movedAssetEntryDestination(app,entry,type,noteFile,recovery,decoded);
      const dest=resolved.file;
      if(!(dest instanceof TFile)||!destinations.has(dest.path))continue;
      const target=destinations.get(dest.path);
      const propertyKey=type==='frontmatterLinks' ? entry.key : entry.coverProperty;
      const isProperty=type==='frontmatterLinks'||Boolean(propertyKey);
      const position=isProperty ? null : recovery ? entry.position : currentAssetLinkPosition(text,entry);
      const edit=isProperty
        ? positionedPropertyAssetEdit(text,properties,{...entry,key:propertyKey},noteFile.path,target)
        : parsePositionedAssetLink(text,position ? {position} : entry,noteFile.path,target,explicitRelative);
      let reason=null;
      if(!edit) {
        reason=isProperty
          ? uiText('folderCleanup.propertyLink',{property:propertyKey||raw})
          : !position || !Number.isInteger(position.start?.offset) || !Number.isInteger(position.end?.offset)
            ? uiText('folderCleanup.linkPosition')
            : uiText('folderCleanup.linkFormat');
      }else if(edit.old===edit.new)reason=uiText('folderCleanup.sameLink');
      else{
        let file=null;
        try {file=app.metadataCache.getFirstLinkpathDest(edit.resolution,noteFile.path);}catch(_){}
        if(file!==dest && !resolvedByRecovery(edit,entry,type,recovery,dest))reason=uiText('folderCleanup.linkTarget');
      }
      if(reason){
        rejected.add(dest.path);
        const link=typeof entry.original==='string' && entry.original.trim() ? entry.original : raw;
        const line=entry.position?.start?.line;
        const details={reason,link:link.slice(0,250)};
        problems.add(Number.isInteger(line)&&line>=0&&!isProperty
          ? uiText('folderCleanup.linkReasonAtLine',{...details,line:line+1})
          : uiText('folderCleanup.linkReason',details));
        continue;
      }
      const key=`${edit.start}:${edit.end}`;
      if(seen.has(key)) {
        if(seen.get(key).new!==edit.new)problems.add(uiText("ui.contradictory-link", [dest.path]));
        continue;
      }
      edit.sourcePath=dest.path;
      if(edit.verifyLink)edit.verifyTarget=target;
      seen.set(key,edit);
      counts.set(dest.path,counts.get(dest.path)+1);
    }
  }
  for(const row of assetRows)if(!counts.get(row.sourcePath)&&!rejected.has(row.sourcePath))problems.add(uiText("ui.no-verifiable-link-position", [row.sourcePath]));
  const edits=[...seen.values()].sort((a,b)=>b.start-a.start);
  for(let i=1;i<edits.length;i++)if(edits[i].end>edits[i-1].start)problems.add(uiText("ui.overlapping-links"));
  return {edits,counts,problems:[...problems]};
}
function applyAssetLinkEdits(text,edits) {
  let output=text;
  for(const item of edits) {
    if(output.slice(item.start,item.end)!==item.old)throw new Error(uiText("ui.link-position-is-no-longer-current"));
    output=output.slice(0,item.start)+item.new+output.slice(item.end);
  }
  return output;
}
async function assetSHA256(buffer) {
  const subtle=globalThis.crypto?.subtle;
  if(!subtle || typeof subtle.digest!=='function')throw new Error(uiText("ui.secure-sha-256-testing-is-not-available-in-this"));
  const bytes=await subtle.digest('SHA-256',buffer);
  return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
async function assetDestinationAvailable(app, targetPath) {
  if(!assetPathIsSafe(targetPath)||app.vault.getAbstractFileByPath(targetPath))return false;
  const slash=targetPath.lastIndexOf('/');
  const folder=slash<0?'':targetPath.slice(0,slash);
  const name=targetPath.slice(slash+1).toLocaleLowerCase();
  const actual=folder?app.vault.getAbstractFileByPath(folder):app.vault.getRoot?.();
  if(actual && !(actual instanceof TFolder))return false;
  if(actual && (actual.children||[]).some(item=>item.name.toLocaleLowerCase()===name))return false;
  if(typeof app.vault.adapter?.exists!=='function')return false;
  return !(await app.vault.adapter.exists(targetPath,false));
}
function assetOpenEditors(app,notePath) {
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  return Array.isArray(leaves)?leaves.map(leaf=>leaf?.view).filter(view=>view?.file?.path===notePath):[];
}
// Obsidian recommends Editor for open notes, Vault.process for closed notes.
// A single open, clean editor can be safely changed via its public Editor API.
// Multiple open views, dirty contents or unavailable APIs are NOT overwritten.
function assetEditorGuard(app,notePath,text) {
  const views=assetOpenEditors(app,notePath);
  if(!views.length)return {view:null,issue:null};
  if(views.length!==1)return {view:null,issue:uiText("ui.the-note-is-open-multiple-times-in")};
  const view=views[0],editor=view?.editor;
  if(typeof editor?.getValue!=='function'||typeof editor?.offsetToPos!=='function'||
     typeof editor?.replaceRange!=='function'||typeof view?.save!=='function')
    return {view:null,issue:uiText("ui.the-opened-note-does-not-support-a-2")};
  if(editor.getValue()!==text)return {view:null,issue:uiText("ui.the-note-contains-not-yet-saved-editor"),retryAfterSave:true};
  return {view,issue:null};
}
// Allow Obsidian's debounced editor save to settle after renameFile. This is
// READ-ONLY: never save/replace an open editor, and never treat persistent
// differences (real unsaved user changes) as a safe asset rewrite.
async function waitForMovedNoteEditor(app,notePath,attempts=10) {
  let last=null;
  for(let i=0;i<attempts;i++){
    const note=app.vault.getAbstractFileByPath(notePath);
    if(!(note instanceof TFile)||note.extension.toLowerCase()!=='md')
      return {text:null,issue:uiText("ui.the-postponed-note-no-longer-exists")};
    const text=await app.vault.read(note);
    const guard=assetEditorGuard(app,notePath,text);
    last={text,issue:guard.issue};
    if(!guard.issue)return last;
    // Any issue other than a transient saved-text mismatch must NOT retry.
    if(!guard.retryAfterSave)return last;
    if(i+1<attempts)await new Promise(resolve=>setTimeout(resolve,Math.min(130+i*70,400)));
  }
  return last;
}
async function prepareNoteAssetCopies(app,notePath,recovery=null,moveContext=false) {
  const note=app.vault.getAbstractFileByPath(notePath);
  if(!(note instanceof TFile)||note.extension.toLowerCase()!=='md')throw new Error(uiText("ui.the-markdown-note-is-no-longer-available"));
  const text=await app.vault.read(note);
  if(typeof app.fileManager?.getAvailablePathForAttachment!=='function')
    throw new Error(uiText("ui.obsidian-s-attachment-folder-resolution-is-not-available"));
  // getAvailablePathForAttachment is the canonical Obsidian attachment path.
  // getNewFileParent may follow a different rule (new notes vs attachments),
  // so do not plan with one helper and then reject it using the other.
  const nativePath=await app.fileManager.getAvailablePathForAttachment('vn-vtn-asset-check.png',note.path);
  if(!assetPathIsSafe(nativePath))throw new Error(uiText("ui.obsidian-s-attachment-target-is-invalid"));
  const nativeFolder=nativePath.includes('/')?nativePath.slice(0,nativePath.lastIndexOf('/')):'';
  const safeRecovery=recovery?.noteText===text ? recovery : null;
  const plan=planNoteAssetOrganization(app,note,undefined,null,safeRecovery,moveContext,text,nativeFolder);
  const blockers=[];
  if(!plan.inventory.cacheAvailable)blockers.push(uiText("ui.the-metadata-of-the-note-is-incomplete"));
  // A demonstrably pre-existing broken link is not evidence that a DIFFERENT,
  // fully resolved attachment is unsafe to copy. This exception applies only
  // to an unchanged pre-move snapshot; manual organization stays strict.
  const preexistingBroken=moveContext&&safeRecovery&&plan.inventory.newlyUnresolved.length===0
    ? plan.inventory.previouslyUnresolved : [];
  if(plan.inventory.unresolved.length && (!preexistingBroken.length || plan.inventory.newlyUnresolved.length))
    blockers.push(uiText("ui.non-resolvable-reference-s", [plan.inventory.unresolved.length, plan.inventory.unresolved.slice(0,3).join(' · ')]));
  // Global index coverage is mandatory for trash, not for copying a known
  // physical source and rewriting verified link spans in THIS moved note.
  // The manual organizer preserves its existing strict full-index policy.
  if(!plan.usage.complete&&!moveContext)blockers.push(uiText("ui.not-all-notes-are-available-in-the-link-index"));
  if(plan.targetFolder && !assetPathIsSafe(plan.targetFolder))blockers.push(uiText("ui.the-destination-folder-cannot-be-reliably-addressed"));
  if(plan.targetFolder&&!app.vault.getAbstractFileByPath(plan.targetFolder)&&typeof app.vault.adapter?.exists==='function'&&await app.vault.adapter.exists(plan.targetFolder,false))
    blockers.push(uiText("ui.a-destination-folder-with-a-different-upper-case-or"));
  const editorGuard=assetEditorGuard(app,note.path,text);
  const rows=plan.rows.map(row=>({...row, effective: row.operation==='keep'?'keep':row.operation==='unverified'?'skip':'copy'}));
  const copies=rows.filter(row=>row.effective==='copy');
  if(copies.length && editorGuard.issue)blockers.push(editorGuard.issue);
  for(const row of copies){
    if(!assetPathIsSafe(row.sourcePath)||!assetPathIsSafe(row.targetPath)||row.targetPath===row.sourcePath)blockers.push(uiText("ui.invalid-attachment-path", [row.sourcePath]));
    if(!await assetDestinationAvailable(app,row.targetPath))blockers.push(uiText("ui.goal-exists-or-is-not-safely-free", [row.targetPath]));
  }
  const links=buildAssetLinkEdits(app,note,text,app.metadataCache.getFileCache(note),copies,safeRecovery);
  blockers.push(...links.problems);
  const bytes=new Map();
  const originals=new Map();
  const fingerprints=new Map();
  if(!blockers.length && copies.length)for(const row of copies){
    const original=app.vault.getAbstractFileByPath(row.sourcePath);
    if(!(original instanceof TFile)||original.extension.toLowerCase()==='md') {blockers.push(uiText("ui.source-missing", [row.sourcePath]));break;}
    if(!Number.isFinite(original.stat?.size)||original.stat.size>ASSET_COPY_LIMIT) {blockers.push(uiText("ui.source-too-large-or-without-size-maximum-64-mib", [row.sourcePath]));break;}
    const before={size:original.stat.size,mtime:original.stat.mtime};
    const binary=await app.vault.readBinary(original);
    if(binary.byteLength!==before.size || original.stat.size!==before.size || original.stat.mtime!==before.mtime) {blockers.push(uiText("ui.source-changed-during-testing", [row.sourcePath]));break;}
    const hash=await assetSHA256(binary);
    bytes.set(row.sourcePath,binary);
    originals.set(row.sourcePath,original);
    fingerprints.set(row.sourcePath,`${before.size}/${before.mtime}/${hash}`);
  }
  // Shared-with lists may change solely because other notes in the same batch
  // have just been moved/rewritten. They are diagnostic, NOT a write precondition.
  // The actual copy operation and target are retained in the strict signature.
  const signature=JSON.stringify({notePath,text,rows:rows.map(r=>[r.sourcePath,r.targetPath,r.effective]),
    edits:links.edits, fingerprints:[...fingerprints.entries()].sort((a,b)=>a[0].localeCompare(b[0])),blockers});
  return {note,plan,text,rows,copies,edits:links.edits,bytes,originals,fingerprints,blockers,signature,editorView:editorGuard.view,recovery:safeRecovery,moveContext,
    preexistingBroken};
}
async function applyNoteAssetCopies(app,preview) {
  const created=[];
  const result={success:false,created,error:null,linksChanged:false};
  try {
    if(!preview || preview.blockers.length || !preview.copies.length)throw new Error(uiText("ui.there-is-no-released-attachment-assignment"));
    // Exact fresh recheck; changes after preview always require a new preview.
    const fresh=await prepareNoteAssetCopies(app,preview.note.path,preview.recovery,preview.moveContext);
    if(fresh.signature!==preview.signature)throw new Error(uiText("ui.note-attachment-link-index-or-destination-has-changed-since"));
    if(fresh.blockers.length)throw new Error(fresh.blockers.join(' '));
    if(app.vault.getAbstractFileByPath(preview.note.path)!==preview.note)throw new Error(uiText("ui.the-note-has-been-replaced"));
    const folder=preview.plan.targetFolder?app.vault.getAbstractFileByPath(preview.plan.targetFolder):app.vault.getRoot();
    if(!folder){
      if(await app.vault.adapter.exists(preview.plan.targetFolder,false))throw new Error(uiText("ui.folders-for-attachments-are-now-occupied-by-another-path"));
      await app.vault.createFolder(preview.plan.targetFolder);
    }else if(!(folder instanceof TFolder))throw new Error(uiText("ui.the-goal-for-attachments-is-not-a-folder"));
    for(const row of fresh.copies){
      if(app.vault.getAbstractFileByPath(row.sourcePath)!==preview.originals.get(row.sourcePath))throw new Error(uiText("ui.source-has-been-replaced", [row.sourcePath]));
      if(!await assetDestinationAvailable(app,row.targetPath))throw new Error(uiText("ui.no-longer-free", [row.targetPath]));
      // createBinary explicitly rejects a pre-existing target: never overwrite.
      const newFile=await app.vault.createBinary(row.targetPath,fresh.bytes.get(row.sourcePath));
      created.push(row.targetPath);
      if(!(newFile instanceof TFile)||newFile.path!==row.targetPath)throw new Error(uiText("ui.copy-could-not-be-verified", [row.targetPath]));
      const check=await app.vault.readBinary(newFile);
      if(await assetSHA256(check)!==fresh.fingerprints.get(row.sourcePath).split('/').pop())throw new Error(uiText("ui.copy-does-not-match-with-source", [row.targetPath]));
    }
    for(const row of fresh.copies){
      const original=app.vault.getAbstractFileByPath(row.sourcePath);
      if(original!==preview.originals.get(row.sourcePath))throw new Error(uiText("ui.source-has-been-replaced", [row.sourcePath]));
      const current=await app.vault.readBinary(original);
      const verified=await assetSHA256(current);
      if(verified!==fresh.fingerprints.get(row.sourcePath).split('/').pop())throw new Error(uiText("ui.source-was-changed-during-the-copy-action", [row.sourcePath]));
    }
    const editorState=assetEditorGuard(app,preview.note.path,fresh.text);
    if(editorState.issue)throw new Error(editorState.issue);
    if(editorState.view!==preview.editorView)throw new Error(uiText("ui.the-editor-state-has-been-changed-since-the-preview"));
    if(editorState.view){
      // Guard every span against the live CodeMirror document; a direct
      // Vault.process call would race an open Editor's debounced save.
      const editor=editorState.view.editor;
      const expected=applyAssetLinkEdits(fresh.text,fresh.edits);
      if(await app.vault.read(preview.note)!==fresh.text||editor.getValue()!==fresh.text)
        throw new Error(uiText("ui.the-note-was-changed-before-the-editor-update"));
      for(const edit of fresh.edits){
        if(editor.getValue().slice(edit.start,edit.end)!==edit.old)
          throw new Error(uiText("ui.an-editor-link-has-changed"));
        editor.replaceRange(edit.new,editor.offsetToPos(edit.start),editor.offsetToPos(edit.end));
      }
      // Obsidian and editor plugins may normalize EOLs or the final newline
      // while replaceRange updates the document. Accept ONLY that documented
      // representation difference; any changed Markdown content still fails.
      if(!sameCoverEditorContent(editor.getValue(),expected))
        throw new Error(uiText("ui.the-editor-update-could-not-be-verified"));
      await editorState.view.save();
      const saved=await app.vault.read(preview.note);
      if(!sameCoverEditorContent(saved,expected) ||
         !sameCoverEditorContent(editor.getValue(),saved))
        throw new Error(uiText("ui.the-editor-change-was-not-reliably-saved"));
    }else{
      if(typeof app.vault.process!=='function')throw new Error(uiText("ui.atomic-note-change-is-not-supported"));
      await app.vault.process(preview.note,current=>{
        if(current!==fresh.text)throw new Error(uiText("ui.note-changed-after-preview-links-not-overwritten"));
        return applyAssetLinkEdits(current,fresh.edits);
      });
    }
    result.linksChanged=true;
    result.success=true;
  }catch(error){result.error=error?.message||String(error);}
  return result;
}

class NoteAssetsOrganizationModal extends Modal {
  constructor(app,plugin,path,onReturn=null,oldNotePath=null,recovery=null){super(app);this.plugin=plugin;this.path=path;this.oldNotePath=oldNotePath;this.recovery=recovery;this.preparing=false;this.running=false;this.preview=null;this.result=null;this.onReturn=onReturn;this.pendingOriginals=[];}
  onOpen(){this.modalEl.classList.add('ovn-modal','ovn-asset-inspection-modal','ovn-asset-organization-modal');void this.check();}
  close(){if(this.running)return;super.close();}
  onClose(){
    // Batch review reopens only after this modal has fully closed. Returning
    // never replays a file move and never performs an implicit asset write.
    const back=this.onReturn;this.onReturn=null;
    if(typeof back==='function')setTimeout(back,0);
  }
  async check(){
    if(this.preparing||this.running)return;
    this.preparing=true;this.preview=null;this.result=null;
    this.contentEl.replaceChildren(el('h3','',uiText("ui.assign-attachments-safety-check")),el('p','ovn-asset-muted',uiText("ui.note-references-and-attachments-are-checked-nothing")));
    try{this.preview=await prepareNoteAssetCopies(this.app,this.path,this.recovery,!!this.oldNotePath);}catch(error){this.result={success:false,error:error?.message||String(error),created:[]};}
    this.preparing=false;this.render();
  }
  render(){
    this.contentEl.replaceChildren(el('h3','',uiText("ui.assign-attachments-secure-copies")));
    const model=this.preview;
    if(model){
      this.contentEl.append(el('div','ovn-field-label',uiText("ui.note")),el('div','ovn-asset-path',model.note.path),
        el('p','ovn-asset-hint',this.oldNotePath ?
          uiText("ui.after-confirmation-verified-copies-are-created-and") :
          uiText("ui.only-attachments-to-this-note-originals-are")));
      const list=el('div','ovn-asset-list ovn-asset-plan-list');
      for(const row of model.rows){
        const item=el('div','ovn-asset-row');
        item.append(el('small','ovn-asset-operation',row.effective==='copy'?uiText("ui.create-your-own-copy"):row.effective==='keep'?uiText("ui.leave"):uiText("ui.skipping")),
          el('div','ovn-asset-path',uiText("ui.source", {0: (row.sourcePath)})));
        if(row.effective==='copy'){
          item.append(el('div','ovn-asset-target',uiText("ui.new-2", {0: (row.targetPath)})),
            el('small','ovn-asset-status',uiText("ui.locations", {0: (model.edits.filter(edit=>edit.sourcePath===row.sourcePath).length)})));
        }
        if(row.sharedWith.length)item.append(el('small','ovn-asset-status',uiText("ui.other-linked-notes-unchanged", {0: (row.sharedWith.join(' · '))})));
        list.append(item);
      }
      this.contentEl.append(list);
      if(model.edits.length){
        const details=el('details','ovn-asset-link-preview');details.append(el('summary','',uiText("ui.show-planned-link-changes-in-the-markdown")));
        const linkList=el('div','ovn-asset-list');
        for(const edit of model.edits)linkList.append(el('div','ovn-asset-row',`${edit.old}  →  ${edit.new}`));
        details.append(linkList);this.contentEl.append(details);
      }
      if(model.blockers.length){
        this.contentEl.append(el('h4','',uiText("ui.action-blocked")));
        for(const issue of model.blockers)this.contentEl.append(el('p','ovn-form-error',issue));
      }else if(!model.copies.length)this.contentEl.append(el('p','ovn-asset-muted',uiText("ui.no-copies-are-required")));
      else this.contentEl.append(el('p','ovn-asset-hint',
        uiText("ui.exactly-checked-link-location-s-after-copying", {0: (model.copies.length), 1: (model.copies.length===1?uiText("ui.new-attachment"):uiText("ui.new-attachments")), 2: (model.edits.length)})));
    }
    if(this.result){
      const success=this.result.success;
      this.contentEl.append(el('h4','',success?uiText("ui.execution-completed"):uiText("ui.execution-not-complete")));
      this.contentEl.append(el('p',success?'ovn-asset-summary':'ovn-form-error',success?
        uiText("ui.copied", {0: (this.result.created.length), 1: (this.result.created.length===1?uiText("ui.attachment"):uiText("ui.attachments"))})+
        (this.oldNotePath?uiText("ui.old-originals-in-the-trash-keep-as", {0: (this.result.cleanup?.trashed.length||0), 1: (this.result.cleanup?.retained.length||0)}):uiText("ui.originals-unchanged")):
        this.result.error));
      if(this.result.created.length)this.contentEl.append(el('p','ovn-asset-path',
        uiText("ui.copies-created", {0: (success?'mit aktualisierten Links':uiText("ui.if-necessary-without-link-change-please-check")), 1: (this.result.created.join(' · '))})));
      if(this.result.cleanup?.retained.length)for(const row of this.result.cleanup.retained)
        this.contentEl.append(el('p','ovn-asset-hint',uiText("ui.keep-old-original", {0: (row.path), 1: (row.reason)})));
      if(this.result.excludedOriginals?.length)for(const row of this.result.excludedOriginals)
        this.contentEl.append(el('p','ovn-asset-hint',uiText("ui.old-original-not-automatically-removed", {0: (row.path), 1: (row.reason)})));
    }
    const footer=el('div','ovn-modal-actions');
    const refresh=el('button','',uiText("sync.retry"));refresh.type='button';refresh.disabled=this.running;
    refresh.addEventListener('click',()=>void this.check());footer.append(refresh);
    if(model && !this.result){
      const execute=el('button','mod-cta',this.oldNotePath?uiText("ui.edit-copies-links-and-old-originals"):uiText("ui.create-copies-and-update-links"));execute.type='button';
      execute.disabled=this.running||!!model.blockers.length||!model.copies.length;
      execute.addEventListener('click',()=>void this.execute());footer.append(execute);
    }
    if(this.oldNotePath && this.result?.success && this.pendingOriginals.length){
      const again=el('button','',uiText("ui.re-examine-old-originals"));again.type='button';again.disabled=this.running;
      again.addEventListener('click',()=>void this.retryOriginals());footer.append(again);
    }
    const cancel=el('button','',uiText("dialog.close"));cancel.type='button';cancel.disabled=this.running;
    cancel.addEventListener('click',()=>this.close());footer.append(cancel);this.contentEl.append(footer);
  }
  async execute(){
    if(this.running||!this.preview||this.preview.blockers.length||!this.preview.copies.length)return;
    this.running=true;this.render();
    const model=this.preview;
    this.result=await applyNoteAssetCopies(this.app,model);
    if(this.result.success && this.oldNotePath){
      const origin=analyzeMovedOriginalSources(model,this.oldNotePath,this.app);
      this.pendingOriginals=origin.candidates;
      this.result.excludedOriginals=origin.excluded;
      this.result.originalSources=model.copies.map(row=>row.sourcePath);
      this.result.cleanup=await cleanupMovedNoteOriginals(this.app,this.pendingOriginals);
      this.pendingOriginals=this.pendingOriginals.filter(r=>!this.result.cleanup.trashed.includes(r.sourcePath));
    }
    this.running=false;this.render();
  }
  async retryOriginals(){
    if(this.running||!this.result?.success||!this.pendingOriginals.length)return;
    this.running=true;this.render();
    const next=await cleanupMovedNoteOriginals(this.app,this.pendingOriginals);
    this.pendingOriginals=this.pendingOriginals.filter(row=>!next.trashed.includes(row.sourcePath));
    const previous=this.result.cleanup||{trashed:[],retained:[]};
    this.result.cleanup={trashed:[...new Set([...previous.trashed,...next.trashed])],retained:next.retained};
    this.running=false;this.render();
  }
}

// v0.1.70 – Independent, READ-ONLY folder attachment inventory. This is not
// the attachment organizer; it never calls a write or VN store API.
const FOLDER_SCAN_BATCH_SIZE = 160;
const FOLDER_SCAN_DISPLAY_LIMIT = 100;
function folderScanLinkTarget(raw) {
  if (typeof raw !== 'string') return null;
  let target = raw.trim();
  if (!target || /^(?:https?:|data:|file:|obsidian:|mailto:|ftp:|\/\/|#)/i.test(target)) return null;
  // Obsidian's cache retains wiki aliases/fragments in `link` in some builds.
  // Strip syntax BEFORE decoding, so %23 and %7C inside names remain literal.
  const stop = [target.indexOf('#'),target.indexOf('|')].filter(i => i >= 0);
  if (stop.length) target = target.slice(0, Math.min(...stop));
  target = target.trim().replace(/^<|>$/g,'');
  if (!target) return null;
  try { target = decodeURIComponent(target); } catch (_) { /* preserve raw */ }
  return target;
}
// Candidate-only comparison. An unresolved target with a matching filename
// might refer to this attachment; this is NOT proof of a reference. Matching
// basenames across folders is deliberately conservative, never a positive link.
function folderScanComparableName(value) {
  return typeof value === 'string' ? value.normalize('NFC').toLocaleLowerCase() : '';
}
function folderScanUnresolvedNameKeys(target) {
  if (typeof target !== 'string') return [];
  const name=target.replace(/\\/g,'/').split('/').pop();
  if (!name) return [];
  const keys=[folderScanComparableName(name)];
  // Query-like suffixes are not conventional Obsidian linkpaths, but if a
  // cache reports one unresolved, both interpretations must be considered.
  const query=name.indexOf('?');
  if (query>0) keys.push(folderScanComparableName(name.slice(0,query)));
  return [...new Set(keys.filter(Boolean))];
}
function folderScanSnapshot(file) {
  return [file.path, file.stat?.mtime ?? '', file.stat?.size ?? ''].join('\u0000');
}
const {protectionFor}=require('../folder-protection.cjs');

function listFolderAttachmentFiles(folder, recursive, protectedRoots = [], excluded = []) {
  const covers = path => protectedRoots.some(root => path === root || path.startsWith(root + '/'));
  const files = [];
  const folders = [folder];
  while (folders.length) {
    const current = folders.pop();
    if (covers(current.path)) {
      excluded.push(current.path);
      continue;
    }
    for (const child of current.children || []) {
      if (child instanceof TFile && child.extension.toLowerCase() !== 'md') files.push(child);
      else if (recursive && child instanceof TFolder) folders.push(child);
    }
  }
  return files.sort((a,b)=>a.path.localeCompare(b.path,'de',{sensitivity:'base',numeric:true}));
}
// Detect link-cache mutation even when Obsidian reuses the same cache object.
function folderScanCacheSignature(cache) {
  if (!cache) return null;
  let hash=2166136261;
  const absorb=(value)=>{
    const text=String(value??'');
    for(let i=0;i<text.length;i++)hash=Math.imul(hash^text.charCodeAt(i),16777619);
    hash=Math.imul(hash^255,16777619);
  };
  absorb(noteCoverProperty(cache.frontmatter)?.value || '');
  for(const kind of ['embeds','links','frontmatterLinks']) {
    const entries=Array.isArray(cache[kind])?cache[kind]:[];
    absorb(kind);absorb(entries.length);
    for(const entry of entries) {
      absorb(entry?.link);
      absorb(entry?.position?.start?.offset);
      absorb(entry?.position?.end?.offset);
    }
  }
  return hash>>>0;
}
function folderScanCancelled() {
  const err = new Error(uiText("ui.folder-check-canceled"));
  err.code = 'VN_FOLDER_SCAN_CANCELLED';
  return err;
}
async function scanFolderAttachments(app, folderPath, recursive = false, hooks = {}) {
  const isCancelled = typeof hooks.isCancelled === 'function' ? hooks.isCancelled : () => false;
  const progress = typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {};
  const pause = typeof hooks.pause === 'function' ? hooks.pause : () => new Promise(resolve => setTimeout(resolve, 0));
  const batch = Math.max(1, Number(hooks.batchSize) || FOLDER_SCAN_BATCH_SIZE);
  const checkpoint = async (done, total, phase) => {
    if (isCancelled()) throw folderScanCancelled();
    if (done % batch === 0) {
      progress({phase,done,total});
      await pause();
      if (isCancelled()) throw folderScanCancelled();
    }
  };
  const folder = folderPath === '' ? app.vault.getRoot() : app.vault.getAbstractFileByPath(folderPath);
  if (!(folder instanceof TFolder) || (folderPath !== '' && folder.path !== folderPath)) throw new Error(uiText("ui.the-selected-real-folder-no-longer-exists"));
  const notes = app.vault.getMarkdownFiles();
  if (!Array.isArray(notes)) throw new Error(uiText("ui.the-markdown-note-index-is-not-available"));
  const markdown = notes.filter(f => f instanceof TFile && f.extension.toLowerCase() === 'md');
  const noteSnapshots = markdown.map(folderScanSnapshot);
  // Capture the folder inventory BEFORE indexing notes, so mutations in either
  // phase are visible during the final consistency pass.
  const protection = protectionFor(app);
  const protectedRoots = protection?.settings.paths ?? [];
  const excludedFolders = [];
  const include = file=>!hooks.attachmentsOnly || folderCleanupIsAttachment(file);
  const files = listFolderAttachmentFiles(folder, !!recursive, protectedRoots, excludedFolders).filter(include);
  const fileSnapshots = files.map(folderScanSnapshot);
  const cachesMissing = [];
  const unresolvedLinks = [];
  let unresolvedLinkCount = 0;
  let unclassifiableLinkCount = 0;
  // Index ALL unresolved names, not just the first 30 shown in the UI.
  // Set IDs deduplicate candidates with and without query-like suffixes.
  const unresolvedRecords = [];
  const unresolvedByName = new Map();
  const usage = new Map(); // exact physical TFile.path -> Set of distinct note paths
  const cacheSnapshots = [];
  let cacheReadErrors = 0;
  progress({phase:'notes',done:0,total:markdown.length});
  await pause();
  for (let i=0;i<markdown.length;i++) {
    if (isCancelled()) throw folderScanCancelled();
    const md = markdown[i];
    let cache = null;
    try { cache = app.metadataCache.getFileCache(md); } catch (_) { cacheReadErrors++; }
    cacheSnapshots.push([cache,folderScanCacheSignature(cache)]);
    if (!cache) { cachesMissing.push(md.path); await checkpoint(i+1,markdown.length,'notes'); continue; }
    const noteLinked = new Set();
    for (const kind of ['embeds','links','frontmatterLinks']) {
      for (const entry of Array.isArray(cache[kind]) ? cache[kind] : []) {
        // The current saved YAML cover is read and resolved below. Obsidian's
        // cached frontmatterLinks may still contain the PREVIOUS cover after
        // a write; do not count that obsolete cached property a second time.
        if (kind === 'frontmatterLinks' && String(entry?.key || '').toLocaleLowerCase() === 'cover') continue;
        const target = folderScanLinkTarget(entry?.link);
        if (!target) continue;
        let file = null;
        try { file = app.metadataCache.getFirstLinkpathDest(target,md.path); }
        catch (_) { cacheReadErrors++; }
        if (file instanceof TFile && file.extension.toLowerCase() !== 'md') noteLinked.add(file.path);
        else if (!file) {
          // A non-resolved local path is not evidence of an unused attachment.
          unresolvedLinkCount++;
          const record={notePath:md.path,link:entry.link};
          const id=unresolvedRecords.push(record)-1;
          // Invalid %-escapes or templated/wildcard syntax cannot be reduced
          // reliably to a physical filename. Keep global uncertainty then.
          const unknownForm=/%(?![0-9a-f]{2})/i.test(entry.link) || /[{}*]/.test(target);
          const keys=unknownForm?[]:folderScanUnresolvedNameKeys(target);
          if (!keys.length) unclassifiableLinkCount++;
          for (const key of keys) {
            if (!unresolvedByName.has(key)) unresolvedByName.set(key,new Set());
            unresolvedByName.get(key).add(id);
          }
          if (unresolvedLinks.length < 30) unresolvedLinks.push(record);
        }
      }
    }
    // The currently saved YAML is authoritative for 'cover'. This avoids
    // treating a just-written cover as unused while the cache catches up.
    try {
      const noteText=await app.vault.read(md);
      const cover=noteCoverProperty(parseNoteFrontmatter(noteText));
      const liveCover=noteCoverFile(app,md,{cover:cover?.value});
      if(liveCover)noteLinked.add(liveCover.path);
      else if(cover?.value) {
        const target=noteCoverLink(cover.value);
        if(!target){unclassifiableLinkCount++;}
        else {
          // An unresolved cover is as significant as any broken embed: a
          // matching file must NOT be classified as safe to remove.
          unresolvedLinkCount++;
          const record={notePath:md.path,link:cover.value};
          const id=unresolvedRecords.push(record)-1;
          const keys=folderScanUnresolvedNameKeys(target);
          if(!keys.length)unclassifiableLinkCount++;
          for(const key of keys){
            if(!unresolvedByName.has(key))unresolvedByName.set(key,new Set());
            unresolvedByName.get(key).add(id);
          }
          if(unresolvedLinks.length<30)unresolvedLinks.push(record);
        }
      }
    } catch (_) { cacheReadErrors++; }
    for (const path of noteLinked) {
      if (!usage.has(path)) usage.set(path,new Set());
      usage.get(path).add(md.path);
    }
    await checkpoint(i+1,markdown.length,'notes');
  }
  progress({phase:'attachments',done:0,total:0});
  await pause();
  const attachments = [];
  const metadataAvailable = cachesMissing.length === 0 && cacheReadErrors === 0;
  const complete = metadataAvailable && unresolvedLinkCount === 0;
  let potentialUnresolvedMatches = 0;
  for (let i=0;i<files.length;i++) {
    const file=files[i];
    const referencedBy = [...(usage.get(file.path) || [])].sort((a,b)=>a.localeCompare(b,'de',{sensitivity:'base',numeric:true}));
    const fileName=folderScanComparableName(file.name);
    const stem=folderScanComparableName(file.basename);
    const possibleIds=new Set(unresolvedByName.get(fileName)||[]);
    if (stem && stem!==fileName) for (const id of unresolvedByName.get(stem)||[]) possibleIds.add(id);
    const possibleUnresolvedCount=possibleIds.size;
    if (possibleUnresolvedCount) potentialUnresolvedMatches++;
    // An unknown/missing Markdown cache is a vault-wide coverage problem.
    // But an unrelated broken link is NOT evidence against every attachment.
    const uncertain=!metadataAvailable || unclassifiableLinkCount>0 || possibleUnresolvedCount>0;
    attachments.push({sourcePath:file.path,extension:file.extension.toLowerCase(),size:file.stat?.size ?? null,
      referencedBy,noteCount:referencedBy.length,
      possibleUnresolvedCount,
      possibleUnresolvedExamples:[...possibleIds].slice(0,3).map(id=>unresolvedRecords[id]),
      status:referencedBy.length?'referenced':uncertain?'uncertain':'no-known-reference'});
    await checkpoint(i+1,files.length,'attachments');
  }
  // Vault mutations and cache updates during the scan invalidate the snapshot.
  // Reference passes use Obsidian link metadata plus saved YAML cover values.
  // No attachment bytes are read. The saved cover value prevents stale cache
  // metadata from creating a false unused-file result.
  const folderNow = folderPath === '' ? app.vault.getRoot() : app.vault.getAbstractFileByPath(folderPath);
  const latestNotes = app.vault.getMarkdownFiles();
  let stale = folderNow !== folder || !(folderNow instanceof TFolder) || !Array.isArray(latestNotes);
  if (!stale) {
    const latestMd = latestNotes.filter(f=>f instanceof TFile && f.extension.toLowerCase()==='md');
    stale = latestMd.length !== markdown.length || latestMd.some((file,i)=>file !== markdown[i] || folderScanSnapshot(file)!==noteSnapshots[i]);
  }
  if (!stale) {
    const latestFiles = listFolderAttachmentFiles(folder,!!recursive,protectedRoots).filter(include);
    stale = latestFiles.length !== files.length || latestFiles.some((file,i)=>file!==files[i] || folderScanSnapshot(file)!==fileSnapshots[i]);
  }
  if (!stale) {
    for (let i=0;i<markdown.length;i++) {
      let now = null;
      try { now=app.metadataCache.getFileCache(markdown[i]); } catch (_) { stale=true; break; }
      if (now !== cacheSnapshots[i][0] || folderScanCacheSignature(now) !== cacheSnapshots[i][1]) { stale=true; break; }
      await checkpoint(i+1,markdown.length,'verify');
    }
  }
  if (isCancelled()) throw folderScanCancelled();
  stale ||= JSON.stringify(protection?.settings.paths ?? []) !== JSON.stringify(protectedRoots);
  if (stale) for (const item of attachments) if (!item.noteCount) item.status='uncertain';
  const withReferences = attachments.filter(a=>a.noteCount>0).length;
  return {folderPath,recursive:!!recursive,attachments,excludedFolders,protectedRoots,
    scanCoverage:{markdownNotesSeen:markdown.length,cachesAvailable:markdown.length-cachesMissing.length,
      cachesMissing,cacheReadErrors,unresolvedLinkCount,unclassifiableLinkCount,
      potentialUnresolvedMatches,metadataComplete:metadataAvailable&&!stale,
      complete:complete&&!stale,stale},
    unresolvedLinks,unresolvedLinksTruncated:unresolvedLinkCount>unresolvedLinks.length,
    withReferences,withoutKnownReferences:attachments.length-withReferences,
    multipleReferences:attachments.filter(a=>a.noteCount>1).length};
}

function showFolderProtectionExclusions(container, paths) {
  if (!paths?.length) return;
  const details=el('details','ovn-folder-scan-section');
  details.append(el('summary','',uiText("folderProtection.skipped",{count:paths.length})));
  const list=el('ul','ovn-folder-scan-section-body');
  for(const path of paths)list.append(el('li','ovn-asset-path',path));
  details.append(list);
  container.append(details);
}

const FOLDER_PREVIEW_AUDIO = new Set(['mp3','m4a','wav','ogg','flac']);
const FOLDER_PREVIEW_VIDEO = new Set(['mp4','webm']);
function folderInspectionPreviewButton(app, plugin, path) {
  const file=app.vault.getAbstractFileByPath(path);
  if(!(file instanceof TFile))return null;
  const ext=file.extension.toLowerCase();
  const native=vnIsModalAttachment(file);
  const media=FOLDER_PREVIEW_AUDIO.has(ext)?'audio':FOLDER_PREVIEW_VIDEO.has(ext)?'video':null;
  const text=ext==='txt' && file.stat.size<=1024*1024;
  if(!native&&!media&&!text)return null;
  const button=el('button','ovn-folder-inspect-preview',uiText("attachmentScan.previewFile"));
  button.type='button';
  button.setAttribute('aria-label',uiText("attachmentScan.previewNamed",{name:file.name}));
  button.onclick=async()=>{
    if(app.vault.getAbstractFileByPath(path)!==file){
      new Notice(uiText("ui.the-file-is-missing",[path]));
      return;
    }
    if(native){
      if(!await plugin.openAttachmentInModalConfirmed(file,true))
        new Notice(uiText("ui.pkm-suite-could-not-open-the-preview"));
      return;
    }
    const modal=new Modal(app);
    modal.setTitle(file.name);
    modal.modalEl.classList.add('ovn-folder-file-preview');
    if(media)modal.contentEl.createEl(media,{attr:{src:app.vault.getResourcePath(file),controls:'',preload:'metadata'}});
    else{
      try { modal.contentEl.createEl('pre',{text:await app.vault.read(file)}); }
      catch { new Notice(uiText("ui.pkm-suite-could-not-open-the-preview"));return; }
    }
    modal.open();
  };
  return button;
}

// Step 1: select a real vault TFolder. No virtual container/source is involved.
class FolderAttachmentsPickerModal extends Modal {
  constructor(app, plugin, selection={}) {
    super(app);this.plugin=plugin;
    this.selectedPath=typeof selection.folderPath==='string'?selection.folderPath:'';
    this.recursive=selection.recursive===true;
    this.expanded=new Set(['']);
    let path=this.selectedPath;
    while (path) { this.expanded.add(path);path=path.includes('/')?path.slice(0,path.lastIndexOf('/')):''; }
  }
  onOpen() { this.modalEl.classList.add('ovn-modal','ovn-folder-scan-picker');this.render(); }
  onClose() {this.contentEl.replaceChildren();}
  render() {
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.check-the-folder")));
    this.contentEl.append(el('p','ovn-asset-hint',uiText("ui.choose-a-folder-from-your-vault-no")));
    const tree=el('div','ovn-folder-tree ovn-folder-scan-tree');
    tree.setAttribute('role','tree');tree.setAttribute('aria-label',uiText("ui.choose-a-source-folder-from-the-vault"));
    this.contentEl.append(tree);
    const renderTree = () => {
      const scroll=tree.scrollTop;
      tree.replaceChildren();
      const visit = (folder,depth) => {
        const path=folder===this.app.vault.getRoot()?'':folder.path;
        const children=(folder.children||[]).filter(x=>x instanceof TFolder)
          .sort((a,b)=>a.name.localeCompare(b.name,'de',{sensitivity:'base',numeric:true}));
        const button=el('button','ovn-folder-option');button.type='button';
        button.style.setProperty('--ovn-folder-depth',String(depth));
        button.setAttribute('role','treeitem');button.setAttribute('aria-selected',String(this.selectedPath===path));
        if(children.length) button.setAttribute('aria-expanded',String(this.expanded.has(path)));
        if(this.selectedPath===path) button.classList.add('is-selected');
        const glyph=el('span','ovn-folder-icon');setIcon(glyph,this.expanded.has(path)?'folder-open':'folder');
        button.append(glyph,el('span','ovn-folder-name',path?folder.name:uiText("ui.vault-origin-folder")));
        button.addEventListener('click',()=>{
          this.selectedPath=path;
          if(children.length){ if(this.expanded.has(path))this.expanded.delete(path);else this.expanded.add(path); }
          renderTree();
          selected.textContent=uiText("ui.selected-folder", {0: (path||uiText("ui.root-vault-label"))});
        });
        tree.append(button);
        if(this.expanded.has(path))for(const child of children)visit(child,depth+1);
      };
      visit(this.app.vault.getRoot(),0);tree.scrollTop=scroll;
    };
    const selected=el('div','ovn-asset-path',uiText("ui.selected-folder", {0: (this.selectedPath||uiText("ui.root-vault-label"))}));
    renderTree();this.contentEl.append(selected);
    const option=el('label','ovn-folder-scan-checkbox');
    const check=el('input');check.type='checkbox';check.checked=this.recursive;
    check.addEventListener('change',()=>{this.recursive=check.checked;});
    option.append(check,el('span','',uiText("ui.check-subfolders-as-well")));
    this.contentEl.append(option);
    const actions=el('div','ovn-modal-actions');
    const start=el('button','mod-cta',uiText("ui.start-of-test"));start.type='button';
    start.addEventListener('click',()=>{
      const folder=this.selectedPath===''?this.app.vault.getRoot():this.app.vault.getAbstractFileByPath(this.selectedPath);
      if(!(folder instanceof TFolder)){new Notice(uiText("ui.the-selected-folder-no-longer-exists"));return;}
      const path=folder.path, recursive=this.recursive;
      this.close();new FolderAttachmentsResultsModal(this.app,this.plugin,path,recursive).open();
    });
    const cancel=el('button','',uiText("calendar.cancel"));cancel.type='button';cancel.addEventListener('click',()=>this.close());
    actions.append(cancel,start);this.contentEl.append(actions);
  }
}

// Step 2: ephemeral scan results. No data.json persistence and no write action.
class FolderAttachmentsResultsModal extends Modal {
  constructor(app,plugin,folderPath,recursive) {
    super(app);this.plugin=plugin;this.folderPath=folderPath;this.recursive=recursive;
    this.generation=0;this.closed=false;this.running=false;this.result=null;
    this.visibleLimit=FOLDER_SCAN_DISPLAY_LIMIT;this.filter='all';this.search='';this.refreshed=false;
  }
  onOpen() {this.modalEl.classList.add('ovn-modal','ovn-folder-scan-results');this.closed=false;this.render();void this.scan();}
  onClose() {this.closed=true;this.generation++;this.contentEl.replaceChildren();}
  resultPath(path, openNote = false) {
    const line=el('div','ovn-folder-scan-path-line');
    const text=el(openNote?'a':'span','ovn-asset-path ovn-folder-scan-path',path);
    if(openNote){
      text.classList.add('ovn-folder-scan-reference-path');
      text.href='#';
      text.draggable=false;
      text.addEventListener('click',event=>{
        event.preventDefault();
        const selection=text.ownerDocument.getSelection();
        if(event.detail && selection && !selection.isCollapsed && selection.containsNode(text,true))return;
        const file=this.app.vault.getAbstractFileByPath(path);
        if(!vnIsMarkdownFile(file)){new Notice(uiText("ui.this-note-is-no-longer-available"));return;}
        this.plugin.openNoteInModal(file);
      });
    }
    const copy=el('button','ovn-folder-scan-copy-path');
    copy.type='button';
    copy.setAttribute('aria-label',uiText("attachmentScan.copyNamedPath",{path}));
    setIcon(copy,'copy');
    copy.addEventListener('click',async()=>{
      try{
        await line.ownerDocument.defaultView.navigator.clipboard.writeText(path);
        new Notice(uiText("attachmentScan.pathCopied"));
      }catch(_){new Notice(uiText("attachmentScan.pathCopyFailed"));}
    });
    line.append(text,copy);
    return line;
  }

  async scan() {
    const id=++this.generation;
    this.running=true;this.result=null;this.visibleLimit=FOLDER_SCAN_DISPLAY_LIMIT;
    this.render();
    try {
      const result=await scanFolderAttachments(this.app,this.folderPath,this.recursive,{
        attachmentsOnly:true,
        isCancelled:()=>this.closed||this.generation!==id,
        onProgress:({phase,done,total})=>{
          if(this.closed||this.generation!==id)return;
          if(this.progressEl)this.progressEl.textContent=phase==='notes'
            ? uiText("ui.check-notes-from", {0: (done), 1: (total)})
            : phase==='attachments'?uiText("ui.check-files-from", {0: (done), 1: (total)})
            : uiText("ui.control-result-from", {0: (done), 1: (total)});
        },
      });
      if(this.closed||this.generation!==id)return;
      this.result=result;this.running=false;this.render();
    } catch(error) {
      if(this.closed||this.generation!==id)return;
      this.running=false;this.error=error?.message||String(error);this.render();
    }
  }
  render() {
    if(this.closed)return;
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText("ui.check-the-folder")));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.checked-folder")),el('div','ovn-asset-path',this.folderPath||uiText("ui.vault-origin-folder")));
    this.contentEl.append(el('p','ovn-asset-muted',uiText(this.recursive ? 'attachmentScan.includeSubfolders' : 'attachmentScan.excludeSubfolders')));
    if(this.running) {
      this.progressEl=el('p','ovn-asset-summary',uiText("ui.examination-is-being-prepared"));
      this.progressEl.setAttribute('role','status');this.contentEl.append(this.progressEl);
    } else if(this.error) {
      this.contentEl.append(el('p','ovn-form-error',this.error));
    } else if(this.result) this.renderResult();
    const actions=el('div','ovn-modal-actions');
    if(this.running) {
      const cancel=el('button','',uiText("ui.canceling-test"));cancel.type='button';
      cancel.addEventListener('click',()=>{this.generation++;this.running=false;this.error=uiText('attachmentScan.canceled');this.render();});
      actions.append(cancel);
    } else {
      const back=el('button','',uiText("ui.choose-other-folders"));back.type='button';
      back.addEventListener('click',()=>{this.close();new FolderAttachmentsPickerModal(this.app,this.plugin,{folderPath:this.folderPath,recursive:this.recursive}).open();});
      const refresh=el('button','',uiText("sync.retry"));refresh.type='button';
      refresh.addEventListener('click',()=>{this.error=null;this.refreshed=true;void this.scan();});
      actions.append(back,refresh);
      if(this.result && !this.result.scanCoverage.stale && this.result.attachments.length){
        const noReference=this.result.attachments.filter(item=>item.status==='no-known-reference');
        const cleanup=el('button','',uiText(noReference.length?'folderCleanup.reviewNoReference':'ui.watch-cleanup-preview'));cleanup.type='button';
        cleanup.addEventListener('click',()=>{
          this.close();
          new FolderCleanupModal(this.app,this.plugin,this.folderPath,this.recursive,noReference.map(row=>row.sourcePath)).open();
        });
        actions.append(cleanup);
      }
      if(this.refreshed&&this.result)actions.append(el('span','ovn-modal-action-feedback',uiText("ui.re-tested")));
    }
    const close=el('button','mod-cta',uiText("dialog.close"));close.type='button';close.addEventListener('click',()=>this.close());
    actions.append(close);this.contentEl.append(actions);
  }
  renderResult() {
    const r=this.result;
    const coverage=r.scanCoverage;
    const total=r.attachments.length;
    const used=r.attachments.filter(item=>item.noteCount>0);
    const candidates=r.attachments.filter(item=>item.status==='no-known-reference');
    const uncertain=r.attachments.filter(item=>item.status==='uncertain');
    // 0.1.70 remains read-only. These are classifications of *detected
    // Markdown references*, not permissions to delete physical files.
    const countFiles = count => uiText(count === 1 ? 'attachmentScan.oneFile' : 'attachmentScan.fileCount', {count});
    const result=el('section','ovn-folder-scan-conclusion');
    let heading,description;
    if(coverage.stale){
      heading=uiText('attachmentScan.repeat');
      description=uiText('attachmentScan.stale');
    }else if(!total){
      heading=uiText('attachmentScan.none');
      description=uiText('attachmentScan.empty');
    }else if(candidates.length){
      heading=uiText('attachmentScan.candidates', {files: countFiles(candidates.length)});
      description=uiText(candidates.length === 1 ? 'attachmentScan.oneCandidate' : 'attachmentScan.multipleCandidates', {files: countFiles(candidates.length)});
    }else if(uncertain.length){
      heading=uiText('attachmentScan.uncertainResult');
      description=uiText('attachmentScan.uncertainDescription', {files: countFiles(uncertain.length)});
    }else{
      heading=uiText('attachmentScan.allReferenced');
      description=uiText('attachmentScan.allReferencedDescription', {files: countFiles(used.length)});
    }
    result.append(el('h4','ovn-folder-scan-outcome-title',heading),el('p','ovn-folder-scan-outcome-text',description));
    if(candidates.length && uncertain.length) result.append(el('p','ovn-folder-scan-outcome-sub',
      uiText("ui.in-addition-with-unexplained-use-which-are", {0: countFiles(uncertain.length)})));
    this.contentEl.append(result);
    showFolderProtectionExclusions(this.contentEl,r.excludedFolders);

    // Action-oriented, compact summary. Do not mix unresolved link counts
    // from the WHOLE VAULT into the counts for the selected folder.
    if(total){
      const grid=el('div','ovn-folder-scan-summary');
      const value=(label,number)=>{
        const block=el('div','ovn-folder-scan-stat');
        block.append(el('strong','',String(number)),el('span','',label));grid.append(block);
      };
      value(uiText('attachmentScan.filesInFolder'),total);
      value(uiText('attachmentScan.referenced'),used.length);
      value(uiText('attachmentScan.noReference'),candidates.length);
      if(uncertain.length)value(uiText('attachmentScan.uncertain'),uncertain.length);
      this.contentEl.append(grid);
    }
    if(coverage.stale)this.contentEl.append(el('p','ovn-form-error',uiText("ui.please-select-re-check-before-drawing-any")));
    if(total&&!coverage.stale){
      const next=el('section','ovn-folder-scan-next');
      next.append(el('p','',uiText(candidates.length?'folderCleanup.nextNoReference':'folderCleanup.nextRelocate')));
      this.contentEl.append(next);
    }else{
      this.contentEl.append(el('p','ovn-folder-scan-readonly',
        uiText("ui.the-check-does-not-change-any-files")));
    }

    // Full paths, referring notes, search and status filters remain available,
    // but no large inventory or implementation diagnostics opens by default.
    const appendFileSection=(title,predicate,browser=false)=>{
      const details=el('details','ovn-folder-scan-section');
      details.append(el('summary','',title));
      const body=el('div','ovn-folder-scan-section-body');
      const list=el('div','ovn-asset-list ovn-folder-scan-list');
      let limit=FOLDER_SCAN_DISPLAY_LIMIT;
      let query=browser?this.search:'';
      let filter=browser?this.filter:'all';
      const draw=()=>{
        list.replaceChildren();
        const searchTerm=query.toLocaleLowerCase();
        const filtered=r.attachments.filter(item=>{
          if(!predicate(item))return false;
          if(filter==='referenced'&&!item.noteCount)return false;
          if(filter==='no-known-reference'&&item.status!=='no-known-reference')return false;
          if(filter==='multiple'&&item.noteCount<2)return false;
          if(filter==='uncertain'&&item.status!=='uncertain')return false;
          return !searchTerm||item.sourcePath.toLocaleLowerCase().includes(searchTerm)||
            item.referencedBy.some(note=>note.toLocaleLowerCase().includes(searchTerm));
        });
        const visible=filtered.slice(0,limit);
        list.append(el('div','ovn-folder-scan-list-count',
          uiText('attachmentScan.displayed', {visible: visible.length, files: countFiles(filtered.length)})));
        for(const item of visible){
          const row=el('div','ovn-asset-row ovn-folder-scan-row');
          row.append(el('strong','ovn-folder-scan-filename',item.sourcePath.split('/').pop()),
            this.resultPath(item.sourcePath));
          const count=item.noteCount;
          const label=count ? uiText(count === 1 ? 'attachmentScan.oneReferringNote' : 'attachmentScan.referringNotes', {count}) :
            uiText(item.status === 'uncertain' ? 'attachmentScan.referenceUncertain' : 'attachmentScan.noNoteReference');
          row.append(el('small','ovn-asset-status',label));
          if(item.status==='no-known-reference') {
            const preview=folderInspectionPreviewButton(this.app,this.plugin,item.sourcePath);
            if(preview) row.append(preview);
          }
          if(item.possibleUnresolvedExamples?.length && !count){
            const refs=el('details','ovn-folder-scan-details');
            refs.append(el('summary','',uiText("ui.investigating-possible-references", {0: (item.possibleUnresolvedCount)})));
            const links=el('div','ovn-folder-scan-note-list');
            for(const entry of item.possibleUnresolvedExamples)links.append(el('div','ovn-asset-path',`${entry.notePath}: ${entry.link}`));
            if(item.possibleUnresolvedCount>item.possibleUnresolvedExamples.length)
              links.append(el('small','',uiText("ui.further-is-not-displayed-individually", {0: (item.possibleUnresolvedCount-item.possibleUnresolvedExamples.length)})));
            refs.append(links);row.append(refs);
          }
          for(const notePath of item.referencedBy)
            row.append(this.resultPath(notePath,true));
          list.append(row);
        }
        if(filtered.length>limit){
          const more=el('button','',uiText("ui.show-more-than-100-files"));more.type='button';
          more.addEventListener('click',()=>{limit+=FOLDER_SCAN_DISPLAY_LIMIT;draw();});
          list.append(more);
        }
        if(!filtered.length)list.append(el('p','ovn-asset-muted',uiText("ui.no-suitable-files-found")));
      };
      if(browser){
        body.append(el('p','ovn-asset-hint',
          uiText("ui.here-you-can-see-all-the-files")));
        const controls=el('div','ovn-folder-scan-controls');
        const search=el('input','ovn-folder-scan-search');search.type='search';
        search.placeholder=uiText("ui.search-files-or-notes");search.value=query;
        search.setAttribute('aria-label',uiText("ui.search-files-or-notes"));
        const status=el('select','ovn-folder-scan-filter');
        status.setAttribute('aria-label',uiText("ui.filter-files"));
        const choices=[['all','attachmentScan.allFiles'],['referenced','attachmentScan.referenced'],
          ['no-known-reference','attachmentScan.noReference'],['uncertain','attachmentScan.uncertain'],['multiple','attachmentScan.multipleReferences']];
        for(const [key,label] of choices){const opt=el('option','',uiText(label));opt.value=key;status.append(opt);}
        status.value=filter;
        search.addEventListener('input',()=>{query=this.search=search.value;limit=FOLDER_SCAN_DISPLAY_LIMIT;draw();});
        status.addEventListener('change',()=>{filter=this.filter=status.value;limit=FOLDER_SCAN_DISPLAY_LIMIT;draw();});
        controls.append(search,status);body.append(controls);
      }
      body.append(list);details.append(body);
      // Defer rendering potentially thousands of file rows until requested.
      details.addEventListener('toggle',event=>{if(event.target===details && details.open)draw();});
      this.contentEl.append(details);
    };
    if(candidates.length)appendFileSection(uiText('attachmentScan.showUnreferenced', {count: candidates.length}),
      item=>item.status==='no-known-reference');
    if(uncertain.length)appendFileSection(uiText('attachmentScan.showUncertain', {count: uncertain.length}),
      item=>item.status==='uncertain');
    if(used.length)appendFileSection(uiText('attachmentScan.showReferenced', {count: used.length}),
      item=>item.noteCount>0);
    if(total)appendFileSection(uiText('attachmentScan.showAll', {count: total}),()=>true,true);

    // Technical data preserved, now a single default-collapsed diagnostics area.
    const technical=el('details','ovn-folder-scan-section ovn-folder-scan-technical');
    technical.append(el('summary','',uiText("ui.technical-test-details")));
    const info=el('div','ovn-folder-scan-section-body');
    info.append(el('p','ovn-asset-summary',
      uiText("ui.markdown-index-from-notes-with-metadata", {0: (coverage.cachesAvailable), 1: (coverage.markdownNotesSeen)})+
      uiText(r.multipleReferences === 1 ? 'attachmentScan.oneSharedFile' : 'attachmentScan.sharedFiles', {count: r.multipleReferences})));
    if(coverage.stale)info.append(el('p','ovn-form-error',
      uiText("ui.vault-files-or-link-metadata-have-changed")));
    if(!coverage.metadataComplete || coverage.unclassifiableLinkCount)info.append(el('p','ovn-form-error',
      uiText("ui.the-evaluation-is-partially-incomplete-notes-without", {0: (coverage.cachesMissing.length)})+
      uiText("ui.cache-or-resolution-error", {0: (coverage.cacheReadErrors)})+
      uiText("ui.link-destinations-without-evaluable-file-names", {0: (coverage.unclassifiableLinkCount)})));
    // Only unresolved targets relevant to an unreferenced file in THIS folder
    // belong in this result dialog. Unrelated vault-wide targets still inform
    // the scan's safety classification, but are never shown as a separate
    // vault diagnosis here. The per-file section shows the actual note paths.
    const affectedByUnresolved = r.attachments.filter(item=>
      !item.noteCount && item.possibleUnresolvedCount>0);
    if(affectedByUnresolved.length) info.append(el('p','ovn-asset-hint',
      uiText("ui.with-of-this-folder-there-are-possible", {0: countFiles(affectedByUnresolved.length)})+
      uiText("ui.references-that-are-not-yet-clearly-assigned")+
      uiText("ui.under-view-unambiguously-verifiable-files-these-files")));
    if(coverage.cachesMissing.length){
      const missing=el('details','ovn-folder-scan-details');
      missing.append(el('summary','',uiText("ui.notes-without-metadata", {0: (coverage.cachesMissing.length)})));
      const list=el('div','ovn-folder-scan-note-list');
      for(const note of coverage.cachesMissing.slice(0,100))list.append(el('div','ovn-asset-path',note));
      if(coverage.cachesMissing.length>100)list.append(el('small','',uiText("ui.further-is-not-displayed-individually", {0: (coverage.cachesMissing.length-100)})));
      missing.append(list);info.append(missing);
    }
    info.append(el('p','ovn-asset-hint',
      uiText("ui.without-detected-use-means-no-reference-was")+
      uiText("ui.uses-in-canvas-html-css-yaml-other")+
      uiText("ui.this-test-result-is-not-an-automatic")));
    technical.append(info);this.contentEl.append(technical);
  }
}

// v0.1.71 — Opt-in, multi-stage folder cleanup. No writes before final confirmation.
// The operation is deliberately fail-closed: originals are only sent to trash
// after verifiable copies, link rewrites and a fresh reference scan.
function folderCleanupPreviewSignature(model) {
  return JSON.stringify({folderPath:model.folderPath,recursive:model.recursive,relocateUsed:model.relocateUsed,
    files:model.files.map(x=>[x.sourcePath,x.status,x.noteCount,x.referencedBy,x.possibleUnresolvedCount,x.snapshot,x.canvasUsed,x.protectedRelocation,x.relocationIssue,x.originalAssigned]),
    copies:model.copies.map(x=>[x.sourcePath,x.targetPath]),
    notes:model.notes.map(x=>[x.path,x.text,x.edits]),
    fingerprints:[...model.fingerprints.entries()].sort((a,b)=>a[0].localeCompare(b[0])),
    blockers:model.blockers,scan:model.scan.scanCoverage,protectedRoots:model.scan.protectedRoots});
}
const FOLDER_CLEANUP_ATTACHMENT_EXTENSIONS = new Set([
  'png','jpg','jpeg','gif','webp','svg','avif','bmp','heic','heif','tif','tiff',
  'pdf','mp3','m4a','wav','ogg','flac','aiff','mp4','mov','webm','mkv',
  'zip','7z','rar','tar','gz','doc','docx','xls','xlsx','ppt','pptx','epub','txt',
  'ttf','otf','woff','woff2','psd','ai','eps','indd','raw','dng','cr2','nef'
]);
function folderCleanupIsAttachment(file){return FOLDER_CLEANUP_ATTACHMENT_EXTENSIONS.has(file.extension.toLowerCase());}
function folderCleanupCanTrash(row){
  return row.status==='no-known-reference'&&!row.canvasUsed&&folderCleanupIsAttachment(row);
}
function folderCleanupName(path){return path.split('/').pop();}
function folderCleanupSafeTargetPath(folder,name){return folder?`${folder}/${name}`:name;}
// Text files with Canvas file nodes are a real exception to Markdown's link
// index. A matching Canvas reference is a reason to RETAIN, not to trash.
async function folderCleanupCanvasUsage(app,items) {
  if(typeof app.vault.getFiles!=='function')return {found:new Set(),errors:[uiText("ui.the-canvas-file-list-is-not-available")]};
  const found=new Set(),errors=[];
  const candidates=new Map();
  for(const row of items){
    const key=folderScanComparableName(folderCleanupName(row.sourcePath));
    if(!candidates.has(key))candidates.set(key,[]);
    candidates.get(key).push(row.sourcePath);
  }
  for(const f of app.vault.getFiles?.()||[]){
    if(!(f instanceof TFile) || f.extension.toLowerCase()!=='canvas')continue;
    if(!Number.isFinite(f.stat?.size)||f.stat.size>4*1024*1024){errors.push(uiText("ui.canvas-file-not-verifiable", [f.path]));continue;}
    let nodes;
    try {const raw=await app.vault.read(f);nodes=JSON.parse(raw).nodes;if(!Array.isArray(nodes))throw Error('Invalid nodes');}
    catch(_){errors.push(uiText("ui.canvas-file-not-verifiable", [f.path]));continue;}
    for(const node of nodes){
      for(const raw of [node?.file,node?.text,node?.background]){
        if(typeof raw!=='string')continue;
        for(const [key,paths] of candidates){
          if(!raw.normalize('NFC').toLocaleLowerCase().includes(key))continue;
          for(const path of paths)found.add(path);
        }
      }
    }
  }
  return {found,errors};
}
async function folderCleanupDirtyEditors(app, equal=(a,b)=>a===b) {
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if(!Array.isArray(leaves))return [uiText("ui.opened-notes-cannot-be-checked-for-unstored-changes")];
  const warnings=[];
  for(const leaf of leaves){
    const view=leaf?.view, file=view?.file;
    if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md')continue;
    if(typeof view?.editor?.getValue!=='function')continue;
    try {if(!equal(view.editor.getValue(),await app.vault.read(file)))warnings.push(uiText("ui.unstored-changes-in", [file.path]));}
    catch(_) {warnings.push(uiText("ui.open-note-not-auditable", [file.path]));}
  }
  return warnings;
}
async function prepareFolderCleanup(app,folderPath,recursive=false,relocateUsed=true) {
  const scan=await scanFolderAttachments(app,folderPath,recursive,{attachmentsOnly:true});
  const files=scan.attachments.map(item=>({...item,snapshot:null,canvasUsed:false}));
  const fileObjects=new Map();
  const blockers=[];
  if(scan.scanCoverage.stale)blockers.push(uiText("ui.files-or-references-were-changed-during-the-exam"));
  if(!scan.scanCoverage.metadataComplete || scan.scanCoverage.unclassifiableLinkCount)
    blockers.push(uiText("ui.note-references-cannot-be-fully-verified"));
  if(typeof app.vault.trash!=='function')blockers.push(uiText("ui.the-recoverable-trash-function-is-not-available"));
  if(relocateUsed && typeof app.vault.process!=='function')blockers.push(uiText("ui.the-secure-write-function-for-closed-notes-is-not"));
  blockers.push(...await folderCleanupDirtyEditors(app));
  const canvas=await folderCleanupCanvasUsage(app,files);
  blockers.push(...canvas.errors);
  for(const row of files){
    row.canvasUsed=canvas.found.has(row.sourcePath);
    const file=app.vault.getAbstractFileByPath(row.sourcePath);
    row.snapshot=file instanceof TFile?folderScanSnapshot(file):'missing';
    if(file instanceof TFile)fileObjects.set(row.sourcePath,file);
  }
  const protection=protectionFor(app);
  const copies=[],fingerprints=new Map(),originals=new Map(),reserved=new Set();
  const noteSnapshots=new Map(),plannedNotes=new Map();
  const readNote=async notePath=>{
    if(!noteSnapshots.has(notePath)){
      noteSnapshots.set(notePath,(async()=>{
        const file=app.vault.getAbstractFileByPath(notePath);
        if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md')
          throw new Error(uiText("ui.note-not-found", [notePath]));
        const text=await app.vault.read(file);
        const editor=assetEditorGuard(app,notePath,text);
        if(editor.issue)throw new Error(editor.issue);
        return {file,text,view:editor.view,cache:app.metadataCache.getFileCache(file)};
      })());
    }
    return noteSnapshots.get(notePath);
  };
  for(const row of files.filter(item=>relocateUsed&&item.noteCount>0)){
    try{
      const destinations=row.referencedBy.map(notePath=>({notePath,dir:folderCleanupTargetFolder(app,notePath)}));
      const source=fileObjects.get(row.sourcePath);
      if(!source || app.vault.getAbstractFileByPath(row.sourcePath)!==source)
        throw new Error(uiText("ui.the-file-is-missing", [row.sourcePath]));
      const sourceCopies=[],sourceEdits=[],sourceTargets=new Set();
      let originalAssigned=false;
      for(const {notePath,dir} of destinations){
        let target=folderCleanupSafeTargetPath(dir,source.name);
        // Keep the original with at most one owner. Every other note needs
        // its own physical copy, even when both share the same target folder.
        if(target===row.sourcePath&&!originalAssigned){originalAssigned=true;continue;}
        if(protection?.covers(notePath)||protection?.covers(dir)){
          row.protectedRelocation=true;
          row.relocationNotePath=notePath;
          row.relocationTargetPath=target;
          break;
        }
        row.relocationTargetPath=target;
        try{
          const dot=source.name.lastIndexOf('.');
          const stem=dot>0?source.name.slice(0,dot):source.name;
          const ext=dot>0?source.name.slice(dot):'';
          let suffix=1,key=folderScanComparableName(target);
          while(reserved.has(key)||sourceTargets.has(key)||!await assetDestinationAvailable(app,target)){
            if(++suffix>999)throw new Error(uiText("ui.no-free-filename-available-in-the-destination-folder", [dir||'Vault']));
            target=folderCleanupSafeTargetPath(dir,`${stem}-${suffix}${ext}`);
            key=folderScanComparableName(target);
          }
          row.relocationTargetPath=target;
          const note=await readNote(notePath);
          const copy={sourcePath:row.sourcePath,targetPath:target,folder:dir,notePath};
          const linked=buildAssetLinkEdits(app,note.file,note.text,note.cache,[copy],null,true);
          if(linked.problems.length)throw new Error(linked.problems.join(' '));
          const accepted=plannedNotes.get(notePath)?.edits||[];
          if(linked.edits.some(edit=>accepted.some(previous=>edit.start<previous.end&&edit.end>previous.start)))
            throw new Error(uiText("ui.overlapping-links"));
          sourceCopies.push(copy);
          sourceEdits.push({path:notePath,file:note.file,text:note.text,view:note.view,edits:linked.edits});
          sourceTargets.add(key);
        }catch(error){
          row.relocationNotePath=notePath;
          throw error;
        }
      }
      if(row.protectedRelocation||!sourceCopies.length)continue;
      if(typeof app.vault.createBinary!=='function')throw new Error(uiText("ui.copying-attachments-is-not-supported"));
      if(!Number.isFinite(source.stat?.size)||source.stat.size>ASSET_COPY_LIMIT)
        throw new Error(uiText("ui.file-too-large-or-without-size-maximum-64-mib", [row.sourcePath]));
      const before=folderScanSnapshot(source);
      const bytes=await app.vault.readBinary(source);
      if(bytes.byteLength!==source.stat.size||folderScanSnapshot(source)!==before)
        throw new Error(uiText("ui.file-was-changed-during-the-check", [row.sourcePath]));
      fingerprints.set(row.sourcePath,`${before}/${await assetSHA256(bytes)}`);
      row.originalAssigned=originalAssigned;
      originals.set(row.sourcePath,source);
      copies.push(...sourceCopies);
      for(const key of sourceTargets)reserved.add(key);
      for(const note of sourceEdits){
        const previous=plannedNotes.get(note.path);
        if(previous)previous.edits.push(...note.edits);
        else plannedNotes.set(note.path,note);
      }
    }catch(error){
      row.relocationIssue=error.message||String(error);
    }
  }
  const notes=[...plannedNotes.values()];
  for(const note of notes)note.edits.sort((a,b)=>b.start-a.start);
  // A preview never creates a folder and never changes a note.
  const model={folderPath,recursive,relocateUsed,scan,files,copies,notes,fingerprints,originals,fileObjects,blockers};
  model.signature=folderCleanupPreviewSignature(model);
  return model;
}
async function folderCleanupEnsureFolder(app,path) {
  if(!path)return;
  const parts=path.split('/');let dir='';
  for(const part of parts){
    dir=dir?`${dir}/${part}`:part;
    const node=app.vault.getAbstractFileByPath(dir);
    if(node && !(node instanceof TFolder))throw new Error(uiText("ui.a-destination-folder-is-occupied-by-a-file", [dir]));
    if(!node){
      if(await app.vault.adapter.exists(dir,false))throw new Error(uiText("ui.destination-folder-not-safely-free", [dir]));
      await app.vault.createFolder(dir);
    }
  }
}
async function folderCleanupTrash(app,file){
  // Vault.trash() explicitly uses system/local trash and never deletes
  // permanently. It avoids fileManager.trashFile when Obsidian's preference
  // is 'none' (permanent deletion).
  const option=app.vault.getConfig?.('trashOption');
  await app.vault.trash(file,option==='system');
}
async function applyFolderCleanup(app,preview,selectedPaths) {
  const result={copied:[],notesChanged:[],trashed:[],retained:[],errors:[],success:false};
  const selected=new Set(selectedPaths||[]);
  if(!preview||!Array.isArray(selectedPaths))return {...result,errors:[uiText("ui.no-confirmed-selection")]};
  if([...selected].some(x=>!preview.files.some(row=>row.sourcePath===x&&folderCleanupCanTrash(row))))
    return {...result,errors:[uiText("ui.invalid-file-selection-nothing-has-been-changed")]};
  try {
    const fresh=await prepareFolderCleanup(app,preview.folderPath,preview.recursive,preview.relocateUsed);
    if(preview.signature!==fresh.signature || fresh.blockers.length)
      throw new Error(uiText("ui.since-the-preview-the-audit-has-changed-or-a"));
    if(!fresh.copies.length && !selected.size)return {...result,success:true};
    const protection=protectionFor(app);
    const assertUnprotected=(...paths)=>{
      if(paths.some(path=>protection?.covers(path)))throw new Error(uiText("folderProtection.changed"));
    };
    // Copy ALL assets and verify SHA-256 before editing ANY notes.
    for(const row of fresh.copies){
      const source=app.vault.getAbstractFileByPath(row.sourcePath);
      if(source!==fresh.originals.get(row.sourcePath))throw new Error(uiText("ui.source-has-been-replaced", [row.sourcePath]));
      const before=folderScanSnapshot(source),data=await app.vault.readBinary(source);
      const expected=fresh.fingerprints.get(row.sourcePath);
      if(`${before}/${await assetSHA256(data)}`!==expected)throw new Error(uiText("ui.source-changed", [row.sourcePath]));
      assertUnprotected(row.sourcePath,row.targetPath);
      await folderCleanupEnsureFolder(app,row.folder);
      if(!await assetDestinationAvailable(app,row.targetPath))throw new Error(uiText("ui.no-longer-free", [row.targetPath]));
      assertUnprotected(row.sourcePath,row.targetPath);
      const created=await app.vault.createBinary(row.targetPath,data);
      result.copied.push(row.targetPath);
      if(!(created instanceof TFile)||created.path!==row.targetPath || await assetSHA256(await app.vault.readBinary(created))!==expected.split('/').pop())
        throw new Error(uiText("ui.the-copy-could-not-be-verified", [row.targetPath]));
    }
    const destinationLinks=new Map();
    for(const n of fresh.notes)for(const edit of n.edits){
      if(!edit.verifyTarget)continue;
      if(!destinationLinks.has(edit.sourcePath))destinationLinks.set(edit.sourcePath,[]);
      destinationLinks.get(edit.sourcePath).push({notePath:n.path,path:edit.verifyLink,destination:edit.verifyTarget});
    }
    for(const n of fresh.notes){
      const note=app.vault.getAbstractFileByPath(n.path);
      if(note!==n.file||await app.vault.read(note)!==n.text)throw new Error(uiText("ui.note-modified", [n.path]));
      const guard=assetEditorGuard(app,n.path,n.text);
      if(guard.issue||guard.view!==n.view)throw new Error(uiText("ui.editor-status-changed", [n.path]));
      assertUnprotected(n.path);
      const expected=applyAssetLinkEdits(n.text,n.edits);
      if(guard.view){
        const editor=guard.view.editor;
        for(const edit of n.edits){
          if(editor.getValue().slice(edit.start,edit.end)!==edit.old)throw new Error(uiText("ui.link-position-changed", [n.path]));
          editor.replaceRange(edit.new,editor.offsetToPos(edit.start),editor.offsetToPos(edit.end));
        }
        if(editor.getValue()!==expected)throw new Error(uiText("ui.editor-control-failed", [n.path]));
        await guard.view.save();
      }else{
        await app.vault.process(note,current=>{
          assertUnprotected(n.path);
          if(current!==n.text)throw new Error(uiText("ui.note-modified", [n.path]));
          return applyAssetLinkEdits(current,n.edits);
        });
      }
      if(await app.vault.read(note)!==expected)throw new Error(uiText("ui.link-change-not-saved", [n.path]));
      result.notesChanged.push(n.path);
    }
    const copiedSources=new Set(fresh.copies.map(copy=>copy.sourcePath));
    const trashCandidates=fresh.files.filter(row=>selected.has(row.sourcePath)||copiedSources.has(row.sourcePath));
    // Obsidian reindexes our saved link edits asynchronously. Give it a
    // bounded opportunity to settle, then keep the ordinary fail-closed checks.
    const scan=()=>scanFolderAttachments(app,preview.folderPath,preview.recursive,{attachmentsOnly:true});
    const indexReady=({scanCoverage:coverage})=>
      !coverage.stale&&coverage.metadataComplete&&!coverage.unclassifiableLinkCount;
    let verify=await scan();
    if(result.notesChanged.length){
      const relocated=new Set(trashCandidates.filter(row=>copiedSources.has(row.sourcePath)&&!row.originalAssigned).map(row=>row.sourcePath));
      for(const delay of [60,180,420]){
        if(indexReady(verify)&&!verify.attachments.some(row=>row.noteCount&&relocated.has(row.sourcePath)))break;
        await new Promise(resolve=>setTimeout(resolve,delay));
        verify=await scan();
      }
    }
    const verifyByPath=new Map(verify.attachments.map(x=>[x.sourcePath,x]));
    const safeIndex=indexReady(verify);
    const canvas=await folderCleanupCanvasUsage(app,fresh.files);
    for(const row of trashCandidates){
      const item=verifyByPath.get(row.sourcePath);
      const file=app.vault.getAbstractFileByPath(row.sourcePath);
      const noteUsesHere=row.noteCount>0 && row.referencedBy.some(note=>
        folderCleanupTargetFolder(app,note) === (row.sourcePath.includes('/')?row.sourcePath.slice(0,row.sourcePath.lastIndexOf('/')):''));
      const changed=()=>!(file instanceof TFile)||file!==app.vault.getAbstractFileByPath(row.sourcePath)||
        file!==fresh.fileObjects.get(row.sourcePath)||folderScanSnapshot(file)!==row.snapshot;
      const retain=reason=>result.retained.push({path:row.sourcePath,reason});
      if(changed()){
        retain(uiText("ui.file-or-reference-changed-since-checking"));continue;
      }
      if(canvas.found.has(row.sourcePath)){
        retain(uiText('folderCleanup.canvasUsage'));continue;
      }
      if(!safeIndex||canvas.errors.length||!item){
        retain(uiText('folderCleanup.incompleteLinks'));continue;
      }
      if(noteUsesHere||item.status==='referenced'){
        retain(uiText('folderCleanup.stillUsed'));continue;
      }
      if(item.status!=='no-known-reference'){
        retain(uiText('folderCleanup.incompleteLinks'));continue;
      }
      // A fresh per-file inspection immediately before trash, no global all-or-nothing deletion.
      const last=await scan();
      const lastItem=last.attachments.find(x=>x.sourcePath===row.sourcePath);
      if(!indexReady(last)||lastItem?.status!=='no-known-reference'||changed()){
        retain(uiText("ui.file-or-reference-changed-since-checking"));continue;
      }
      if(protection?.covers(file.path)){
        retain(uiText('folderCleanup.protectedOriginal'));continue;
      }
      // Keep the original unless Obsidian resolves the explicit relative
      // links to the verified copies.
      const unresolved=(destinationLinks.get(row.sourcePath)||[]).find(link=>{
        const target=app.metadataCache.getFirstLinkpathDest(link.path,link.notePath);
        return !(target instanceof TFile)||target.path!==link.destination;
      });
      if(unresolved){
        retain(uiText('folderCleanup.targetStillUnresolved',{path:unresolved.destination}));continue;
      }
      await folderCleanupTrash(app,file);
      result.trashed.push(row.sourcePath);
    }
    result.success=true;
  }catch(err){result.errors.push(err?.message||String(err));}
  return result;
}
class FolderCleanupModal extends Modal {
  constructor(app,plugin,folderPath,recursive,noReference=[]){
    super(app);this.plugin=plugin;this.folderPath=folderPath;this.recursive=recursive;
    this.previousNoReference=new Set(noReference);
    this.preview=null;this.selected=new Set();this.confirming=false;this.running=false;this.preparing=false;this.result=null;this.closed=false;
    this.relocateUsed=false;
  }
  onOpen(){this.modalEl.classList.add('ovn-modal','ovn-folder-scan-results','ovn-folder-cleanup-modal');void this.prepare();}
  onClose(){this.closed=true;}
  close(){if(this.running)return;super.close();}
  async prepare(keepSelection=false){
    if(this.running||this.preparing)return;
    if(this.result)this.previousNoReference.clear();
    this.preparing=true;this.confirming=false;this.preview=null;this.result=null;
    this.render();
    try{
      const model=await prepareFolderCleanup(this.app,this.folderPath,this.recursive,this.relocateUsed);
      if(this.closed)return;
      this.preview=model;
      this.selected=new Set(keepSelection?model.files.filter(row=>folderCleanupCanTrash(row)&&this.selected.has(row.sourcePath)).map(row=>row.sourcePath):[]);
    }catch(e){if(!this.closed)this.result={success:false,errors:[e?.message||String(e)],copied:[],notesChanged:[],trashed:[],retained:[]};}
    this.preparing=false;if(!this.closed)this.render();
  }
  render(){
    if(this.closed)return;
    this.proceedButton=null;
    this.contentEl.replaceChildren(el('h3','',uiText("ui.cleaning-up-folders")),el('div','ovn-field-label',uiText("ui.selected-folder-2")),el('div','ovn-asset-path',this.folderPath||uiText("ui.vault-origin-folder")));
    if(this.preparing){this.contentEl.append(el('p','ovn-asset-summary',uiText("ui.linkages-and-file-destinations-are-checked-nothing")));}
    else if(this.result){
      const r=this.result;
      this.contentEl.append(el('h4','',r.success?uiText("ui.adjustment-completed"):uiText("ui.cleaning-interrupted")));
      this.contentEl.append(el('p',r.errors.length?'ovn-form-error':'ovn-asset-summary',
        uiText("ui.files-copied-notes-updated-files-moved-to", {0: (r.copied.length), 1: (r.notesChanged.length), 2: (r.trashed.length)})));
      for(const error of r.errors)this.contentEl.append(el('p','ovn-form-error',error));
      if(r.retained.length)this.contentEl.append(el('p','ovn-asset-hint',uiText("ui.original-files-have-not-been-removed-for", {0: (r.retained.length)})));
      const details=el('details','ovn-folder-scan-section');details.append(el('summary','',uiText("ui.view-all-executed-and-deferred-files")));
      const list=el('div','ovn-folder-scan-section-body');
      for(const [label,files] of [[uiText("ui.copied-2"),r.copied],[uiText("ui.trash"),r.trashed]])
        for(const path of files)list.append(el('div','ovn-asset-row ovn-asset-path',`${label}: ${path}`));
      for(const row of r.retained)list.append(el('div','ovn-asset-row ovn-asset-path',`${row.path} · ${row.reason}`));
      details.append(list);this.contentEl.append(details);
    } else if(this.preview){
      const m=this.preview;
      const unreferenced=m.files.filter(row=>row.status==='no-known-reference'||this.previousNoReference.has(row.sourcePath));
      const listed=new Set(unreferenced.map(row=>row.sourcePath));
      const missing=[...this.previousNoReference].filter(path=>!listed.has(path));
      const visible=this.confirming?unreferenced.filter(row=>this.selected.has(row.sourcePath)):unreferenced;
      const trashList=el('section','ovn-folder-scan-section');
      trashList.append(el('h4','',this.confirming
        ? uiText('folderCleanup.confirmList',{count:visible.length})
        : uiText(missing.length||unreferenced.some(row=>row.status!=='no-known-reference')
          ? 'folderCleanup.reviewChanged' : 'folderCleanup.reviewList',{count:unreferenced.length+missing.length})));
      if(!this.confirming&&unreferenced.some(folderCleanupCanTrash))
        trashList.append(el('p','ovn-asset-hint',uiText('folderCleanup.chooseTrash')));
      const choices=el('div','ovn-folder-cleanup-select-list');
      for(const row of visible){
        const line=el('div','ovn-folder-cleanup-select-row');
        if(!this.confirming&&folderCleanupCanTrash(row)){
          const label=el('label','ovn-folder-cleanup-select-label');
          const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=this.selected.has(row.sourcePath);
          checkbox.addEventListener('change',()=>{if(checkbox.checked)this.selected.add(row.sourcePath);else this.selected.delete(row.sourcePath);this.updateCount();});
          label.append(checkbox,el('span','ovn-asset-path',row.sourcePath));line.append(label);
          const preview=folderInspectionPreviewButton(this.app,this.plugin,row.sourcePath);
          if(preview)line.append(preview);
        }else line.append(el('span','ovn-asset-path',row.sourcePath));
        choices.append(line);
        if(this.confirming)continue;
        if(row.canvasUsed)choices.append(el('div','ovn-asset-hint',uiText('folderCleanup.canvasUsage')));
        if(row.status==='referenced')
          choices.append(el('div','ovn-asset-hint',uiText('folderCleanup.nowUsed',{paths:row.referencedBy.join(', ')})));
        if(row.status==='uncertain')choices.append(el('div','ovn-asset-hint',uiText('folderCleanup.incompleteLinks')));
      }
      if(!this.confirming)for(const path of missing)
        choices.append(el('div','ovn-asset-path',path),el('div','ovn-asset-hint',uiText('folderCleanup.noLongerAvailable')));
      trashList.append(choices);this.contentEl.append(trashList);
      const moving=new Set(m.copies.map(copy=>copy.sourcePath));
      const blockedMoves=m.files.filter(x=>x.relocationIssue||x.protectedRelocation);
      const retained=m.files.filter(x=>!listed.has(x.sourcePath)&&(x.canvasUsed||x.status==='uncertain'));
      const correctlyPlaced=m.relocateUsed
        ? m.files.filter(x=>x.noteCount>0&&!x.relocationIssue&&!x.protectedRelocation&&!moving.has(x.sourcePath)).length : 0;
      const mode=el('label','ovn-folder-cleanup-select-label');
      const toggle=document.createElement('input');
      toggle.type='checkbox';toggle.checked=m.relocateUsed;toggle.disabled=this.confirming;
      toggle.addEventListener('change',()=>{
        this.relocateUsed=toggle.checked;
        void this.prepare(true);
      });
      mode.append(toggle,el('span','',uiText('folderCleanup.relocateUsed')));
      this.contentEl.append(mode);
      showFolderProtectionExclusions(this.contentEl,m.scan.excludedFolders);
      if(m.relocateUsed)this.contentEl.append(el('p','ovn-asset-summary',
        uiText('folderCleanup.plannedMoveCount',{count:moving.size})));
      if(m.relocateUsed&&correctlyPlaced)this.contentEl.append(el('p','ovn-asset-hint',
        uiText('folderCleanup.alreadyPlaced',{count:correctlyPlaced})));
      if(m.blockers.length){
        this.contentEl.append(el('p','ovn-form-error',uiText("ui.the-execution-is-currently-blocked")));
        for(const b of m.blockers)this.contentEl.append(el('p','ovn-form-error',b));
      }
      if(m.copies.length){
        const fold=el('details','ovn-folder-scan-section');
        fold.append(el('summary','',uiText('folderCleanup.moveList',{count:moving.size})));
        const list=el('div','ovn-folder-scan-section-body');
        for(const copy of m.copies){
          list.append(el('div','ovn-asset-row ovn-asset-path',`${copy.sourcePath} → ${copy.targetPath}`));
          list.append(el('p','ovn-asset-hint',uiText('folderCleanup.usesNote',{path:copy.notePath})));
        }
        fold.append(list);this.contentEl.append(fold);
      }
      if(blockedMoves.length){
        const fold=el('details','ovn-folder-scan-section');
        fold.append(el('summary','',uiText('folderCleanup.moveBlocked',{count:blockedMoves.length})));
        const list=el('div','ovn-folder-scan-section-body');
        for(const row of blockedMoves){
          const item=el('div','ovn-asset-row');
          item.append(el('div','ovn-asset-path',row.sourcePath));
          if(row.relocationTargetPath)item.append(el('div','ovn-asset-path',
            uiText('folderCleanup.intendedTarget',{path:row.relocationTargetPath})));
          item.append(el('p','ovn-asset-hint',row.relocationIssue||uiText('folderCleanup.protectedTarget')));
          const note=row.relocationNotePath && this.app.vault.getAbstractFileByPath(row.relocationNotePath);
          if(note instanceof TFile) {
            const open=el('button','',uiText('folderCleanup.openNote',{path:note.path}));
            open.type='button';
            open.addEventListener('click',async()=>{
              await this.app.workspace.getLeaf('tab').openFile(note);
              this.close();
            });
            item.append(open);
          }
          list.append(item);
        }
        fold.append(list);this.contentEl.append(fold);
      }
      if(retained.length){
        const fold=el('details','ovn-folder-scan-section');
        fold.append(el('summary','',uiText('folderCleanup.retainedList',{count:retained.length})));
        const list=el('div','ovn-folder-scan-section-body');
        for(const row of retained){
          const item=el('div','ovn-asset-row');
          item.append(el('div','ovn-asset-path',row.sourcePath));
          if(row.canvasUsed)item.append(el('p','ovn-asset-hint',uiText('folderCleanup.canvasUsage')));
          if(row.status==='uncertain')item.append(el('p','ovn-asset-hint',row.possibleUnresolvedCount
            ? uiText('folderCleanup.possibleLink',{count:row.possibleUnresolvedCount})
            : uiText('folderCleanup.incompleteLinks')));
          for(const record of row.possibleUnresolvedExamples||[])
            item.append(el('div','ovn-asset-path',`${record.notePath} → ${record.link}`));
          list.append(item);
        }
        fold.append(list);this.contentEl.append(fold);
      }
      this.countEl=el('p','ovn-asset-summary','');this.contentEl.append(this.countEl);this.updateCount();
      if(this.confirming){
        const usedOriginals=m.files.filter(row=>row.noteCount && m.copies.some(copy=>copy.sourcePath===row.sourcePath));
        this.contentEl.append(el('h4','',uiText("ui.last-confirmation")));
        this.contentEl.append(el('p','ovn-folder-cleanup-warning',
          uiText("ui.unused-files-are-selected-for-the-trash", {0: (this.selected.size)})+
          uiText("ui.in-addition-copies-of-used-attachments-are", {0: (m.copies.length)})+
          uiText("ui.up-to-previous-original-files-are-then", {0: (usedOriginals.length)})+
          uiText("ui.but-only-if-their-use-has-been")));
      }
    }
    const footer=el('div','ovn-modal-actions');
    if(!this.preparing&&!this.running&&!this.result&&this.preview){
      const back=el('button','',uiText("sync.retry"));back.type='button';back.addEventListener('click',()=>void this.prepare());footer.append(back);
      const m=this.preview,hasAction=m.copies.length||this.selected.size;
      const btn=el('button','mod-cta',this.confirming?uiText("ui.clean-up-now"):uiText("ui.go-to-the-confirmation"));btn.type='button';
      btn.disabled=!!m.blockers.length||!hasAction;this.proceedButton=btn;
      btn.addEventListener('click',()=>{if(!this.confirming){this.confirming=true;this.render();}else void this.execute();});footer.append(btn);
      if(this.confirming){const cancelConfirm=el('button','',uiText("ui.change-the-choice"));cancelConfirm.type='button';
        cancelConfirm.addEventListener('click',()=>{this.confirming=false;this.render();});footer.append(cancelConfirm);}
    }
    if(this.result){
      const retry=el('button','',uiText("sync.retry"));
      retry.type='button';retry.addEventListener('click',()=>void this.prepare());
      footer.append(retry);
    }
    const close=el('button','',uiText("dialog.close"));close.type='button';close.disabled=this.running;
    close.addEventListener('click',()=>this.close());footer.append(close);this.contentEl.append(footer);
  }
  updateCount(){if(this.countEl)this.countEl.textContent=uiText('folderCleanup.trashSelected',{count:this.selected.size});
    if(this.proceedButton&&!this.confirming)this.proceedButton.disabled=!!this.preview?.blockers.length||!(this.preview?.copies.length||this.selected.size);}
  async execute(){
    if(this.running||!this.confirming||!this.preview||this.preview.blockers.length)return;
    this.running=true;
    this.contentEl.replaceChildren(el('h3','',uiText("ui.cleaning-up-folders")),el('p','ovn-asset-summary',uiText("ui.cleanup-is-done-please-don-t-close")));
    this.result=await applyFolderCleanup(this.app,this.preview,[...this.selected]);
    this.running=false;if(!this.closed)this.render();
  }
}

class NoteAssetsInspectionModal extends Modal {
  constructor(app, plugin, path) { super(app); this.plugin = plugin; this.path = path; this.hasRefreshed = false; }
  onOpen() { this.modalEl.classList.add('ovn-modal','ovn-asset-inspection-modal'); this.render(); }
  render() {
    this.contentEl.replaceChildren();
    const file = this.app.vault.getAbstractFileByPath(this.path);
    this.contentEl.append(el('h3','',uiText("ui.check-attachments")));
    if(!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      this.contentEl.append(el('p','ovn-form-error',uiText("ui.the-note-was-not-found"))); return;
    }
    const state = inspectNoteAssets(this.app,file);
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.note")),el('div','ovn-asset-path',file.path));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.attachments-folder")),el('div','ovn-asset-path',state.folderPath));
    this.contentEl.append(el('p','ovn-asset-summary',state.folderExists
      ? uiText("ui.folder-present-in-the-folder", {0: (state.folderAssetCount), 1: (state.folderAssetCount===1?uiText("ui.attachment"):uiText("ui.attachments"))})
      : uiText("ui.folder-not-yet-available-it-is-not")));
    if(!state.cacheAvailable) this.contentEl.append(el('p','ovn-form-error',uiText("ui.obsidian-s-metadata-for-this-note-is")));
    if(state.unresolved.length) {
      this.contentEl.append(el('h4','',uiText("ui.non-resolvable-references")));
      const list=el('div','ovn-asset-list');
      for(const path of state.unresolved)list.append(el('div','ovn-asset-row ovn-asset-path',path));
      this.contentEl.append(list);
    }
    if(state.otherFiles.length) {
      this.contentEl.append(el('p','ovn-asset-muted',
        uiText("ui.additional-in-the-attachment-folder-are-not", {0: (state.otherFiles.length), 1: (state.otherFiles.length===1?'Element':'Elemente')})));
    }
    const plan=planNoteAssetOrganization(this.app,file,undefined,state);
    this.contentEl.append(el('h4','',uiText("ui.attachments-assignment-and-preview")));
    if(!plan.usage.available) this.contentEl.append(el('p','ovn-form-error',uiText("ui.other-notes-could-not-be-checked-the")));
    else if(!plan.usage.complete) this.contentEl.append(el('p','ovn-form-error',
      uiText("ui.the-link-data-of-note-is-not", {0: (plan.usage.unavailable.length), 1: (plan.usage.unavailable.length===1?'':uiText('grammar.pluralSuffix.en'))})));
    const proposals=el('div','ovn-asset-list ovn-asset-plan-list');
    const captions={keep:uiText("ui.already-filed-correctly-no-action-required"),move:uiText("ui.move-proposed-safe-execution-copied-first"),
      copy:uiText("ui.copying-also-used-by-other-notes"),unverified:uiText("ui.not-yet-securely-attributable")};
    for(const row of plan.rows) {
      const line=el('div','ovn-asset-row');
      line.append(el('div','ovn-asset-path',row.sourcePath),
        el('small','ovn-asset-status',row.location==='local'?uiText("ui.in-the-set-annex-folder"):uiText("ui.outside-the-set-annex-folder")),
        el('small','ovn-asset-status ovn-asset-operation',captions[row.operation]));
      if(row.targetPath!==row.sourcePath)line.append(el('div','ovn-asset-target',uiText("ui.proposed", {0: (row.targetPath)})));
      if(row.sharedWith.length)line.append(el('small','ovn-asset-status',
        uiText("ui.more-note", {0: (row.sharedWith.length), 1: (row.sharedWith.length===1?'':uiText('grammar.pluralSuffix.en')), 2: (row.sharedWith.slice(0,3).join(' · ')), 3: (row.sharedWith.length>3?' …':'')})));
      if(row.needsLinkUpdate || row.operation==='move')line.append(el('small','ovn-asset-status',
        uiText("ui.in-the-case-of-safe-execution-a")));
      proposals.append(line);
    }
    if(plan.rows.length)this.contentEl.append(proposals);
    else this.contentEl.append(el('p','ovn-asset-muted',uiText("ui.no-attachments-found-no-local-attachments-that")));
    this.contentEl.append(el('p','ovn-asset-hint',
      uiText("ui.no-execution-yet-this-is-a-read")));
    const actions=el('div','ovn-modal-actions');
    const refresh=el('button','',uiText("sync.retry"));refresh.type='button';
    refresh.addEventListener('click',()=>{ this.hasRefreshed=true; this.render(); });
    if(this.hasRefreshed) {
      const feedback=el('span','ovn-modal-action-feedback',uiText("ui.re-tested"));
      feedback.setAttribute('role','status');
      actions.append(feedback);
    }
    const organize=el('button','',uiText("ui.prepare-for-assignment"));organize.type='button';
    organize.disabled=!plan.rows.some(row=>row.operation!=='keep');
    organize.addEventListener('click',()=>{this.close();new NoteAssetsOrganizationModal(this.app,this.plugin,file.path).open();});
    const close=el('button','mod-cta',uiText("dialog.close"));close.type='button';close.addEventListener('click',()=>this.close());
    actions.append(refresh,organize,close);this.contentEl.append(actions);
  }
}

// v0.1.52 – guided handoff after a CONFIRMED physical single-note move.
// No asset is changed during renameFile. The independent, proven v0.1.51
// preview prepares fresh links for the note at its NEW path, after Obsidian
// has performed its own note move / configured internal link maintenance.
// An explicit second confirmation is mandatory for any asset write.
function noteMoveNeedsAssetReview(app, file) {
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return false;
  try {
    const inventory = inspectNoteAssets(app, file);
    // An incomplete scan must not be mistaken for an asset-free note.
    // Let the security preview show its blockers and offer 'Erneut prüfen'.
    if (!inventory.cacheAvailable || inventory.unresolved.length) return true;
    // Shared assets already in the destination folder still require an
    // independent copy when the note is being organized.
    const plan=planNoteAssetOrganization(app,file,undefined,inventory,null,true);
    return plan.rows.some(row => row.operation !== 'keep');
  } catch (_) { return true; }
}

// v0.1.62 – Show the REAL source folders before choosing a physical
// destination. Read the paths supplied when the move dialog opens: a
// virtual VN container is never a physical source folder.
function parentFolderOfNote(path) {
  const value = String(path || '');
  const slash = value.lastIndexOf('/');
  return slash < 0 ? '' : value.slice(0, slash);
}
function moveSourceFolders(paths) {
  return [...new Set((paths || []).map(parentFolderOfNote))]
    .sort((a, b) => a.localeCompare(b, 'de', { sensitivity: 'base', numeric: true }));
}
function appendMoveSourceFolders(contentEl, paths) {
  const folders = moveSourceFolders(paths);
  const title = folders.length > 1 ? `Ausgangsordner (${folders.length})` : 'Ausgangsordner';
  contentEl.append(el('div', 'ovn-field-label', title));
  const box = el('div', 'ovn-move-origin-folders');
  if (!folders.length) box.append(el('div', 'ovn-move-origin-folder', uiText("ui.no-exit-folder-can-be-determined")));
  else for (const folder of folders) box.append(el('div', 'ovn-move-origin-folder', folder || uiText("ui.vault-origin-folder")));
  contentEl.append(box);
}

class MoveNoteFileModal extends Modal {
  constructor(app, plugin, sourcePath) {
    super(app);
    this.plugin = plugin;
    this.sourcePath = sourcePath;
    this.selectedFolder = null;
    this.expandedFolders = new Set(['']);
    this.moving = false;
  }

  onOpen() {
    this.modalEl.classList.add('ovn-modal', 'ovn-physical-move-modal');
    this.contentEl.replaceChildren();
    const file = this.app.vault.getAbstractFileByPath(this.sourcePath);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      this.contentEl.append(el('h3','',uiText("ui.move-note")),el('p','ovn-form-error',uiText("ui.the-markdown-note-no-longer-exists")));
      return;
    }
    this.originalFile = file;
    const currentFolder = this.sourcePath.includes('/') ? this.sourcePath.slice(0,this.sourcePath.lastIndexOf('/')) : '';
    this.contentEl.append(el('h3','',uiText("ui.move-note")));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.note")));
    this.contentEl.append(el('div','ovn-move-path',this.sourcePath));
    appendMoveSourceFolders(this.contentEl, [this.sourcePath]);
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.select-destination-folders")));
    this.folderTree = el('div','ovn-folder-tree');
    this.folderTree.setAttribute('role','tree');
    this.folderTree.setAttribute('aria-label',uiText("ui.choose-a-destination-folder-for-the-note"));
    this.contentEl.append(this.folderTree);
    this.mountDestinationFolderCreation();
    // Make the current location visible on opening, but don't preselect it.
    const parts = currentFolder ? currentFolder.split('/') : [];
    for (let i=1;i<=parts.length;i++) this.expandedFolders.add(parts.slice(0,i).join('/'));
    this.selectedPath = el('div','ovn-folder-selection',uiText("ui.choose-a-destination-folder"));
    this.contentEl.append(this.selectedPath);
    this.destinationEl = el('div','ovn-move-path ovn-move-destination');
    this.contentEl.append(this.destinationEl);
    const hint = el('p','ovn-move-hint',uiText("ui.the-note-moves-to-the-selected-folder"));
    this.contentEl.append(hint);
    // Only a guided preview is automatic; file copies and link replacements
    // still require a separate, explicit action in the organization dialog.
    const assetOption=el('label','ovn-move-asset-option');
    this.assetReviewInput=el('input');this.assetReviewInput.type='checkbox';this.assetReviewInput.checked=true;
    assetOption.append(this.assetReviewInput,el('span','',uiText("ui.test-attachments-after-moving")));
    this.contentEl.append(assetOption);
    this.contentEl.append(el('p','ovn-move-asset-hint',
      uiText("ui.optional-after-moving-vn-opens-a-preview")));
    this.errorEl = el('p','ovn-form-error');
    this.errorEl.setAttribute('role','alert');
    this.contentEl.append(this.errorEl);
    const footer = el('div','ovn-modal-actions');
    const cancel = el('button','',uiText("calendar.cancel")); cancel.type='button';
    cancel.addEventListener('click',()=>{if(!this.moving)this.close();});
    this.moveButton = el('button','mod-cta',uiText("ui.move-note")); this.moveButton.type='button';
    this.moveButton.disabled = true;
    this.moveButton.addEventListener('click',()=>this.moveFile());
    footer.append(cancel,this.moveButton);
    this.contentEl.append(footer);
    this.renderFolders();
  }

  // Create a destination without leaving the move dialog. The new folder is
  // intentionally a real Vault folder even if the later move is cancelled.
  mountDestinationFolderCreation() {
    const host=el('div','ovn-move-folder-create');
    const opener=el('button','ovn-move-folder-create-toggle');
    opener.type='button';
    opener.append(el('span','',uiText("ui.create-folder")));
    const fields=el('div','ovn-move-folder-create-fields');
    fields.hidden=true;
    const location=el('div','ovn-folder-selection');
    const input=el('input','ovn-text-input');
    input.type='text';input.placeholder=uiText("ui.name-of-the-new-folder");input.maxLength=200;
    input.setAttribute('aria-label',uiText("ui.name-of-the-new-folder"));
    const actions=el('div','ovn-move-folder-create-actions');
    const create=el('button','mod-cta',uiText("ui.create-folders"));create.type='button';
    const cancel=el('button','',uiText("calendar.cancel"));cancel.type='button';
    const status=el('div','ovn-folder-selection');status.setAttribute('aria-live','polite');
    actions.append(cancel,create);
    fields.append(location,input,actions);
    host.append(opener,fields,status);
    this.folderTree.insertAdjacentElement('afterend',host);
    this.folderCreation={host,opener,fields,location,input,create,cancel,status,busy:false};
    const updateLocation=()=>{
      location.textContent=uiText("ui.new-folder-in", {0: (this.selectedFolder||uiText("ui.root-vault-label"))});
    };
    this.updateCreationLocation=updateLocation;
    opener.addEventListener('click',()=>{
      if(this.moving||this.checking||this.finished||this.folderCreation.busy)return;
      fields.hidden=!fields.hidden;
      opener.setAttribute('aria-expanded',String(!fields.hidden));
      if(!fields.hidden){updateLocation();status.textContent='';input.focus();}
    });
    cancel.addEventListener('click',()=>{
      if(this.folderCreation.busy)return;
      fields.hidden=true;opener.setAttribute('aria-expanded','false');input.value='';status.textContent='';
    });
    create.addEventListener('click',()=>void this.createDestinationFolder());
    input.addEventListener('keydown',event=>{
      if(event.key==='Enter'){event.preventDefault();void this.createDestinationFolder();}
      if(event.key==='Escape'){event.stopPropagation();fields.hidden=true;opener.setAttribute('aria-expanded','false');}
    });
    opener.setAttribute('aria-expanded','false');
  }

  async createDestinationFolder() {
    const form=this.folderCreation;
    if(!form||form.busy||this.moving||this.checking||this.finished)return;
    const parentPath=this.selectedFolder===null?'':this.selectedFolder;
    form.busy=true;form.create.disabled=true;form.opener.disabled=true;form.status.textContent='';
    try{
      const {path,error}=await createVaultChildFolder(this.app,parentPath,form.input.value.trim());
      if(error){form.status.textContent=error;return;}
      // Re-evaluate the target, invalidating any preview from the old selection.
      expandFolderAncestors(this.expandedFolders,parentPath);
      this.selectedFolder=path;
      this.renderFolders(path,true,this.folderTree.scrollTop);
      form.fields.hidden=true;form.opener.setAttribute('aria-expanded','false');form.input.value='';
      form.status.textContent=uiText("ui.folder-created-and-selected-as-destination", {0: (path)});
    }catch(error){
      form.status.textContent=uiText("ui.could-not-create-folder", {0: (error?.message||uiText("ui.unknown-error"))});
    }finally{form.busy=false;form.create.disabled=false;form.opener.disabled=false;}
  }

  renderFolders(focusedPath=null, alignToTop=false, previousScrollTop=0) {
    this.folderTree.replaceChildren();
    const rows=new Map();
    const root=this.app.vault.getRoot();
    const walk=(folder,depth)=>{
      const path=folder===root?'':folder.path;
      const children=(folder.children||[]).filter(child=>child instanceof TFolder)
        .sort((a,b)=>a.name.localeCompare(b.name,'de',{sensitivity:'base'}));
      const row=el('button','ovn-folder-option'); row.type='button';
      row.style.setProperty('--ovn-folder-depth',String(depth));
      row.setAttribute('role','treeitem');
      row.setAttribute('aria-selected',String(this.selectedFolder===path));
      if(children.length)row.setAttribute('aria-expanded',String(this.expandedFolders.has(path)));
      if(this.selectedFolder===path)row.classList.add('is-selected');
      const glyph=el('span','ovn-folder-icon');
      setIcon(glyph,this.expandedFolders.has(path)?'folder-open':'folder');
      row.append(glyph,el('span','ovn-folder-name',path?folder.name:uiText("ui.vault-origin-folder")));
      rows.set(path,row);
      row.addEventListener('click',()=>{
        if(this.moving)return;
        const scroll=this.folderTree.scrollTop;
        this.selectedFolder=path;
        if(children.length){
          if(this.expandedFolders.has(path))this.expandedFolders.delete(path);
          else this.expandedFolders.add(path);
        }
        this.errorEl.textContent='';
        this.renderFolders(path,children.length>0,scroll);
      });
      this.folderTree.append(row);
      if(children.length&&this.expandedFolders.has(path))for(const child of children)walk(child,depth+1);
    };
    walk(root,0);
    if(focusedPath!==null)restoreFolderTreePosition(this.folderTree,rows.get(focusedPath),previousScrollTop,alignToTop);
    if(this.updateCreationLocation)this.updateCreationLocation();
    this.updateTarget();
  }

  updateTarget() {
    this.moveButton.disabled=this.moving||this.selectedFolder===null;
    if(this.selectedFolder===null){this.selectedPath.textContent=uiText("ui.choose-a-destination-folder");this.destinationEl.textContent='';return;}
    this.selectedPath.textContent=uiText("ui.destination-folder-2", {0: (this.selectedFolder||uiText("ui.root-vault-label"))});
    try {
      const target=physicalNoteMovePath(this.sourcePath,this.selectedFolder);
      assertOrdinaryFileTarget(this.app,target,this.sourcePath);
      this.destinationEl.textContent=uiText("ui.new-note-path", {0: (target)});
      this.moveButton.disabled=this.moving;
    }catch(error){
      this.destinationEl.textContent=error.message;
      this.moveButton.disabled=true;
    }
  }

  async moveFile() {
    if(this.moving||this.selectedFolder===null)return;
    const file=this.app.vault.getAbstractFileByPath(this.sourcePath);
    if(!(file instanceof TFile)||file!==this.originalFile||file.extension.toLowerCase()!=='md'){
      this.errorEl.textContent=uiText("ui.the-original-markdown-note-was-moved-or");return;
    }
    const root=this.app.vault.getRoot();
    const targetFolder=this.selectedFolder===''?root:this.app.vault.getAbstractFileByPath(this.selectedFolder);
    if(!(targetFolder instanceof TFolder)){
      this.errorEl.textContent=uiText("ui.the-destination-folder-is-no-longer-available");return;
    }
    let newPath;
    try{
      newPath=physicalNoteMovePath(this.sourcePath,this.selectedFolder);
      assertOrdinaryFileTarget(this.app,newPath,this.sourcePath);
    }
    catch(error){this.errorEl.textContent=error.message;return;}
    // Do not overwrite an existing file, including on case-insensitive systems.
    const conflict=(targetFolder.children||[]).some(child=>child.name.toLocaleLowerCase()===file.name.toLocaleLowerCase());
    let existsOnDisk = false;
    try { existsOnDisk = await this.app.vault.adapter.exists(newPath); }
    catch(error) { this.errorEl.textContent=uiText("ui.could-not-reliably-verify-the-destination-path"); return; }
    // A filesystem change during the async existence check must not redirect
    // the user's action to a different file or silently replace a new target.
    if(this.app.vault.getAbstractFileByPath(this.sourcePath)!==file || file.path!==this.sourcePath){
      this.errorEl.textContent=uiText("ui.the-note-changed-location");return;
    }
    if(conflict||this.app.vault.getAbstractFileByPath(newPath)||existsOnDisk){
      this.errorEl.textContent=uiText("ui.a-note-with-this-name-already-exists-2");return;
    }
    if(typeof this.app.fileManager?.renameFile!=='function'){
      this.errorEl.textContent=uiText("ui.obsidian-cannot-move-notes-right-now");return;
    }
    // Single-note moves need the same exact pre-move asset identities as
    // batch moves; capture them before native rename changes relative links.
    let movedRecovery=null;
    if(this.assetReviewInput?.checked){
      try{
        const ready=await waitForMovedNoteEditor(this.app,this.sourcePath);
        if(ready.issue){this.errorEl.textContent=uiText("ui.please-save-the-note-before-moving")+ready.issue;return;}
        movedRecovery=captureMovedAssetRecovery(this.app,file,ready.text);
      }catch(error){this.errorEl.textContent=uiText("ui.could-not-verify-the-editor-state-try");return;}
    }
    this.moving=true;this.moveButton.disabled=true;this.errorEl.textContent='';
    try{
      assertOrdinaryFileTarget(this.app,newPath,this.sourcePath);
      await this.app.fileManager.renameFile(file,newPath);
      // Usually the vault rename event updates every VN reference. This
      // idempotent fallback also covers mock/alternate event timing.
      if(this.plugin.store.renameVaultPath(this.sourcePath,newPath,false))this.plugin.commit();
      this.plugin.previews.clear();
      this.plugin.scheduleFolderRefresh();
      const offerAssets=!!this.assetReviewInput?.checked;
      this.close();
      new Notice(uiText("ui.note-moved-to", {0: (newPath)}));
      // Start only after renameFile has completely succeeded. This avoids
      // staging wrong-path links and preserves the old move behavior when off.
      if(offerAssets && noteMoveNeedsAssetReview(this.app,file)) {
        try { new NoteAssetsOrganizationModal(this.app,this.plugin,newPath,null,this.sourcePath,movedRecovery).open(); }
        catch(error) {
          console.error('[Visual Navigator] Post-move asset preview failed:',error);
          new Notice(uiText("ui.the-note-was-moved-could-not-open"),10000);
        }
      }
    }catch(error){
      console.error('[Visual Navigator] Physical note move failed:',error);
      // Some Obsidian file-manager errors may occur *after* the file has
      // already moved (e.g. while updating related links). Never report that
      // the file is still at the source when the vault confirms otherwise.
      if(file.path===newPath && this.app.vault.getAbstractFileByPath(newPath)===file){
        if(this.plugin.store.renameVaultPath(this.sourcePath,newPath,false))this.plugin.commit();
        this.plugin.previews.clear();this.plugin.scheduleFolderRefresh();
        this.close();
        new Notice(uiText("ui.the-note-moved-but-obsidian-reported-an"),10000);
        return;
      }
      this.errorEl.textContent=uiText("ui.could-not-move-the-note-check-the");
      this.moving=false;
      this.updateTarget();
    }
  }
}

// A batch move is deliberately a two-stage filesystem operation, independent
// of virtual card reordering. Both the preview and each individual write
// validate original file identity, existing target folder and collisions.
async function previewPhysicalNoteMoves(app, sourceEntries, folderPath) {
  const root=app.vault.getRoot();
  const folder=folderPath===''?root:app.vault.getAbstractFileByPath(folderPath);
  if(!(folder instanceof TFolder))throw new Error(uiText("ui.the-selected-destination-folder-is-no-longer-available"));
  if(typeof app.vault.adapter?.exists!=='function')throw new Error(uiText("ui.the-destination-path-cannot-be-reliably-checked"));
  const unique=new Set();
  const rows=[];
  for(const entry of sourceEntries){
    const path=entry?.path;
    if(typeof path!=='string'||unique.has(path))continue;
    unique.add(path);
    const row={sourcePath:path,file:entry.file||null,targetPath:null,status:'ready',reason:''};
    try {
      row.targetPath=physicalNoteMovePath(path,folderPath);
      assertOrdinaryFileTarget(app,row.targetPath,path);
    }
    catch(error){row.status='skip';row.reason=error.message;}
    rows.push(row);
  }
  // When two selected files have the same basename, neither may silently
  // win. The operator can then resolve them by choosing separate destinations.
  const names=new Map();
  for(const row of rows){
    if(row.status!=='ready')continue;
    const key=row.targetPath.toLocaleLowerCase();
    if(!names.has(key))names.set(key,[]);
    names.get(key).push(row);
  }
  for(const group of names.values())if(group.length>1)for(const row of group){
    row.status='skip';row.reason=uiText("ui.several-selected-notes-have-the-same-target-name");
  }
  for(const row of rows){
    if(row.status!=='ready')continue;
    const file=app.vault.getAbstractFileByPath(row.sourcePath);
    if(!(file instanceof TFile)||file!==row.file||file.path!==row.sourcePath||file.extension.toLowerCase()!=='md'){
      row.status='skip';row.reason=uiText("ui.source-file-is-missing-or-has-been-changed-in");continue;
    }
    if((folder.children||[]).some(child=>child.name.toLocaleLowerCase()===file.name.toLocaleLowerCase()) ||
       app.vault.getAbstractFileByPath(row.targetPath)){
      row.status='skip';row.reason=uiText("ui.in-the-destination-folder-already-exists-a-note-of");continue;
    }
    try {
      const exists=await app.vault.adapter.exists(row.targetPath);
      // A file, source mapping or folder change while awaiting the filesystem
      // makes this row unsafe; do not keep a stale positive preview.
      if(exists){row.status='skip';row.reason=uiText("ui.the-destination-file-path-is-already-occupied");}
      else if(app.vault.getAbstractFileByPath(row.sourcePath)!==file||file.path!==row.sourcePath ||
              (folderPath===''?app.vault.getRoot():app.vault.getAbstractFileByPath(folderPath))!==folder ||
              (folder.children||[]).some(child=>child.name.toLocaleLowerCase()===file.name.toLocaleLowerCase())){
        row.status='skip';row.reason=uiText("ui.note-or-destination-folder-has-changed-during-the-exam");
      }
    } catch(error){row.status='skip';row.reason=uiText("ui.could-not-reliably-verify-the-destination-path");}
  }
  return {folderPath,folder,rows,ready:rows.filter(row=>row.status==='ready').length};
}

async function applyPhysicalNoteMovePreview(app,plugin,preview) {
  if(!preview||!Array.isArray(preview.rows))throw new Error(uiText("ui.no-valid-shift-preview"));
  const results=[];
  let moved=0;
  for(const row of preview.rows){
    if(row.status!=='ready'){
      results.push({...row,status:'skip'});continue;
    }
    const result={...row,status:'error',reason:''};
    results.push(result);
    const file=app.vault.getAbstractFileByPath(row.sourcePath);
    const folder=preview.folderPath===''?app.vault.getRoot():app.vault.getAbstractFileByPath(preview.folderPath);
    if(!(file instanceof TFile)||file!==row.file||file.path!==row.sourcePath||file.extension.toLowerCase()!=='md'){
      result.status='skip';result.reason=uiText("ui.source-file-between-preview-and-execution-changed");continue;
    }
    if(!(folder instanceof TFolder)||folder!==preview.folder){
      result.status='skip';result.reason=uiText("ui.destination-folder-temporarily-changed-or-removed");continue;
    }
    // Collision check is repeated immediately before every write, including
    // case-insensitive collisions and unindexed filesystem entries.
    if((folder.children||[]).some(child=>child.name.toLocaleLowerCase()===file.name.toLocaleLowerCase()) ||
        app.vault.getAbstractFileByPath(row.targetPath)){
      result.status='skip';result.reason=uiText("ui.the-target-file-is-now-available");continue;
    }
    let exists;
    try {exists=await app.vault.adapter.exists(row.targetPath);}
    catch(error){result.status='skip';result.reason=uiText("ui.target-could-not-be-re-examined");continue;}
    if(exists){result.status='skip';result.reason=uiText("ui.the-destination-file-is-now-available-on-the-hard");continue;}
    if(app.vault.getAbstractFileByPath(row.sourcePath)!==file||file.path!==row.sourcePath||
        (preview.folderPath===''?app.vault.getRoot():app.vault.getAbstractFileByPath(preview.folderPath))!==folder ||
        (folder.children||[]).some(child=>child.name.toLocaleLowerCase()===file.name.toLocaleLowerCase())){
      result.status='skip';result.reason=uiText("ui.note-or-destination-folder-changed-during-the-exam");continue;
    }
    if(Object.hasOwn(row,'noteContentAtPreview')){
      try{
        if(await app.vault.read(file)!==row.noteContentAtPreview){
          result.status='skip';result.reason=uiText("ui.note-content-changed-since-the-preview-please-check-again");continue;
        }
      }catch(_){result.status='skip';result.reason=uiText("ui.source-file-can-no-longer-be-safely-read");continue;}
    }
    // Preview was made from a saved note. Do not move first and then discover
    // that its open editor had unsaved changes: block BEFORE any mutation.
    if(Object.hasOwn(row,'noteContentAtPreview')){
      const guard=assetEditorGuard(app,row.sourcePath,row.noteContentAtPreview);
      if(guard.issue){
        result.status='skip';result.reason=uiText("ui.the-note-contains-unsaved-or-uncertainly-verifiable-editor-changes");continue;
      }
    }
    if(typeof app.fileManager?.renameFile!=='function'){
      result.reason=uiText("ui.obsidian-cannot-move-notes-right-now");continue;
    }
    let moveError=null;
    try {assertOrdinaryFileTarget(app,row.targetPath,file.path);await app.fileManager.renameFile(file,row.targetPath);}
    catch(error){moveError=error;console.error('[Visual Navigator] Batch physical note move failed:',row.sourcePath,error);}
    // Obsidian may move a file and then throw while updating linked notes.
    const confirmed=file.path===row.targetPath && app.vault.getAbstractFileByPath(row.targetPath)===file;
    if(confirmed){
      if(plugin.store.renameVaultPath(row.sourcePath,row.targetPath,false))plugin.commit();
      result.status=moveError?'warning':'moved';
      result.reason=moveError?uiText("ui.note-moved-obsidian-subsequently-reported-an-error-check-internal"):'';
      moved++;
    }else{
      result.reason=moveError?uiText("ui.moving-failed-check-note-and-permissions"):uiText("ui.shift-could-not-be-confirmed-please-check-paths");
    }
  }
  if(moved){plugin.previews.clear();plugin.scheduleFolderRefresh();}
  return {results,moved,skipped:results.filter(x=>x.status==='skip').length,
    errors:results.filter(x=>x.status==='error').length,warnings:results.filter(x=>x.status==='warning').length};
}

// r6 – Obsidian may briefly remove/rebuild link caches as renameFile changes
// Markdown paths. This is NOT a user-originated conflict. Before asset writes,
// wait a bounded time for all current Markdown files to have their caches.
// No files are changed by this wait; a genuine persistent index gap still
// blocks the write instead of weakening the safeguards.
// When available, getFiles() is an independent inventory of physical Vault
// objects. A partial getMarkdownFiles() list cannot safely justify trash.
function movedAssetWholeIndexCoverage(app, notes) {
  if(!Array.isArray(notes))return false;
  if(typeof app.vault.getFiles!=='function')return false;
  let all;
  try {all=app.vault.getFiles();} catch(_) {return false;}
  if(!Array.isArray(all))return false;
  const markdown=all.filter(f=>f instanceof TFile&&f.extension.toLowerCase()==='md');
  const listed=new Set(notes.map(f=>f.path));
  return notes.length===markdown.length && markdown.every(f=>listed.has(f.path));
}
async function waitForMovedAssetIndex(app, requiredPaths=[], attempts=8, wholeVault=true) {
  for(let attempt=0;attempt<attempts;attempt++){
    const notes=app.vault.getMarkdownFiles?.();
    let complete=Array.isArray(notes);
    if(complete && requiredPaths.length){
      const indexed=new Set(notes.map(note=>note.path));
      if(requiredPaths.some(path=>!indexed.has(path)))complete=false;
    }
    if(complete && wholeVault&&!movedAssetWholeIndexCoverage(app,notes))complete=false;
    if(complete)for(const note of (wholeVault?notes:notes.filter(n=>requiredPaths.includes(n.path)))){
      if(!(note instanceof TFile)||note.extension.toLowerCase()!=='md'){complete=false;break;}
      try {if(!app.metadataCache.getFileCache(note)){complete=false;break;}}
      catch(_){complete=false;break;}
    }
    if(complete)return true;
    if(attempt+1<attempts)await new Promise(resolve=>setTimeout(resolve,Math.min(120+attempt*110,650)));
  }
  return false;
}

// A transient cache/link-resolution change can occur between the two strict
// previews in applyNoteAssetCopies. Retry ONLY if no copy was created, the
// source note text is still identical and the fresh plan still passes ALL
// existing safety checks. A real user edit, a collision or a partial write
// is never silently retried.
async function applyMovedNoteAssetCopies(app,notePath,initialPreview) {
  let preview=initialPreview;
  for(let attempt=0;attempt<4;attempt++){
    const outcome=await applyNoteAssetCopies(app,preview);
    if(outcome.success||outcome.created.length||
       outcome.error!==uiText("ui.note-attachment-link-index-or-destination-has-changed-since") || attempt===3)
      return {outcome,preview};
    await waitForMovedAssetIndex(app,[notePath],4,false);
    const fresh=await prepareNoteAssetCopies(app,notePath,preview.recovery,preview.moveContext);
    // A retry cannot silently accept a changed source, destination, edit,
    // editor or source hash. Such a difference requires a new user preview.
    const stable= fresh.text===initialPreview.text &&
      fresh.blockers.length===0 && fresh.copies.length===initialPreview.copies.length &&
      fresh.editorView===initialPreview.editorView &&
      JSON.stringify(fresh.copies.map(x=>[x.sourcePath,x.targetPath]))===
        JSON.stringify(initialPreview.copies.map(x=>[x.sourcePath,x.targetPath])) &&
      JSON.stringify(fresh.edits)===JSON.stringify(initialPreview.edits) &&
      JSON.stringify([...fresh.fingerprints.entries()])===
        JSON.stringify([...initialPreview.fingerprints.entries()]) &&
      fresh.copies.every(x=>fresh.originals.get(x.sourcePath)===initialPreview.originals.get(x.sourcePath));
    if(!stable)return {outcome,preview};
    preview=fresh;
  }
}

// v0.1.54 – Common single/batch asset step. Each completed move gets a
// fresh content/metadata/hash check, then (if safe) one automatic copy-and-
// rewrite operation. Never attempt to organize a warning/failed move.
async function organizeMovedNotesAssets(app,results,onProgress=null,onlyDeferred=false) {
  const summary={copied:0,links:0,organized:0,unchanged:0,deferred:0,trashed:0,retained:0};
  const requiredMoves=results.filter(row=>row.status==='moved').map(row=>row.targetPath);
  for(const row of results) {
    if(row.status!=='moved'||(onlyDeferred&&row.assetResult?.status!=='deferred'))continue;
    const file=app.vault.getAbstractFileByPath(row.targetPath);
    if(!(file instanceof TFile)||file!==row.file||file.path!==row.targetPath){
      row.assetResult={status:'deferred',reason:uiText("ui.note-was-changed-or-replaced-after-moving")};
      summary.deferred++;continue;
    }
    if(onProgress)onProgress(uiText("ui.check-attachments-2", [file.name]));
    try{
      // After a native rename, Obsidian's link cache can briefly lag behind.
      // A note with local embed syntax but no indexed attachment must never
      // be misclassified as asset-free during this short window.
      // A newly moved note may temporarily disappear from the link index.
      // Wait before evaluating the candidate list; never treat missing cache
      // entries as "no attachments".
      if(!await waitForMovedAssetIndex(app,[row.targetPath],8,false)){
        row.assetResult={status:'deferred',reason:uiText("ui.obsidian-has-not-finished-indexing-the-moved")};
        summary.deferred++;continue;
      }
      // A native move can temporarily leave CodeMirror ahead of the saved
      // file (or the other way around). Wait for convergence BEFORE planning
      // any copy; persistent user edits are never written over.
      const editorReady=await waitForMovedNoteEditor(app,row.targetPath);
      if(editorReady.issue){
        row.assetResult={status:'deferred',reason:editorReady.issue};
        summary.deferred++;continue;
      }
      const currentText=editorReady.text;
      const recovery=row.assetRecovery?.noteText===currentText ? row.assetRecovery : null;
      let preview=await prepareNoteAssetCopies(app,row.targetPath,recovery,true);
      if(!preview.blockers.length&&!preview.plan.inventory.links.length && !preview.preexistingBroken?.length && /!\[\[|!\[[^\]\r\n]*\]\((?!https?:|data:)/i.test(preview.text)){
        let found=false;
        for(let attempt=0;attempt<4;attempt++){
          await new Promise(resolve=>setTimeout(resolve,150));
          preview=await prepareNoteAssetCopies(app,row.targetPath,recovery,true);
          if(preview.blockers.length||preview.plan.inventory.links.length){found=true;break;}
        }
        if(!found)throw new Error(uiText("ui.the-link-metadata-is-not-yet-complete-after-the"));
      }
      if(preview.blockers.length){
        row.assetResult={status:'deferred',reason:preview.blockers.join(' ')};
        summary.deferred++;continue;
      }
      if(!preview.copies.length){
        if(preview.preexistingBroken?.length){
          row.assetResult={status:'deferred',reason:uiText("ui.attachment-links-not-found-before-moving")+preview.preexistingBroken.join(' · ')+uiText("ui.no-file-has-been-invented-or-removed")};
          summary.deferred++;
        }else{row.assetResult={status:'unchanged',reason:uiText("ui.already-stored-correctly-or-there-are-no")};summary.unchanged++;}
        continue;
      }
      if(onProgress)onProgress(uiText("ui.order-attachments-to", [preview.copies.length, file.name]));
      const applied=await applyMovedNoteAssetCopies(app,row.targetPath,preview);
      const outcome=applied.outcome;
      preview=applied.preview;
      if(outcome.success){
        const origin=analyzeMovedOriginalSources(preview,row.sourcePath,app);
        row.assetResult={status:'organized',count:outcome.created.length,links:preview.edits.length,
          preexistingBroken:preview.preexistingBroken||[],
          originalSources:preview.copies.map(item=>item.sourcePath),
          excludedOriginals:origin.excluded,cleanupRecords:origin.candidates};
        summary.copied+=outcome.created.length;summary.links+=preview.edits.length;summary.organized++;
      }else{
        row.assetResult={status:outcome.created.length?'manual':'deferred',reason:outcome.error||uiText("ui.attachment-allocation-not-finalised"),created:outcome.created};
        summary.deferred++;
      }
    }catch(error){
      row.assetResult={status:'deferred',reason:error?.message||String(error)};
      summary.deferred++;
    }
  }
  // IMPORTANT: after ALL moved notes have had their links updated. A shared
  // original may still be required by another note earlier in this batch.
  const all=results.filter(row=>row.status==='moved' && row.assetResult?.status==='organized');
  const records=all.flatMap(row=>row.assetResult.cleanupRecords||[]);
  if(records.length){
    if(onProgress)onProgress(uiText("ui.check-old-attachments-and-their-use-throughout-the-vault"));
    const ready=await waitForMovedAssetIndex(app,requiredMoves);
    const cleanup=ready ? await cleanupMovedNoteOriginals(app,records) : {
      trashed:[],retained:[...new Set(records.map(row=>row.sourcePath))].map(path=>({
        path,reason:uiText("ui.obsidian-s-link-index-is-not-yet")
      }))
    };
    summary.trashed=cleanup.trashed.length;summary.retained=cleanup.retained.length;
    for(const row of all){
      const ar=row.assetResult;
      ar.trashedOriginals=cleanup.trashed.filter(path=>ar.cleanupRecords.some(item=>item.sourcePath===path));
      ar.retainedOriginals=cleanup.retained.filter(item=>ar.cleanupRecords.some(r=>r.sourcePath===item.path));
      ar.cleanupRecords=ar.cleanupRecords.filter(item=>!cleanup.trashed.includes(item.sourcePath));
    }
  }
  return summary;
}

// v0.1.71-r5 – Original attachments are identified by the exact physical
// TFile paths resolved from the moved note's links, never by source folder
// names or a relationship to the old note directory. This creates candidate
// records ONLY after a successful, verified copy and link rewrite; the separate
// vault-wide check below decides whether each original can go to the trash.
function analyzeMovedOriginalSources(preview,oldNotePath,app=null) {
  const candidates=[],excluded=[];
  if(!oldNotePath)return {candidates,excluded}; // Manual organizer is copy-only.
  for(const row of preview.copies||[]){
    const sourcePath=row.sourcePath;
    const sourceFile=preview.originals?.get(sourcePath);
    const fingerprint=preview.fingerprints?.get(sourcePath);
    // A plan alone is not deletion proof. Require a captured original and a
    // proven link edit for this exact file. Do not infer source from basename.
    if(!(sourceFile instanceof TFile)||sourceFile.path!==sourcePath ||
       !fingerprint || !preview.edits?.some(edit=>edit.sourcePath===sourcePath)){
      excluded.push({path:sourcePath,reason:uiText("ui.copy-and-link-change-for-this-original")});
      continue;
    }
    if (!app || !vnVtnOwnedMoveSource(app,oldNotePath,sourcePath)) {
      excluded.push({path:sourcePath,reason:uiText("ui.source-not-clearly-assigned-to-a-previous")});
      continue;
    }
    const folder=sourcePath.includes('/')?sourcePath.slice(0,sourcePath.lastIndexOf('/')):'';
    candidates.push({sourcePath,sourceFile,snapshot:folderScanSnapshot(sourceFile),
      fingerprint,oldFolder:folder});
  }
  return {candidates,excluded};
}
function movedNoteOriginalCandidates(preview,oldNotePath,app=null) {
  return analyzeMovedOriginalSources(preview,oldNotePath,app).candidates;
}
async function cleanupMovedNoteOriginals(app,records) {
  const result={trashed:[],retained:[]};
  const unique=new Map();
  for(const item of records||[])if(item && !unique.has(item.sourcePath))unique.set(item.sourcePath,item);
  for(const row of unique.values()) {
    const retain=reason=>result.retained.push({path:row.sourcePath,reason});
    const original=app.vault.getAbstractFileByPath(row.sourcePath);
    if(!(original instanceof TFile)||original!==row.sourceFile ||
       folderScanSnapshot(original)!==row.snapshot ||
       (row.sourcePath.includes('/')?row.sourcePath.slice(0,row.sourcePath.lastIndexOf('/')):'')!==row.oldFolder) {
      retain(uiText("ui.original-no-longer-unchanged"));continue;
    }
    // A .css file explicitly referenced by the moved note is an attachment
    // just like a linked image. This exemption applies ONLY to this verified
    // note-move cleanup, not the independent mass-cleanup allowlist.
    // Never auto-trash Obsidian's configuration/plugin resources.
    if(row.sourcePath.split('/').includes('.obsidian')) {
      retain(uiText("ui.obsidian-configuration-file-is-not-automatically-removed"));continue;
    }
    if(!folderCleanupIsAttachment({extension:original.extension.toLowerCase()}) &&
       original.extension.toLowerCase()!=='css') {
      retain(uiText("ui.file-type-not-released-for-automatic-cleanup"));continue;
    }
    try {
      if(typeof app.vault.trash!=='function')throw new Error(uiText("ui.recycle-bin-not-available"));
      const dirty=await folderCleanupDirtyEditors(app);
      if(dirty.length)throw new Error(uiText("ui.unstored-or-uncheckable-notes")+dirty.join(' · '));
      const canvas=await folderCleanupCanvasUsage(app,[{sourcePath:row.sourcePath}]);
      if(canvas.errors.length||canvas.found.has(row.sourcePath))
        throw new Error(uiText("ui.canvas-use-or-incomplete-canvas-testing"));
      // Scan the entire vault's Markdown index, not just the moved note.
      const notes=app.vault.getMarkdownFiles?.();
      if(!movedAssetWholeIndexCoverage(app,notes))
        throw new Error(uiText("ui.the-note-index-is-not-complete-original-remains"));
      const scan=await scanFolderAttachments(app,row.oldFolder,false);
      const item=scan.attachments.find(x=>x.sourcePath===row.sourcePath);
      if(scan.scanCoverage.stale || !scan.scanCoverage.metadataComplete ||
         scan.scanCoverage.unclassifiableLinkCount)
        throw new Error(uiText("ui.the-note-index-is-not-complete-or-current"));
      if(!item || item.status!=='no-known-reference')
        throw new Error(item?.noteCount ? uiText("ui.still-used-by-other-notes-or-the-link-index") :
          uiText("ui.a-possible-or-unexplained-file-reference-exists"));
      const current=app.vault.getAbstractFileByPath(row.sourcePath);
      if(current!==original || folderScanSnapshot(original)!==row.snapshot)
        throw new Error(uiText("ui.the-original-file-has-been-changed-in-the-meantime"));
      if(!row.fingerprint || !Number.isFinite(original.stat?.size) || original.stat.size>ASSET_COPY_LIMIT)
        throw new Error(uiText("ui.the-file-cannot-be-compared-safely"));
      const contents=await app.vault.readBinary(original);
      if(`${original.stat.size}/${original.stat.mtime}/${await assetSHA256(contents)}`!==row.fingerprint)
        throw new Error(uiText("ui.the-original-file-no-longer-matches-the-verified-copy"));
      if(!movedAssetWholeIndexCoverage(app,app.vault.getMarkdownFiles?.()))
        throw new Error(uiText("ui.the-note-index-is-no-longer-complete-original-remains"));
      if(app.vault.getAbstractFileByPath(row.sourcePath)!==original || folderScanSnapshot(original)!==row.snapshot)
        throw new Error(uiText("ui.the-file-was-changed-immediately-before-the-removal"));
      await folderCleanupTrash(app,original);
      result.trashed.push(row.sourcePath);
    }catch(error){retain(error?.message||String(error));}
  }
  return result;
}


class MoveNotesFilesModal extends MoveNoteFileModal {
  constructor(app,plugin,paths){
    super(app,plugin,paths[0]||'');
    this.entries=[...new Set(paths)].map(path=>({path,file:app.vault.getAbstractFileByPath(path)}));
    this.preview=null;this.checking=false;this.finished=false;this.assetSummary=null;this.outcome=null;
  }
  onOpen(){
    this.modalEl.classList.add('ovn-modal','ovn-physical-move-modal','ovn-batch-physical-modal');
    this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',this.entries.length===1?uiText("ui.move-note"):uiText("ui.moving-notes")));
    this.contentEl.append(el('p','ovn-move-hint',uiText("ui.is-selected-before-moving-possible-conflicts-and", {0: (this.entries.length), 1: (this.entries.length===1?uiText("ui.note"):uiText("ui.notes-6"))})));
    appendMoveSourceFolders(this.contentEl, this.entries.map(entry => entry.path));
    this.contentEl.append(el('div','ovn-field-label',uiText("ui.select-destination-folders")));
    this.folderTree=el('div','ovn-folder-tree');
    this.folderTree.setAttribute('role','tree');
    this.folderTree.setAttribute('aria-label',uiText("ui.choose-a-shared-destination-folder"));
    this.contentEl.append(this.folderTree);
    this.mountDestinationFolderCreation();
    this.selectedPath=el('div','ovn-folder-selection',uiText("ui.choose-a-destination-folder"));
    this.destinationEl=el('div','ovn-move-path ovn-move-destination');
    this.contentEl.append(this.selectedPath,this.destinationEl);
    const assetOption=el('label','ovn-move-asset-option');
    this.assetReviewInput=el('input');this.assetReviewInput.type='checkbox';this.assetReviewInput.checked=true;
    assetOption.append(this.assetReviewInput,el('span','',uiText("ui.automatically-assign-attachments-recommended")));
    this.contentEl.append(assetOption,el('p','ovn-move-asset-hint',
      uiText("ui.images-and-other-attachments-are-copied-into")));
    this.assetReviewInput.addEventListener('change',()=>{
      // The operator's choice is part of the preview; never enable a stale
      // confirmation after selecting a different asset mode.
      this.preview=null;this.applyButton.hidden=true;this.reviewButton.hidden=false;
      this.previewHost.replaceChildren();this.updateTarget();
    });
    this.previewHost=el('div','ovn-batch-move-preview');
    this.previewHost.setAttribute('aria-live','polite');
    this.contentEl.append(this.previewHost);
    this.errorEl=el('p','ovn-form-error');this.errorEl.setAttribute('role','alert');
    this.contentEl.append(this.errorEl);
    const footer=el('div','ovn-modal-actions');
    this.cancelButton=el('button','',uiText("calendar.cancel"));this.cancelButton.type='button';
    this.cancelButton.addEventListener('click',()=>this.close());
    this.reviewButton=el('button','mod-cta',uiText("ui.check-postponement"));this.reviewButton.type='button';this.reviewButton.disabled=true;
    this.reviewButton.addEventListener('click',()=>this.reviewMoves());
    this.applyButton=el('button','mod-cta',uiText("ui.move"));this.applyButton.type='button';this.applyButton.hidden=true;
    this.applyButton.addEventListener('click',()=>this.performMoves());
    this.retryButton=el('button','',uiText("ui.re-check-attachments-and-old-originals"));this.retryButton.type='button';this.retryButton.hidden=true;
    this.retryButton.addEventListener('click',()=>this.retryAssets());
    footer.append(this.cancelButton,this.reviewButton,this.applyButton,this.retryButton);
    this.contentEl.append(footer);
    this.renderFolders();
  }
  close(){if(this.moving||this.checking)return;super.close();}
  updateTarget(){
    if(!this.reviewButton)return;
    if(this.preview&&this.preview.folderPath!==this.selectedFolder){
      this.preview=null;this.previewHost.replaceChildren();this.applyButton.hidden=true;
      this.reviewButton.hidden=false;
    }
    this.reviewButton.disabled=this.moving||this.checking||this.finished||this.selectedFolder===null;
    if(this.applyButton)this.applyButton.textContent=uiText("ui.move");
    if(this.selectedFolder===null){this.selectedPath.textContent=uiText("ui.choose-a-destination-folder");this.destinationEl.textContent='';return;}
    this.selectedPath.textContent=uiText("ui.destination-folder-2", {0: (this.selectedFolder||uiText("ui.root-vault-label"))});
    this.destinationEl.textContent=uiText("ui.notes-5", {0: (this.entries.length), 1: (this.selectedFolder||uiText("ui.root-vault-label"))});
  }
  renderMoveRows(rows,result=false){
    this.previewHost.replaceChildren();
    if(!result){
      const ready=rows.filter(x=>x.status==='ready').length;
      this.previewHost.append(el('strong','',uiText("ui.displaceable-not-displaceable", {0: (ready), 1: (rows.length-ready)})));
    }else{
      const moved=rows.filter(x=>x.status==='moved'||x.status==='warning').length;
      this.previewHost.append(el('strong','',uiText("ui.postponed-not-postponed", {0: (moved), 1: (rows.length-moved)})));
    }
    const list=el('div','ovn-batch-move-rows');
    for(const row of rows){
      const item=el('div','ovn-batch-move-row');
      const target=row.targetPath||uiText("ui.no-valid-destination-path");
      item.append(el('div','ovn-batch-move-source',row.sourcePath),el('div','ovn-batch-move-arrow',`→ ${target}`));
      const status=row.status==='ready'?uiText("ui.ready"):row.status==='moved'?uiText("ui.moved"):row.status==='warning'?uiText("ui.moved-check-links"):row.status==='error'?uiText("ui.error-2"):uiText("ui.skipped-3");
      const info=el('div','ovn-batch-move-status',`${status}${row.reason?' · '+row.reason:''}`);
      info.classList.add(`is-${row.status}`);
      item.append(info);
      const estimate=row.assetEstimate;
      if(!result && row.status==='ready' && this.assetReviewInput?.checked){
        if(estimate)item.append(el('div','ovn-batch-move-status',estimate.issue?
          uiText("ui.annexes-2", {0: (estimate.issue)}):
          uiText("ui.detected-copies-and-shortcuts-are-checked-again", {0: (estimate.count), 1: (estimate.count===1?uiText("ui.attachment"):uiText("ui.attachments"))})));
      }
      if(estimate?.sources?.length){
        const origins=el('details','ovn-folder-scan-technical');
        origins.append(el('summary','',uiText("ui.view-original-attachment-paths", {0: (estimate.sources.length)})));
        for(const source of estimate.sources)origins.append(el('div','ovn-asset-path',source));
        item.append(origins);
      }
      if(result && row.assetResult){
        const ar=row.assetResult;
        const info=ar.status==='organized'?uiText("ui.copied-links-updated", [ar.count, ar.count===1?uiText("ui.attachment"):uiText("ui.attachments"), ar.links]):
          ar.status==='unchanged'?uiText("ui.no-attachment-mapping-required"):
          `${ar.status==='manual'?uiText("ui.manual-check-required"):uiText("ui.attachment-allocation-pending")}: ${ar.reason||uiText("ui.please-check-separately")}`;
        item.append(el('div',`ovn-batch-move-status ${['deferred','manual'].includes(ar.status)?'is-error':'is-moved'}`,info));
        if(ar.preexistingBroken?.length)item.append(el('div','ovn-batch-move-status',
          uiText("ui.even-before-moving-without-a-found-target", {0: (ar.preexistingBroken.join(' · '))})));
        if(ar.created?.length)item.append(el('div','ovn-batch-move-status',uiText("ui.received-copies-for-control", {0: (ar.created.join(' · '))})));
        if(ar.trashedOriginals?.length)item.append(el('div','ovn-batch-move-status',uiText("ui.old-originals-in-the-trash", {0: (ar.trashedOriginals.join(' · '))})));
        for(const old of ar.retainedOriginals||[])item.append(el('div','ovn-batch-move-status',uiText("ui.keep-old-original", {0: (old.path), 1: (old.reason)})));
        for(const old of ar.excludedOriginals||[])item.append(el('div','ovn-batch-move-status',uiText("ui.old-original-not-automatically-removed", {0: (old.path), 1: (old.reason)})));
      }
      list.append(item);
    }
    this.previewHost.append(list);
  }
  async reviewMoves(){
    if(this.moving||this.checking||this.finished||this.selectedFolder===null)return;
    this.checking=true;this.reviewButton.disabled=true;this.cancelButton.disabled=true;this.errorEl.textContent='';
    try{
      const preview=await previewPhysicalNoteMoves(this.app,this.entries,this.selectedFolder);
      if(this.assetReviewInput.checked){
        for(const row of preview.rows){
          if(row.status!=='ready')continue;
          const file=this.app.vault.getAbstractFileByPath(row.sourcePath);
          try{
            const inv=inspectNoteAssets(this.app,file);
            row.assetEstimate={count:inv.links.length,sources:inv.links.map(item=>item.path),
              issue:!inv.cacheAvailable?uiText("ui.linkindex-not-yet-available"):inv.unresolved.length?
              uiText("ui.non-resolvable-references-attachment-assignment-can-be-deferred", [inv.unresolved.length]):null};
          }catch(error){row.assetEstimate={count:0,issue:uiText("ui.preliminary-verification-not-available-safe-verification-required")};}
        }
      }
      if(this.assetReviewInput.checked){
        for(const row of preview.rows){
          if(row.status!=='ready')continue;
          // Keep a content snapshot: an out-of-date combined preview must not
          // silently move and rewrite a note changed in the meantime.
          try{
            const editorReady=await waitForMovedNoteEditor(this.app,row.sourcePath);
            if(editorReady.issue){row.status='skip';row.reason=uiText("ui.please-save-the-note-before-moving")+editorReady.issue;continue;}
            row.noteContentAtPreview=editorReady.text;
            row.assetRecovery=captureMovedAssetRecovery(this.app,row.file,row.noteContentAtPreview);
          }
          catch(_){row.status='skip';row.reason=uiText("ui.note-content-for-attachment-assignment-not-readable");}
        }
        preview.ready=preview.rows.filter(row=>row.status==='ready').length;
      }
      this.preview=preview;
      this.renderMoveRows(preview.rows);
      if(this.assetReviewInput.checked)this.previewHost.append(el('p','ovn-move-hint',
        uiText("ui.the-appendix-number-is-a-pre-estimate")));
      this.applyButton.hidden=false;this.applyButton.disabled=!preview.ready;
      this.reviewButton.hidden=true;
    }catch(error){this.preview=null;this.previewHost.replaceChildren();this.errorEl.textContent=error.message;}
    finally{this.checking=false;this.cancelButton.disabled=false;this.updateTarget();}
  }
  showCombinedResult(){
    if(!this.outcome)return;
    this.renderMoveRows(this.outcome.results,true);
    const outcome=this.outcome;
    const copied=outcome.results.reduce((n,row)=>n+(row.assetResult?.status==='organized'?row.assetResult.count:0),0);
    const links=outcome.results.reduce((n,row)=>n+(row.assetResult?.status==='organized'?row.assetResult.links:0),0);
    const trashed=new Set(outcome.results.flatMap(row=>row.assetResult?.trashedOriginals||[])).size;
    const copiesForReview=new Set(outcome.results.flatMap(row=>row.assetResult?.status==='manual'?(row.assetResult.created||[]):[])).size;
    const retained=new Set(outcome.results.flatMap(row=>(row.assetResult?.retainedOriginals||[]).map(x=>x.path))).size;
    const excluded=new Set(outcome.results.flatMap(row=>(row.assetResult?.excludedOriginals||[]).map(x=>x.path))).size;
    const pending=outcome.results.filter(row=>['deferred','manual'].includes(row.assetResult?.status)).length;
    const retryable=outcome.results.some(row=>row.assetResult?.status==='deferred'||row.assetResult?.cleanupRecords?.length);
    const skipped=outcome.skipped+outcome.errors;
    this.errorEl.className='ovn-move-result-summary';
    const failedRows=outcome.results.filter(row=>row.status!=='moved'&&row.status!=='warning');
    this.errorEl.textContent=uiText("ui.note-moved-to-2", {0: (outcome.moved), 1: (outcome.moved===1?'':uiText('grammar.pluralSuffix.en')), 2: (skipped?uiText("ui.not-postponed-2", [skipped]):'')})+
      (this.assetReviewInput.checked?uiText("ui.completely-assigned-links-verified-old-originals-in", {0: (copied), 1: (copied===1?uiText("ui.attachment"):uiText("ui.attachments")), 2: (links), 3: (trashed), 4: (copiesForReview?uiText("ui.additional-created-but-not-yet-finally-verified", [copiesForReview, copiesForReview===1?uiText("collections.copySuffix"):uiText("ui.copies")]):''), 5: (retained?uiText("ui.keep-after-security-check", [retained]):''), 6: (excluded?uiText("ui.due-to-inconclusively-released-origin-or-link-change-reasons", [excluded]):'')}):'')+
      (pending?uiText("ui.pending-details-above", {0: (pending), 1: (pending===1?uiText("ui.attachment-allocation"):uiText("ui.subscriptions"))}):'')+
      (outcome.warnings?uiText("ui.obsidian-warning-check-internal-links", {0: (outcome.warnings), 1: (outcome.warnings===1?'':uiText('grammar.pluralSuffix.en'))}):'')+
      (failedRows.length?uiText("ui.not-postponed", {0: (failedRows.slice(0,3).map(row=>`${row.sourcePath} (${row.reason||uiText("ui.see-the-list-for-the-reason")})`).join(' · ')), 1: (failedRows.length>3?uiText("ui.more-in-the-list", [failedRows.length-3]):'')}):'');
    this.retryButton.hidden=!retryable;
  }
  async retryAssets(){
    if(this.moving||this.checking||!this.finished||!this.outcome)return;
    if(!this.outcome.results.some(row=>row.assetResult?.status==='deferred'||row.assetResult?.cleanupRecords?.length))return;
    this.moving=true;this.retryButton.disabled=true;this.cancelButton.disabled=true;
    this.errorEl.className='ovn-move-result-summary';
    try{
      await organizeMovedNotesAssets(this.app,this.outcome.results,text=>{this.errorEl.textContent=text;},true);
      this.showCombinedResult();
    }catch(error){
      console.error('[Visual Navigator] Deferred asset retry failed:',error);
      this.errorEl.className='ovn-form-error';
      this.errorEl.textContent=uiText("ui.could-not-verify-the-result-the-notes");
    }finally{this.moving=false;this.retryButton.disabled=false;this.cancelButton.disabled=false;this.updateTarget();}
  }
  async performMoves(){
    if(this.moving||this.checking||this.finished||!this.preview||!this.preview.ready||
       this.preview.folderPath!==this.selectedFolder)return;
    this.moving=true;this.applyButton.disabled=true;this.cancelButton.disabled=true;this.errorEl.textContent='';
    const organize=!!this.assetReviewInput?.checked;
    let outcome=null;
    try{
      // Progress is not an error. Keep the error styling exclusively for
      // actual failures while preserving the existing warning/result model.
      this.errorEl.className='ovn-move-progress';
      this.errorEl.textContent=uiText("ui.moving-notes-2");
      outcome=await applyPhysicalNoteMovePreview(this.app,this.plugin,this.preview);
      if(organize){
        this.assetSummary=await organizeMovedNotesAssets(this.app,outcome.results,message=>{
          this.errorEl.textContent=message;
        });
      }
      this.finished=true;
      this.outcome=outcome;
      this.showCombinedResult();
      this.reviewButton.hidden=true;this.applyButton.hidden=true;
      this.cancelButton.textContent=uiText("ui.done");
    }catch(error){
      console.error('[Visual Navigator] Combined move failed:',error);
      this.errorEl.className='ovn-form-error';
      this.errorEl.textContent=uiText("ui.the-move-was-interrupted-check-the-note");
      this.finished=true;this.reviewButton.hidden=true;this.applyButton.hidden=true;
    }finally{this.moving=false;this.cancelButton.disabled=false;this.updateTarget();}
  }

}

class NewLinkedCollectionModal extends Modal {
  constructor(app, plugin, fromId, paths, name = '') {
    super(app);
    this.plugin = plugin;
    this.collectionId = fromId;
    this.paths = paths;
    this.initialName = name;
  }

  onOpen() {
    this.modalEl.classList.add('ovn-modal','ovn-new-linked-collection');
    this.contentEl.append(el('h3','',uiText('collections.createLinkedCollection')));
    const nameLabel = el('label','ovn-linked-collection-field',uiText('collections.newCollectionName'));
    const name = el('input','ovn-text-input');
    name.type = 'text';
    name.maxLength = 160;
    name.value = this.initialName.slice(0,name.maxLength);
    nameLabel.append(name);

    const groupLabel = el('label','ovn-linked-collection-field',uiText('collections.newCollectionGroup'));
    const group = el('select');
    const root = el('option','',uiText("ui.top-level"));
    root.value = '';
    group.append(root);
    const store = this.plugin.store;
    const groups = store.data.containers
      .filter(item => item.kind === 'node' && store.depth(item.id) < MAX_DEPTH)
      .map(item => ({id:item.id,path:vnCollectionPath(store,item)}))
      .sort((a,b) => navigationPathCollator.compare(a.path,b.path));
    for (const {id,path} of groups) {
      const option = el('option','',path);
      option.value = id;
      group.append(option);
    }
    const parentId = store.get(this.collectionId)?.parentId;
    if (groups.some(item => item.id === parentId)) group.value = parentId;
    groupLabel.append(group);

    this.error = el('div','ovn-form-error');
    this.error.setAttribute('role','status');
    const footer = el('div','ovn-modal-actions');
    const cancel = el('button','',uiText("calendar.cancel"));
    cancel.type = 'button';
    cancel.onclick = () => this.close();
    const save = el('button','mod-cta',uiText('collections.createLinkedCollection'));
    save.type = 'button';
    const refresh = () => { save.disabled = this.sourceSaving || !name.value.trim(); };
    const submit = async () => {
      if (this.sourceSaving || !name.value.trim()) return;
      const title = name.value.trim(), parentId = group.value || null;
      this.error.replaceChildren();
      name.disabled = group.disabled = save.disabled = cancel.disabled = true;
      const saved = await vnSaveCollectionSource(this, current => {
        const paths = vnCollectionLinkPaths(this.plugin,current,this.collectionId,this.paths);
        if (!paths.length) throw Error(uiText('collections.linkFailed'));
        const collection = current.add('collection',title,parentId);
        collection.source.paths = paths;
        const created = JSON.stringify(collection);
        return () => {
          if (JSON.stringify(current.get(collection.id)) === created)
            current.data.containers = current.data.containers.filter(item => item.id !== collection.id);
        };
      },{createCollection:true});
      if (saved) {
        new Notice(uiText('collections.linkAdded',{collection:title}));
        this.close();
      } else {
        name.disabled = group.disabled = cancel.disabled = false;
        refresh();
      }
    };
    save.onclick = () => void submit();
    name.oninput = refresh;
    name.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        void submit();
      }
    };
    footer.append(cancel,save);
    this.contentEl.append(nameLabel,groupLabel,this.error,footer);
    refresh();
    name.focus();
    name.select();
  }

  close() { if (!this.sourceSaving) super.close(); }
}

// Copies only a virtual note reference to another content container. The
// underlying Markdown note remains untouched and stays at its vault path.
class DuplicateNoteLinkPicker extends SuggestModal {
  constructor(app, plugin, sourceId, path) {
    super(app);
    this.plugin = plugin;
    this.sourceId = sourceId;
    this.path = path;
    this.setPlaceholder(uiText('collections.linkToCollection'));
    this.emptyStateText = uiText('collections.noOtherCopyTargets');
    this.limit = 100;
    const actions = el('div','ovn-link-picker-actions');
    const create = el('button','',uiText("ui.new-collection"));
    create.type = 'button';
    create.onclick = () => {
      const name = this.inputEl.value.trim();
      this.close();
      new NewLinkedCollectionModal(app,plugin,sourceId,[path],name).open();
    };
    actions.append(create);
    this.resultContainerEl.before(actions);
  }
  getSuggestions(query) {
    const q = query.trim().toLocaleLowerCase();
    return vnCopyTargets(this.plugin.store,this.sourceId,[this.path])
      .filter(item => !q || item.fullPath.toLocaleLowerCase().includes(q))
      .slice(0,100);
  }
  renderSuggestion(option, element) {
    element.append(el('div', 'ovn-suggestion-title', option.name));
    element.append(el('small', 'ovn-suggestion-path', option.fullPath));
  }
  async onChooseSuggestion(option) {
    const saved = await vnLinkToCollection(this,this.sourceId,[this.path],option.id);
    new Notice(saved ? uiText('collections.linkAdded',{collection:option.fullPath}) : uiText('collections.linkFailed'));
  }
}

// Copy a set of selected note links to a different collection. Only new
// references are added; existing references in the target remain untouched.
class BatchNoteLinkPicker extends Modal {
  constructor(app,plugin,fromId,paths){super(app);this.plugin=plugin;this.fromId=fromId;this.paths=uniquePaths(paths);}
  onOpen(){
    this.modalEl.classList.add('ovn-modal','ovn-copy-targets-modal');this.contentEl.replaceChildren();
    this.contentEl.append(el('h3','',uiText('collections.linkToCollection')));
    this.contentEl.append(el('p','ovn-single-property-muted',uiText('collections.linkToCollectionDescription')));
    this.error=el('div','ovn-property-warning');this.error.setAttribute('role','status');this.contentEl.append(this.error);
    const list=el('div','ovn-copy-targets-list');this.contentEl.append(list);
    for(const option of vnCopyTargets(this.plugin.store,this.fromId,this.paths)){
      const button=el('button','ovn-copy-target',option.fullPath);button.type='button';button.dataset.collectionId=option.id;
      button.append(el('small','',option.count
        ? uiText(option.count===1?'collections.oneNoteLink':'collections.noteLinks', {count: option.count})
        : uiText("ui.empty")));
      button.onclick=()=>this.choose(option.id);list.append(button);
    }
    if(!list.children.length)list.append(el('p','',uiText("ui.there-is-no-suitable-collection-of-targets")));
    const footer=el('div','ovn-modal-actions'),close=el('button','',uiText("dialog.close"));close.type='button';close.onclick=()=>{if(!this.sourceSaving)this.close();};
    const create = el('button','',uiText("ui.new-collection"));
    create.type = 'button';
    create.onclick = () => {
      if (this.sourceSaving) return;
      this.close();
      new NewLinkedCollectionModal(this.app,this.plugin,this.fromId,this.paths).open();
    };
    footer.append(close,create);this.contentEl.append(footer);
  }
  close(){if(!this.sourceSaving)super.close();}
  async choose(id){
    if (this.sourceSaving) return;
    const count = await vnLinkToCollection(this,this.fromId,this.paths,id);
    if (count) {
      new Notice(uiText(count === 1 ? 'collections.oneLinkAdded' : 'collections.linksAdded',{count}));
      this.close();
    }
  }
}

class NoteCopyFolderPicker extends SuggestModal {
  constructor(app, plugin, paths) {
    super(app);
    this.plugin = plugin;
    this.paths = paths;
    this.setPlaceholder(uiText('collections.copyFolderPlaceholder'));
    this.emptyStateText = uiText('ui.no-suitable-folders');
  }

  getSuggestions(query) {
    const {vault} = this.app;
    const root = vault.getRoot();
    const search = query.trim().toLocaleLowerCase();
    const folders = vault.getAllLoadedFiles().filter(file => file instanceof TFolder && file !== root);
    return [root, ...folders.sort((a, b) => a.path.localeCompare(b.path, getLanguage?.(), {numeric:true}))]
      .filter(folder => this.folderLabel(folder).toLocaleLowerCase().includes(search));
  }

  folderLabel(folder) {
    return folder === this.app.vault.getRoot() ? uiText('ui.root-vault-label') : folder.path;
  }

  renderSuggestion(folder, element) {
    element.append(el('div', 'ovn-suggestion-title', this.folderLabel(folder)));
  }

  onChooseSuggestion(folder) {
    this.plugin.copyNotesToFolder(this.paths, folder);
  }
}

class ParentPicker extends SuggestModal {
  constructor(app, plugin, containerId) {
    super(app);
    this.plugin = plugin;
    this.containerId = containerId;
    this.setPlaceholder(uiText("ui.search-destination-groups"));
    this.emptyStateText = uiText('collections.noDestinationGroups');
  }
  getSuggestions(query) {
    const options = [{ id: null, label: uiText("ui.top-level") }];
    for (const item of this.plugin.store.data.containers) {
      if (item.kind === 'node' && this.plugin.store.canParent(this.containerId, item.id)) {
        options.push({ id: item.id, label: item.name, depth: this.plugin.store.depth(item.id) });
      }
    }
    const q = query.toLocaleLowerCase();
    return options.filter((item) => item.label.toLocaleLowerCase().includes(q));
  }
  renderSuggestion(option, element) {
    element.append(el('div', '', option.label));
    if (option.id) element.append(el('small', 'ovn-suggestion-path', uiText("ui.level", {
      0: option.depth,
      1: uiText(this.plugin.store.get(option.id)?.kind === 'node' ? 'collections.groupLabel' : 'collections.collectionLabel'),
    })));
  }
  onChooseSuggestion(option) {
    if (this.plugin.store.move(this.containerId, option.id)) this.plugin.commit();
  }
}

function cleanExcerpt(markdown) {
  let text = markdown.replace(/^\uFEFF?---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '');
  text = text.replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[\[[^\]]*\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>\n]+>/g, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?(?:\[![^\]]+\])?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~`|]/g, '')
    .replace(/\s+/g, ' ').trim();
  return text.length > 230 ? text.slice(0, 227).trimEnd() + '…' : text;
}

// VN 0.1.242: Reveal a preview cover only after it actually loads. A CSS
// keyframe starts from the "is-loaded" state, so even cached images fade in
// when switching collections. The existing lazy-loading and placeholders stay.
function vnSetCardPreviewImage(thumb, resourcePath, fallback) {
  const image = el('img', 'ovn-card-image');
  image.alt = '';
  image.loading = 'lazy';
  const reveal = () => {
    if (image.parentElement === thumb) image.classList.add('is-loaded');
  };
  const fail = () => {
    if (image.parentElement === thumb) thumb.replaceChildren(fallback);
  };
  image.addEventListener('load', reveal, {once:true});
  image.addEventListener('error', fail, {once:true});
  thumb.replaceChildren(image);
  image.src = resourcePath;
  // Chromium/WebKit may not dispatch another load event for a cached image.
  if (image.complete && image.naturalWidth > 0) reveal();
}

function firstLocalImage(markdown, sourceFile, app) {
  // Use textual order; MetadataCache already knows how to resolve vault links.
  const expression = /!\[\[([^\]]+)\]\]|!\[[^\]]*\]\((<[^>]+>|[^)]+)\)/g;
  for (const match of markdown.matchAll(expression)) {
    let target = (match[1] || match[2] || '').trim().replace(/^<|>$/g, '');
    if (match[1]) target = target.split('|')[0];
    else target = target.replace(/\s+"[^"]*"$/, '');
    try { target = decodeURIComponent(target); } catch (_) { /* keep original */ }
    if (!target || /^(?:https?:|data:)/i.test(target)) continue;
    const file = app.metadataCache.getFirstLinkpathDest(target, sourceFile.path);
    if (!(file instanceof TFile) || !IMAGE_EXTENSIONS.has(file.extension.toLowerCase())) continue;
    return app.vault.getResourcePath(file);
  }
  return null;
}

// v0.1.77 – processFrontMatter may finish writing to disk before an open
// Markdown editor has adopted the new YAML. In that case VN's strict move
// preflight would incorrectly see "unsaved editor changes" immediately after
// VN itself assigned a cover. Reconcile ONLY an editor that is still byte-for-
// byte identical to the snapshot VN read before its own property write.
// Never save, modify or reinterpret genuinely user-edited contents.
async function synchronizeCoverEditor(app,note,view,before,after) {
  if(!view)return;
  let current;
  for(let attempt=0;attempt<6;attempt++){
    if(assetOpenEditors(app,note.path).length!==1 || assetOpenEditors(app,note.path)[0]!==view)
      throw new Error(uiText("ui.the-thumbnail-image-has-been-saved-but-the-editor"));
    current=view.editor.getValue();
    if(current===after)return; // Obsidian synchronized the editor itself.
    if(current!==before)
      throw new Error(uiText("ui.the-thumbnail-was-saved-but-there-are-other-changes"));
    if(await app.vault.read(note)!==after)
      throw new Error(uiText("ui.the-note-changed-after-the-thumbnail-was-saved-and"));
    if(attempt<5)await new Promise(resolve=>setTimeout(resolve,60));
  }
  // The editor still contains exactly the pre-write snapshot, not user edits.
  // Apply a minimal single-range patch to the already verified saved text.
  if(view.editor.getValue()!==before || await app.vault.read(note)!==after)
    throw new Error(uiText("ui.the-note-has-changed-during-the-synchronization"));
  let prefix=0;
  while(prefix<Math.min(before.length,after.length)&&before[prefix]===after[prefix])prefix++;
  let suffix=0;
  while(suffix<before.length-prefix && suffix<after.length-prefix &&
        before[before.length-1-suffix]===after[after.length-1-suffix])suffix++;
  const oldEnd=before.length-suffix, newEnd=after.length-suffix;
  view.editor.replaceRange(after.slice(prefix,newEnd),
    view.editor.offsetToPos(prefix),view.editor.offsetToPos(oldEnd));
  if(view.editor.getValue()!==after)
    throw new Error(uiText("ui.the-cover-property-could-not-be-verified-in-the"));
  await view.save();
  if(await app.vault.read(note)!==after || view.editor.getValue()!==after)
    throw new Error(uiText("ui.the-cover-property-is-not-yet-synchronized-in-the"));
}

// v0.1.83 – An open Markdown note must be edited through its editor, not
// processFrontMatter followed by a second attempt to reconcile CodeMirror.
// That ordering can produce the false "other editor changes" warning after
// Obsidian has ALREADY persisted the cover. Patch only the scalar cover line;
// never rewrite unrelated properties or the Markdown body.
function coverEditorText(before, expected, current) {
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const valueLine = expected===null ? '' : `cover: ${JSON.stringify(expected)}`;
  const bom = before.startsWith('\uFEFF') ? '\uFEFF' : '';
  const withoutBom=before.slice(bom.length);
  const start=/^---[ \t]*\r?\n/.exec(withoutBom);
  if(!start) {
    if(expected===null)return before;
    return `${bom}---${eol}${valueLine}${eol}---${eol}${withoutBom}`;
  }
  const rest=withoutBom.slice(start[0].length);
  const close=/(?:^|\r?\n)(?:---|\.\.)[ \t]*(?=\r?\n|$)/m.exec(rest);
  if(!close)throw new Error(uiText("ui.the-yaml-header-area-is-incomplete-and-the-thumbnail"));
  let content=rest.slice(0,close.index);
  let closing=rest.slice(close.index);
  // Match only top-level one-line cover keys, never indented map members.
  const pattern=/^(?:cover|'cover'|"cover")[ \t]*:[^\r\n]*(?:\r?\n|$)/gmi;
  const rows=[...content.matchAll(pattern)];
  if(current && rows.length!==1 || !current && rows.length)
    throw new Error(uiText("ui.the-existing-cover-property-uses-an-unsupported-yaml-spelling"));
  if(current){
    const match=rows[0];
    const oldLine=match[0];
    if(/^[ \t]*(?:cover|'cover'|"cover")[ \t]*:[ \t]*[|>][+-]?[0-9]?[ \t]*(?:#.*)?$/i.test(oldLine.trimEnd()))
      throw new Error(uiText("ui.the-existing-cover-property-uses-an-unsupported-yaml-spelling"));
    const lineEol=oldLine.endsWith('\r\n')?'\r\n':oldLine.endsWith('\n')?'\n':'';
    content=content.slice(0,match.index)+(expected===null?'':valueLine+(lineEol||''))+content.slice(match.index+oldLine.length);
  }else if(expected!==null){
    content+=(content?eol:'')+valueLine;
  }
  // Empty headers (---\n---) have no newline in `closing`; insert one.
  if(content && !closing.startsWith('\n')&&!closing.startsWith('\r\n'))closing=eol+closing;
  return `${bom}${start[0]}${content}${closing}`;
}
// CodeMirror and editor extensions may normalize line endings (or add an EOF
// newline) as part of the same transaction. This is NOT an unrelated user edit.
// Accept only equivalence of the complete document after normalization; never
// allow changes to the actual text, YAML properties or cover link.
function sameCoverEditorContent(actual,expected){
  if(typeof actual!=='string'||typeof expected!=='string')return false;
  if(actual===expected)return true;
  const a=actual.replace(/\r\n?/g,'\n');
  const e=expected.replace(/\r\n?/g,'\n');
  if(a===e)return true;
  const tail=value=>/\n*$/.exec(value)[0].length;
  const na=tail(a),ne=tail(e);
  // Only a bounded EOF newline adjustment (e.g. LMS's final newline) is
  // acceptable; no change to other text, including YAML and document body.
  return Math.abs(na-ne)<=2 && a.slice(0,a.length-na)===e.slice(0,e.length-ne);
}

// v0.1.91 – For an OPEN note the editor must be the single write authority.
// processFrontMatter writes the underlying file first, and Obsidian/extensions
// can independently refresh the editor while that async operation is running.
// The old flow could commit the cover on disk, report a false editor error,
// then block the NEXT cover import. Update only a clean open note via the
// public TextFileView API and persist it using view.save(); for closed notes
// continue using native processFrontMatter in writeNoteCover().
function coverViewText(view) {
  return view.getMode?.()==='preview'&&typeof view.getViewData==='function'?view.getViewData():view.editor.getValue();
}
function coverEditorGuard(app,notePath,diskText) {
  const views=assetOpenEditors(app,notePath);
  if(!views.length)return {view:null,issue:null};
  if(views.length!==1)return {view:null,issue:uiText("ui.the-note-is-open-multiple-times-please")};
  const view=views[0];
  if(view.file?.path!==notePath||typeof view.editor?.getValue!=='function'||
     typeof view.setViewData!=='function'||typeof view.save!=='function')
    return {view:null,issue:uiText("ui.the-opened-note-does-not-support-a")};
  if(!sameCoverEditorContent(coverViewText(view),diskText))
    return {view:null,issue:uiText("ui.the-opened-note-does-not-match-the")};
  return {view,issue:null};
}
async function writeOpenEditorCover(app,note,view,before,expected,current){
  const mode=view.getMode?.();
  const sameView=()=>view.getMode?.()===mode&&assetOpenEditors(app,note.path).length===1&&assetOpenEditors(app,note.path)[0]===view&&view.file?.path===note.path;
  if(!sameView()||!sameCoverEditorContent(coverViewText(view),before)||await app.vault.read(note)!==before)
    throw new Error(uiText("ui.the-note-was-changed-during-the-cover-selection-please"));
  const editorBefore=coverViewText(view);
  // Keep the editor's existing EOL/EOF representation. The new YAML scalar
  // is the only intentional modification; the Markdown body stays untouched.
  const updated=coverEditorText(editorBefore,expected,current);
  if(!sameView()||coverViewText(view)!==editorBefore||await app.vault.read(note)!==before)
    throw new Error(uiText("ui.the-note-was-changed-during-cover-preparation"));
  if(updated===editorBefore)return;
  await view.setViewData(updated,false);
  if(!sameView()||!sameCoverEditorContent(coverViewText(view),updated))
    throw new Error(uiText("ui.the-cover-change-was-not-adopted-by-the-editor"));
  await view.save();
  const saved=await app.vault.read(note);
  if((noteCoverProperty(parseNoteFrontmatter(saved))?.value??null)!==expected)
    throw new Error(uiText("ui.the-cover-property-has-been-changed-in-the-editor"));
  if(!sameView()||!sameCoverEditorContent(saved,updated)||
     !sameCoverEditorContent(coverViewText(view),saved))
    throw new Error(uiText("ui.the-cover-property-is-saved-but-the-editor-and"));
}

// Obsidian determines the attachment destination, including the Vault root,
// the note's folder, its configured subfolder or an arbitrary Vault folder.
async function coverAttachmentDestination(app,notePath,filename) {
  if(typeof app.fileManager?.getAvailablePathForAttachment!=='function')
    throw new Error(uiText("ui.obsidian-s-native-attachment-folder-resolution-is-not-available"));
  const target=await app.fileManager.getAvailablePathForAttachment(filename,notePath);
  if(!assetPathIsSafe(target)||/[#|\[\]]/.test(target) ||
     typeof target!=='string' || !target.toLowerCase().endsWith('.'+filename.split('.').pop().toLowerCase()))
    throw new Error(uiText("ui.obsidian-has-returned-an-attachment-path-unsuitable-for-cover"));
  return target;
}
function coverParentFolder(path) {
  const slash=path.lastIndexOf('/');
  return slash<0?'':path.slice(0,slash);
}
async function coverConfiguredFolder(app,notePath) {
  return coverParentFolder(await coverAttachmentDestination(app,notePath,'vn-cover-path-check.png'));
}

// Persist proof immediately after VN creates a verified, distinct cover copy.
// Older copies (pre-0.1.87) cannot be retrospectively certified by path/name.
async function rememberManagedCoverCopy(app,plugin,note,created,bytes) {
  if(!(created instanceof TFile) || !assetPathIsSafe(created.path) ||
     coverParentFolder(created.path)!==await coverConfiguredFolder(app,note.path))
    throw new Error(uiText("ui.the-cover-file-is-not-in-the-attachment-folder"));
  const verified=await app.vault.readBinary(created);
  const sha=await assetSHA256(bytes);
  if(verified.byteLength!==bytes.byteLength||await assetSHA256(verified)!==sha)
    throw new Error(uiText("ui.the-new-cover-copy-could-not-be-confirmed"));
  const stat=created.stat||{};
  if(!Number.isSafeInteger(stat.size)||stat.size!==bytes.byteLength||
     !Number.isFinite(stat.ctime)||!Number.isFinite(stat.mtime))
    throw new Error(uiText("ui.the-new-cover-copy-has-no-verifiable-file-data"));
  const record={notePath:note.path,path:created.path,size:stat.size,
    sha256:sha,ctime:stat.ctime,mtime:stat.mtime};
  const before=plugin.store.data.managedCoverCopies;
  plugin.store.data.managedCoverCopies=[...before.filter(row=>row.path!==record.path),record];
  plugin.persist();
  try{await plugin.saveQueue;}
  catch(error){plugin.store.data.managedCoverCopies=before;throw new Error(uiText("ui.the-proof-of-origin-for-the-cover-could-not"));}
}

// A note move may copy its private cover to a new attachment path without
// updating VN's older managedCoverCopies record. The saved cover property is
// authoritative for ownership, but deletion still requires a captured,
// unmodified file and a verified exclusive VN-cover filename in the currently
// configured attachment folder. No persistent provenance ledger is needed.
async function coverReplacementProof(app,plugin,note,oldFile) {
  if(!(oldFile instanceof TFile)||!IMAGE_EXTENSIONS.has(oldFile.extension.toLowerCase()))return null;
  const managed=plugin.store.data.managedCoverCopies.find(row=>
    row.notePath===note.path&&row.path===oldFile.path);
  if(!managed){
    if(!/-cover(?:\s+(?:\d+|\(\d+\)))?\.[^.]+$/i.test(oldFile.name))return null;
    if(coverParentFolder(oldFile.path)!==await coverConfiguredFolder(app,note.path))return null;
  }
  const stat=oldFile.stat;
  if(!Number.isSafeInteger(stat?.size)||stat.size<=0||stat.size>ASSET_COPY_LIMIT ||
     !Number.isFinite(stat?.mtime)||!Number.isFinite(stat?.ctime) ||
     app.vault.getAbstractFileByPath(oldFile.path)!==oldFile)return null;
  const bytes=await app.vault.readBinary(oldFile);
  if(bytes.byteLength!==stat.size||app.vault.getAbstractFileByPath(oldFile.path)!==oldFile)return null;
  return {notePath:note.path,path:oldFile.path,size:stat.size,
    mtime:stat.mtime,ctime:stat.ctime,sha256:await assetSHA256(bytes)};
}
// Run only after the new YAML cover has been saved. Verify no other saved
// note, Canvas or body link references the exact former physical file.
async function cleanupReplacedManagedCover(app,plugin,note,oldFile,newPath,proof) {
  if(!(oldFile instanceof TFile)||oldFile.path===newPath)return {status:'unchanged'};
  if(!proof||proof.notePath!==note.path||proof.path!==oldFile.path)
    return {status:'retained',reason:uiText("ui.the-previous-cover-file-is-not-clearly")};
  const existing=app.vault.getAbstractFileByPath(proof.path);
  if(existing!==oldFile)
    return {status:'retained',reason:uiText("ui.the-previous-file-path-is-no-longer")};
  if(oldFile.stat?.size!==proof.size || oldFile.stat?.mtime!==proof.mtime || oldFile.stat?.ctime!==proof.ctime)
    return {status:'retained',reason:uiText("ui.the-previous-image-file-has-been-changed")};
  try {
    if(typeof app.vault.trash!=='function')throw new Error(uiText("ui.obsidian-paper-basket-not-available"));
    const dirty=await folderCleanupDirtyEditors(app,sameCoverEditorContent);
    if(dirty.length)throw new Error(uiText("ui.notes-with-unsaved-changes"));
    const notes=app.vault.getMarkdownFiles?.();
    if(!movedAssetWholeIndexCoverage(app,notes))throw new Error(uiText("ui.the-vault-note-index-is-not-complete"));
    const canvas=await folderCleanupCanvasUsage(app,[{sourcePath:proof.path}]);
    if(canvas.errors.length || canvas.found.has(proof.path))throw new Error(uiText("ui.canvas-use-or-unexplained-canvas-testing"));
    // Bound retries accommodate Obsidian's asynchronous cache updates after
    // replacing a cover; stale links must never authorize deletion.
    let scan=null,item=null;
    const oldFolder=coverParentFolder(proof.path);
    for(let n=0;n<4;n++){
      scan=await scanFolderAttachments(app,oldFolder,false);
      item=scan.attachments.find(row=>row.sourcePath===proof.path);
      if(!scan.scanCoverage.stale && scan.scanCoverage.metadataComplete &&
         scan.scanCoverage.unclassifiableLinkCount===0 && item?.status==='no-known-reference')break;
      if(n<3)await new Promise(resolve=>setTimeout(resolve,150));
    }
    if(item?.referencedBy?.length)
      throw new Error(uiText("ui.the-file-is-still-used-by", [item.referencedBy.slice(0,3).join(', ')]));
    if(scan.scanCoverage.stale||!scan.scanCoverage.metadataComplete||
       scan.scanCoverage.unclassifiableLinkCount || item?.status!=='no-known-reference')
      throw new Error(uiText("ui.further-references-or-incompletely-verified-link-data"));
    const current=app.vault.getAbstractFileByPath(proof.path);
    if(current!==oldFile||oldFile.stat?.size!==proof.size||oldFile.stat?.mtime!==proof.mtime||
       oldFile.stat?.ctime!==proof.ctime)throw new Error(uiText("ui.the-old-cover-was-changed-in-the-meantime"));
    if(await assetSHA256(await app.vault.readBinary(oldFile))!==proof.sha256)
      throw new Error(uiText("ui.the-previous-cover-copy-no-longer-corresponds-to-the"));
    if((await folderCleanupDirtyEditors(app,sameCoverEditorContent)).length ||
       !movedAssetWholeIndexCoverage(app,app.vault.getMarkdownFiles?.()))
      throw new Error(uiText("ui.the-final-note-check-is-not-complete"));
    // Check references again immediately before the write operation. A user
    // may have linked the file while its SHA-256 was being verified.
    const last=await scanFolderAttachments(app,oldFolder,false);
    const lastItem=last.attachments.find(row=>row.sourcePath===proof.path);
    const lastCanvas=await folderCleanupCanvasUsage(app,[{sourcePath:proof.path}]);
    if(last.scanCoverage.stale||!last.scanCoverage.metadataComplete||
       last.scanCoverage.unclassifiableLinkCount||lastItem?.status!=='no-known-reference'||
       lastCanvas.errors.length||lastCanvas.found.has(proof.path)||
       !movedAssetWholeIndexCoverage(app,app.vault.getMarkdownFiles?.()))
      throw new Error(uiText("ui.before-removal-a-new-use-or-an-incomplete-test"));
    if(app.vault.getAbstractFileByPath(proof.path)!==oldFile||
       oldFile.stat?.size!==proof.size||oldFile.stat?.mtime!==proof.mtime||oldFile.stat?.ctime!==proof.ctime)
      throw new Error(uiText("ui.the-old-image-file-was-changed-before-deletion"));
    // Always use Obsidian's local .trash, never irreversible deletion.
    await app.vault.trash(oldFile,false);
    plugin.store.deleteManagedCoverPath(proof.path,false);
    plugin.persist();
    return {status:'trashed',path:proof.path};
  } catch(error) {
    return {status:'retained',reason:error?.message||String(error)};
  }
}

// Cover ownership belongs to the NOTE. Replacing or removing a property may
// trash only its proven private file after checking that no Vault link uses it.
async function writeNoteCover(app,plugin,notePath,imagePath=null) {
  const note=app.vault.getAbstractFileByPath(notePath);
  if(!(note instanceof TFile)||note.extension.toLowerCase()!=='md')throw new Error(uiText("ui.the-note-was-not-found"));
  const next=imagePath===null?null:app.vault.getAbstractFileByPath(imagePath);
  if(imagePath!==null&&(!(next instanceof TFile)||!IMAGE_EXTENSIONS.has(next.extension.toLowerCase())))
    throw new Error(uiText("ui.the-selected-image-is-no-longer-present"));
  if(imagePath!==null&&(!assetPathIsSafe(imagePath)||/[#|\[\]]/.test(imagePath)))
    throw new Error(uiText("ui.the-image-path-contains-characters-that-cannot-be-safely"));
  const before=await app.vault.read(note);
  // Only a clean, uniquely opened note may receive a cover edit.
  const guard=coverEditorGuard(app,note.path,before);
  if(guard.issue)throw new Error(guard.issue);
  const originalEditor=guard.view;
  const current=noteCoverProperty(parseNoteFrontmatter(before));
  const previousCover=noteCoverFile(app,note,{cover:current?.value});
  if(current && current.value!==null && typeof current.value!=='string')throw new Error(uiText("ui.the-existing-cover-property-is-not-a-text-value"));
  const expected=imagePath===null?null:`[[${imagePath}]]`;
  if((current?.value||null)===expected)return false;
  if(app.vault.getAbstractFileByPath(notePath)!==note||await app.vault.read(note)!==before)
    throw new Error(uiText("ui.the-note-has-changed-during-image-selection"));
  // Capture the old image BEFORE replacing the property. An older VN origin
  // record may be stale after a legitimate move of the note and its assets.
  let previousCoverProof=null;
  if(previousCover)try{previousCoverProof=await coverReplacementProof(app,plugin,note,previousCover);}catch(error){
    console.info('[Visual Navigator] Altes Cover kann nicht für die Bereinigung verifiziert werden:',error);
  }
  if(originalEditor){
    await writeOpenEditorCover(app,note,originalEditor,before,expected,current);
  }else{
    // Closed notes: Obsidian's native frontmatter writer remains authoritative.
    if(typeof app.fileManager?.processFrontMatter!=='function')
      throw new Error(uiText("ui.obsidian-does-not-support-editing-properties-of-the-note"));
    await app.fileManager.processFrontMatter(note,frontmatter=>{
      const actual=noteCoverProperty(frontmatter);
      if((actual?.value??null)!==(current?.value??null))throw new Error(uiText("ui.the-cover-property-has-been-changed-in-the-meantime"));
      if(actual)delete frontmatter[actual.name];
      if(expected!==null)frontmatter.cover=expected;
    });
  }
  const savedText=await app.vault.read(note);
  const written=noteCoverProperty(parseNoteFrontmatter(savedText));
  if((written?.value??null)!==expected)throw new Error(uiText("ui.obsidian-could-not-reliably-store-the-cover-property"));
  plugin.previews.invalidate(notePath);plugin.refreshCards();
  if(previousCover && previousCover.path!==imagePath){
    const cleanup=await cleanupReplacedManagedCover(app,plugin,note,previousCover,imagePath,previousCoverProof);
    // Do not turn a successful cover change into an error merely because an
    // old (possibly shared/legacy) copy could not safely be removed.
    if(cleanup.status==='retained'){
      console.info('[Visual Navigator] Bisheriges Cover bleibt erhalten:',previousCover.path,cleanup.reason);
      new Notice(uiText("ui.the-previous-cover-image-was-kept", {0: (cleanup.reason)}),7000);
    }
  }
  return true;
}
const VN_COVER_IMPORT_EXTENSIONS=new Set(['png','jpg','jpeg','gif','webp','avif','bmp']);
async function importNoteCover(app,plugin,notePath,inputFile,allowVaultSvg=false) {
  const note=app.vault.getAbstractFileByPath(notePath);
  if(!(note instanceof TFile)||note.extension.toLowerCase()!=='md')throw new Error(uiText("ui.the-note-no-longer-exists"));
  const rawName=String(inputFile?.name||'').normalize('NFC');
  if(!rawName || rawName.includes('/') || rawName.includes('\\') ||
     /[\x00-\x1f]/.test(rawName) || rawName==='.' || rawName==='..')
    throw new Error(uiText("ui.the-image-file-name-is-not-allowed"));
  // Normalize punctuation that could break a Markdown wikilink or YAML scalar.
  const name=rawName.replace(/[#[\]|"'<>]/g,'-');
  const ext=name.split('.').pop().toLocaleLowerCase();
  if(!VN_COVER_IMPORT_EXTENSIONS.has(ext)&&!(allowVaultSvg&&ext==='svg'))
    throw new Error(uiText("ui.please-select-an-image-in-png-jpg-gif-webp"));
  if(!Number.isFinite(inputFile.size)||inputFile.size<=0||inputFile.size>ASSET_COPY_LIMIT)
    throw new Error(uiText("ui.the-image-is-blank-or-larger-than-64-mb"));
  if(typeof inputFile.arrayBuffer!=='function')throw new Error(uiText("ui.image-import-is-not-supported"));
  const bytes=await inputFile.arrayBuffer();
  if(bytes.byteLength!==inputFile.size)throw new Error(uiText("ui.the-picture-was-changed-when-imported"));
  // Each selected image becomes a new private cover file, even when its
  // source is already located in Obsidian's configured attachment folder.
  const dot=name.lastIndexOf('.');
  const dedicatedName=`${name.slice(0,dot)}-cover${name.slice(dot)}`;
  const path=await coverAttachmentDestination(app,notePath,dedicatedName);
  if(!await assetDestinationAvailable(app,path))
    throw new Error(uiText("ui.the-cover-destination-path-is-not-surely-free"));
  // Validate note/editor BEFORE creating an imported file. If the later YAML
  // write fails, retain (rather than silently deleting) the new original.
  const text=await app.vault.read(note);
  const guard=coverEditorGuard(app,notePath,text);
  if(guard.issue)throw new Error(guard.issue);
  if(!await assetDestinationAvailable(app,path))throw new Error(uiText("ui.the-destination-path-is-now-occupied"));
  const created=await app.vault.createBinary(path,bytes);
  if(!(created instanceof TFile)||created.path!==path ||
     await assetSHA256(await app.vault.readBinary(created))!==await assetSHA256(bytes))
    throw new Error(uiText("ui.the-imported-image-could-not-be-verified", [path]));
  try{await rememberManagedCoverCopy(app,plugin,note,created,bytes);
      await writeNoteCover(app,plugin,notePath,path);}
  catch(error){throw new Error(`${error?.message||error} Das importierte Bild bleibt unter ${path} erhalten.`);}
  return path;
}
// Vault images ALWAYS yield independent, dedicated cover copies, including
// when the source is already in the configured attachment folder.
async function assignVaultNoteCover(app,plugin,notePath,sourcePath) {
  const source=app.vault.getAbstractFileByPath(sourcePath);
  if(!(source instanceof TFile)||!IMAGE_EXTENSIONS.has(source.extension.toLowerCase()))
    throw new Error(uiText("ui.the-selected-image-is-no-longer-present"));
  const size=source.stat?.size;
  const result=await importNoteCover(app,plugin,notePath,{
    name:source.name,size,
    arrayBuffer:async()=>{
      if(app.vault.getAbstractFileByPath(sourcePath)!==source)
        throw new Error(uiText("ui.the-selected-image-was-moved-or-removed-during-selection"));
      const bytes=await app.vault.readBinary(source);
      if(app.vault.getAbstractFileByPath(sourcePath)!==source||source.stat?.size!==size)
        throw new Error(uiText("ui.the-selected-image-was-changed-during-copying"));
      return bytes;
    }
  },true);
  return {path:result,copied:true};
}
class VaultCoverPicker extends SuggestModal {
  constructor(app,plugin,notePath){super(app);this.plugin=plugin;this.notePath=notePath;
    this.setPlaceholder(uiText("ui.search-for-a-vault-image-by-name"));
    this.emptyStateText=uiText('collections.noMatchingImages');
  }
  getSuggestions(query){
    const q=String(query||'').trim().toLocaleLowerCase();
    return this.app.vault.getFiles().filter(file=>file instanceof TFile&&IMAGE_EXTENSIONS.has(file.extension.toLowerCase())&&
      file.path.toLocaleLowerCase().includes(q)).sort((a,b)=>a.path.localeCompare(b.path,'de',{numeric:true})).slice(0,150);
  }
  renderSuggestion(file,target){
    const row=el('div','ovn-cover-suggestion');
    const img=el('img','ovn-cover-suggestion-image');img.alt='';img.loading='lazy';
    img.src=this.app.vault.getResourcePath(file);img.addEventListener('error',()=>img.remove());
    const labels=el('div','ovn-cover-suggestion-labels');
    labels.append(el('div','',file.name),el('small','ovn-suggestion-path',file.path));
    row.append(img,labels);target.append(row);
  }
  onChooseSuggestion(file){
    assignVaultNoteCover(this.app,this.plugin,this.notePath,file.path)
      .then(()=>new Notice(uiText("ui.a-separate-cover-image-was-created-in")))
      .catch(e=>new Notice(uiText("ui.cover-image-left-as-it-was", {0: (e?.message||e)}),10000));
  }
}
class NoteCoverModal extends Modal {
  constructor(app,plugin,notePath){super(app);this.plugin=plugin;this.notePath=notePath;this.busy=false;}
  async onOpen(){
    this.modalEl.classList.add('ovn-modal','ovn-cover-modal');
    this.contentEl.replaceChildren(el('h3','',uiText("ui.preparation-of-the-preview")));
    const file=this.app.vault.getAbstractFileByPath(this.notePath);
    if(!(file instanceof TFile)){
      this.contentEl.append(el('p','ovn-form-error',uiText("ui.the-note-is-no-longer-available-2")));return;
    }
    this.contentEl.append(el('p','ovn-cover-intro',
      uiText("ui.the-preview-image-appears-on-the-preview")));
    let existing=null;
    try{existing=noteCoverProperty(parseNoteFrontmatter(await this.app.vault.read(file)));}
    catch(error){
      this.contentEl.append(el('p','ovn-form-error',uiText("ui.the-properties-of-the-note-could-not", {0: (error?.message||error)})));
      return;
    }
    const current=el('p','ovn-cover-current',existing?.value?uiText("ui.preview-image", {0: (existing.value)}):uiText("ui.no-preview-image-has-yet-been-defined"));
    this.contentEl.append(current);
    const status=el('p','ovn-form-error');status.setAttribute('role','status');
    const actions=el('div','ovn-modal-actions');
    const vault=el('button','',uiText("ui.choose-from-vault"));vault.type='button';
    vault.addEventListener('click',()=>{this.close();new VaultCoverPicker(this.app,this.plugin,this.notePath).open();});
    const picker=el('input','ovn-cover-file-picker');picker.type='file';picker.accept='image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp';picker.hidden=true;
    const importButton=el('button','',uiText("ui.imported-from-the-computer"));importButton.type='button';
    importButton.addEventListener('click',()=>picker.click());
    picker.addEventListener('change',async()=>{
      const chosen=picker.files?.[0];if(!chosen||this.busy)return;
      this.busy=true;importButton.disabled=true;vault.disabled=true;remove.disabled=true;
      status.textContent=uiText("ui.importing-image");
      try{await importNoteCover(this.app,this.plugin,this.notePath,chosen);this.close();new Notice(uiText("ui.cover-image-imported-and-assigned"));}
      catch(error){
        status.textContent=error?.message||String(error);
        try{
          const latest=this.app.vault.getAbstractFileByPath(this.notePath);
          if(latest instanceof TFile){
            const saved=noteCoverProperty(parseNoteFrontmatter(await this.app.vault.read(latest)));
            current.textContent=saved?.value?uiText("ui.saved-preview-image", {0: (saved.value)}):uiText("ui.no-preview-image-has-yet-been-defined");
            remove.disabled=!saved?.value;
            // Even a partial success must not leave the cards stale.
            this.plugin.previews.invalidate(this.notePath);this.plugin.refreshCards();
          }
        }catch(_){}
      }
      finally{this.busy=false;importButton.disabled=false;vault.disabled=false;picker.value='';}
    });
    const remove=el('button','',uiText("ui.remove-cover-image"));remove.type='button';
    remove.disabled=!existing;
    remove.addEventListener('click',async()=>{
      if(this.busy)return;this.busy=true;remove.disabled=true;
      try{await writeNoteCover(this.app,this.plugin,this.notePath,null);this.close();new Notice(uiText("ui.cover-image-removed-unused-cover-images-created"));}
      catch(e){status.textContent=e?.message||String(e);remove.disabled=false;}
      finally{this.busy=false;}
    });
    const cancel=el('button','',uiText("dialog.close"));cancel.type='button';cancel.addEventListener('click',()=>this.close());
    actions.append(vault,importButton,remove,cancel);
    this.contentEl.append(picker,actions,status);
  }
}

// Managed Weblinks are real Markdown files with an explicit two-line definition.
// The definition may coexist with YAML Properties and user notes; legacy HTML
// comment markers remain supported. Ignore examples inside fenced code blocks.
function vnParseWeblink(markdown, diagnostics = false, captureAddress = false) {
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
      result = { url: url.href, domain: url.hostname };
      if (captureAddress) Object.assign(result, {line:next, rawAddress:match[1]});
    } catch (_) { return diagnostics ? {invalid: true} : null; }
    i = next;
  }
  if (result && start > 0) {
    try {
      const description = parseNoteFrontmatter(markdown)[descriptionKey];
      if (typeof description === 'string' && description.trim()) result.description = description.trim();
    } catch (_) {} // A malformed optional property must not hide a valid URL.
  }
  return result;
}

function vnHasSelectedRootWebViewer(workspace) {
  return (workspace.getLeavesOfType?.('webviewer') || []).some(leaf => {
    const tabs = leaf.parent;
    return Boolean(vnVtnPathInRoot(workspace, leaf) &&
      tabs?.children?.[tabs.currentTab] === leaf);
  });
}

class PreviewService {
  constructor(app) { this.app = app; this.cache = new Map(); }
  invalidate(path) { this.cache.delete(path); }
  clear() { this.cache.clear(); }
  async preview(file) {
    const cached = this.cache.get(file.path);
    if (cached && cached.mtime === file.stat.mtime) return cached;
    const markdown = await this.app.vault.cachedRead(file);
    let cover=null;
    try{cover=noteCoverFile(this.app,file,parseNoteFrontmatter(markdown));}catch(_){}
    const detectedWeblink = vnParseWeblink(markdown, true);
    const preview = {
      mtime: file.stat.mtime,
      weblink: detectedWeblink?.url ? detectedWeblink : null,
      invalidWeblink: Boolean(detectedWeblink?.invalid),
      title: file.basename,
      excerpt: cleanExcerpt(markdown),
      image: (cover ? this.app.vault.getResourcePath(cover) : null)
        || firstLocalImage(markdown, file, this.app),
    };
    this.cache.set(file.path, preview);
    return preview;
  }
}

// Grid-order card drag/drop: one-column lists have top/bottom insertion;
// multi-column previews use left/right insertion to match reading order.
// Both functions are pure so the hit regions and marker geometry can be
// regression-tested independently of Obsidian's workspace and drag events.
const VN_CARD_SCROLL_ZONE = 120;
const VN_CARD_SCROLL_MAX_SPEED = 850;
const VN_CARD_SCROLL_RAMP_MS = 110;

function vnCardDropAfter(rect, clientX, clientY, columns) {
  return Number(columns) > 1
    ? clientX >= rect.left + rect.width / 2
    : clientY >= rect.top + rect.height / 2;
}

function vnCardDropLineGeometry(target, parent, after, columns) {
  if (Number(columns) > 1) {
    return {
      axis: 'vertical',
      left: Math.round((after ? target.right + 7 : target.left - 7) - parent.left),
      top: Math.round(target.top - parent.top),
      width: 3,
      height: Math.round(target.height),
    };
  }
  return {
    axis: 'horizontal',
    left: Math.round(target.left - parent.left),
    top: Math.round((after ? target.bottom + 7 : target.top - 7) - parent.top),
    width: Math.round(target.width),
    height: 3,
  };
}

// VN 0.1.228: one-shot scroll adjustment after the user expands a group.
// Use measured geometry from the finished navigation tree. Never scroll far
// enough to hide the expanded group's title above the navigation viewport.
function vnExpandedGroupScrollTarget({scrollTop, maxScrollTop, viewportTop, viewportBottom,
  groupBottom, titleTop, topInset = 10, bottomInset = 12}) {
  const needed = Math.max(0, groupBottom + bottomInset - viewportBottom);
  if (!needed) return scrollTop;
  const allowed = Math.max(0, titleTop - (viewportTop + topInset));
  return Math.min(maxScrollTop, scrollTop + Math.min(needed, allowed));
}

// VN 0.1.229: Native smooth scrolling only for user-expanded groups. Chromium
// handles interpolation and cancellation (wheel, touch, newer scroll request)
// without any JavaScript animation frames, observers or timers. Obey the OS
// reduced-motion preference, preserving the exact target calculated in 0.1.228.
function vnScrollExpandedGroup(tree, target) {
  const reduceMotion = tree.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  if (reduceMotion || typeof tree.scrollTo !== 'function') {
    tree.scrollTop = target;
    return;
  }
  tree.scrollTo({ top: target, behavior: 'smooth' });
}

// VN 0.1.251: Split at word boundaries instead of searching arbitrary
// substrings. A query matches the beginning of any title/excerpt word:
// 'Eier' matches 'Eierspeise', but not 'Feiertage'. Existing case/accent
// folding and multi-word AND matching are preserved. No vault reads.
function vnPreviewSearchWords(value) {
  const normalized = String(value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('de');
  return normalized.match(/[\p{L}\p{N}]+/gu) || [];
}

class VisualNavigatorView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = vnIsMobile();
    this.renderSequence = 0;
    this.refreshTimer = null;
    this.dragCleanup = null;
    this.actionMenu = null;
    this.sectionInfoPopover = null;
    this.cardDragState = null;
    this.containerDropButton = null;
    this.containerDragState = null;
    this.containerDropRow = null;
    this.containerDropMode = null;
    this.navigationViewOrder = [];
    this.navigationButtons = new Map();
    this.cardPreviewWrites = [];
    this.cardPreviewWriteFrame = null;
    this.removeSelectedButton = null;
    // Selection is ephemeral UI state, never stored in data.json.
    this.selectedCardPaths = new Set();
    this.selectionMode = false; // Explicit, mouse-only selection; ephemeral state.
    this.selectionModeButton = null;
    this.selectionAllButton = null;
    this.selectionContainerId = null;
    this.selectionAnchorPath = null;
    this.visibleCardPaths = [];
    this.cardSearchOpen = false;
    this.cardSearchQuery = '';
    this.cardSearchContextId = null;
    this.cardSearchInput = null;
    this.cardSearchButton = null;
    this.cardSearchResultCount = null;
    this.cardSearchEmpty = null;
    this.renderedCardMtimes = new Map(); // Snapshot, not mutable TFile.stat references.
    this.cardSortDates = new Map();
    this.cardSortDateContext = null;
    this.cardSortDateGeneration = 0;
    this.cardSortDateReading = null;
    // Markdown edits refresh the affected card only when sorting and filtering
    // cannot alter the collection membership or its visual order.
    this.modifiedPreviewPaths = new Set();
    this.modifiedPreviewTimer = null;
    this.modifiedPreviewGeneration = new Map();
    // Global fold action is derived from the *actual* tree state.
    // Never store an independent alternating toggle state.
  }
  renderCardDisplayControls() {
    if(!this.cardDisplayHost)return;
    this.cardDisplayHost.replaceChildren();this.cardDisplayHost.setAttribute('role','group');this.cardDisplayHost.setAttribute('aria-label',uiText("ui.note-card-layout"));
    for(const [mode,labelKey]of Object.entries(VN_CARD_DISPLAY_MODES)){
      const button=el('button','ovn-card-display-button',uiText(labelKey));button.type='button';button.dataset.cardDisplay=mode;
      button.addEventListener('click',()=>void this.plugin.setCardDisplayMode(mode).catch(()=>{}));this.cardDisplayHost.append(button);
    }
    const current=this.plugin.store.get(this.plugin.store.data.selectedId);
    if(current?.kind==='collection' && !vnIsMobile()){
      const label=el('span','ovn-card-sort-status',uiText("ui.sorting")+cardSortLabel(current.sort));label.setAttribute('role','status');this.cardDisplayHost.append(label);
    }
    this.applyCardDisplayMode();
  }
  applyCardDisplayMode() {
    const profile=vnIsMobile()?'mobile':'desktop',mode=vnNormalizeCardDisplayModes(this.plugin.store.data)[profile];
    if(this.cardPane)this.cardPane.dataset.cardDisplayMode=mode;
    for(const button of this.cardDisplayHost?.querySelectorAll('button')||[]){button.setAttribute('aria-pressed',String(button.dataset.cardDisplay===mode));button.setAttribute('aria-disabled',String(!!this.plugin.cardDisplaySaving));}
  }
  refreshCardDetailsForFile(file,current) {
    if(!current||current.kind!=='collection')return;
    for(const card of this.cardsEl?.querySelectorAll('.ovn-card[data-note-path]')||[]){
      if(card.dataset.notePath!==file.path)continue;
      const body=card.querySelector('.ovn-card-body,.ovn-weblink-labels');if(!body)continue;
      const details=createCardDetails(this.app,file,current),previous=body.querySelector('.ovn-card-details');
      if(previous){if(previous.textContent!==details.textContent)previous.replaceWith(details);}else body.append(details);
    }
  }
  applyCardSizing() {
    if (!this.cardPane?.style) return;
    const data = this.plugin?.store?.data || {};
    this.cardPane.style.setProperty('--ovn-card-preferred-width', `${vnNormalizeCardSize(data.cardWidth, 'cardWidth')}px`);
    this.cardPane.style.setProperty('--ovn-card-image-height', `${vnNormalizeCardSize(data.cardImageHeight, 'cardImageHeight')}px`);
    // A settings change recomputes columns from the last ResizeObserver width.
    // No card re-render and no document-wide geometry read are required.
    this.syncResponsiveCardColumns();
  }
  syncResponsiveCardColumns(width = this.cardAreaContentWidth) {
    if (!this.cardsEl || !Number.isFinite(width) || width <= 0) return;
    const preferred = this.plugin?.store?.data?.cardWidth;
    const mobile=vnIsMobile();
    const columns = mobile ? (this.plugin.store.data.mobileTwoColumns===true && width>=vnNormalizeMobileColumnMinWidth(this.plugin.store.data.mobileTwoColumnMinWidth) ? 2 : 1) : vnDesktopPreviewColumns(width,this.plugin.store.data);
    this.cardsEl.classList.toggle('is-mobile-two-columns',mobile && columns===2);
    if (columns === this.activeCardColumns) return;
    this.activeCardColumns = columns;
    this.cardsEl.style.setProperty('--ovn-card-columns', String(columns));
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return uiText("tab.visual-navigator"); }
  getIcon() { return 'layout-dashboard'; }
  getState() { return vnIsMobile()?{mobileScreen:this.mobileScreen||'collections'}:{}; }
  async setState(state,result) {
    if(vnIsMobile())this.showMobileScreen(state?.mobileScreen||'collections',false);
    await super.setState(state,result);
  }

  async onOpen() {
    this.cardSortDateClosed = false;
    this.contentEl.replaceChildren();
    this.contentEl.classList.add('ovn-root');
    this.shell = el('div', 'ovn-shell');
    this.navPane = el('section', 'ovn-nav-pane');
    const navTitleId = `ovn-nav-title-${makeId()}`;
    this.navPane.setAttribute('aria-labelledby', navTitleId);
    this.navPane.style.setProperty('--ovn-nav-width', `${this.plugin.store.data.navWidth}px`);
    const header = el('div', 'ovn-header');
    const navTitle = el('strong', 'ovn-section-title', uiText("tab.visual-navigator"));
    navTitle.id = navTitleId;
    const navHeadingGroup = el('div', 'vn-vtn-section-info-title-group');
    navHeadingGroup.append(navTitle, makeSectionInfoButton(uiText("tab.visual-navigator"), (button) => this.showSectionInfo(button, uiText("tab.visual-navigator"), [
      uiText("ui.groups-break-down-the-collections-you-can"),
      uiText("ui.collections-show-notes-web-links-and-bases"),
      uiText("ui.removing-a-group-or-collection-does-not")
    ])));
    header.append(navHeadingGroup);
    const buttons = el('div', 'ovn-toolbar');
    this.expandToggleButton = iconButton('unfold-vertical', uiText("ui.expand-all"), () => {
      if (this.hasExpandedContainers()) {
        this.plugin.store.data.expanded = [];
        this.plugin.store.clearSelectionIfCollapsed();
      } else {
        this.plugin.store.data.expanded = this.plugin.store.data.containers
          .filter((c) => c.kind === 'node' && this.plugin.store.children(c.id).length > 0).map((c) => c.id);
      }
      this.plugin.commit();
    });
    buttons.append(
      this.expandToggleButton,
      iconButton('arrow-up-down', uiText("ui.sorting-groups-and-collections"), (event) => this.showNavigationSortMenu(event)),
      iconButton('plus', uiText("ui.add-group-or-collection"), (event) => this.showCreateMenu(event, null))
    );
    header.append(buttons);
    this.treeEl = el('div', 'ovn-tree');
    // Separate footer: five 42px header icons would overcrowd the minimum
    // The trash remains visible even at the manual 260px navigation minimum.
    this.trashFooter = el('div', 'ovn-trash-footer');
    this.trashOpenButton = el('button', 'ovn-trash-open');
    this.trashOpenButton.type = 'button';
    this.trashOpenButton.addEventListener('click', () => new TrashModal(this.app, this.plugin).open());
    const trashGlyph = el('span', 'ovn-trash-footer-icon');
    setIcon(trashGlyph, 'trash-2');
    this.trashCount = el('span', 'ovn-trash-footer-count');
    this.trashOpenButton.append(trashGlyph, el('span', '', vnIsMobile()?uiText("ui.collections-trash"):uiText("ui.trash")), this.trashCount);
    this.trashFooter.append(this.trashOpenButton);
    this.navPane.append(header, this.treeEl, this.trashFooter);

    this.divider = el('div', 'ovn-resizer');
    this.divider.setAttribute('role', 'separator');
    this.divider.setAttribute('aria-orientation', 'vertical');
    const resizeLabel = el('span', 'ovn-sr-only', uiText("ui.changing-the-breadth-of-collections"));
    resizeLabel.id = `ovn-resize-label-${makeId()}`;
    this.divider.setAttribute('aria-labelledby', resizeLabel.id);
    this.divider.append(resizeLabel);
    this.divider.addEventListener('pointerdown', (event) => this.startResize(event));

    this.cardPane = el('section', 'ovn-cards-pane');
    this.applyCardSizing();
    this.cardsTitleId = `ovn-cards-title-${makeId()}`;
    this.cardPane.setAttribute('aria-labelledby', this.cardsTitleId);
    this.cardHeader = el('div', 'ovn-header ovn-cards-header');
    this.cardSearchHost = el('div', 'ovn-preview-search-host');
    this.cardSearchHost.hidden = true;
    // Keep the section heading constant; the selected container has a separate line.
    this.currentContainerHeader = el('div', 'ovn-current-container-header');
    // Selection controls belong outside the scrolling card viewport.
    this.selectionHost = el('div', 'ovn-selection-host');
    this.cardsEl = el('div', 'ovn-cards-scroll');
    this.cardsEl.tabIndex = 0;
    this.activeCardColumns = null;
    if (typeof ResizeObserver === 'function') {
      this.cardWidthObserver = new ResizeObserver(entries => {
        const entry = entries[0];
        if (!entry || !this.cardsEl?.isConnected) return;
        // contentRect excludes the card scroll area's 16px side padding.
        // This is the exact space that the grid may occupy, regardless of
        // VTN/VN splitters, window resizing or scrollbars.
        this.cardAreaContentWidth = entry.contentRect.width;
        this.syncResponsiveCardColumns();
      });
      this.cardWidthObserver.observe(this.cardsEl);
    }
    this.cardPane.addEventListener('keydown', (event) => {
      const target = event.target;
      const onCard = target?.closest?.('.ovn-card');
      const inGrid = target === this.cardsEl || target?.classList?.contains('ovn-preview-grid');
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a' && (onCard || inGrid)) {
        event.preventDefault();
        event.stopPropagation();
        this.selectAllVisibleCards();
      } else if (event.key === 'Escape' && (this.selectedCardPaths.size || this.selectionMode)) {
        event.preventDefault();
        event.stopPropagation();
        this.setSelectionMode(false);
      }
    });
    this.cardDisplayHost=el('div','ovn-card-display-controls');
    this.cardPane.append(this.cardHeader, this.cardDisplayHost, this.cardSearchHost, this.currentContainerHeader, this.selectionHost, this.cardsEl);
    if(vnIsMobile())this.cardPane.append(this.selectionHost);
    this.shell.append(this.navPane, this.divider, this.cardPane);
    this.contentEl.append(this.shell);
    this.delayedTooltips = installDelayedVnTooltips(this.contentEl);
    this.titleCopyCleanup=installCopyGuard(this.contentEl);
    this.renderNavigation();
    this.renderCards();
    this.showMobileScreen(this.mobileScreen||'collections');
  }

  async onClose() {
    this.titleCopyCleanup?.();this.titleCopyCleanup=null;
    this.cardSortDateClosed = true;
    this.cardSortDateGeneration++;
    this.cardSortDates.clear();
    if(this.mobileScreenFrame)cancelAnimationFrame(this.mobileScreenFrame);
    this.mobileScreenFrame=0;
    this.contentEl.classList.remove('ovn-mobile-staged');
    delete this.contentEl.dataset.vnMobileScreen;
    this.cardWidthObserver?.disconnect();
    this.cardWidthObserver = null;
    this.renderSequence++;
    this.cancelCardPreviewWrites();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.modifiedPreviewTimer) clearTimeout(this.modifiedPreviewTimer);
    this.modifiedPreviewPaths.clear();
    this.modifiedPreviewGeneration.clear();
    if (this.dragCleanup) this.dragCleanup();
    this.closeActionMenu();
    this.closeSectionInfo();
    this.finishCardDrag();
    this.finishContainerDrag();
    this.setSelectionMode(false);
    this.delayedTooltips?.dispose();
    this.delayedTooltips = null;
    this.contentEl.classList.remove('ovn-root');
  }

  hasExpandedContainers() {
    const expanded = new Set(this.plugin.store.data.expanded);
    // Only containers with actual children have a visible disclosure state.
    return this.plugin.store.data.containers.some((c) => c.kind === 'node' &&
      expanded.has(c.id) && this.plugin.store.children(c.id).length > 0);
  }

  refreshExpandToggleButton() {
    if (!this.expandToggleButton) return;
    // Even after an individual container was opened, the next global action
    // must collapse all; when none is open, it must expand all.
    const collapse = this.hasExpandedContainers();
    const description = collapse ? uiText("ui.collapse-all") : uiText("ui.expand-all");
    this.expandToggleButton.querySelector('.ovn-sr-only').textContent = description;
    this.expandToggleButton.setAttribute('data-ovn-tooltip', description);
    renderGlobalFoldIcon(this.expandToggleButton.querySelector('.ovn-toolbar-glyph'), collapse);
  }

  showNavigationSortMenu(event) {
    const active = normalizeNavigationSort(this.plugin.store.data.navigationSort);
    const choices = [
      {mode: 'manual', direction: 'asc', label: uiText("ui.manual")},
      {mode: 'title', direction: 'asc', label: 'Name A–Z'},
      {mode: 'title', direction: 'desc', label: 'Name Z–A'},
      {mode: 'notes', direction: 'desc', label: uiText("ui.most-notes-first")},
      {mode: 'notes', direction: 'asc', label: uiText("ui.fewest-notes-first")},
    ];
    this.showActionMenu(event, choices.map(({mode, direction, label}) => ({
      title: (active.mode === mode && (mode === 'manual' || active.direction === direction) ? '✓  ' : '    ') + label,
      run: () => { if (this.plugin.store.setNavigationSort(mode, direction)) this.plugin.commit(); },
    })));
  }

  applyMobileScreen() {
    if(!this.navPane || !this.cardPane || !this.divider)return;
    const mobile=vnIsMobile();
    this.contentEl.classList.toggle('ovn-mobile-staged',mobile);
    if(mobile)this.contentEl.dataset.vnMobileScreen=this.mobileScreen||'collections';
    else delete this.contentEl.dataset.vnMobileScreen;
    this.navPane.hidden=mobile && this.mobileScreen==='notes';
    this.cardPane.hidden=mobile && this.mobileScreen!=='notes';
    this.divider.hidden=mobile;
  }

  mobileScreenScroller(screen) {
    if (this.contentEl.ownerDocument.defaultView?.matchMedia('(orientation: landscape)').matches)
      return this.contentEl;
    return screen === 'notes' ? this.cardsEl : this.treeEl;
  }

  showMobileScreen(screen,recordHistory=true) {
    if(!vnIsMobile())return;
    this.mobileScroll ||= {collections:0,notes:0};
    const previous=this.mobileScreen||'collections';
    if(recordHistory && screen==='notes' && previous!=='notes' && this.leaf?.getHistoryState && this.leaf?.recordHistory)
      this.leaf.recordHistory(this.leaf.getHistoryState());
    const old=this.mobileScreenScroller(previous);
    if(old && !old.closest('[hidden]'))this.mobileScroll[previous]=old.scrollTop;
    this.mobileScreen=screen==='notes'?'notes':'collections';
    const hiding=this.mobileScreen==='notes'?this.navPane:this.cardPane;
    const focused=this.contentEl.ownerDocument.activeElement;
    if(hiding?.contains(focused))focused.blur?.();
    this.applyMobileScreen();
    if(this.mobileScreenFrame)cancelAnimationFrame(this.mobileScreenFrame);
    const expected=this.mobileScreen;
    this.mobileScreenFrame=requestAnimationFrame(()=>{
      this.mobileScreenFrame=0;
      if(!this.contentEl.isConnected || this.mobileScreen!==expected)return;
      const scroller=this.mobileScreenScroller(expected);
      if(scroller)scroller.scrollTop=this.mobileScroll[expected]||0;
      this.syncResponsiveCardColumns();
    });
    vnScheduleMobileCloseControls(this.plugin);
  }

  startResize(event) {
    if(vnIsMobile())return;
    return this.plugin.suiteDesktopLayout?.startCollectionsResize(this,event);
  }

  // Container drag is separate from note-card sorting: never alter a
  // collection's paths, folder sources, property filters or cardOrder.
  finishContainerDrag() {
    this.touchContainerCancel?.();
    this.clearContainerDragTarget();
    if (this.containerDragState?.button?.classList)
      this.containerDragState.button.classList.remove('is-container-dragging');
    this.containerDragState = null;
    this.treeEl?.classList.remove('is-container-drag-active');
    this.rootContainerDropZone?.remove();
    this.rootContainerDropZone = null;
  }

  clearContainerDragTarget() {
    if (this.containerDropRow) this.containerDropRow.classList.remove('ovn-drop-before', 'ovn-drop-after', 'ovn-drop-inside');
    this.containerDropRow = null;
    this.containerDropMode = null;
    this.rootContainerDropZone?.classList.remove('is-target');
  }

  markContainerDragTarget(row, mode) {
    if (row === this.containerDropRow && mode === this.containerDropMode) return;
    this.clearContainerDragTarget();
    this.containerDropRow = row;
    this.containerDropMode = mode;
    row?.classList.add(`ovn-drop-${mode}`);
  }

  // Reject cycles, fourth hierarchy levels and drops onto a collection.
  containerDropProposal(movingId, target, mode) {
    const store = this.plugin.store;
    if (!this.containerDragState || this.containerDragState.id !== movingId || !target || target.id === movingId) return null;
    const parentId = mode === 'inside' ? target.id : target.parentId;
    if (mode === 'inside' && target.kind !== 'node') return null;
    if (!store.canParent(movingId, parentId)) return null;
    return {id: movingId, parentId, relativeId: mode === 'inside' ? null : target.id, after: mode === 'after'};
  }

  // Dividing a row into before / inside / after makes the target explicit.
  // Collections have no child zone, so their upper/lower halves are siblings.
  containerDropModeForPointer(button, item, event) {
    const rect = button.getBoundingClientRect();
    const ratio = rect.height ? Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) : 0.5;
    if (item.kind === 'node') return ratio < 0.27 ? 'before' : ratio > 0.73 ? 'after' : 'inside';
    return ratio < 0.5 ? 'before' : 'after';
  }

  applyContainerDrop(proposal) {
    if (!proposal || !this.containerDragState || proposal.id !== this.containerDragState.id) return;
    const store = this.plugin.store;
    // The rendered snapshot covers even collapsed descendants, preserving
    // users' current A–Z/note-count sorting before an explicit manual move.
    const order = normalizeNavigationSort(store.data.navigationSort).mode === 'manual'
      ? null : this.navigationViewOrder;
    const changed = store.moveContainerAt(proposal.id, proposal.parentId, proposal.relativeId, proposal.after, order);
    this.finishContainerDrag();
    if (changed) this.plugin.commit();
  }

  activateContainerDrag(item, button, event) {
    if (this.cardDragState) { event.preventDefault(); return; }
    this.finishContainerDrag();
    this.containerDragState = {id: item.id, button};
    this.treeEl?.classList.add('is-container-drag-active');
    button.classList.add('is-container-dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-visual-navigator-container', item.id);
    }
    const zone = el('div', 'ovn-container-root-zone', uiText("ui.move-to-top-level"));
    zone.addEventListener('dragover', (ev) => {
      if (!this.containerDragState || !this.plugin.store.canParent(this.containerDragState.id, null)) return;
      ev.preventDefault(); ev.stopPropagation();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
      this.clearContainerDragTarget();
      zone.classList.add('is-target');
    });
    zone.addEventListener('dragleave', (ev) => {
      if (!zone.contains(ev.relatedTarget)) zone.classList.remove('is-target');
    });
    zone.addEventListener('drop', (ev) => {
      if (!this.containerDragState) return;
      ev.preventDefault(); ev.stopPropagation();
      this.applyContainerDrop({id:this.containerDragState.id,parentId:null,relativeId:null,after:false});
    });
    this.rootContainerDropZone = zone;
    this.treeEl?.append(zone);
    event.stopPropagation();
  }

  installContainerTouchDrag(item, button) {
    let gesture = null;
    const cancel = () => {
      if (!gesture) return;
      clearTimeout(gesture.timer);
      button.ownerDocument.defaultView.removeEventListener('blur', cancel);
      gesture = null;
      this.touchContainerCancel = null;
      this.finishContainerDrag();
    };
    button.addEventListener('touchstart', event => {
      if (!vnIsMobile() || event.touches.length !== 1) { cancel(); return; }
      this.finishContainerDrag();
      const touch = event.touches[0];
      gesture = {x:touch.clientX,y:touch.clientY,ready:false,moved:false,proposal:null};
      this.touchContainerCancel = cancel;
      button.ownerDocument.defaultView.addEventListener('blur', cancel);
      gesture.timer = setTimeout(() => {
        if (!gesture || !button.isConnected) { cancel(); return; }
        this.closeActionMenu();
        this.touchContainerCancel = null;
        this.activateContainerDrag(item,button,{stopPropagation(){},preventDefault(){}});
        this.touchContainerCancel = cancel;
        gesture.ready = true;
      },500);
    },{passive:true});
    button.addEventListener('touchmove', event => {
      if (!gesture) return;
      if (event.touches.length !== 1) { cancel(); return; }
      const touch=event.touches[0],distance=Math.hypot(touch.clientX-gesture.x,touch.clientY-gesture.y);
      if (!gesture.ready) { if(distance>8)cancel(); return; }
      event.preventDefault();event.stopPropagation();
      if(distance>8)gesture.moved=true;
      const hit=button.ownerDocument.elementFromPoint(touch.clientX,touch.clientY);
      gesture.proposal=null;this.clearContainerDragTarget();
      if(this.rootContainerDropZone?.contains(hit) && this.plugin.store.canParent(item.id,null)) {
        gesture.proposal={id:item.id,parentId:null,relativeId:null,after:false};
        this.rootContainerDropZone.classList.add('is-target');
      } else {
        const targetButton=hit?.closest('.ovn-container');
        for(const [id,target] of this.navigationButtons)if(target===targetButton){
          const container=this.plugin.store.get(id),mode=this.containerDropModeForPointer(target,container,touch);
          gesture.proposal=this.containerDropProposal(item.id,container,mode);
          if(gesture.proposal)this.markContainerDragTarget(target.parentElement,mode);
          break;
        }
      }
      const bounds=this.treeEl.getBoundingClientRect();
      if(touch.clientY<bounds.top+35)this.treeEl.scrollTop-=12;
      else if(touch.clientY>bounds.bottom-35)this.treeEl.scrollTop+=12;
    },{passive:false});
    button.addEventListener('touchend', event => {
      if (!gesture) return;
      const {ready,moved,proposal,x,y}=gesture;
      if(!ready){cancel();return;}
      event.preventDefault();event.stopPropagation();
      this.suppressContainerClickUntil=Date.now()+700;
      if(moved && proposal)this.applyContainerDrop(proposal);
      else {cancel();if(!moved)this.showContextMenu({currentTarget:button,clientX:x,clientY:y},item);}
    },{passive:false});
    button.addEventListener('touchcancel',cancel,{passive:true});
  }

  // Reuse the exact same counting rules for full navigation renders and for
  // metadata-only refreshes. A metadata event often leaves every badge and
  // warning unchanged; calculating a signature without touching the DOM
  // avoids rebuilding the whole tree (and the accompanying layout reflow).
  navigationStatsResolver() {
    const folderCache = new Map();
    const queryCache = new Map();
    const resolvedPaths = new Map();
    const isRealNote = (path) => {
      if (!resolvedPaths.has(path)) {
        const file = this.app.vault.getAbstractFileByPath(path);
        resolvedPaths.set(path, file instanceof TFile && ['md','base'].includes(file.extension.toLowerCase()));
      }
      return resolvedPaths.get(path);
    };
    const visibleCache = new Map();
    // Keep the exact membership used by the last statistics calculation.
    // A metadata "changed" event can then check just the affected note
    // instead of rescanning the entire Vault for every filtered collection.
    const filteredMembership = new Map();
    this.navigationFilteredMembership = filteredMembership;
    const visiblePathsForCollection = (collection) => {
      if (!visibleCache.has(collection.id)) {
        const paths = resolveCollectionNotes(collection, this.app.vault, folderCache, this.app.metadataCache,
          queryCache, this.plugin.store.data.propertyExcludedFolders, vnCategoryApi(this.app)).files.map(file => file.path);
        visibleCache.set(collection.id, paths);
        if (collectionPropertyFilters(collection).length)
          filteredMembership.set(collection.id, new Set(paths));
      }
      return visibleCache.get(collection.id);
    };
    const statsCache = new Map();
    return (item) => {
      if (!statsCache.has(item.id)) statsCache.set(item.id,
        this.plugin.store.contentStats(item.id, isRealNote, null, null, visiblePathsForCollection));
      return statsCache.get(item.id);
    };
  }

  // Include collapsed descendants: their note-count order is also used by
  // first drag/drop after expanding. Count and missing-link warning states
  // must be unchanged before we may retain existing navigation elements.
  navigationStatsSignature(statsFor) {
    const store = this.plugin.store;
    const records = [];
    const visit = (parentId) => {
      const siblings = sortContainerSiblings(store.children(parentId),
        store.data.navigationSort, item => statsFor(item).notes);
      for (const item of siblings) {
        const stats = statsFor(item);
        records.push([item.id, stats.notes, stats.missing]);
        if (item.kind === 'node') visit(item.id);
      }
    };
    visit(null);
    return JSON.stringify(records);
  }

  // Only membership changes can alter navigation note counts or their
  // note-count sort order. Folder and path changes still take the existing
  // unconditional full-render path; the active preview refresh is independent.
  navigationMetadataAffectsCounts(file) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return true;
    const memberships = this.navigationFilteredMembership;
    if (!memberships) return true; // View not yet rendered: fail safe.
    const path = file.path;
    const frontmatterCache = this.app.metadataCache.getFileCache(file);
    const excludedFolders = this.plugin.store.data.propertyExcludedFolders;
    for (const collection of this.plugin.store.data.containers) {
      const filters = collectionPropertyFilters(collection);
      if (!filters.length) continue;
      const oldMembers = memberships.get(collection.id);
      if (!oldMembers) return true; // New/changed configuration: do not skip.
      let eligible;
      if (collectionPoolMode(collection) === 'vault') {
        eligible = !isExcludedPropertyPath(path, excludedFolders);
      } else {
        eligible = (collection.source?.paths || []).includes(path) ||
          collectionFolderSources(collection).some(source => {
            const prefix = source.path ? `${source.path}/` : '';
            if (!path.startsWith(prefix)) return false;
            const relative = path.slice(prefix.length);
            return !!relative && (source.recursive || !relative.includes('/')) &&
              !folderSourceExcludesNote(source, path);
          });
      }
      const current = eligible && !!frontmatterCache &&
        filters.every(rule => propertyFilterMatches(frontmatterCache.frontmatter, rule, vnCategoryApi(this.app)));
      if (oldMembers.has(path) !== current) return true;
    }
    return false;
  }

  refreshNavigationForMetadata() {
    if (!this.treeEl) return;
    // First render, or an unknown state: use the normal full rendering path.
    if (this.navigationStatsSnapshot === undefined) {
      this.renderNavigation();
      return;
    }
    const current = this.navigationStatsSignature(this.navigationStatsResolver());
    if (current !== this.navigationStatsSnapshot) this.renderNavigation();
  }

  refreshNavigationSelection() {
    if (!this.treeEl || !this.navigationButtons?.size || this.containerDragState) return false;
    // No source evaluation or geometry reads for a selection-only change.
    const selectedId = this.plugin.store.data.selectedId;
    const ancestors = new Set();
    let parent = this.plugin.store.get(selectedId)?.parentId;
    while (parent && !ancestors.has(parent)) {
      ancestors.add(parent);
      parent = this.plugin.store.get(parent)?.parentId;
    }
    for (const [id, button] of this.navigationButtons) {
      if (!this.treeEl.contains(button)) return false;
      for (const [name, active] of [['is-selected', id === selectedId],
        ['is-active-ancestor', id !== selectedId && ancestors.has(id)]]) {
        if (button.classList.contains(name) !== active) button.classList.toggle(name, active);
      }
      button.parentElement.parentElement.classList.toggle('is-selected-branch', id === selectedId);
    }
    this.delayedTooltips?.hide();
    return true;
  }

  renderNavigation() {
    if (!this.treeEl) return;
    // A metadata-triggered rerender during a native drag invalidates its DOM
    // targets; cancel that gesture instead of retaining stale hit geometry.
    if (this.containerDragState || this.touchContainerCancel) this.finishContainerDrag();
    this.delayedTooltips?.hide();
    this.refreshExpandToggleButton();
    if (this.trashCount) this.trashCount.textContent = String(this.plugin.store.data.trash.length);
    const y = this.treeEl.scrollTop;
    // Only a direct user expansion requests repositioning; ordinary metadata
    // rerenders, selection changes and collapse operations never auto-scroll.
    const pendingGroupId = this.pendingExpandedGroupScrollId;
    this.pendingExpandedGroupScrollId = null;
    let pendingBranch = null;
    let pendingTitle = null;
    this.clearContainerDropTarget();
    this.treeEl.replaceChildren();
    this.navigationButtons = new Map();
    const roots = this.plugin.store.children(null);
    if (roots.length === 0) {
      const hint = el('div', 'ovn-empty-tree', uiText("ui.no-groups-or-collections-yet-about-you"));
      this.treeEl.append(hint);
      this.navigationStatsSnapshot = '[]';
      this.navigationViewOrder = [];
      return;
    }
    const expanded = new Set(this.plugin.store.data.expanded);
    // Compute the active hierarchy once per navigation render. Maximum depth is
    // three, so this adds no per-card work, observers or layout measurements.
    const selectedId = this.plugin.store.data.selectedId;
    const activeAncestors = new Set();
    const selected = selectedId ? this.plugin.store.get(selectedId) : null;
    let ancestorId = selected?.parentId || null;
    while (ancestorId && !activeAncestors.has(ancestorId)) {
      activeAncestors.add(ancestorId);
      ancestorId = this.plugin.store.get(ancestorId)?.parentId || null;
    }
    const statsFor = this.navigationStatsResolver();
    // Build the visual hierarchy from the existing parentIds. Group wrappers
    // are presentation only: container IDs, sorting, selection and drop targets
    // remain on the same buttons as before.
    const renderLevel = (parentId, depth, mount) => {
      const siblings = sortContainerSiblings(this.plugin.store.children(parentId),
        this.plugin.store.data.navigationSort, (item) => statsFor(item).notes);
      for (const item of siblings) {
        const children = item.kind === 'node' && depth < MAX_DEPTH
          ? this.plugin.store.children(item.id) : [];
        const hasChildren = children.length > 0;
        const opened = hasChildren && expanded.has(item.id);
        const branch = el('div', 'ovn-container-branch');
        branch.classList.add(opened ? 'is-expanded' : 'is-collapsed');
        if (hasChildren) branch.classList.add('has-children');
        const row = el('div', 'ovn-container-row');
        if (opened && item.id === pendingGroupId) {
          pendingBranch = branch;
          pendingTitle = row;
        }
        const button = el('button', 'ovn-container');
        button.type = 'button';
        this.navigationButtons.set(item.id, button);
        if (item.kind === 'collection') button.dataset.ovnLinkTarget = item.id;
        const containerColor = normalizeContainerColor(item.color);
        if (containerColor) {
          button.classList.add('has-color');
          button.style.setProperty('--ovn-container-accent', CONTAINER_COLORS[containerColor].hex);
        }
        if (selectedId === item.id) {
          button.classList.add('is-selected');
          branch.classList.add('is-selected-branch');
        }
        else if (activeAncestors.has(item.id)) button.classList.add('is-active-ancestor');
        if (item.kind === 'node') button.classList.add('is-node');
        // The chevron is deliberately NOT a separate control. A click anywhere
        // on the existing full-width button still selects/toggles the container.
        if (hasChildren) {
          const disclosure = el('span', 'ovn-container-chevron');
          disclosure.setAttribute('aria-hidden', 'true');
          setIcon(disclosure, opened ? 'chevron-down' : 'chevron-right');
          button.append(disclosure);
        }
        const glyph = el('span', 'ovn-container-icon');
        setIcon(glyph, item.kind === 'collection' ? 'layers' : opened ? 'folder-open' : 'folder');
        button.append(glyph, el('span', 'ovn-container-name', item.name));
        const sourceType = containerSourceType(item);
        if (sourceType !== 'none') {
          const indicators = el('span', 'ovn-container-source-indicators');
          indicators.setAttribute('aria-hidden', 'true');
          const appendSourceIcon = (name) => {
            const indicator = el('span', 'ovn-container-source-indicator');
            setIcon(indicator, name);
            indicators.append(indicator);
          };
          const vaultPool = collectionPoolMode(item) === 'vault';
          if (vaultPool) appendSourceIcon('database');
          else if (collectionFolderSources(item).length) {
            appendSourceIcon('folder-sync');
            if (item.source.paths.length) appendSourceIcon('alert-triangle');
          } else if (item.source.paths.length) appendSourceIcon('link');
          if (collectionPropertyFilters(item).length) appendSourceIcon('list-filter');
          button.append(indicators);
          const meaning = [vaultPool && 'Gesamter Vault',
            !vaultPool && collectionFolderSources(item).length && uiText("ui.associated-folders"),
            !vaultPool && collectionFolderSources(item).length && item.source.paths.length && uiText("ui.legacy-mixed-source-configuration"),
            !vaultPool && !collectionFolderSources(item).length && item.source.paths.length && uiText("ui.manual-note-taking-links"),
            collectionPropertyFilters(item).length && uiText("ui.dynamic-property-filter")].filter(Boolean).join(', ');
          button.append(el('span', 'ovn-sr-only', meaning));
        }
        const stats = statsFor(item);
        const counter = el('span', 'ovn-container-count', stats.notes || uiText("ui.empty"));
        counter.classList.toggle('is-empty', stats.notes === 0);
        button.append(counter);
        // No tooltip on the whole container: the button is used frequently.
        // The small warning is a separate, keyboard-accessible control and
        // opens an actionable list of the actual missing paths.
        if (stats.missing) button.classList.add('has-warning');
        if (hasChildren) button.setAttribute('aria-expanded', String(opened));
        button.addEventListener('click', () => {
          if(Date.now()<(this.suppressContainerClickUntil||0))return;
          if (vnActivateContainerClick(this.plugin.store, item, hasChildren, statsFor, vnIsMobile())) {
            this.pendingExpandedGroupScrollId = item.id;
          }
          if(vnIsMobile() && item.kind==='collection' && this.mobilePreviewCollectionId!==item.id){this.mobileScroll ||= {collections:0,notes:0};this.mobileScroll.notes=0;this.mobilePreviewCollectionId=item.id;}
          this.plugin.commit({ selectionOnly: !hasChildren });
          if(vnIsMobile() && item.kind==='collection')this.showMobileScreen('notes');
        });
        button.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          if(vnIsMobile() && (this.touchContainerCancel || Date.now()<(this.suppressContainerClickUntil||0)))return;
          this.showContextMenu(event, item);
        });
        this.installContainerTouchDrag(item,button);
        // Desktop keeps native drag. Touch uses its hold gesture without a
        // competing browser drag; an ordinary tap still selects the row.
        button.draggable = !vnIsMobile();
        button.addEventListener('dragstart', (event) => {if(vnIsMobile()){event.preventDefault();return;}this.activateContainerDrag(item, button, event);});
        button.addEventListener('dragend', () => this.finishContainerDrag());
        button.addEventListener('dragover', (event) => {
          if (!this.containerDragState) return;
          event.stopPropagation();
          const mode = this.containerDropModeForPointer(button, item, event);
          const proposal = this.containerDropProposal(this.containerDragState.id, item, mode);
          if (!proposal) { this.clearContainerDragTarget(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'; return; }
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          this.markContainerDragTarget(row, mode);
          // Long lists scroll without adding controls or moving Vault content.
          const bounds = this.treeEl.getBoundingClientRect();
          if (event.clientY < bounds.top + 35) this.treeEl.scrollTop -= 12;
          else if (event.clientY > bounds.bottom - 35) this.treeEl.scrollTop += 12;
        });
        button.addEventListener('dragleave', (event) => {
          if (this.containerDropRow === row && !button.contains(event.relatedTarget)) this.clearContainerDragTarget();
        });
        button.addEventListener('drop', (event) => {
          if (!this.containerDragState) return;
          event.preventDefault(); event.stopPropagation();
          const mode = this.containerDropModeForPointer(button, item, event);
          this.applyContainerDrop(this.containerDropProposal(this.containerDragState.id, item, mode));
        });
        // No drops of note cards between different content containers:
        // their configured source rules remain the only membership mechanism.
        row.append(button);
        if (stats.missing) {
          const warning = el('button', 'ovn-container-warning');
          warning.type = 'button';
          const warningText = el('span', 'ovn-sr-only', uiText("ui.check-missing-links-in", {0: (item.name)}));
          warningText.id = `ovn-warning-${makeId()}`;
          warning.setAttribute('aria-labelledby', warningText.id);
          warning.setAttribute('data-ovn-tooltip', warningText.textContent);
          setIcon(warning, 'alert-triangle');
          warning.append(warningText);
          warning.addEventListener('click', (event) => {
            event.stopPropagation();
            new MissingLinksModal(this.app, this.plugin, item.id).open();
          });
          warning.addEventListener('contextmenu', (event) => event.stopPropagation());
          row.append(warning);
        }
        branch.append(row);
        if (opened) {
          const childGroup = el('div', 'ovn-container-child-group');
          renderLevel(item.id, depth + 1, childGroup);
          branch.append(childGroup);
        }
        mount.append(branch);
      }
    };
    renderLevel(null, 1, this.treeEl);
    // Full (including collapsed) current display order for deterministic manual
    // sorting on first drop while A–Z or note-count sorting is active.
    const flatten = (parentId) => sortContainerSiblings(this.plugin.store.children(parentId),
      this.plugin.store.data.navigationSort, (item) => statsFor(item).notes)
      .flatMap(item => [item.id, ...(item.kind === 'node' ? flatten(item.id) : [])]);
    this.navigationViewOrder = flatten(null);
    this.navigationStatsSnapshot = this.navigationStatsSignature(statsFor);
    this.treeEl.scrollTop = y;
    if (pendingBranch && pendingTitle && this.treeEl.isConnected && this.treeEl.clientHeight > 0) {
      // At most three geometry reads and a single native scroll request per expansion.
      // No ResizeObserver, JavaScript animation loop, timer or document-wide DOM search.
      const viewport = this.treeEl.getBoundingClientRect();
      const group = pendingBranch.getBoundingClientRect();
      const title = pendingTitle.getBoundingClientRect();
      const maxScrollTop = Math.max(0, this.treeEl.scrollHeight - this.treeEl.clientHeight);
      const target = vnExpandedGroupScrollTarget({
        scrollTop: this.treeEl.scrollTop, maxScrollTop,
        viewportTop: viewport.top, viewportBottom: viewport.bottom,
        groupBottom: group.bottom, titleTop: title.top,
      });
      if (target > this.treeEl.scrollTop + 0.5) vnScrollExpandedGroup(this.treeEl, target);
    }
  }

  closeSectionInfo() {
    this.sectionInfoPopover?.close();
    this.sectionInfoPopover = null;
  }

  showSectionInfo(button, heading, paragraphs) {
    if (this.sectionInfoPopover?.trigger === button) {
      this.closeSectionInfo();
      return;
    }
    this.closeSectionInfo();
    this.closeActionMenu();
    const popup = openSectionInfoPopover(button, heading, paragraphs);
    this.sectionInfoPopover = popup;
    popup.setOnClose(() => { if (this.sectionInfoPopover === popup) this.sectionInfoPopover = null; });
  }

  closeActionMenu() {
    if (this.actionMenu) this.actionMenu.close();
    this.actionMenu = null;
  }

  showActionMenu(event, actions, options = {}) {
    const trigger = event.currentTarget;
    if (!options.context && this.actionMenu?.trigger === trigger) {
      this.closeActionMenu();
      return;
    }
    this.closeActionMenu();
    if (!trigger || !trigger.isConnected || actions.length === 0) return;
    // Keep the physical trash action immediately after the physical move
    // in every note-card menu variant (single card and selection menu).
    const ordered = actions.slice();
    const move = ordered.find(action => action.icon === 'folder-input');
    const trash = ordered.find(action => action.icon === 'trash-2');
    if (move && trash) {
      ordered.splice(ordered.indexOf(trash), 1);
      ordered.splice(ordered.indexOf(move) + 1, 0, trash);
    }
    const popup = anchoredActionMenu(this.contentEl.ownerDocument, trigger, ordered, options);
    this.actionMenu = popup;
    popup.setOnClose(() => { if (this.actionMenu === popup) this.actionMenu = null; });
  }

  showCreateMenu(event, parentId) {
    const depth = parentId === null ? 0 : this.plugin.store.depth(parentId);
    if (depth >= MAX_DEPTH) return;
    const actions = [];
    if (depth < MAX_DEPTH - 1) {
      actions.push({ title: uiText("ui.new-group"), icon: 'folder-plus',
        run: () => this.createContainer('node', parentId) });
    }
    actions.push({ title: uiText("ui.new-collection"), icon: 'layers',
      run: () => this.createContainer('collection', parentId) });
    this.showActionMenu(event, actions);
  }

  createContainer(kind, parentId) {
    if (parentId !== null && (this.plugin.store.depth(parentId) >= MAX_DEPTH || (kind === 'node' && this.plugin.store.depth(parentId) >= MAX_DEPTH - 1))) {
      new Notice(uiText("ui.up-to-three-navigation-levels-are-supported"));
      return;
    }
    new TextPrompt(this.app, kind === 'node' ? uiText("ui.create-a-group") : uiText("ui.creating-a-collection"), '', (name) => {
      try { this.plugin.store.add(kind, name, parentId); this.plugin.commit(); }
      catch (error) { new Notice(error.message); }
    }).open();
  }

  showContextMenu(event, container) {
    const store = this.plugin.store;
    const actions = [];
    if (container.kind === 'node' && store.depth(container.id) < MAX_DEPTH) {
      if (store.depth(container.id) < MAX_DEPTH - 1) {
        actions.push({ title: uiText("ui.add-group"), icon: 'folder-plus',
          run: () => this.createContainer('node', container.id) });
      }
      actions.push({ title: uiText("ui.add-collection"), icon: 'layers',
        run: () => this.createContainer('collection', container.id) });
    }
    if (container.kind === 'collection') {
      if (!collectionFolderSources(container).length && !collectionPropertyFilters(container).length && collectionPoolMode(container) !== 'vault') {
        actions.push({ title: uiText("ui.link-existing-note"), icon: 'link',
          run: () => new NotePicker(this.app, this.plugin, container.id).open() });
      }
      if(container.source.paths.length)actions.push({title:uiText("ui.manage-links"),icon:'link',run:()=>new NotePicker(this.app,this.plugin,container.id,true).open()});
      if(!container.source.paths.length)actions.push({ title: uiText("ui.assign-folders"), icon: 'folder-sync',
        run: () => new FolderSourcesModal(this.app, this.plugin, container.id).open() });
      if(!container.source.paths.length)actions.push({ title: uiText("ui.filter-notes-by-category"), icon: 'list-filter',
        run: () => new PropertyFilterModal(this.app, this.plugin, container.id).open() });
    }
    actions.push({ separator: true });
    actions.push({ title: uiText("ui.rename"), icon: 'pencil',
      run: () => new TextPrompt(this.app, container.kind === 'node' ? uiText("ui.group-renamed") : uiText("ui.renamed-collection"), container.name, (name) => {
        const current = store.get(container.id);
        if (current) { current.name = name; this.plugin.commit(); }
      }).open() });
    actions.push({ title: uiText("ui.color"), icon: 'palette',
      run: () => new ContainerColorModal(this.app, this.plugin, container.id).open() });
    actions.push({ title: uiText("ui.duplicate"), icon: 'copy',
      run: () => {
        const copy = store.duplicateContainer(container.id);
        if (copy) { this.plugin.commit(); new Notice(uiText("ui.created", {0: (copy.name)})); }
      } });
    actions.push({ title: uiText("ui.move-to-2"), icon: 'folder-input',
      run: () => new ParentPicker(this.app, this.plugin, container.id).open() });
    const siblings = store.children(container.parentId);
    const index = siblings.findIndex((c) => c.id === container.id);
    const manualOrder = normalizeNavigationSort(store.data.navigationSort).mode === 'manual';
    actions.push({ title: uiText("ui.move-up"), icon: 'arrow-up', disabled: !manualOrder || index === 0,
      run: () => { if (manualOrder && store.reorder(container.id, -1)) this.plugin.commit(); } });
    actions.push({ title: uiText("ui.move-down"), icon: 'arrow-down', disabled: !manualOrder || index === siblings.length - 1,
      run: () => { if (manualOrder && store.reorder(container.id, +1)) this.plugin.commit(); } });
    actions.push({ separator: true });
    actions.push({ title: container.kind === 'node' ? uiText("ui.group-empty") : uiText("ui.clear-collection"), icon: 'list-x',
      run: () => this.clearContainerLinks(container.id) });
    actions.push({ title: container.kind === 'node' ? uiText("ui.recycle-bin-group") : uiText("ui.recycle-bin-collection"), icon: 'trash-2', run: () => {
      const count = store.subtreeIds(container.id).size - 1;
      const message = count
        ? uiText("ui.remove-and-child-groups-and-collections-from-navigation", [container.name, count])
        : uiText("ui.remove-from-navigation", [container.name]);
      new ConfirmDialog(this.app, container.kind === 'node' ? uiText("ui.move-the-group-to-the-trash") : uiText("ui.moving-the-collection-to-the-trash"), message, () => {
        if (store.remove(container.id)) this.plugin.commit();
      },uiText("ui.into-the-trash")).open();
    } });
    this.showActionMenu(event, actions, { context: true, x: event.clientX, y: event.clientY });
  }

  showNoteMenu(event, collectionId) {
    // Creating a real Markdown file is independent of virtual containers.
    // Linking and dynamic sources are only meaningful for content containers.
    const collection = collectionId === null ? null : this.plugin.store.get(collectionId);
    const validCollectionId = collection?.kind === 'collection' ? collection.id : null;
    const actions = [
      { title: uiText("ui.create-note"), icon: 'file-plus',
        run: () => new NewNoteModal(this.app, this.plugin, validCollectionId).open() },
      { title: uiText("ui.create-web-link"), icon: 'globe',
        run: () => new NewWeblinkModal(this.app, this.plugin, validCollectionId).open() },
    ];
    if (validCollectionId !== null) {
      if (!collectionFolderSources(collection).length && !collectionPropertyFilters(collection).length && collectionPoolMode(collection) !== 'vault') actions.push(
        { title: uiText("ui.link-existing-note"), icon: 'link',
          run: () => new NotePicker(this.app, this.plugin, validCollectionId).open() },
        ...(!vnIsMobile()?[{ title: uiText("ui.link-existing-base"), icon: 'table-2',
          run: () => new BasePicker(this.app, this.plugin, validCollectionId).open() },]:[]),
      );
      if(!collection.source.paths.length)actions.push({ separator: true },
        { title: uiText("ui.filter-notes-by-category"), icon: 'list-filter',
          run: () => new PropertyFilterModal(this.app, this.plugin, validCollectionId).open() });
    }
    this.showActionMenu(event, actions);
  }

  showSortMenu(event, collection) {
    const active = normalizeSort(collection.sort);
    const choices = [
      { mode: 'manual', direction: 'asc', label: uiText("ui.manual") },
      { mode: 'title', direction: 'asc', label: uiText("ui.title-a-z") },
      { mode: 'title', direction: 'desc', label: uiText("ui.title-z-a") },
      { mode: 'modified', direction: 'desc', label: uiText("ui.recently-modified") },
      { mode: 'modified', direction: 'asc', label: uiText("ui.least-recently-modified") },
      { mode: 'created', direction: 'desc', label: uiText("ui.newest-first") },
      { mode: 'created', direction: 'asc', label: uiText("ui.oldest-first") },
    ];
    this.showActionMenu(event, choices.map(({mode, direction, label}) => ({
      title: (active.mode === mode && (mode === 'manual' || active.direction === direction) ? '✓  ' : '    ') + label,
      run: () => { if (this.plugin.store.setNoteSort(collection.id, mode, direction)) this.plugin.commit(); },
    })));
  }

  // A single position-only overlay replaces per-card dragover CSS mutations.
  // It stays outside the card's overflow:hidden box and is not in grid flow.
  markContainerDropTarget(button) {
    if (this.containerDropButton === button) return;
    this.clearContainerDropTarget();
    this.containerDropButton = button;
    button.classList.add('is-card-drop-target');
    button.setAttribute('aria-label', uiText("ui.copy-note-card-here", {0: button.querySelector('.ovn-container-name')?.textContent || uiText('collections.collectionLabel')}));
  }

  clearContainerDropTarget() {
    if (!this.containerDropButton) return;
    this.containerDropButton.classList.remove('is-card-drop-target');
    this.containerDropButton.removeAttribute('aria-label');
    this.containerDropButton = null;
  }

  clearCardDropMarkers() {
    if (this.cardDropLine) this.cardDropLine.hidden = true;
    if (this.cardDragState) {
      this.cardDragState.targetPath = null;
      this.cardDragState.after = false;
      this.cardDragState.axis = null;
    }
  }

  setCardDropTarget(card, after, grid, path) {
    const state = this.cardDragState;
    if (!state) return;
    // Read the actual responsive column count, not the editor/modal mode.
    // A grid can change from one to several columns without recreating cards.
    const columns = this.activeCardColumns || 1;
    const axis = columns > 1 ? 'vertical' : 'horizontal';
    if (state.targetPath === path && state.after === after && state.axis === axis &&
        this.cardDropLine?.parentElement === grid) return;
    if (!this.cardDropLine || this.cardDropLine.parentElement !== grid) {
      this.cardDropLine?.remove();
      this.cardDropLine = el('div', 'ovn-drop-line');
      this.cardDropLine.setAttribute('aria-hidden', 'true');
      grid.append(this.cardDropLine);
    }
    const layout = vnCardDropLineGeometry(card.getBoundingClientRect(),
      grid.getBoundingClientRect(), after, columns);
    // A single absolute overlay never affects the CSS grid or card heights.
    // Always update both dimensions so a layout change cannot retain the
    // old horizontal/vertical line dimensions.
    this.cardDropLine.style.left = `${layout.left}px`;
    this.cardDropLine.style.top = `${layout.top}px`;
    this.cardDropLine.style.width = `${layout.width}px`;
    this.cardDropLine.style.height = `${layout.height}px`;
    this.cardDropLine.hidden = false;
    state.targetPath = path;
    state.after = after;
    state.axis = layout.axis;
  }

  startCardDragScrolling(state) {
    const scroller = this.cardsEl;
    const owner = scroller.ownerDocument;
    const win = owner.defaultView;
    const controller = new win.AbortController();
    const options = {capture: true, signal: controller.signal};
    let pointer = null, frame = null, lastTime = null, speed = 0, remainder = 0;

    const stop = () => {
      if (frame !== null) win.cancelAnimationFrame(frame);
      pointer = frame = lastTime = null;
      speed = remainder = 0;
    };
    const targetSpeed = () => {
      if (this.cardDragState !== state || !scroller.isConnected || !pointer) return 0;
      const bounds = scroller.getBoundingClientRect();
      const bottom = bounds.top + scroller.clientHeight;
      if (pointer.x < bounds.left || pointer.x >= bounds.right ||
          pointer.y < bounds.top || pointer.y >= bottom) return 0;
      const zone = Math.min(VN_CARD_SCROLL_ZONE, scroller.clientHeight / 3);
      if (zone <= 0) return 0;
      const fromTop = pointer.y - bounds.top;
      const fromBottom = bottom - pointer.y;
      let strength = 0;
      if (fromTop < zone && scroller.scrollTop > 0) {
        strength = -(1 - fromTop / zone);
      } else if (fromBottom < zone && scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight) {
        strength = 1 - fromBottom / zone;
      }
      return VN_CARD_SCROLL_MAX_SPEED * strength * (0.45 + 0.55 * Math.abs(strength));
    };
    const animate = time => {
      frame = null;
      const target = targetSpeed();
      if (!target) { stop(); return; }
      const elapsed = lastTime === null ? 0 : Math.min(time - lastTime, 40);
      lastTime = time;
      speed += (target - speed) * (1 - Math.exp(-elapsed / VN_CARD_SCROLL_RAMP_MS));
      // Retain subpixel movement until the scroll container can display it.
      remainder += speed * elapsed / 1000;
      const step = Math.trunc(remainder);
      if (step) {
        remainder -= step;
        scroller.scrollTop += step;
        const card = owner.elementFromPoint(pointer.x, pointer.y)?.closest('.ovn-card[data-ovn-sortable]');
        this.updateCardDragTarget(card, state.grid, pointer.x, pointer.y);
      }
      frame = win.requestAnimationFrame(animate);
    };

    // Card dragover handlers stop bubbling. Capture on the owning window
    // also sees gaps and exits, including when a new card grid was rendered.
    win.addEventListener('dragover', event => {
      if (!scroller.contains(event.target)) { stop(); return; }
      pointer = {x: event.clientX, y: event.clientY};
      if (!targetSpeed()) { stop(); return; }
      if (frame === null) frame = win.requestAnimationFrame(animate);
    }, options);
    win.addEventListener('dragleave', event => {
      if (event.relatedTarget && !scroller.contains(event.relatedTarget) ||
          !event.relatedTarget && (event.clientX <= 0 || event.clientY <= 0 ||
            event.clientX >= win.innerWidth || event.clientY >= win.innerHeight)) stop();
    }, options);
    win.addEventListener('drop', stop, options);
    win.addEventListener('blur', stop, options);
    state.stopScrolling = () => { controller.abort(); stop(); };
  }

  updateCardDragTarget(card, grid, x, y) {
    const path = card?.dataset.notePath;
    if (!path || card.parentElement !== grid || this.cardDragState?.path === path) {
      this.clearCardDropMarkers();
      return;
    }
    const after = vnCardDropAfter(card.getBoundingClientRect(), x, y, this.activeCardColumns || 1);
    this.setCardDropTarget(card, after, grid, path);
  }

  finishCardDrag() {
    const state = this.cardDragState;
    this.cardDragState = null;
    this.clearCardDropMarkers();
    this.clearContainerDropTarget();
    state?.stopScrolling?.();
    state?.source.classList.remove('is-dragging');
    state?.ghost?.remove?.();
    if (this.deferredCardRefresh) {
      this.deferredCardRefresh = false;
      this.schedulePreviewRefresh();
    }
  }

  clearCardSelection() {
    this.selectedCardPaths.clear();
    this.selectionAnchorPath = null;
    this.updateCardSelectionUI();
  }

  // Explicit alternative to Cmd+A: select every visible card in the active
  // collection, irrespective of whether it comes from a manual link or an
  // automatically resolved folder source. This is UI state only (no saveData).
  // Hidden search results cannot be targeted by batch selection.
  // Modal navigation keeps the full unfiltered card order.
  searchVisibleCardPaths() {
    if (!this.cardSearchOpen || !this.cardSearchQuery.trim()) return this.visibleCardPaths;
    const shown = new Set([...this.cardsEl.querySelectorAll('.ovn-preview-grid > .ovn-card:not([hidden])')]
      .map(card => card.dataset.notePath));
    return this.visibleCardPaths.filter(path => shown.has(path));
  }

  selectAllVisibleCards() {
    const currentId = this.plugin.store.data.selectedId;
    const current = this.plugin.store.get(currentId);
    if (!current || current.kind !== 'collection') return;
    this.selectionContainerId = currentId;
    const paths = this.searchVisibleCardPaths();
    this.selectedCardPaths = new Set(paths);
    this.selectionAnchorPath = paths[0] || null;
    this.updateCardSelectionUI();
  }

  // Capacities-style selection without modifier keys, alongside Cmd/Shift.
  // The mode and selection are deliberately never persisted to data.json.
  setSelectionMode(enabled) {
    this.selectionMode = !!enabled;
    if (!enabled) {
      this.selectedCardPaths.clear();
      this.selectionAnchorPath = null;
    }
    this.updateCardSelectionUI();
  }

  // Toggle and range selection without rebuilding previews, re-reading note
  // contents, or changing the native Obsidian editor.
  selectCard(path, event) {
    const currentId = this.plugin.store.data.selectedId;
    if (this.selectionContainerId !== currentId) {
      this.selectedCardPaths.clear();
      this.selectionContainerId = currentId;
      this.selectionAnchorPath = null;
    }
    const toggle = event.metaKey || event.ctrlKey || (this.selectionMode && !event.shiftKey);
    if (event.shiftKey) {
      const selectable = this.searchVisibleCardPaths();
      const anchorIndex = selectable.indexOf(this.selectionAnchorPath);
      const clickedIndex = selectable.indexOf(path);
      if (clickedIndex < 0) return;
      const start = anchorIndex >= 0 ? anchorIndex : clickedIndex;
      if (!toggle) this.selectedCardPaths.clear();
      for (let i = Math.min(start, clickedIndex); i <= Math.max(start, clickedIndex); i++) this.selectedCardPaths.add(selectable[i]);
      if (anchorIndex < 0) this.selectionAnchorPath = path;
    } else if (toggle) {
      if (this.selectedCardPaths.has(path)) this.selectedCardPaths.delete(path);
      else { this.selectedCardPaths.add(path); this.selectionAnchorPath = path; }
    }
    this.updateCardSelectionUI();
  }

  // Highlight the note currently displayed in a native Markdown editor.
  // Unlike multi-selection, this is read-only presentation state: it never
  // focuses an editor, opens a note or scrolls the card list.
  updateActiveNoteCardHighlight() {
    const currentPath = this.plugin.store?.data?.noteCardOpenMode === 'modal'
      ? null : this.plugin.activeNoteCardPath();
    for (const card of this.cardsEl?.querySelectorAll?.('.ovn-card') || []) {
      const isCurrent = !!currentPath && card.dataset.notePath === currentPath;
      // Avoid unchanged DOM writes during file-open, active-leaf-change,
      // layout-change, and the explicit refresh after a VN card click.
      if (card.classList.contains('is-current-note') !== isCurrent) {
        card.classList.toggle('is-current-note', isCurrent);
      }
      const ariaCurrent = card.getAttribute('aria-current');
      if (isCurrent) {
        if (ariaCurrent !== 'true') card.setAttribute('aria-current', 'true');
      } else if (ariaCurrent !== null) {
        card.removeAttribute('aria-current');
      }
    }
  }

  updateCardSelectionUI() {
    const selected = this.selectedCardPaths;
    // Do not write unchanged DOM state. In large collections the redundant
    // class/attribute/property writes can invalidate styles across the vault
    // even when the selection value remains identical.
    for (const card of this.cardsEl?.querySelectorAll?.('.ovn-card') || []) {
      const path = card.dataset.notePath;
      const active = selected.has(path);
      if (card.classList.contains('is-multiselected') !== active) {
        card.classList.toggle('is-multiselected', active);
      }
      const pressed = String(active);
      if (card.getAttribute('aria-pressed') !== pressed) card.setAttribute('aria-pressed', pressed);
      // Preserve existing single-card/group drag eligibility unchanged.
      const draggable = card.dataset.ovnSortable === 'true' &&
        ((!this.selectionMode && !selected.size) || active);
      if (card.draggable !== draggable) card.draggable = draggable;
    }
    if (this.cardPane && this.cardPane.classList.contains('is-select-mode') !== this.selectionMode) {
      this.cardPane.classList.toggle('is-select-mode', this.selectionMode);
    }
    if (this.selectionModeButton) {
      if (this.selectionModeButton.classList.contains('is-active') !== this.selectionMode) {
        this.selectionModeButton.classList.toggle('is-active', this.selectionMode);
      }
      const pressed = String(this.selectionMode);
      if (this.selectionModeButton.getAttribute('aria-pressed') !== pressed) {
        this.selectionModeButton.setAttribute('aria-pressed', pressed);
      }
      const name = this.selectionMode ? uiText("ui.close-selection") : uiText("ui.select-multiple");
      const srLabel = this.selectionModeButton.querySelector('.ovn-sr-only');
      if (srLabel && srLabel.textContent !== name) srLabel.textContent = name;
      if (this.selectionModeButton.getAttribute('data-ovn-tooltip') !== name) {
        this.selectionModeButton.setAttribute('data-ovn-tooltip', name);
      }
      if (this.selectionModeLabel && this.selectionModeLabel.textContent !== name) {
        this.selectionModeLabel.textContent = name;
      }
    }
    if (this.selectionToolbar) {
      const hideToolbar = selected.size === 0 && !this.selectionMode;
      if (this.selectionToolbar.hidden !== hideToolbar) this.selectionToolbar.hidden = hideToolbar;
      const countLabel = uiText(selected.size === 1 ? 'collections.oneCardSelected' : 'collections.cardsSelected', {count: selected.size});
      if (this.selectionCounter && this.selectionCounter.textContent !== countLabel) {
        this.selectionCounter.textContent = countLabel;
      }
      const disableActions = selected.size === 0;
      const selectedPaths=this.selectedPathsInView();
      const webSelected=selectedPaths.some(path=>this.plugin.previews.cache.get(path)?.weblink);
      const allWeblinks=this.selectedWeblinksOnly();
      const canEditProperties = selectedPaths.length > 0 &&
        selectedPaths.every(path => vnIsMarkdownFile(this.app.vault.getAbstractFileByPath(path)));
      if(this.weblinkTrashButton) {
        if(this.weblinkTrashButton.hidden===allWeblinks) this.weblinkTrashButton.hidden=!allWeblinks;
      }
      if(this.notesTrashButton)this.notesTrashButton.hidden=allWeblinks;
      // Keep batch actions focus-stable just like "Alle auswählen".
      // Native disabled state can force Chromium to flush pending card styles.
      // Event handlers guard inert activations independently.
      for (const action of this.selectionToolbar.querySelectorAll('button.ovn-batch-action')) {
        const ariaDisabled = String(disableActions || (webSelected && action.dataset.ovnType==='note-only') ||
          (action===this.weblinkTrashButton && !allWeblinks) ||
          (!canEditProperties && action.dataset.ovnType==='markdown-properties'));
        if (action.getAttribute('aria-disabled') !== ariaDisabled) {
          action.setAttribute('aria-disabled', ariaDisabled);
        }
      }
      const canLink = this.canEditSelectedLinks();
      if (this.linkSelectedButton && this.linkSelectedButton.hidden === canLink) {
        this.linkSelectedButton.hidden = !canLink;
      }
      if (this.removeSelectedButton) {
        const disabled=String(!selected.size||!this.removalPlan(this.selectedPathsInView()).removable.length);if(this.removeSelectedButton.getAttribute('aria-disabled')!==disabled)this.removeSelectedButton.setAttribute('aria-disabled',disabled);
      }
      if (this.selectionAllButton) {
        const selectable = this.searchVisibleCardPaths();
        const disableSelectAll = selectable.length === 0
          || selectable.every((path) => selected.has(path));
        // Never disable the currently focused "Alle auswählen" button natively.
        // Chromium may synchronously recalculate all pending card styles when
        // a focused form control becomes disabled (observed in the VN trace).
        // ARIA preserves the disabled semantics without changing focus; the
        // click handler below independently prevents an inert activation.
        const ariaDisabled = String(disableSelectAll);
        if (this.selectionAllButton.getAttribute('aria-disabled') !== ariaDisabled) {
          this.selectionAllButton.setAttribute('aria-disabled', ariaDisabled);
        }
      }
    }
  }

  selectedPathsInView() {
    return this.searchVisibleCardPaths().filter((path) => this.selectedCardPaths.has(path));
  }

  editSelectedProperties() {
    const paths=this.selectedPathsInView();
    if (!paths.length || paths.some(path => !vnIsMarkdownFile(this.app.vault.getAbstractFileByPath(path)))) return;
    new MultiNotePropertiesModal(this.app,this.plugin,paths).open();
  }

  selectedWeblinksOnly() {
    const paths=this.selectedPathsInView();
    return paths.length>0 && paths.every(path=>{
      const file=this.app.vault.getAbstractFileByPath(path);
      const cached=this.plugin.previews.cache.get(path);
      return file instanceof TFile && file.extension.toLowerCase()==='md' &&
        cached?.mtime===file.stat.mtime && !!cached.weblink;
    });
  }

  // Batch physical moves never piggyback on card dragging or property edits.
  moveSelectedFiles() {
    const paths=this.selectedPathsInView();
    if(!paths.length || paths.some(p=>this.plugin.previews.cache.get(p)?.weblink))return;
    if(paths.length===1)this.moveCardFile(paths[0]);
    else new MoveNotesFilesModal(this.app,this.plugin,paths).open();
  }
  trashSelectedFiles(){
    const paths=this.selectedPathsInView();if(!paths.length||paths.some(path=>this.plugin.previews.cache.get(path)?.weblink))return;
    if(paths.length===1)new VnNoteTrashModal(this.app,this.plugin,paths[0]).open();
    else new VnNotesTrashModal(this.app,this.plugin,paths).open();
  }

  // Single-card context menu: use the same preview/confirmation/writing path
  // as batch editing, but never depend on (or mutate) the current selection.
  moveCardFile(path) {
    if(typeof path!=='string'||!path.trim())return;
    const file=this.app.vault.getAbstractFileByPath(path);
    if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md'){
      new Notice(uiText("ui.the-note-is-no-longer-available-2"));return;
    }
    new MoveNotesFilesModal(this.app,this.plugin,[file.path]).open();
  }

  showCardInfo(path, containerId) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      new Notice(uiText("ui.the-note-is-no-longer-available-2")); return;
    }
    new NoteInfoModal(this.app, this.plugin, file.path, containerId).open();
  }

  inspectCardAssets(path) {
    if (typeof path !== 'string' || !path.trim()) return;
    const file=this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      new Notice(uiText("ui.the-note-is-no-longer-available-2")); return;
    }
    new NoteAssetsInspectionModal(this.app,this.plugin,file.path).open();
  }

  editCardProperties(path) {
    if(typeof path !== 'string' || !path.trim())return;
    const file=this.app.vault.getAbstractFileByPath(path);
    if(!(file instanceof TFile) || file.extension.toLowerCase() !== 'md'){
      new Notice(uiText("ui.the-note-is-no-longer-available-2"));
      return;
    }
    new MultiNotePropertiesModal(this.app,this.plugin,[file.path]).open();
  }

  duplicateSelectedLinks() {
    const paths = this.selectedPathsInView();
    if (!paths.length || !this.canEditSelectedLinks() || paths.some(p=>this.plugin.previews.cache.get(p)?.weblink)) return;
    const picker = new BatchNoteLinkPicker(this.app, this.plugin, this.selectionContainerId, paths);
    picker.open();
  }

  canEditSelectedLinks(){return this.plugin.store.get(this.selectionContainerId)?.kind === 'collection';}

  copySelectedNotesToFolder() {
    const paths = this.selectedPathsInView();
    if (!paths.length || paths.some(path => this.plugin.previews.cache.get(path)?.weblink)) return;
    new NoteCopyFolderPicker(this.app, this.plugin, paths).open();
  }

  removalPlan(paths, collectionId = this.selectionContainerId) {
    const collection = this.plugin.store.get(collectionId);
    if (!vnManualCollection(collection)||!collection.source.paths.length)return {removable:[],protected:[...paths]};
    return { removable: uniquePaths(paths).filter(path => collection.source.paths.includes(path)), protected: [] };
  }

  async removeCardLinks(paths,collectionId=this.selectionContainerId){
    const plan=this.removalPlan(paths,collectionId);if(!plan.removable.length)return;
    const saved=await vnSaveCollectionSource({plugin:this.plugin,collectionId},store=>{if(!store.removeNotes(collectionId,plan.removable))throw Error(uiText("ui.the-collection-no-longer-contains-suitable-individual-links"));});
    if(saved)this.clearCardSelection();else new Notice(uiText("ui.links-were-preserved-check-the-current-collection"));
  }

  confirmRemoveSelectedLinks() {
    const paths = this.selectedPathsInView();
    if (paths.length) this.removeCardLinks(paths, this.selectionContainerId);
  }

  clearContainerLinks(containerId) {
    const cleared = this.plugin.store.clearContainerContents(containerId);
    if (cleared) {
      this.clearCardSelection();
      this.plugin.commit();
      const kind = this.plugin.store.get(containerId)?.kind;
      new Notice(uiText("ui.cleared-notes-and-attachments-were-preserved", {0: uiText(kind === 'node' ? 'collections.groupLabel' : 'collections.collectionLabel')}));
    }
  }

  // Same actions are available from the selection bar and a right-click on
  // any selected card, including when only one card is selected.
  showSelectedCardMenu(event) {
    if(this.selectedWeblinksOnly()) {
      const paths=this.selectedPathsInView();
      this.showActionMenu(event,[
        ...(paths.length === 1 ? [{title:uiText('weblink.edit'),icon:'pencil',
          run:()=>this.plugin.editWeblink(this.app.vault.getAbstractFileByPath(paths[0]))}] : []),
        {title:paths.length===1?uiText("ui.edit-properties"):uiText("ui.working-on-properties-together"),icon:'list-checks',
          run:()=>this.editSelectedProperties()},
        {title:paths.length===1?uiText("ui.move-web-link-to-trash"):uiText("ui.move-web-links-to-the-trash"),icon:'trash-2',
          run:()=>new VnWeblinkTrashModal(this.app,this.plugin,paths).open()},
        ...(this.removalPlan(paths).removable.length ? [
          {title:uiText("ui.remove-from-collection"),icon:'unlink',run:()=>this.confirmRemoveSelectedLinks()}] : []),
        {separator:true},
        {title:uiText("ui.clear-selection"),icon:'x',run:()=>this.clearCardSelection()},
      ],{context:true,x:event.clientX,y:event.clientY});
      return;
    }
    if(this.selectedPathsInView().some(path=>this.plugin.previews.cache.get(path)?.weblink)) {
      this.showActionMenu(event,[
        {title:uiText("ui.edit-properties"),icon:'list-checks',run:()=>this.editSelectedProperties()},
        ...(this.removalPlan(this.selectedPathsInView()).removable.length ? [
          {title:uiText("ui.remove-from-collection"),icon:'unlink',run:()=>this.confirmRemoveSelectedLinks()}]:[]),
        {title:uiText("ui.clear-selection"),icon:'x',run:()=>this.clearCardSelection()}
      ],{context:true,x:event.clientX,y:event.clientY});
      return;
    }
    this.showActionMenu(event, [
      ...(this.selectedPathsInView().length === 1 ? [{ title: uiText("ui.note-information"), icon: 'info',
        run: () => this.showCardInfo(this.selectedPathsInView()[0], this.selectionContainerId) }] : []),
      ...(this.selectedPathsInView().length === 1 ? (()=>{
        const path=this.selectedPathsInView()[0];
        const collectionId=this.selectionContainerId;
        const file=this.app.vault.getAbstractFileByPath(path);
        const hasCover=!!noteCoverProperty(file?this.app.metadataCache.getFileCache(file)?.frontmatter:null)?.value;
        return [
          { title: uiText('collections.renameNote'), icon: 'pencil', run: () => this.plugin.promptNoteRename(file) },
          { title: uiText('collections.duplicateNote'), icon: 'copy-plus',
            run: () => this.plugin.duplicateNote(path, collectionId) },
          { title: hasCover?uiText("ui.modify-the-thumbnail"):uiText("ui.preparation-of-the-preview"), icon: 'image-plus',
            run: () => new NoteCoverModal(this.app,this.plugin,path).open() },
          ...(hasCover?[{ title:uiText("ui.remove-cover-image"),icon:'image-off',run:()=>
            writeNoteCover(this.app,this.plugin,path,null).then(()=>new Notice(uiText("ui.cover-image-unassigned-safe-cleanup-was-checked")))
              .catch(error=>new Notice(error?.message||String(error),10000)) }]:[]),
        ];
      })():[]),
      { title: uiText('collections.copyNotesToFolder'), icon: 'copy', run: () => this.copySelectedNotesToFolder() },
      ...(this.canEditSelectedLinks() ? [
        { title: uiText('collections.linkToCollection'), icon: 'link', run: () => this.duplicateSelectedLinks() },
      ] : []),
      { title: this.selectedPathsInView().length === 1 ? uiText("ui.edit-properties") : uiText("ui.working-on-properties-together"), icon: 'list-checks', run: () => this.editSelectedProperties() },
      { title: this.selectedPathsInView().length === 1 ? uiText("ui.move-note") : uiText("ui.moving-notes"), icon: 'folder-input', run: () => this.moveSelectedFiles() },
      { title: this.selectedPathsInView().length===1?uiText("ui.delete-note-2"):uiText("ui.delete-notes"), icon: 'trash-2',run:()=>this.trashSelectedFiles() },
      ...(this.selectedPathsInView().length === 1 ? [{ title: uiText("ui.check-attachments"), icon: 'image', run: () => this.inspectCardAssets(this.selectedPathsInView()[0]) }] : []),
      ...(this.removalPlan(this.selectedPathsInView()).removable.length ? [
        { title: this.selectedPathsInView().length === 1 ? uiText("ui.remove-from-collection") : uiText("ui.remove-from-collection"),
          icon: 'unlink', run: () => this.confirmRemoveSelectedLinks() },
      ] : []),
      { separator: true },
      { title: uiText("ui.clear-selection"), icon: 'x', run: () => this.clearCardSelection() },
    ], { context: true, x: event.clientX, y: event.clientY });
  }

  // Keep the search input and its caret stable during normal typing: filtering
  // only toggles visibility of existing cards, never rebuilds their DOM/images.
  setCardSearchOpen(open) {
    this.cardSearchOpen = !!open;
    if (!open) this.cardSearchQuery = '';
    this.renderCardSearchControls();
    this.applyCardSearch();
    if (open) this.cardSearchInput?.focus({ preventScroll: true });
  }

  renderCardSearchControls() {
    if (!this.cardSearchHost) return;
    const current = this.plugin.store.get(this.plugin.store.data.selectedId);
    const enabled = current?.kind === 'collection';
    this.cardSearchHost.hidden = !enabled || !this.cardSearchOpen;
    this.cardSearchButton?.setAttribute('aria-expanded', String(enabled && this.cardSearchOpen));
    this.cardSearchButton?.classList.toggle('is-active', !!enabled && this.cardSearchOpen);
    this.cardSearchHost.replaceChildren();
    this.cardSearchInput = null;
    this.cardSearchResultCount = null;
    this.cardSearchEmpty = null;
    if (!enabled || !this.cardSearchOpen) return;
    const row = el('div', 'ovn-preview-search-row');
    const input = el('input', 'ovn-preview-search-input');
    input.type = 'search';
    input.placeholder = uiText("ui.search-note-cards");
    input.setAttribute('aria-label', uiText("ui.search-note-cards-in-the-current-collection"));
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = this.cardSearchQuery;
    this.cardSearchInput = input;
    input.addEventListener('input', () => {
      this.cardSearchQuery = input.value;
      if (this.selectedCardPaths.size) this.clearCardSelection();
      this.applyCardSearch();
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (input.value) {
        input.value = '';
        this.cardSearchQuery = '';
        if (this.selectedCardPaths.size) this.clearCardSelection();
        this.applyCardSearch();
      } else this.setCardSearchOpen(false);
    });
    const count = el('span', 'ovn-preview-search-count');
    count.setAttribute('aria-live', 'polite');
    this.cardSearchResultCount = count;
    const close = iconButton('x', uiText("ui.close-search"), () => this.setCardSearchOpen(false), 'ovn-preview-search-close');
    row.append(input, count, close);
    this.cardSearchHost.append(row);
  }

  applyCardSearch() {
    const grid = this.cardsEl?.querySelector('.ovn-preview-grid');
    if (!grid) return;
    const words = this.cardSearchOpen ? vnPreviewSearchWords(this.cardSearchQuery) : [];
    const cards = grid.querySelectorAll(':scope > .ovn-card');
    let shown = 0;
    for (const card of cards) {
      const title = card.querySelector('.ovn-card-title, .ovn-base-name')?.textContent || '';
      const excerpt = card.querySelector('.ovn-card-excerpt, .ovn-weblink-domain')?.textContent || '';
      const searchable = words.length ? vnPreviewSearchWords(`${title} ${excerpt}`) : [];
      const matches = words.every(word => searchable.some(token => token.startsWith(word)));
      if (card.hidden === matches) card.hidden = !matches;
      if (matches) shown++;
    }
    if (this.selectionMode) this.updateCardSelectionUI();
    if (this.cardSearchResultCount) {
      const label = uiText("ui.from-2", [shown, cards.length]);
      if (this.cardSearchResultCount.textContent !== label) this.cardSearchResultCount.textContent = label;
    }
    if (this.cardSearchOpen) {
      if (!this.cardSearchEmpty) {
        this.cardSearchEmpty = el('div', 'ovn-preview-search-empty', uiText("ui.no-suitable-preview-cards-were-found"));
        grid.after(this.cardSearchEmpty);
      }
      this.cardSearchEmpty.hidden = !words.length || shown !== 0;
    } else this.cardSearchEmpty?.remove();
  }

  cancelCardPreviewWrites() {
    if (this.cardPreviewWriteFrame !== null) cancelAnimationFrame(this.cardPreviewWriteFrame);
    this.cardPreviewWriteFrame = null;
    this.cardPreviewWrites = [];
  }

  queueCardPreviewWrite(sequence, apply) {
    if (sequence !== this.renderSequence) return;
    this.cardPreviewWrites.push({ sequence, apply });
    if (this.cardPreviewWriteFrame !== null) return;
    this.cardPreviewWriteFrame = requestAnimationFrame(() => {
      this.cardPreviewWriteFrame = null;
      const writes = this.cardPreviewWrites.splice(0);
      let replaced = false;
      for (const write of writes) {
        if (write.sequence !== this.renderSequence) continue;
        try { replaced = write.apply() || replaced; }
        catch (error) { console.warn('[Visual Navigator] Preview error:', error); }
      }
      // One search/selection refresh after the whole batch, not per card.
      if (replaced || (this.cardSearchOpen && this.cardSearchQuery.trim())) this.applyCardSearch();
      if (replaced) this.updateCardSelectionUI();
    });
  }

  renderCurrentContainerHeader(current) {
    this.currentContainerHeader.replaceChildren();
    this.currentContainerHeader.hidden = !current;
    if (!current) return;
    const title = virtualContainerPath(this.plugin.store, current.id) || current.name;
    this.currentContainerHeader.append(el('strong','ovn-current-container-title',title));
  }

  renderCards() {
    this.cancelCardPreviewWrites();
    if (this.modifiedPreviewTimer) clearTimeout(this.modifiedPreviewTimer);
    this.modifiedPreviewTimer = null;
    this.modifiedPreviewPaths.clear();
    this.modifiedPreviewGeneration.clear();
    if (!this.cardsEl) return;
    // Build the card contents outside the document. Replacing the live card
    // tree only once avoids invalidating styles for each intermediate append.
    const previousInput = this.cardSearchInput;
    const restoreSearchFocus = !!previousInput && previousInput === previousInput.ownerDocument.activeElement;
    const caretStart = restoreSearchFocus ? previousInput.selectionStart : null;
    const caretEnd = restoreSearchFocus ? previousInput.selectionEnd : null;
    const liveCardsEl = this.cardsEl;
    const stagedCardsEl = liveCardsEl.cloneNode(false);
    this.cardsEl = stagedCardsEl;
    try {
      this.renderCardsContent();
    } finally {
      this.cardsEl = liveCardsEl;
      const current = this.plugin.store.get(this.plugin.store.data.selectedId);
      if (current?.kind === 'collection') liveCardsEl.dataset.ovnLinkTarget = current.id;
      else delete liveCardsEl.dataset.ovnLinkTarget;
      liveCardsEl.replaceChildren(...stagedCardsEl.childNodes);
      this.applyCardSearch();
      if (restoreSearchFocus && this.cardSearchInput?.isConnected) {
        this.cardSearchInput.focus({ preventScroll: true });
        if (caretStart != null && caretEnd != null) this.cardSearchInput.setSelectionRange(caretStart, caretEnd);
      }
    }
  }

  makeWeblinkCard(file, info, collection) {
    const card = el('div', 'ovn-card ovn-base-card ovn-weblink-card');
    card.dataset.notePath = file.path;
    card.draggable = false;
    card.classList.toggle('is-multiselected', this.selectedCardPaths.has(file.path));
    card.setAttribute('aria-pressed', String(this.selectedCardPaths.has(file.path)));
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', uiText("ui.open-web-link", {0: (file.basename)}));
    const selectionIndicator=el('span','ovn-card-selection-indicator');
    selectionIndicator.setAttribute('aria-hidden','true');
    setIcon(selectionIndicator,'check');
    card.append(selectionIndicator);
    const glyph = el('span', 'ovn-base-symbol');
    setIcon(glyph, 'globe');
    glyph.setAttribute('aria-hidden', 'true');
    const labels = el('div','ovn-weblink-labels');
    labels.append(formatTitle(el('span','ovn-base-name'),file.basename),
      el('span','ovn-weblink-domain',info.domain));
    if (info.description)
      labels.append(el('span','ovn-card-excerpt ovn-weblink-description',info.description));
    labels.append(createCardDetails(this.app,file,collection));
    card.append(glyph, labels);
    const open = () => this.plugin.openWeblink(file, info);
    card.addEventListener('click', event => {
      if(event.defaultPrevented)return;
      if(this.selectionMode || event.metaKey || event.ctrlKey || event.shiftKey){
        event.preventDefault();this.selectCard(file.path,event);return;
      }
      if(this.selectedCardPaths.size)this.clearCardSelection();
      open();
    });
    card.addEventListener('keydown', event => {
      if(event.key==='Enter'||event.key===' '){
        event.preventDefault();
        if(this.selectionMode || event.metaKey || event.ctrlKey || event.shiftKey)
          this.selectCard(file.path,event);
        else { if(this.selectedCardPaths.size)this.clearCardSelection();open(); }
      }
    });
    card.addEventListener('contextmenu', event => {
      event.preventDefault();
      if(this.selectedCardPaths.has(file.path)){this.showSelectedCardMenu(event);return;}
      this.showWeblinkMenu(event, file, info, collection);
    });
    return card;
  }

  showWeblinkMenu(event, file, info, collection) {
    const active = collection && collection.kind === 'collection';
    this.showActionMenu(event, [
      {title:uiText("ui.open-web-link-2"), icon:'globe',run:() => this.plugin.openWeblink(file,info)},
      ...(!vnIsMobile() ? [{title:uiText("ui.open-website-in-dialog"),icon:'panel-top',
        run:() => this.plugin.openWeblink(file,info,'modal')},
        {title:uiText("ui.open-website-in-tab"),icon:'external-link',
        run:() => this.plugin.openWeblink(file,info,'tab')}] : []),
      {title:uiText('weblink.edit'),icon:'pencil',run:() => this.plugin.editWeblink(file)},
      {title:uiText("ui.edit-web-link-file"),icon:'file-edit',run:() => this.plugin.openNote(file)},
      {title:uiText("ui.edit-properties"),icon:'list-checks',run:() => this.editCardProperties(file.path)},
      {title:uiText("ui.move-web-link-to-trash"),icon:'trash-2',
        run:()=>new VnWeblinkTrashModal(this.app,this.plugin,[file.path]).open()},
      ...(active ? [
        {title:uiText("ui.move-card-up"),icon:'arrow-up',
          disabled: normalizeSort(collection.sort).mode !== 'manual',
          run:() => {
            const files = sortCollectionCards(resolveCollectionNotes(collection,this.app.vault,
              new Map(),this.app.metadataCache,new Map(),this.plugin.store.data.propertyExcludedFolders,vnCategoryApi(this.app)).files,collection);
            const index = files.findIndex(item => item.path === file.path);
            if (index > 0 && this.plugin.store.moveNote(collection.id,file.path,files[index-1].path,false,files.map(item => item.path))) this.plugin.commit();
          }},
        {title:uiText("ui.move-card-down"),icon:'arrow-down',
          disabled: normalizeSort(collection.sort).mode !== 'manual',
          run:() => {
            const files = sortCollectionCards(resolveCollectionNotes(collection,this.app.vault,
              new Map(),this.app.metadataCache,new Map(),this.plugin.store.data.propertyExcludedFolders,vnCategoryApi(this.app)).files,collection);
            const index = files.findIndex(item => item.path === file.path);
            if (index >= 0 && index < files.length - 1 && this.plugin.store.moveNote(collection.id,file.path,files[index+1].path,true,files.map(item => item.path))) this.plugin.commit();
          }},
        {separator:true},
        {title:uiText("ui.remove-from-collection"),icon:'unlink',disabled:!vnManualCollection(collection)||!collection.source.paths.includes(file.path),
          run:() => this.removeCardLinks([file.path],collection.id)}] : []),
    ], {context:true,x:event.clientX,y:event.clientY});
  }

  createSelectionToolbar(){
    const selectionBar = el('div', 'ovn-selection-toolbar');
    selectionBar.hidden = true;
    selectionBar.setAttribute('role', 'group');
    selectionBar.setAttribute('aria-label', uiText("ui.selected-note-links"));
    this.selectionCounter = el('strong', 'ovn-selection-count');
    const selectionActions = el('div', 'ovn-selection-actions');
    const selectAll = el('button', 'ovn-selection-action ovn-select-all-action', uiText("ui.select-all"));
    selectAll.type = 'button';
    selectAll.addEventListener('click', () => {
      if (selectAll.getAttribute('aria-disabled') === 'true') return;
      this.selectAllVisibleCards();
    });
    this.selectionAllButton = selectAll;
    const link = el('button', 'ovn-selection-action ovn-batch-action', uiText('collections.linkToCollection'));
    link.type = 'button';
    link.dataset.ovnType = 'note-only';
    this.linkSelectedButton = link;
    link.addEventListener('click', () => {
      if (link.hidden || link.getAttribute('aria-disabled') === 'true') return;
      this.duplicateSelectedLinks();
    });
    const copy = el('button', 'ovn-selection-action ovn-batch-action', uiText('collections.copyNotesToFolder'));
    copy.type = 'button';
    copy.dataset.ovnType = 'note-only';
    copy.addEventListener('click', () => {
      if (copy.getAttribute('aria-disabled') !== 'true') this.copySelectedNotesToFolder();
    });
    const properties = el('button', 'ovn-selection-action', uiText("ui.edit-properties"));
    properties.type = 'button';
    properties.classList.add('ovn-batch-action');properties.dataset.ovnType='markdown-properties';
    properties.addEventListener('click', () => {
      if (properties.getAttribute('aria-disabled') === 'true') return;
      this.editSelectedProperties();
    });
    const moveFiles = el('button', 'ovn-selection-action', uiText("ui.move-notes"));
    moveFiles.type = 'button';
    moveFiles.classList.add('ovn-batch-action');moveFiles.dataset.ovnType='note-only';
    moveFiles.addEventListener('click', () => {
      if (moveFiles.getAttribute('aria-disabled') === 'true') return;
      this.moveSelectedFiles();
    });
    const trashWeblinks=el('button','ovn-selection-action ovn-batch-action ovn-trash-weblinks',uiText("ui.move-web-links-to-the-trash"));
    trashWeblinks.type='button';trashWeblinks.hidden=true;
    trashWeblinks.addEventListener('click',()=>{
      if(trashWeblinks.getAttribute('aria-disabled')==='true'||!this.selectedWeblinksOnly())return;
      new VnWeblinkTrashModal(this.app,this.plugin,this.selectedPathsInView()).open();
    });
    this.weblinkTrashButton=trashWeblinks;
    const trashNotes=el('button','ovn-selection-action ovn-batch-action ovn-trash-notes',uiText("ui.delete-notes"));trashNotes.type='button';trashNotes.dataset.ovnType='note-only';trashNotes.addEventListener('click',()=>{if(trashNotes.getAttribute('aria-disabled')!=='true')this.trashSelectedFiles();});this.notesTrashButton=trashNotes;
    const remove = el('button', 'ovn-selection-action', uiText("ui.remove-from-collection"));
    remove.type = 'button';
    this.removeSelectedButton = remove;
    remove.classList.add('ovn-batch-action');remove.dataset.ovnManualOnly='true';
    remove.addEventListener('click', () => {
      if (remove.getAttribute('aria-disabled') === 'true') return;
      this.confirmRemoveSelectedLinks();
    });
    const clear = el('button', 'ovn-selection-action', uiText("ui.clear-selection"));
    clear.type = 'button';
    clear.addEventListener('click', () => this.clearCardSelection());
    selectionActions.append(selectAll);
    selectionActions.append(copy, link);
    selectionActions.append(properties, moveFiles,trashWeblinks,trashNotes);
    selectionActions.append(remove);
    const close=el('button','ovn-selection-action ovn-selection-close',uiText("dialog.close"));close.type='button';close.onclick=()=>this.setSelectionMode(false);
    selectionActions.append(clear,close);
    this.selectionCounter.setAttribute('aria-live','polite');
    if(vnIsMobile()){
      selectionActions.hidden=true;
      const actions=el('button','ovn-selection-action ovn-selection-open-actions',uiText("ui.actions"));actions.type='button';
      actions.setAttribute('aria-haspopup','menu');
      actions.addEventListener('click',event=>{
        const entries=[...selectionActions.querySelectorAll('button')].filter(button=>!button.hidden&&button!==close)
          .map(button=>({title:button.textContent,disabled:button.getAttribute('aria-disabled')==='true'||button.disabled,run:()=>button.click()}));
        this.showActionMenu(event,entries,{selection:true});
      });
      const exit=iconButton('x',uiText("ui.complete-selection"),()=>this.setSelectionMode(false),'ovn-selection-exit');
      selectionBar.append(this.selectionCounter,actions,exit,selectionActions);
    }else selectionBar.append(this.selectionCounter, selectionActions);
    this.selectionToolbar = selectionBar;
    this.selectionHost.append(selectionBar);
  }

  renderCardsContent() {
    this.delayedTooltips?.hide();
    this.closeActionMenu();
    this.closeSectionInfo();
    this.finishCardDrag();
    this.cardDropLine = null;
    this.selectionToolbar = null;
    this.linkSelectedButton = null;
    this.removeSelectedButton = null;
    this.weblinkTrashButton = null;
    this.selectionCounter = null;
    this.selectionModeButton = null;
    this.selectionAllButton = null;
    this.selectionModeLabel = null;
    this.selectionHost.replaceChildren();
    this.visibleCardPaths = [];
    const seq = ++this.renderSequence;
    this.cardHeader.replaceChildren();
    this.cardsEl.replaceChildren();
    const current = this.plugin.store.get(this.plugin.store.data.selectedId);
    const searchContextId = current?.id || null;
    if (this.cardSearchContextId !== searchContextId) {
      this.cardSearchContextId = searchContextId;
      this.cardSearchQuery = '';
    }
    if (this.selectionContainerId !== current?.id) {
      this.selectedCardPaths.clear();
      this.selectionAnchorPath = null;
      this.selectionMode = false;
      this.selectionContainerId = current?.id || null;
    }
    // This heading never changes when a different container is selected.
    const heading = el('strong', 'ovn-section-title', uiText("ui.notes-6"));
    heading.id = this.cardsTitleId;
    const cardsHeadingGroup = el('div', 'vn-vtn-section-info-title-group');
    cardsHeadingGroup.append(heading, makeSectionInfoButton(uiText("ui.notes-6"), (button) => this.showSectionInfo(button, uiText("ui.notes-6"), [
      uiText("ui.here-the-contents-of-the-selected-collection"),
      uiText("ui.clicking-on-a-preview-card-opens-the"),
      uiText("ui.sorting-multiple-selection-and-removing-preview-cards"),
      uiText("ui.the-move-note-action-on-the-other")
    ])));
    this.cardHeader.append(cardsHeadingGroup);
    const mobilePrimary=vnIsMobile()?el('div','ovn-mobile-card-primary-row'):null;
    if(mobilePrimary){mobilePrimary.append(vnMobileBackButton(this.plugin,this.leaf));this.cardHeader.prepend(mobilePrimary);}
    this.renderCurrentContainerHeader(current);
    const collection = current?.kind === 'collection' ? current : null;
    const tools = el('div', 'ovn-card-toolbar');
    const targetCollectionId=collection?.id??null;
    const newNote=el('button','ovn-icon-button ovn-new-note-button',uiText("ui.new-note"));newNote.type='button';newNote.addEventListener('click',()=>new NewNoteModal(this.app,this.plugin,targetCollectionId).open());tools.append(newNote);
    this.cardSearchButton = null;
    if (collection) {
      this.cardSearchButton = iconButton('search', uiText("ui.search-for-preview-cards"), () =>
        this.setCardSearchOpen(!this.cardSearchOpen), 'ovn-preview-search-toggle');
      tools.append(this.cardSearchButton);
    }
    if (collection) {
      const sortButton = iconButton('arrow-up-down', uiText("ui.sort-preview-cards"), (event) => this.showSortMenu(event, collection), 'ovn-sort-button');
      const selectButton = iconButton('check-square', uiText("ui.choose-several"), () => this.setSelectionMode(!this.selectionMode), 'ovn-select-button');
      selectButton.setAttribute('aria-pressed', String(this.selectionMode));
      this.selectionModeButton = selectButton;
      tools.append(selectButton);
      // Bestehende Sortier- und Auswahlaktionen bleiben zwischen den Direktzugriffen.
      tools.insertBefore(sortButton,newNote.nextSibling);
    }
    // Dedicated creation actions remain available without a collection.
    // The container-specific actions only appear for a selected content container.

    if(vnIsMobile())tools.append(iconButton('ellipsis',uiText("ui.other-preview-actions"),event=>{const anchor={currentTarget:event.currentTarget,clientX:event.clientX,clientY:event.clientY};this.showActionMenu(event,[
      ...(collection&&!collectionFolderSources(collection).length&&!collectionPropertyFilters(collection).length&&collectionPoolMode(collection)!=='vault'?[{title:uiText("ui.link-existing-note"),icon:'link',run:()=>new NotePicker(this.app,this.plugin,collection.id).open()}]:[]),
      ...(collection?.source?.paths.length?[{title:uiText("ui.manage-links"),icon:'link',run:()=>new NotePicker(this.app,this.plugin,collection.id,true).open()}]:[]),
      ...(vnIsMobile()?[{title:this.plugin.store.data.mobileTwoColumns?uiText("ui.a-preview-column"):uiText("ui.two-preview-columns"),icon:'columns-2',run:async()=>{const old=this.plugin.store.data.mobileTwoColumns;this.plugin.store.data.mobileTwoColumns=!old;this.plugin.applyCardSizingToViews();try{await this.plugin.persist(true);}catch(_){this.plugin.store.data.mobileTwoColumns=old;this.plugin.applyCardSizingToViews();new Notice(uiText("ui.could-not-save-the-card-layout"));}}}]:[]),
      ...(vnIsMobile()?[{title:this.plugin.store.data.mobileHideNavbarInNavigator!==false?uiText("ui.show-obsidian-toolbar"):uiText("ui.hide-obsidian-toolbar"),icon:'panel-bottom',run:()=>vnSetMobileNavigationHidden(this.plugin,this.plugin.store.data.mobileHideNavbarInNavigator===false)}]:[]),
      {title:uiText("ui.about-notes"),icon:'info',run:()=>cardsHeadingGroup.querySelector('.vn-vtn-section-info-trigger').click()}
    ]);},'ovn-preview-more'));
    tools.append(iconButton('globe',uiText("ui.new-web-link"),()=>new NewWeblinkModal(this.app,this.plugin,targetCollectionId).open(),'ovn-new-weblink-button'));
    const more=tools.querySelector('.ovn-preview-more');if(more)tools.append(more);
    this.cardHeader.append(tools);
    if(mobilePrimary)mobilePrimary.append(newNote);
    this.renderCardDisplayControls();
    this.renderCardSearchControls();
    if (!current) {
      const hasCollections=this.plugin.store.data.containers.some(item=>item.kind==='collection');
      const empty = this.renderEmpty(uiText(hasCollections ? 'collections.selectCollection' : 'collections.createCollectionHint'));
      if(!hasCollections){
        const button=el('button','mod-cta',uiText("ui.create-the-first-collection"));
        button.onclick=()=>this.createContainer('collection',null);
        empty.append(button);
      }
      return;
    }
    if (current.kind === 'node') {
      const subtree = this.plugin.store.subtreeIds(current.id);
      const containsCollection = this.plugin.store.data.containers.some(item =>
        item.kind === 'collection' && subtree.has(item.id));
      this.renderEmpty(uiText(containsCollection ? 'collections.groupWithCollection' : 'collections.emptyGroup'));
      return;
    }

    const { files: resolvedFiles, missingFolders, poolCount } = resolveCollectionNotes(current, this.app.vault, new Map(), this.app.metadataCache, new Map(), this.plugin.store.data.propertyExcludedFolders, vnCategoryApi(this.app));
    const files=vnIsMobile()?resolvedFiles.filter(file=>!vnVtnIsBaseFile(file)):resolvedFiles;
    const unavailable = current.source.paths.filter(path => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return !(file instanceof TFile && ['md','base'].includes(file.extension.toLowerCase()));
    }).length;
    this.refreshCardSortDates(files, current);
    const modifiedTimes = this.cardModifiedTimes(files);
    const orderedFiles = sortCollectionCards(files, current, modifiedTimes);
    this.visibleCardPaths = orderedFiles.filter(file => file.extension.toLowerCase() === 'md').map(file => file.path);
    this.renderedCardMtimes = new Map(orderedFiles.map(file => [file.path, modifiedTimes.get(file.path) ?? file.stat.mtime]));
    const present = new Set(this.visibleCardPaths);
    for (const path of this.selectedCardPaths) if (!present.has(path)) this.selectedCardPaths.delete(path);
    if (!present.has(this.selectionAnchorPath)) this.selectionAnchorPath = null;

    this.createSelectionToolbar();
    if (unavailable > 0) {
      const note = el('div', 'ovn-missing-links');
      note.append(el('span', '', uiText(unavailable === 1 ? 'collections.brokenLink' : 'collections.brokenLinks', {count: unavailable})));
      const manage = el('button', '', uiText("ui.check-and-repair"));
      manage.type = 'button';
      manage.addEventListener('click', () => new MissingLinksModal(this.app, this.plugin, current.id).open());
      note.append(manage);
      this.cardsEl.append(note);
    }
    if (missingFolders.length) {
      const warning = el('div','ovn-missing-links');
      warning.append(el('span', '', uiText(missingFolders.length === 1 ? 'collections.missingFolder' : 'collections.missingFolders', {
        count: missingFolders.length,
        paths: missingFolders.map(path => path || 'Vault').join(', '),
      })));
      warning.append(el('span', '', uiText("ui.check-assigned-folders-via-assign-folders")));
      this.cardsEl.append(warning);
    }
    if (files.length === 0) {
      if(vnIsMobile()&&resolvedFiles.length){
        this.renderEmpty(uiText('collections.desktopOnly'));
        return;
      }
      this.renderEmpty(collectionEmptyHint(current, {
        unavailable, missingFolders, poolCount,
      }, this.app.vault, this.app.metadataCache, this.plugin.store.data.propertyExcludedFolders, vnCategoryApi(this.app)));
      return;
    }
    const grid = el('div', 'ovn-grid ovn-preview-grid');
    this.cardsEl.append(grid);
    const jobs = [];
    for (const file of orderedFiles) {
      const webPreview = this.plugin.previews.cache.get(file.path);
      if (file.extension.toLowerCase() === 'md' && webPreview?.mtime === file.stat.mtime && webPreview.weblink) {
        grid.append(this.makeWeblinkCard(file,webPreview.weblink,current));
        continue;
      }
      if (vnVtnIsBaseFile(file)) {
        const card = el('div', 'ovn-card ovn-base-card');
        card.dataset.notePath = file.path;
        card.draggable = false;
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', uiText("ui.open-base", {0: (file.basename)}));
        const glyph = el('span', 'ovn-base-symbol');
        setIcon(glyph, 'table-2');
        glyph.setAttribute('aria-hidden','true');
        const label = formatTitle(el('span','ovn-base-name'),file.basename);
        card.append(glyph,label);
        const openBase = () => { void this.plugin.openBase(file); };
        card.addEventListener('click', event => {
          if (event.defaultPrevented) return;
          openBase();
        });
        card.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault(); openBase();
          }
        });
        card.addEventListener('contextmenu', event => {
          event.preventDefault();
          this.showActionMenu(event, [
            { title: uiText("ui.open-base-2"), icon: 'external-link', run: openBase },
            { title: uiText("ui.remove-from-collection"), icon: 'unlink',
              run: () => this.removeCardLinks([file.path], current.id) },
          ], {context:true,x:event.clientX,y:event.clientY});
        });
        grid.append(card);
        continue;
      }
      const card = el('div', 'ovn-card');
      // Cards may be reordered individually within their own collection,
      // never transferred (individually or as a batch) to another collection.
      card.draggable = !this.selectionMode || this.selectedCardPaths.has(file.path) && this.selectedCardPaths.size <= 1;
      card.dataset.notePath = file.path;
      card.dataset.ovnSortable = 'true';
      card.classList.toggle('is-multiselected', this.selectedCardPaths.has(file.path));
      card.setAttribute('aria-pressed', String(this.selectedCardPaths.has(file.path)));
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      // Visual selection control is decorative; the entire card remains the hit target.
      const selectionIndicator = el('span', 'ovn-card-selection-indicator');
      selectionIndicator.setAttribute('aria-hidden', 'true');
      setIcon(selectionIndicator, 'check');
      const thumb = el('div', 'ovn-thumb');
      const glyph = el('span', 'ovn-image-placeholder');
      setIcon(glyph, 'file-text');
      thumb.append(glyph);
      const body = el('div', 'ovn-card-body');
      const cardTitle = formatTitle(el('div', 'ovn-card-title'),file.basename);
      cardTitle.id = `ovn-card-title-${makeId()}`;
      card.setAttribute('aria-labelledby', cardTitle.id);
      body.append(cardTitle);
      const teaser = el('div', 'ovn-card-excerpt', uiText("ui.text-preview-is-loaded"));
      body.append(teaser);
      body.append(createCardDetails(this.app,file,current));
      card.append(thumb, body, selectionIndicator);
      card.addEventListener('dragstart', (event) => {
        if (event.button !== 0 && event.button !== undefined ||
            (this.selectionMode && !this.selectedCardPaths.has(file.path)) ||
            (this.selectedCardPaths.size && !this.selectedCardPaths.has(file.path))) {
          event.preventDefault(); return;
        }
        const paths = this.selectedCardPaths.has(file.path) ? this.selectedPathsInView() : [file.path];
        if (paths.length !== 1) { event.preventDefault(); return; }
        const label = file.basename;
        const ghost = compactCardDragImage(this.contentEl.ownerDocument, label);
        this.cardDragState = { path: file.path, paths, collectionId: current.id,
          targetPath: null, after: false, axis: null, ghost, source: card, grid };
        if (!vnIsMobile()) this.startCardDragScrolling(this.cardDragState);
        card.classList.add('is-dragging');
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', `visual-navigator:${current.id}:${file.path}`);
          if (ghost) event.dataTransfer.setDragImage(ghost, 15, 20);
        }
        event.stopPropagation();
      });
      card.addEventListener('dragover', (event) => {
        const state = this.cardDragState;
        if (!state || state.collectionId !== current.id || state.paths.length !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        this.clearContainerDropTarget();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        this.updateCardDragTarget(card, grid, event.clientX, event.clientY);
      });
      card.addEventListener('drop', (event) => {
        const state = this.cardDragState;
        if (!state || state.collectionId !== current.id || state.paths.length !== 1 || state.path === file.path) return;
        event.preventDefault();
        event.stopPropagation();
        // Derive the final hit direction from the drop itself as well.
        const rect = card.getBoundingClientRect();
        const after = vnCardDropAfter(rect, event.clientX, event.clientY, this.activeCardColumns || 1);
        const movingPath = state.path;
        this.finishCardDrag();
        if (this.plugin.store.moveNote(current.id, movingPath, file.path, after, orderedFiles.map((f) => f.path))) {
          this.plugin.commit();
        }
      });
      card.addEventListener('dragend', () => {
        if (this.cardDragState?.source === card) this.finishCardDrag();
      });
      card.addEventListener('click', (event) => {
        if (this.cardDragState || event.defaultPrevented) return;
        if (this.selectionMode || event.metaKey || event.ctrlKey || event.shiftKey) {
          event.preventDefault();
          this.selectCard(file.path, event);
          return;
        }
        if (this.selectedCardPaths.size) this.clearCardSelection();
        void this.plugin.openWeblinkOrNote(file, this.visibleCardPaths);
      });
      card.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (this.selectionMode || event.metaKey || event.ctrlKey || event.shiftKey) this.selectCard(file.path, event);
          else { if (this.selectedCardPaths.size) this.clearCardSelection(); void this.plugin.openWeblinkOrNote(file, this.visibleCardPaths); }
        }
      });
      card.addEventListener('contextmenu', async (event) => {
        event.preventDefault();
        let classified;
        try { classified = await this.plugin.previews.preview(file); }
        catch (_) { new Notice(uiText("ui.could-not-read-the-file")); return; }
        if (seq !== this.renderSequence || !card.isConnected) return;
        if (this.selectedCardPaths.has(file.path)) {
          this.showSelectedCardMenu(event);
          return;
        }
        if (classified.weblink) {
          this.showWeblinkMenu(event,file,classified.weblink,current);
          return;
        }
        const mobile = vnIsMobile();
        const openDialog = { title: uiText('ui.open-in-editor-dialog'), icon: 'panel-top',
          run: () => this.plugin.openNoteInModal(file, this.visibleCardPaths, mobile ? this : null) };
        const openTab = { title: uiText('ui.open-in-tab'), icon: 'file-pen', run: () => this.plugin.openNote(file) };
        const opensInTab = !mobile && this.plugin.store.data.noteCardOpenMode === 'tab';
        this.showActionMenu(event, [
          ...(opensInTab ? [openTab, openDialog] : [openDialog, openTab]),
          { title: uiText("ui.note-information"), icon: 'info', run: () => this.showCardInfo(file.path, current.id) },
          { title: uiText("ui.edit-properties"), icon: 'list-checks', run: () => this.editCardProperties(file.path) },
          { title: uiText('collections.renameNote'), icon: 'pencil', run: () => this.plugin.promptNoteRename(file) },
          { title: uiText('collections.duplicateNote'), icon: 'copy-plus', run: () => this.plugin.duplicateNote(file.path, current.id) },
          { title: uiText("ui.move-note"), icon: 'folder-input', run: () => this.moveCardFile(file.path) },
          { title: uiText("ui.move-note-to-trash-2"), icon: 'trash-2',
            run: () => new VnNoteTrashModal(this.app,this.plugin,file.path).open() },
          { title: uiText("ui.check-attachments"), icon: 'image', run: () => this.inspectCardAssets(file.path) },
          { title: noteCoverProperty(this.app.metadataCache.getFileCache(file)?.frontmatter)?.value
              ? uiText("ui.modify-the-thumbnail") : uiText("ui.preparation-of-the-preview"),
            icon: 'image-plus', run: () => new NoteCoverModal(this.app,this.plugin,file.path).open() },
          ...(noteCoverProperty(this.app.metadataCache.getFileCache(file)?.frontmatter)?.value
            ? [{title:uiText("ui.remove-cover-image"),icon:'image-off',run:()=>
                writeNoteCover(this.app,this.plugin,file.path,null)
                  .then(()=>new Notice(uiText("ui.cover-image-unassigned-safe-cleanup-was-checked")))
                  .catch(error=>new Notice(error?.message||String(error),10000))}] : []),
          { separator: true },
          { title: uiText("ui.move-card-up"), icon: 'arrow-up', disabled: orderedFiles[0].path === file.path,
            run: () => { const pos = orderedFiles.findIndex((f) => f.path === file.path); if (pos > 0 && this.plugin.store.moveNote(current.id, file.path, orderedFiles[pos - 1].path, false, orderedFiles.map((f) => f.path))) this.plugin.commit(); } },
          { title: uiText("ui.move-card-down"), icon: 'arrow-down', disabled: orderedFiles[orderedFiles.length - 1].path === file.path,
            run: () => { const pos = orderedFiles.findIndex((f) => f.path === file.path); if (pos >= 0 && pos < orderedFiles.length - 1 && this.plugin.store.moveNote(current.id, file.path, orderedFiles[pos + 1].path, true, orderedFiles.map((f) => f.path))) this.plugin.commit(); } },
          { separator: true },
          { title: uiText('collections.linkToCollection'), icon: 'link', run: () => {
            const picker = new DuplicateNoteLinkPicker(this.app, this.plugin, current.id, file.path);
            picker.open();
          } },
          ...(this.removalPlan([file.path], current.id).removable.length ? [
            { title: uiText("ui.remove-from-collection"), icon: 'unlink',
              run: () => this.removeCardLinks([file.path], current.id) },
          ] : []),
        ], { context: true, x: event.clientX, y: event.clientY });
      });
      grid.append(card);
      const applyPreview = (preview) => {
        if (preview.weblink) {
          card.replaceWith(this.makeWeblinkCard(file, preview.weblink, current));
          return true;
        }
        teaser.textContent = preview.invalidWeblink
          ? uiText("ui.weblink-definition-invalid-please-check-web-address")
          : (preview.excerpt || uiText('collections.noTextPreview'));
        if (preview.image) vnSetCardPreviewImage(thumb, preview.image, glyph);
        return false;
      };
      if (webPreview?.mtime === file.stat.mtime) {
        // Cached previews are complete while their cards are still detached.
        applyPreview(webPreview);
      } else {
        jobs.push(async () => {
          const preview = await this.plugin.previews.preview(file);
          this.queueCardPreviewWrite(seq, () => {
            if (!card.isConnected) return false;
            return applyPreview(preview);
          });
        });
      }
    }
    this.updateCardSelectionUI();
    this.updateActiveNoteCardHighlight();
    // Limit concurrent file reads; prevent a large container from blocking the UI.
    let cursor = 0;
    for (let i = 0; i < Math.min(6, jobs.length); i++) {
      (async () => {
        while (cursor < jobs.length && seq === this.renderSequence) {
          const job = jobs[cursor++];
          try { await job(); } catch (error) { console.warn('[Visual Navigator] Preview error:', error); }
        }
      })();
    }
  }

  renderEmpty(message) {
    const empty = el('div', 'ovn-empty-cards');
    const image = el('span', 'ovn-empty-icon');
    setIcon(image, 'layout-grid');
    empty.append(image, el('p', '', message));
    this.cardsEl.append(empty);
    return empty;
  }

  cardModifiedTimes(files) {
    const dates = new Map();
    for (const file of files) {
      const cached = this.cardSortDates.get(file.path);
      if (cached && cached.observedMtime === file.stat.mtime) dates.set(file.path, cached.mtime);
    }
    return dates;
  }

  // TFile.stat may lag a received filesystem change. Read dates without writing
  // either Markdown or its timestamps. Cache only for this collection revision;
  // native writes invalidate the affected entry. Bound parallel I/O and discard
  // late answers after switching collections, editing again, or closing a view.
  refreshCardSortDates(files, current) {
    const modified = normalizeSort(current.sort).mode === 'modified';
    const context = modified ? JSON.stringify([current.id, current.name, current.source,
      current.sort, files.map(file => file.path).sort()]) : null;
    if (context !== this.cardSortDateContext) {
      this.cardSortDateContext = context;
      this.cardSortDateGeneration++;
      this.cardSortDates.clear();
    }
    const generation = this.cardSortDateGeneration;
    if (!modified || !this.app.vault.adapter?.stat || this.cardSortDateReading === generation || this.cardSortDateClosed) return;
    const pending = files.filter(file => this.cardSortDates.get(file.path)?.observedMtime !== file.stat.mtime);
    if (!pending.length) return;
    this.cardSortDateReading = generation;
    let cursor = 0;
    const valid = () => !this.cardSortDateClosed && generation === this.cardSortDateGeneration;
    const read = async () => {
      while (cursor < pending.length && valid()) {
        const file = pending[cursor++], observedMtime = file.stat.mtime;
        let mtime = observedMtime;
        try {
          const actual = await this.app.vault.adapter.stat(file.path);
          if (actual?.type === 'file' && Number.isFinite(actual.mtime)) mtime = actual.mtime;
        } catch { /* Keep the native date on a transient read failure. */ }
        if (valid() && file.stat.mtime === observedMtime) this.cardSortDates.set(file.path, {mtime, observedMtime});
      }
    };
    void Promise.all(Array.from({length: Math.min(6, pending.length)}, read)).then(() => {
      if (this.cardSortDateReading === generation) this.cardSortDateReading = null;
      if (!valid()) return;
      const selected = this.plugin.store.get(this.plugin.store.data.selectedId);
      if (!selected || selected.kind !== 'collection' || selected.id !== current.id || normalizeSort(selected.sort).mode !== 'modified') return;
      const dates = this.cardModifiedTimes(files);
      const expected = sortCollectionCards(files, current, dates).filter(file => file.extension.toLowerCase() === 'md').map(file => file.path);
      if (expected.some((path, i) => path !== this.visibleCardPaths[i]) || expected.length !== this.visibleCardPaths.length) this.schedulePreviewRefresh();
      else this.renderedCardMtimes = new Map(files.map(file => [file.path, dates.get(file.path) ?? file.stat.mtime]));
    });
  }

  // Most markdown writes (including Obsidian auto-save on note changes) do
  // not alter which notes a collection contains or the card ordering. Updating
  // the one preview avoids replacing every card and all its event listeners.
  scheduleModifiedPreview(file, actualWrite = false) {
    const current = this.plugin.store.get(this.plugin.store.data.selectedId);
    if (!current || current.kind !== 'collection') return;
    // A content write alone does not prove that YAML-filter membership changed.
    // metadataCache.changed checks membership after parsing the new frontmatter.
    // Preserve the full-render path for modified-time ordering below.
    // Non-visible notes are handled by changed (if they start matching).
    if (!this.visibleCardPaths.includes(file.path)) return;
    if (normalizeSort(current.sort).mode === 'modified') {
      if (actualWrite) {
        this.cardSortDates.delete(file.path);
        this.cardSortDateGeneration++;
      }
      // Metadata events may fire when opening notes without changing mtime.
      // In that case, the existing card order is still valid.
      const date = this.cardModifiedTimes([file]).get(file.path) ?? file.stat.mtime;
      if (actualWrite || this.renderedCardMtimes.get(file.path) !== date) this.schedulePreviewRefresh();
      return;
    }
    if (this.cardDragState) { this.deferredCardRefresh = true; return; }
    this.modifiedPreviewPaths.add(file.path);
    this.modifiedPreviewGeneration.set(file.path, (this.modifiedPreviewGeneration.get(file.path) || 0) + 1);
    if (this.modifiedPreviewTimer) clearTimeout(this.modifiedPreviewTimer);
    this.modifiedPreviewTimer = setTimeout(() => {
      this.modifiedPreviewTimer = null;
      const paths = [...this.modifiedPreviewPaths];
      this.modifiedPreviewPaths.clear();
      // A full refresh already scheduled by another event supersedes this work.
      if (this.refreshTimer) return;
      if (this.cardDragState) { this.deferredCardRefresh = true; return; }
      for (const path of paths) {
        const revision = this.modifiedPreviewGeneration.get(path);
        void this.refreshModifiedPreview(path, revision);
      }
    }, 250);
  }

  async refreshModifiedPreview(path, revision) {
    const seq = this.renderSequence;
    const card = [...this.cardsEl.querySelectorAll('.ovn-card')].find(el => el.dataset.notePath === path);
    if (!card) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      this.schedulePreviewRefresh();
      return;
    }
    let preview;
    try { preview = await this.plugin.previews.preview(file); }
    catch (error) { console.warn('[Visual Navigator] Preview error:', error); return; }
    // Ignore late results after another edit, container switch, or full render.
    if (seq !== this.renderSequence || !card.isConnected ||
        this.modifiedPreviewGeneration.get(path) !== revision) return;
    if (preview.weblink || card.classList.contains('ovn-weblink-card')) {
      this.schedulePreviewRefresh(); // Card type or URL changed.
      return;
    }
    const teaser = card.querySelector('.ovn-card-excerpt');
    const nextTeaser = preview.invalidWeblink
      ? uiText('ui.weblink-definition-invalid-please-check-web-address')
      : (preview.excerpt || uiText('collections.noTextPreview'));
    if (teaser && teaser.textContent !== nextTeaser) teaser.textContent = nextTeaser;
    if (this.cardSearchOpen && this.cardSearchQuery.trim()) this.applyCardSearch();
    // Source-labels depend on current folder/YAML provenance. Refresh only
    // this card's label if it changed, never replace the surrounding card DOM.
    const current = this.plugin.store.get(this.plugin.store.data.selectedId);
    this.refreshCardDetailsForFile(file,current);
    const thumb = card.querySelector('.ovn-thumb');
    if (!thumb) return;
    const img = thumb.querySelector('img.ovn-card-image');
    if (preview.image) {
      if (img?.getAttribute('src') !== preview.image) {
        const glyph = el('span', 'ovn-image-placeholder');
        setIcon(glyph, 'file-text');
        vnSetCardPreviewImage(thumb, preview.image, glyph);
      }
    } else if (img) {
      const glyph = el('span', 'ovn-image-placeholder');
      setIcon(glyph, 'file-text');
      thumb.replaceChildren(glyph);
    }
  }

  // Obsidian can emit changed repeatedly when *opening* an unchanged note.
  // Only membership transitions (or an unknown cache) require a full DOM render.
  // Unchanged members are refreshed individually; non-members do no card work.
  refreshCardsForMetadata(file) {
    const current = this.plugin.store.get(this.plugin.store.data.selectedId);
    if(current?.kind==='collection'&&file instanceof TFile&&file.extension.toLowerCase()==='md'&&this.visibleCardPaths.includes(file.path))this.refreshCardDetailsForFile(file,current);
    if (!current || current.kind !== 'collection' || !collectionPropertyFilters(current).length) return;
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      this.schedulePreviewRefresh();
      return;
    }
    const matches = collectionMatchesMarkdownFile(current, file, this.app.metadataCache,
      this.plugin.store.data.propertyExcludedFolders, vnCategoryApi(this.app));
    const visible = this.visibleCardPaths.includes(file.path);
    if (matches === null || matches !== visible) {
      this.schedulePreviewRefresh();
      return;
    }
    if (matches) this.scheduleModifiedPreview(file);
  }

  schedulePreviewRefresh() {
    if (this.cardDragState) { this.deferredCardRefresh = true; return; }
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.cardDragState) this.deferredCardRefresh = true;
      else this.renderCards();
    }, 250);
  }
}

// Resolve a displayed Markdown note without focusing or modifying any leaf.
// When VN itself has focus, retain the most recently active note only while
// that note is still genuinely open in an editor. Do not highlight a note when
// the user has switched to an active PDF/other non-Markdown content view.
function resolveActiveNoteCardPath(workspace, lastMarkdownPath) {
  const openPaths = (workspace.getLeavesOfType?.('markdown') || [])
    .map(leaf => leaf?.view?.file?.path)
    .filter(path => typeof path === 'string' && path.length > 0);
  const activeView = workspace.activeLeaf?.view;
  const activeType = activeView?.getViewType?.();
  if (activeType === 'markdown') return openPaths.includes(activeView?.file?.path) ? activeView.file.path : null;
  if (activeType && activeType !== VIEW_TYPE) return null;
  if (lastMarkdownPath && openPaths.includes(lastMarkdownPath)) return lastMarkdownPath;
  return openPaths.length === 1 ? openPaths[0] : null;
}


// VN 0.1.260: a native leaf registered in the SAME WorkspaceTabs as VN
// replaces the gallery behind a modal with an empty editor shell. Keep the
// editor registered (LMS needs getLeavesOfType) AND active (Obsidian can defer
// inactive CodeMirror views), but mount it in a separate, hidden tab group.
// This changes only a temporary leaf. Never detach or reparent user leaves.
function vnModalCreateRegisteredLeaf(plugin, originLeaf = null) {
  const workspace = plugin.app.workspace;
  if (vnIsMobile()) {
    // Mobile has one native tab group. Only portal a newly allocated tab;
    // never borrow, hide or detach an existing gallery or user editor.
    const existing = new Set([workspace.activeLeaf]);
    workspace.iterateAllLeaves?.(leaf => existing.add(leaf));
    for (const type of [VIEW_TYPE, 'markdown'])
      for (const leaf of workspace.getLeavesOfType?.(type) || []) existing.add(leaf);
    const parent = originLeaf?.parent?.type === 'tabs' ? originLeaf.parent
      : [...existing].find(leaf=>leaf && vnVtnPathInRoot(workspace,leaf) && leaf.parent?.type==='tabs')?.parent;
    const leaf = parent && typeof workspace.createLeafInParent==='function'
      ? workspace.createLeafInParent(parent,parent.children.length) : workspace.getLeaf('tab');
    if (!leaf || existing.has(leaf))
      throw new Error(uiText("ui.obsidian-could-not-create-a-new-mobile-editor-tab"));
    return {leaf, temporaryPane: null};
  }
  const gallery = !originLeaf && plugin.store?.data?.noteCardOpenMode === 'modal'
    ? workspace.getLeavesOfType(VIEW_TYPE).find(leaf => vnVtnPathInRoot(workspace, leaf)) : null;
  const anchor = originLeaf || gallery;
  if (!anchor) return {leaf: workspace.getLeaf('tab'), temporaryPane: null};
  const galleryPath = vnVtnPathInRoot(workspace, gallery);
  const galleryColumn = galleryPath?.[1];

  // When the normal editor column is ALREADY hidden by VN's modal-width
  // policy, a new tab there changes neither the selected gallery tab nor
  // the user's root layout. The previous editor tab remains untouched.
  const rightEditor = gallery ? vnVtnFindRightEditor(workspace,gallery) : null;
  const rightColumn = rightEditor && vnVtnPathInRoot(workspace, rightEditor)?.[1];
  const rightTabs = rightEditor?.parent;
  if (rightColumn && rightColumn !== galleryColumn &&
      rightColumn.containerEl?.style?.display === 'none' &&
      Array.isArray(rightTabs?.children) &&
      typeof workspace.createLeafInParent === 'function') {
    const leaf = workspace.createLeafInParent(rightTabs, rightTabs.children.length);
    if (leaf && leaf !== gallery && leaf.parent === rightTabs)
      return {leaf, temporaryPane: null};
    // A native insertion unexpectedly selected another group. Never keep a
    // stray leaf in the gallery or modify an existing user's leaf.
    if (leaf && leaf !== gallery) leaf.detach?.();
  }

  if (typeof workspace.createLeafBySplit !== 'function')
    throw new Error(uiText("ui.obsidian-does-not-support-a-separate-modal-editor-group"));
  const leaf = workspace.createLeafBySplit(anchor, 'vertical', false);
  const pane = leaf?.parent;
  if (!leaf || leaf === anchor || pane === anchor.parent ||
      leaf.getContainer() !== anchor.getContainer() ||
      !pane?.containerEl?.classList || !Array.isArray(pane.children) ||
      pane.children.length !== 1 || pane.children[0] !== leaf) {
    if (leaf && leaf !== anchor) leaf.detach?.();
    throw new Error(uiText("ui.the-temporary-modal-editor-group-could-not-be-safely"));
  }
  // Only the newly created one-leaf tab group is hidden. The actual leaf
  // container is subsequently moved to the modal and remains visible there.
  pane.containerEl.classList.add('ovn-modal-temporary-workspace-pane');
  return {leaf, temporaryPane: pane};
}

function vnOpenModalAtOrigin(modal) {
  const win = modal.originLeaf?.getContainer()?.win;
  if (!win || win.closed) return modal.open();
  if (!win.document.hasFocus()) win.focus();
  if (win === window.activeWindow) return modal.open();
  // Obsidian Modal.open reads the active-window globals immediately. A
  // window focus notification can arrive after this synchronous click.
  const previousWindow = window.activeWindow;
  const previousDocument = window.activeDocument;
  window.activeWindow = win;
  window.activeDocument = win.document;
  try { modal.open(); }
  finally {
    if (window.activeWindow === win && !win.document.hasFocus()) {
      window.activeWindow = previousWindow;
      window.activeDocument = previousDocument;
    }
  }
}

function vnAttachedModalOrigin(workspace, origin) {
  return origin?.containerEl?.isConnected && workspace.isAttached(origin) ? origin : null;
}

function vnModalReleaseRegisteredLeaf(layout) {
  // Call AFTER detach(), otherwise the temporary pane could flash onscreen.
  layout?.temporaryPane?.containerEl?.classList?.remove('ovn-modal-temporary-workspace-pane');
}

// VN 0.1.268: launch backdrop AND modal-window entrance on the same first
// composited frame. The native Obsidian view still initializes asynchronously.
// Its host remains transparent (but participates in layout/CodeMirror sizing)
// until the view is actually ready. The host then fades in independently;
// never flash an incomplete editor during the window entrance.
function vnModalEntrancePortal(modal) {
  const container = modal.containerEl;
  if (container?.classList?.contains?.('modal-container')) return container;
  return modal.modalEl?.closest?.('.modal-container') || null;
}
function vnModalPrimeEntrance(modal) {
  const portal = vnModalEntrancePortal(modal);
  if (!portal) return false;
  modal.entrancePortal = portal;
  // Both 300-ms animations are armed BEFORE Obsidian mounts the portal.
  // The preexisting modal animation curve itself is unchanged.
  portal.classList.add('ovn-native-modal-entry', 'ovn-native-modal-ready');
  portal.classList.remove('ovn-native-modal-content-ready');
  return true;
}
function vnModalStageEntrance(modal) {
  // This is a fallback for an Obsidian version that creates its portal lazily.
  // Never toggle existing classes during the first visible frame.
  if (modal.entrancePortal?.classList?.contains?.('ovn-native-modal-entry')) return;
  vnModalPrimeEntrance(modal);
}
function vnLightenMobileNoteBackdrop(modal) {
  if(!vnIsMobile())return;
  const backdrop=vnModalEntrancePortal(modal)?.querySelector(':scope > .modal-bg');
  if(!backdrop)return;
  // The system-bar frame follows the note surface; native opacity and
  // entrance animation remain owned by Obsidian.
  backdrop.style.setProperty('--ovn-mobile-note-backdrop-color','var(--background-primary,#fff)');
  backdrop.classList.add('ovn-mobile-note-backdrop');
}
// Apply workspace writes before measuring the embedded editor's final viewport.
function vnModalStabilizeWorkspace(modal) {
  if (modal.originLeaf || vnIsMobile()) return;
  const plugin = modal.plugin;
  if (plugin?.store?.data?.noteCardOpenMode === 'modal' &&
      typeof plugin.applyWorkspaceWidths === 'function') {
    plugin.suiteDesktopLayout?.cancelScheduled();
    try { plugin.applyWorkspaceWidths(); }
    catch (error) { console.warn('[Visual Navigator] Modal layout stabilization:', error); }
  }
}
function vnModalFinishEntrance(modal, stabilize = true) {
  if (modal.closed || !modal.entrancePortal) return;
  if (stabilize) vnModalStabilizeWorkspace(modal);
  const portal = modal.entrancePortal;
  if (portal.isConnected) portal.classList.add('ovn-native-modal-content-ready');
}

// Two animation frames leave one browser rendering opportunity between VN's
// writes and the host's geometry reads. A single rAF still runs before layout.
// Native Obsidian code may itself force layout; this is not a zero-reflow claim.
function vnModalLayoutTask(modal, run) {
  const win = modal.modalEl?.ownerDocument?.defaultView || window;
  let frame = null, settled = false, resolve;
  const promise = new Promise(done => { resolve = done; });
  const finish = value => { if (!settled) { settled = true; resolve(value); } };
  const cancel = () => {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null; finish(false);
  };
  frame = win.requestAnimationFrame(() => {
    frame = win.requestAnimationFrame(() => {
      frame = null;
      if (modal.closed || !modal.modalEl?.isConnected) { finish(false); return; }
      try { finish(run() !== false); }
      catch (error) { console.warn('[Visual Navigator] Modal viewport update:', error); finish(false); }
    });
  });
  return { promise, cancel };
}

function vnModalEndEntrance(modal) {
  const portal = modal.entrancePortal;
  modal.entrancePortal = null;
  portal?.classList?.remove('ovn-native-modal-content-ready', 'ovn-native-modal-ready', 'ovn-native-modal-entry');
}

// Integrated from the last tested standalone LMS Modal Editor 0.1.6.
// Native Markdown leaf and LMS overlay bridge are preserved; VN owns lifecycle.
const PLUGIN_TAG = '[Visual Navigator Modal Editor]';
const VN_MODAL_NATIVE_VIEW_TYPE = 'markdown';
const LMS_OVERLAY_CLASS = 'lms-overlay';
const LMS_HOVER_MARKER_CLASS = 'lms-hover-marker';

// Percentage-based presets are kept separate from temporary drag adjustments.
const VN_MODAL_SIZE_DEFAULTS = Object.freeze({ widthPercent: 90, heightPercent: 88, maxWidthPx: 1500 });
const VN_MODAL_MIN_PERCENT = 50;
const VN_MODAL_MAX_PERCENT = 96;
const VN_MODAL_MAX_WIDTH_PX_LIMITS = Object.freeze([600, 3000]);
function vnNormalizeModalMaxWidthPx(value, fallback = VN_MODAL_SIZE_DEFAULTS.maxWidthPx) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(VN_MODAL_MAX_WIDTH_PX_LIMITS[0], Math.min(VN_MODAL_MAX_WIDTH_PX_LIMITS[1], Math.round(n))) : fallback;
}
function vnNormalizeModalPercent(value, fallback) {
  // Reject absent/empty settings instead of interpreting them as zero.
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(VN_MODAL_MIN_PERCENT, Math.min(VN_MODAL_MAX_PERCENT, Math.round(n))) : fallback;
}
function vnClampModalPx(value, viewport, minimum) {
  const maximum = Math.max(1, viewport - 16);
  return Math.round(Math.max(Math.min(minimum, maximum), Math.min(maximum, value)));
}

// The editor and block functions are owned by the Suite host.

function vnIsMarkdownFile(file) {
  return file instanceof TFile && file.extension.toLowerCase() === 'md';
}

// Non-Markdown attachments can be shown in their *native* Obsidian image/
// PDF view, inside a temporary workspace-registered modal leaf. No custom PDF
// renderer, browser URL, or external dependencies are introduced.
const VN_MODAL_ATTACHMENT_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'tif', 'tiff', 'heic', 'pdf'
]);
function vnIsModalAttachment(file) {
  return file instanceof TFile && VN_MODAL_ATTACHMENT_EXTENSIONS.has(file.extension.toLowerCase());
}

function vnModalLeafIsPresent(workspace, leaf) {
  return Boolean(leaf && workspace.getLeavesOfType(VN_MODAL_NATIVE_VIEW_TYPE).includes(leaf));
}

// VN 0.1.223 – Live Preview list-continuation alignment in the native modal.
// Calibrate from the ACTUAL CodeMirror text positions rather than guessed
// hard-coded pixels. Applies only to live-preview continuation lines within
// this modal; it never touches Markdown or the underlying CM key bindings.
function vnListMarkerInfo(text) {
  const m = /^([ \t]*)(?:[-+*]|[0-9]{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(text);
  if (!m) return null;
  const columns = value => {
    let count = 0;
    for (const c of value) {
      if (c === ' ') count++;
      else if (c === '\t') count += 4 - (count % 4);
      else break;
    }
    return count;
  };
  return { chars: m[0].length, contentColumns: columns(m[0]), baseColumns: columns(m[1]) };
}
function vnListIndentColumns(text) {
  let n = 0;
  for (const c of text) {
    if (c === ' ') n++;
    else if (c === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
}
function vnModalCodeMirrorLine(cm, offset) {
  try {
    const node = cm.domAtPos(offset, 1)?.node;
    return (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.('.cm-line') || null;
  } catch (_) { return null; }
}
function vnModalListPairs(cm, maxPairs = 32) {
  const doc = cm?.state?.doc;
  if (!doc) return [];
  const from = Math.max(1, doc.lineAt(cm.viewport?.from || 0).number);
  const to = Math.min(doc.lines, doc.lineAt(cm.viewport?.to ?? doc.length).number);
  const result = [];
  for (let index = from; index <= to && result.length < maxPairs; index++) {
    const line = doc.line(index);
    const trimmed = line.text.trim();
    if (!trimmed || vnListMarkerInfo(line.text)) continue;
    if (/^\s*(?:>|```|~~~)/.test(line.text)) continue;
    const indent = vnListIndentColumns(line.text);
    if (!indent) continue;
    const currentOffset = Math.min(line.to, line.from + line.text.length - line.text.trimStart().length);
    const el = vnModalCodeMirrorLine(cm, currentOffset);
    if (!el?.classList.contains('HyperMD-list-line-nobullet') ||
        el.classList.contains('HyperMD-codeblock') || el.classList.contains('HyperMD-frontmatter')) continue;
    let owner = null, interveningBlank = 0;
    for (let prev = index - 1; prev >= Math.max(1, index - 64); prev--) {
      const p = doc.line(prev);
      if (!p.text.trim()) { if (++interveningBlank > 1) break; continue; }
      const marker = vnListMarkerInfo(p.text);
      if (marker) {
        if (marker.contentColumns <= indent && marker.baseColumns < indent) owner = p;
        break; // nearest list item defines this continuation
      }
      if (/^\s*(?:>|```|~~~|#{1,6}\s)/.test(p.text)) break;
      if (vnListIndentColumns(p.text) < indent) break;
    }
    if (!owner) continue;
    const parentTextOffset = Math.min(owner.to, owner.from + vnListMarkerInfo(owner.text).chars);
    const parentEl = vnModalCodeMirrorLine(cm, parentTextOffset);
    if (!parentEl?.classList.contains('HyperMD-list-line')) continue;
    result.push({parentTextOffset, currentOffset, el});
  }
  return result;
}
class VnModalListAlignment {
  constructor(cm, root) {
    this.cm = cm; this.root = root; this.frame = null; this.validationFrame = null;
    this.disposed = false; this.adjustments = new Map();
    this.content = cm.dom.querySelector('.cm-content');
    this.onChange = () => this.schedule();
    this.observer = null;
    if (this.content && typeof MutationObserver === 'function') {
      this.observer = new MutationObserver(this.onChange);
      // Only changed/recreated CodeMirror lines; style writes are not observed.
      this.observer.observe(this.content, {subtree:true,childList:true});
    }
    cm.scrollDOM?.addEventListener('scroll', this.onChange, {passive:true});
    this.schedule();
  }
  schedule() {
    if (this.disposed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => { this.frame=null; this.update(); });
  }
  update() {
    if (this.disposed || !this.cm?.dom?.isConnected || !this.root?.isConnected) return;
    if (!this.root.querySelector('.markdown-source-view.mod-cm6.is-live-preview')) return;
    const pairs = vnModalListPairs(this.cm);
    const writes=[];
    for (const pair of pairs) {
      const el = pair.el;
      if (!el.isConnected || this.adjustments.has(el)) continue;
      let left, right;
      try {
        left = this.cm.coordsAtPos(pair.parentTextOffset)?.left;
        right = this.cm.coordsAtPos(pair.currentOffset)?.left;
      } catch (_) { continue; }
      if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
      const delta = left-right;
      if (Math.abs(delta) <= 1.5 || Math.abs(delta) > 70) continue;
      const original = el.style.getPropertyValue('text-indent');
      const priority = el.style.getPropertyPriority('text-indent');
      const base = parseFloat(getComputedStyle(el).textIndent);
      if (!Number.isFinite(base)) continue;
      writes.push({el, pair, delta, original, priority, base, height:el.getBoundingClientRect().height});
    }
    // Batch reads first, then writes. No layout thrashing from per-line edits.
    for (const w of writes) {
      w.el.style.setProperty('text-indent', `${w.base + w.delta}px`, 'important');
      this.adjustments.set(w.el, w);
    }
    if (writes.length && this.validationFrame===null) {
      this.validationFrame=requestAnimationFrame(() => {
        this.validationFrame=null;
        if (this.disposed) return;
        for (const w of writes) {
          if (!w.el.isConnected) {this.adjustments.delete(w.el);continue;}
          let after;
          try {
            after=this.cm.coordsAtPos(w.pair.currentOffset)?.left;
          } catch (_) {}
          const expected = (()=>{ try{return this.cm.coordsAtPos(w.pair.parentTextOffset)?.left;}catch(_){return null;} })();
          const newError=(Number.isFinite(after)&&Number.isFinite(expected))?Math.abs(expected-after):Infinity;
          // Fail closed: revert if computed alignment did not actually improve,
          // or if the line height changes (wrapping/selection safety).
          if (newError > 2.5 || newError >= Math.abs(w.delta)-0.5 ||
              Math.abs(w.el.getBoundingClientRect().height-w.height)>1.5) {
            if (w.original) w.el.style.setProperty('text-indent',w.original,w.priority);
            else w.el.style.removeProperty('text-indent');
            this.adjustments.delete(w.el);
          }
        }
      });
    }
    for (const [el] of this.adjustments) if (!el.isConnected) this.adjustments.delete(el);
  }
  refresh() {
    if (this.disposed) return;
    for (const [el,w] of this.adjustments) {
      if (!el.isConnected) continue;
      if (w.original) el.style.setProperty('text-indent',w.original,w.priority);
      else el.style.removeProperty('text-indent');
    }
    this.adjustments.clear();
    this.schedule();
  }
  dispose() {
    this.disposed=true;
    if (this.frame!==null) cancelAnimationFrame(this.frame);
    if (this.validationFrame!==null) cancelAnimationFrame(this.validationFrame);
    this.observer?.disconnect();
    this.cm.scrollDOM?.removeEventListener('scroll',this.onChange);
    for (const [el,w] of this.adjustments) {
      if (el.isConnected) {
        if (w.original) el.style.setProperty('text-indent',w.original,w.priority);
        else el.style.removeProperty('text-indent');
      }
    }
    this.adjustments.clear();
  }
}

// Preserve the visible card order when a note is opened from a collection.
// A snapshot avoids rearranging the current session after autosave/mtime changes.
// Every Markdown item in the snapshot is eligible, including Weblinks.
function vnModalNavigationPaths(paths, currentPath) {
  if (!Array.isArray(paths) || typeof currentPath !== 'string') return [];
  const seen = new Set();
  const notes = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !/\.md$/i.test(path) || seen.has(path)) continue;
    seen.add(path);
    notes.push(path);
  }
  return notes.includes(currentPath) ? notes : [];
}

async function vnModalIsWeblink(app,file) {
  try { return Boolean(vnParseWeblink(await app.vault.cachedRead(file))?.url); }
  catch (_) { return false; }
}

function vnModalArrowDirection(event, editorHasFocus) {
  if (!event || event.isComposing || event.repeat || event.shiftKey ||
      (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return 0;
  // Plain arrows belong to the native CodeMirror editor. On macOS the
  // explicit editor shortcut is Cmd+Option+Arrow; elsewhere Ctrl+Alt+Arrow.
  const shortcut = event.altKey && (event.metaKey || event.ctrlKey) &&
    !(event.metaKey && event.ctrlKey);
  const plain = !event.altKey && !event.metaKey && !event.ctrlKey && !editorHasFocus;
  return shortcut || plain ? (event.key === 'ArrowLeft' ? -1 : 1) : 0;
}

// Preserve Chromium's native edit commands in the portaled Markdown editor.
// Obsidian's modal shortcut scope can intercept Mod+C/X/V before CodeMirror
// receives the browser-generated clipboard events. Stop only the keydown's
// propagation at window capture WITHOUT calling preventDefault(): the browser
// continues to dispatch copy/cut/paste to the focused native CodeMirror field.
// This intentionally does not read/write the clipboard or implement editing.
function vnModalNativeClipboardShortcut(event, editorRoot, modalRoot) {
  if (!event || event.defaultPrevented || event.isComposing || event.altKey ||
      !(event.metaKey || event.ctrlKey) || (event.metaKey && event.ctrlKey)) return false;
  const key = String(event.key || '').toLowerCase();
  if (key !== 'c' && key !== 'x' && key !== 'v') return false;
  // Cmd/Ctrl+Shift+V is the native plain-text paste action; no other modified
  // clipboard combinations should be intercepted (hotkeys remain native).
  if (event.shiftKey && key !== 'v') return false;
  const target = event.target;
  const content = target?.closest?.('.cm-content[contenteditable="true"]');
  if (!content || !editorRoot?.contains?.(content) || !modalRoot?.contains?.(content)) return false;
  // LMS 0.19.151 handles Mod+C/X/V for its own virtual gutter selections.
  // Do not stop propagation first: the matching editor's LMS document-capture
  // listener must receive the shortcut. This is optional: without LMS the
  // selection layer has no marker and native CodeMirror handling stays intact.
  // The selectionLayer itself can be replaced by CodeMirror during a
  // render. LMS exposes the state without changing editor-root CSS; trust
  // that first, retaining the visual marker fallback for older LMS versions.
  if (editorRoot?.__lmsVirtualBlockSelection ||
      editorRoot?.querySelector?.('.cm-selectionLayer.lms-selection-active')) return false;
  return content.ownerDocument?.activeElement === content;
}

// Keep Obsidian's own navbar/actions intact. Only VN's active leaf hides it.
function vnClearMobileNavigation(plugin) {
  const body=typeof document!=='undefined'?document.body:null;
  if (!body) return;
  body.classList.remove('ovn-mobile-navigation-managed','ovn-mobile-navigation-hidden');
  const old=plugin.mobileNavbarOriginalStyle;
  if (old) {
    if (old.value) body.style.setProperty('--ovn-mobile-navigation-height',old.value,old.priority);
    else body.style.removeProperty('--ovn-mobile-navigation-height');
    plugin.mobileNavbarOriginalStyle=null;
  }
  plugin.mobileNavbarHeight=null;
}
function vnRefreshMobileNavigation(plugin) {
  const body=typeof document!=='undefined'?document.body:null;
  if (!body) return;
  const navbar=vnIsMobile()?document.querySelector('.mobile-navbar'):null;
  if (!navbar) {vnClearMobileNavigation(plugin);return;}
  const measured=Math.ceil(navbar.getBoundingClientRect().height);
  if (measured>0) plugin.mobileNavbarHeight=measured;
  const active=plugin.app.workspace.activeLeaf;
  const type=active?.view?.getViewType?.() || active?.getViewState?.()?.type;
  const hide=type===VIEW_TYPE && plugin.store?.data?.mobileHideNavbarInNavigator!==false;
  if (!plugin.mobileNavbarOriginalStyle) plugin.mobileNavbarOriginalStyle={value:body.style.getPropertyValue('--ovn-mobile-navigation-height'),priority:body.style.getPropertyPriority('--ovn-mobile-navigation-height')};
  body.classList.toggle('ovn-mobile-navigation-managed',true);
  body.classList.toggle('ovn-mobile-navigation-hidden',hide);
  const height=(hide?0:(plugin.mobileNavbarHeight || 52))+'px';
  if(body.style.getPropertyValue('--ovn-mobile-navigation-height')!==height)body.style.setProperty('--ovn-mobile-navigation-height',height);
}
async function vnSetMobileNavigationHidden(plugin,value) {
  const data=plugin.store.data,previous=data.mobileHideNavbarInNavigator;
  data.mobileHideNavbarInNavigator=value===true;vnRefreshMobileNavigation(plugin);
  try {await plugin.persist(true);return true;} catch (_) {
    data.mobileHideNavbarInNavigator=previous;vnRefreshMobileNavigation(plugin);
    new Notice(uiText("ui.could-not-save-the-obsidian-toolbar-setting"));return false;
  }
}

// Mobile leaf controls use only Obsidian's public leaf.detach() operation.
// No third-party plugin state, synchronization command or vault file is changed.
function vnMobileDrawerForLeaf(plugin,leaf) {
  const workspace=plugin.app.workspace;
  const root=leaf.getRoot?.();
  for(const drawer of [workspace.leftSplit,workspace.rightSplit]) {
    if(drawer && (root===drawer || drawer.containerEl?.contains?.(leaf.view?.containerEl)))return drawer;
  }
  return null;
}
async function vnOpenMobileNavigator(plugin, collapse = false) {
  plugin.nativeEditorModal?.close();plugin.nativeAttachmentModal?.close();
  await plugin.activateView();
  if(collapse && vnIsMobile() && plugin.store.data.expanded.length){
    plugin.store.data.expanded=[];
    plugin.store.clearSelectionIfCollapsed();
    plugin.commit();
  }
}
async function vnOpenMobileFiles(plugin,contextLeaf=null) {
  try {
    const w=plugin.app.workspace;
    plugin.mobileLastCardFile=null;
    // Files has one canonical sidebar view, never a second main-area copy.
    const vtn=plugin.app.plugins?.plugins?.['vault-tree-navigator'];
    if(typeof vtn?.activateView==='function')await vtn.activateView(true);
    else {
      const native=w.getLeavesOfType?.('file-explorer').find(leaf=>leaf.getRoot?.()===w.leftSplit);
      if(!native){new Notice(uiText("ui.activate-the-obsidian-file-explorer-first"));return false;}
      await w.revealLeaf(native);
    }
    w.rightSplit?.collapse?.();w.leftSplit?.expand?.();
    vnScheduleMobileCloseControls(plugin);return true;
  } catch(_){new Notice(uiText("ui.could-not-open-overview"));return false;}
}
function vnMobileBackButton(plugin,leaf=null) {
  const button=document.createElement('button');button.type='button';button.className='ovn-mobile-back';
  button.setAttribute('aria-label',uiText("calendar.back"));button.title=uiText("calendar.back");setIcon(button,'arrow-left');
  let busy=false;
  button.addEventListener('click',async()=>{
    if(busy)return;busy=true;
    try {
      const target=leaf,type=target?.view?.getViewType?.();
      if(type===VIEW_TYPE && target.view.mobileScreen==='notes') {
        const previous=target.history?.backHistory?.at?.(-1)?.state;
        if(previous?.type===VIEW_TYPE && previous.state?.mobileScreen==='collections' && typeof target.history?.back==='function')await target.history.back();
        else target.view.showMobileScreen('collections',false);
      } else if(type==='markdown') {
        const origin=plugin.mobileLastCardFile===target.view.file && plugin.mobileLastCardView;
        const gallery=origin && plugin.app.workspace.getLeavesOfType?.(VIEW_TYPE).find(l=>l.view===origin);
        if(gallery){await plugin.app.workspace.revealLeaf(gallery);plugin.app.workspace.setActiveLeaf?.(gallery,{focus:false});}
        else await vnOpenMobileFiles(plugin);
      }
    } finally {busy=false;}
  });
  return button;
}
function vnUpdateMobilePrimaryNavigation(plugin,record,leaf) {
  const row=record.row,type=leaf.view?.getViewType?.();if(!row)return;
  const notes=type===VIEW_TYPE && leaf.view.mobileScreen==='notes';
  const mode=notes?'notes':type==='markdown'?'note':'overview';
  if(record.navigationMode!==mode) {
    row.replaceChildren();record.navigationMode=mode;
    if(mode==='notes') {
      // The preview header owns Back and its actions; no duplicate top row.
      row.hidden=true;
    } else if(mode==='note')row.hidden=true;
    else {row.hidden=false;row.append(vnMobileFilesButton(plugin,leaf),vnMobileHomeButton(plugin));}
  }
  if(notes)leaf.view.cardHeader?.style.setProperty('--vn-mobile-view-top',row.style.getPropertyValue('--vn-mobile-view-top')||'0px');
  for(const b of row.querySelectorAll('.ovn-mobile-home'))b.setAttribute('aria-pressed',String(b.classList.contains('ovn-mobile-files')?type!==VIEW_TYPE:type===VIEW_TYPE));
}
function vnMobileHomeButton(plugin,compact=false) {
  const button=document.createElement('button');button.type='button';
  button.className=compact?'ovn-mobile-note-button ovn-mobile-home':'ovn-mobile-home';
  button.setAttribute('aria-label',uiText("welcome.open"));button.title=uiText("welcome.open");
  const icon=document.createElement('span');setIcon(icon,'layout-dashboard');button.append(icon);
  if(!compact){const label=document.createElement('span');label.className='ovn-mobile-nav-label';label.textContent=uiText("tab.visual-navigator");button.append(label);}
  button.addEventListener('click',()=>void vnOpenMobileNavigator(plugin,button.getAttribute('aria-pressed')==='true'));return button;
}
function vnMobileFilesButton(plugin,contextLeaf=null) {
  const button=document.createElement('button');button.type='button';button.className='ovn-mobile-home ovn-mobile-files';
  button.setAttribute('aria-label',uiText("ui.open-overview"));button.title=uiText("ui.open-overview");
  const icon=document.createElement('span');setIcon(icon,'folder-tree');
  const label=document.createElement('span');label.className='ovn-mobile-nav-label';label.textContent=uiText("tab.vault-tree-navigator");button.append(icon,label);
  button.hidden=typeof plugin.app.plugins?.plugins?.['vault-tree-navigator']?.activateView!=='function' && !plugin.app.workspace.getLeavesOfType?.('file-explorer')?.length && !['vault-tree-navigator-view','file-explorer'].includes(contextLeaf?.view?.getViewType?.());
  button.addEventListener('click',()=>void vnOpenMobileFiles(plugin,contextLeaf));return button;
}
async function vnCloseMobileLeaf(plugin,leaf) {
  try {
    const workspace=plugin.app.workspace,drawer=vnMobileDrawerForLeaf(plugin,leaf);
    if(drawer){drawer.collapse?.();return;}
    const others=[];
    workspace.iterateRootLeaves?.(other=>{if(other!==leaf && other.view?.getViewType?.()!=='empty' && !other.containerEl?.closest?.('.ovn-modal-temporary-workspace-pane'))others.push(other);});
    if(typeof workspace.iterateRootLeaves==='function' && others.length===0) {
      // Main-view fallback stays useful on phones; do not manufacture a
      // native New Tab placeholder when the last navigator is closed.
      await vnOpenMobileFiles(plugin);
    } else {
      leaf.detach();
      if(others.length)await workspace.revealLeaf?.(others.find(l=>l.view?.getViewType?.()===VIEW_TYPE) || others[others.length-1]);
    }
  } catch(_){new Notice(uiText("ui.could-not-close-the-view"));}
  finally{vnScheduleMobileCloseControls(plugin);}
}
function vnClearMobileDrawerControls(plugin) {
  for(const {row,hint}of plugin.mobileDrawerControls?.values() || []){row.remove();hint?.remove();}
  plugin.mobileDrawerControls?.clear();
}
function vnRefreshMobileDrawerControls(plugin) {
  const controls=plugin.mobileDrawerControls ||= new Map(),seen=new Set();
  for(const drawer of [plugin.app.workspace.leftSplit,plugin.app.workspace.rightSplit]) {
    const root=drawer?.containerEl,inner=root?.querySelector?.('.workspace-drawer-inner');
    if(!inner || !root.isConnected || typeof drawer.collapse!=='function')continue;
    seen.add(drawer);const old=controls.get(drawer);
    const isEmpty=!!drawer.activeTabContentEl?.querySelector?.('.workspace-leaf-content[data-type="empty"]');
    if(old?.row.parentElement===inner){old.hint.hidden=!isEmpty;if(old.files)old.files.hidden=typeof plugin.app.plugins?.plugins?.['vault-tree-navigator']?.activateView!=='function' && !plugin.app.workspace.getLeavesOfType?.('file-explorer')?.length;continue;}
    old?.row.remove();old?.hint?.remove();
    const row=document.createElement('div');row.className='ovn-mobile-drawer-toolbar';
    const files=vnMobileFilesButton(plugin);row.append(files,vnMobileHomeButton(plugin));
    files.setAttribute('aria-pressed',String(drawer===plugin.app.workspace.leftSplit));
    row.querySelector('.ovn-mobile-home:not(.ovn-mobile-files)').setAttribute('aria-pressed','false');
    const hint=document.createElement('div');hint.className='ovn-mobile-drawer-recovery';hint.textContent=uiText("ui.no-sidebar-view-selected-open-overview-or");hint.hidden=!isEmpty;
    inner.prepend(row,hint);controls.set(drawer,{row,hint,files});
  }
  for(const [drawer,record]of controls)if(!seen.has(drawer)){record.row.remove();record.hint?.remove();controls.delete(drawer);}
}
const VN_MOBILE_EDIT_INTENT=Symbol.for('vn-vtn-mobile-edit-intent-v1');
function vnMarkMobileFileSeen(plugin,leaf,file=leaf.view?.file) {
  if(!vnIsMobile() || !file)return;
  (plugin.mobileReadingFiles ||= new WeakMap()).set(leaf,{file});
}
function vnEnsureMobileReadingDefault(plugin,leaf) {
  if(!vnIsMobile())return;
  const file=leaf.view?.file;
  if(!vnIsMarkdownFile(file) || typeof leaf.getViewState!=='function' || typeof leaf.setViewState!=='function')return;
  const seen=plugin.mobileReadingFiles ||= new WeakMap();
  if(seen.get(leaf)?.file===file)return;
  // Native Leaf.setViewState ignores a nested call while it is opening a file.
  // Revisit only this in-flight transition; do not mark it handled prematurely.
  if(leaf.working===true){vnScheduleMobileCloseControls(plugin);return;}
  const record={file};seen.set(leaf,record);
  if(leaf[VN_MOBILE_EDIT_INTENT]===file){delete leaf[VN_MOBILE_EDIT_INTENT];return;}
  if(leaf.view?.getMode?.()==='preview')return;
  void Promise.resolve().then(async()=>{
    if(plugin.mobileCloseDisposed || seen.get(leaf)!==record || leaf.view?.file!==file)return;
    const old=leaf.getViewState();await leaf.setViewState({...old,state:{...old.state,mode:'preview'}},{focus:false});
    vnScheduleMobileCloseControls(plugin);
  }).catch(error=>{if(!plugin.mobileCloseDisposed)console.warn('[Visual Navigator] Mobile reading default:',error);});
}
function vnMobileNoteMode(leaf) {
  const state=leaf.view?.getState?.() || leaf.getViewState?.()?.state || {};
  return state.mode==='preview' || leaf.view?.getMode?.()==='preview' ? 'read'
    : (state.source===true ? 'source' : 'edit');
}
function vnPrepareNativeWeblinkProperties(plugin, view) {
  if (plugin.notePropertiesDisposed || !vnIsMarkdownFile(view?.file) || !view.metadataEditor) return;
  const records = plugin.nativeWeblinkProperties ||= new Map();
  const file = view.file, editor = view.metadataEditor, previous = records.get(view);
  if (previous?.file === file && previous.editor === editor) return previous.task;
  const record = {file,editor}; records.set(view,record);
  record.task = Promise.resolve().then(() => plugin.app.vault.cachedRead(file)).then(markdown => {
    if (plugin.notePropertiesDisposed || records.get(view) !== record ||
        view.file !== file || view.metadataEditor !== editor ||
        plugin.app.vault.getAbstractFileByPath(file.path) !== file) return;
    // Never rebuild a property field while its input is being edited.
    if (editor.hasFocus?.()) { records.delete(view); return; }
    if (vnParseWeblink(markdown)?.url) expandWeblinkProperties(view,file);
  }).catch(error => {
    if (records.get(view) === record) records.delete(view);
    if (!plugin.notePropertiesDisposed) console.warn('[VN] Native Weblink-Eigenschaften:',error);
  });
  return record.task;
}

function vnRefreshNotePropertiesActions(plugin) {
  if(plugin.notePropertiesDisposed)return;
  const records=plugin.notePropertiesActions ||= new Map(),current=new Set();
  for(const leaf of plugin.app.workspace.getLeavesOfType('markdown')){
    const view=leaf.view;
    clearStaleWeblinkProperties(view);
    if(!vnIsMarkdownFile(view?.file)||plugin.nativeEditorModal?.leaf===leaf||typeof view.addAction!=='function')continue;
    current.add(view);vnPrepareNativeWeblinkProperties(plugin,view);
    if(records.get(view)?.isConnected)continue;
    records.get(view)?.remove();
    const action=view.addAction('list-checks',uiText("appearance.role.properties"),()=>plugin.editNoteProperties(view.file));
    action.classList.add('ovn-native-properties-action');action.setAttribute('role','button');
    action.append(el('span','ovn-native-properties-label',uiText("ui.properties")));records.set(view,action);
  }
  for(const [view,action]of records)if(!current.has(view)){action.remove();records.delete(view);}
  for(const view of plugin.nativeWeblinkProperties?.keys()||[])if(!current.has(view))plugin.nativeWeblinkProperties.delete(view);
}
function vnClearNotePropertiesActions(plugin) {
  plugin.notePropertiesDisposed=true;
  plugin.nativeWeblinkProperties?.clear();
  for(const action of plugin.notePropertiesActions?.values()||[])action.remove();
  plugin.notePropertiesActions?.clear();
  for(const leaf of plugin.app.workspace.getLeavesOfType('markdown'))clearStaleWeblinkProperties(leaf.view,true);
}

function vnOpenMobileNoteMenu(workspace, leaf, anchor, isModal) {
  // Native “Close” detaches the leaf. The modal owns that leaf and its back
  // button, so here “Close” must only dismiss the native menu.
  const ref = isModal ? workspace.on('leaf-menu', (menu, menuLeaf) => {
    if (menuLeaf !== leaf) return;
    menu.items?.find(item => item.section === 'close')?.onClick(() => {});
  }) : null;
  try {
    leaf.view.onMoreOptions({preventDefault() {}, target: anchor, currentTarget: anchor});
  } finally {
    if (ref) workspace.offref(ref);
  }
}

function vnCreateMobileNoteToolbar(plugin,leaf,root,isModal) {
  const toolbar=document.createElement('div');toolbar.className='ovn-mobile-note-toolbar';
  toolbar.setAttribute('role','toolbar');toolbar.setAttribute('aria-label',uiText("ui.read-and-edit-note"));
  const modeButtons=new Map();let busy=false,disposed=false,popup=null;
  const modalBack=isModal?root.closest('.lms-modal-editor-window')?.querySelector('.ovn-mobile-modal-back'):null;
  const backHome=modalBack?.parentElement;
  const back=modalBack||vnMobileBackButton(plugin,leaf);toolbar.append(back);
  const button=(label,icon,run,cls='')=>{
    const b=document.createElement('button');b.type='button';b.className='ovn-mobile-note-button '+cls;
    b.setAttribute('aria-label',label);b.title=label;setIcon(b,icon);
    if(!b.firstChild)b.textContent=icon==='ellipsis'?'…':label;
    b.addEventListener('mousedown',e=>e.preventDefault());b.addEventListener('click',run);toolbar.append(b);return b;
  };
  const update=()=>{if(disposed)return;placeTitle();toolbar.querySelector('.ovn-mobile-back')?.__vnBackUpdate?.();if(plugin.nativeEditorModal?.leaf===leaf)plugin.nativeEditorModal.updateTitleRenameAvailability?.();const mode=vnMobileNoteMode(leaf);for(const [key,b]of modeButtons){b.setAttribute('aria-pressed',String(key===mode));b.disabled=busy;}};
  for(const [mode,label,icon]of [['edit','mobileNote.edit','pencil'],['source','mobileNote.source','code-2'],['read','mobileNote.read','book-open']]){
    const b=button(uiText(label),icon,async()=>{
      if(busy || disposed)return;vnMarkMobileFileSeen(plugin,leaf);
      const mobile=vnIsMobile();if(mobile)b.focus({preventScroll:true});busy=true;update();
      try {
        const old=leaf.getViewState();
        const state={...(old.state || {}),mode:mode==='read'?'preview':'source'};
        if(mode!=='read')state.source=mode==='source';
        await leaf.setViewState({...old,state},mobile?{focus:false}:undefined);
      } catch(_){new Notice(uiText("ui.could-not-switch-note-mode"));}
      finally{busy=false;update();if(mobile && !disposed && b.isConnected)b.focus({preventScroll:true});}
    });modeButtons.set(mode,b);
  }
  const more=button(uiText('mobileNote.moreActions'),'ellipsis',event=>{
    if(popup){popup.close();popup=null;return;}
    const view=leaf.view;
    const actions = [
      {title:uiText("ui.assign-categories"), icon:'list-checks', run:() => plugin.editNoteProperties(view.file, {categoriesOnly: true})},
      {title:uiText("ui.note-menu"), icon:'file-text', run:() => vnOpenMobileNoteMenu(plugin.app.workspace, leaf, more, isModal)},
    ];
    const header=view.headerEl || root.querySelector('.view-header');
    for(const native of header?.querySelectorAll('button,[role="button"]') || []){
      if(native===view.modeButtonEl || native===view.moreOptionsButtonEl || native===view.leftSidebarToggleEl || native.closest('.view-header-nav-buttons'))continue;
      const title=native.getAttribute('aria-label') || native.getAttribute('title') || native.textContent?.trim();
      if(!title)continue;
      const label = title.split('\n')[0];
      const nativeIcon = Array.from(native.querySelector('svg')?.classList || [])
        .find(name => name.startsWith('lucide-'));
      const syncStatus = native.matches('.sync-status-icon') || native.querySelector('.sync-status-icon') ||
        /^this note is in sync[.]?$/i.test(label.trim());
      const icon = syncStatus ? 'refresh-cw' : nativeIcon || 'circle';
      actions.push({title:label,icon,disabled:native.disabled===true,run:()=>native.click()});
    }
    popup=anchoredActionMenu(root.ownerDocument,more,actions);popup.setOnClose(()=>{popup=null;});
  });
  // The desktop header is hidden on mobile; borrow the same outline toggle.
  const toc=isModal?plugin.nativeEditorModal?.toc:null,tocHome=toc?.button.parentElement;
  if (toc) {
    toc.button.classList.add('ovn-mobile-note-button');
    toolbar.insertBefore(toc.button, more);
  }
  // Borrow the existing pager; retain its handlers, focus target and owner.
  const pager=null; // Mobile browsing uses the previews; paging remains on Desktop.
  const pagerHome=pager?.parentElement;
  const modal=isModal?root.closest('.lms-modal-editor-window'):null;
  const title=modal?.querySelector('.lms-modal-editor-title'),titleHome=title?.parentElement;
  if(title){title.classList.add('ovn-mobile-note-title');title.setAttribute('role','heading');title.setAttribute('aria-level','1');titleHome.classList.add('ovn-mobile-title-moved');modal.classList.add('ovn-mobile-title-under-controls');}
  // Obsidian reparents its one inline-title anchor between the Reading
  // renderer header and the CodeMirror sizer. Follow that anchor so the
  // existing rename/title node belongs to the active native scroll surface.
  const landscape = root.ownerDocument.defaultView.matchMedia('(orientation: landscape)');
  function placeTitle() {
    if (disposed || !root.isConnected) return;
    const view = leaf.view, reading = view?.getMode?.() === 'preview';
    const scroller = reading ? view.contentEl.querySelector('.markdown-preview-view') : view?.editor?.cm?.scrollDOM;
    const anchor = view?.inlineTitleEl || root.querySelector('.inline-title');
    // Keep Obsidian and CodeMirror as the scroll owners, including the toolbar
    // in the note's own scroll surface when vertical space is short.
    const toolbarHost = landscape.matches && scroller
      ? (reading ? scroller : scroller.querySelector('.cm-sizer')) : null;
    if (toolbarHost && root.contains(toolbarHost)) {
      if (toolbar.parentElement !== toolbarHost) toolbarHost.prepend(toolbar);
    } else if (toolbar.parentElement !== root) {
      const row = root.querySelector(':scope > .vn-mobile-view-titlebar');
      if (row) row.after(toolbar);
      else root.prepend(toolbar);
    }
    if (!title || !anchor?.parentElement || !scroller?.contains(anchor) || title.nextSibling === anchor) return;
    title.classList.add('ovn-mobile-note-title-in-content');
    anchor.before(title);
    if (!reading) view?.editor?.cm?.requestMeasure?.();
  }
  const titleObserver = new MutationObserver(placeTitle);
  titleObserver.observe(root, {childList:true, subtree:true});
  landscape.addEventListener('change', placeTitle);
  if(pager){pager.classList.add('ovn-mobile-inline-pager');toolbar.append(pager);}
  root.classList.add('ovn-mobile-note-managed');root.classList.toggle('ovn-mobile-note-in-modal',isModal);
  update();return{element:toolbar,title,update,dispose(){disposed=true;titleObserver.disconnect();landscape.removeEventListener('change',placeTitle);popup?.close();if(toc){toc.button.classList.remove('ovn-mobile-note-button');if(!toc.disposed && tocHome?.isConnected)tocHome.prepend(toc.button);}if(modalBack && backHome?.isConnected)backHome.append(modalBack);if(title && titleHome?.isConnected){title.classList.remove('ovn-mobile-note-title','ovn-mobile-note-title-in-content');title.removeAttribute('role');title.removeAttribute('aria-level');titleHome.classList.remove('ovn-mobile-title-moved');modal?.classList.remove('ovn-mobile-title-under-controls');titleHome.prepend(title);}if(pager && pagerHome?.isConnected){pager.classList.remove('ovn-mobile-inline-pager');pagerHome.append(pager);}toolbar.remove();root.classList.remove('ovn-mobile-note-managed','ovn-mobile-note-in-modal');}};
}
function vnRemoveMobileCloseRecord(record) {
  record.row?.remove();record.noteToolbar?.dispose();record.root.classList.remove('vn-mobile-closable-view');
}
function vnClearMobileCloseControls(plugin) {
  vnClearMobileDrawerControls(plugin);vnClearMobileNavigation(plugin);
  if(plugin.mobileCloseFrame!=null)cancelAnimationFrame(plugin.mobileCloseFrame);
  plugin.mobileCloseFrame=null;
  for(const record of plugin.mobileCloseControls?.values() || [])vnRemoveMobileCloseRecord(record);
  plugin.mobileCloseControls?.clear();
}
function vnRefreshMobileCloseControls(plugin) {
  vnRefreshMobileNavigation(plugin);
  if(!vnIsMobile())return;
  // A native phone layout transition can return our registered modal leaf
  // to its tab group after mount. Reconcile only this modal-owned leaf on
  // the existing layout frame; never move a user's ordinary workspace leaf.
  const modal=plugin.nativeEditorModal,embedded=modal?.leaf?.containerEl;
  if(modal?.nativeEditorReady && !modal.closed && modal.modalEl?.isConnected &&
     modal.hostEl?.isConnected && embedded?.isConnected &&
     embedded.classList.contains('lms-modal-editor-embedded-leaf') &&
     embedded.parentElement!==modal.hostEl) {
    modal.hostEl.appendChild(embedded);void modal.scheduleNativeEditorResize?.();
  }
  vnRefreshMobileDrawerControls(plugin);
  const controls=plugin.mobileCloseControls ||= new Map(),seen=new Set(),candidates=[];
  plugin.app.workspace.iterateAllLeaves?.(leaf=>{
    const root=leaf.view?.containerEl || leaf.containerEl?.querySelector?.('.workspace-leaf-content');
    if(!(root instanceof HTMLElement) || !root.isConnected || root.closest('.ovn-modal-temporary-workspace-pane') || typeof leaf.detach!=='function')return;
    if(vnMobileDrawerForLeaf(plugin,leaf))return;
    const isModal=!!root.closest('.modal,.modal-container');
    if(leaf.view?.getViewType?.()==='markdown')vnEnsureMobileReadingDefault(plugin,leaf);
    const compact=leaf.view?.getViewType?.()==='markdown' && typeof leaf.getViewState==='function' && typeof leaf.setViewState==='function' && typeof leaf.view.onMoreOptions==='function';
    if(isModal && !compact)return;
    candidates.push({leaf,root,isModal,compact,top:Math.max(0,Math.round(root.getBoundingClientRect().top))});
  });
  for(const {leaf,root,isModal,compact,top}of candidates){
    seen.add(leaf);const offset=top+'px',previous=controls.get(leaf);
    if(previous?.root===root && previous.isModal===isModal && !!previous.noteToolbar===compact && (isModal || previous.row?.parentElement===root)){
      const slot=previous.row || previous.noteToolbar.element;
      if(slot.style.getPropertyValue('--vn-mobile-view-top')!==offset)slot.style.setProperty('--vn-mobile-view-top',offset);
      const title=previous.row?.querySelector('.vn-mobile-view-name');if(title)title.textContent=leaf.view?.getDisplayText?.() || uiText("ui.view");
      if(previous.managedNavigation)vnUpdateMobilePrimaryNavigation(plugin,previous,leaf);
      if(previous.noteToolbar)previous.noteToolbar.element.style.setProperty('--vn-mobile-view-top',offset);
      previous.noteToolbar?.update();continue;
    }
    if(previous)vnRemoveMobileCloseRecord(previous);
    let row=null;
    const managedNavigation=!isModal && [VIEW_TYPE,'vault-tree-navigator-view','file-explorer','markdown'].includes(leaf.view?.getViewType?.());
    if(!isModal){
      row=document.createElement('div');row.className='vn-mobile-view-titlebar';row.style.setProperty('--vn-mobile-view-top',offset);
      if(managedNavigation)row.classList.add('ovn-mobile-primary-navigation');
      else {
        row.append(vnMobileHomeButton(plugin));
        const title=document.createElement('span');title.className='vn-mobile-view-name';title.textContent=leaf.view?.getDisplayText?.() || uiText("ui.view");row.append(title);
        const close=document.createElement('button');close.type='button';close.className='vn-mobile-view-close';close.textContent='×';close.setAttribute('aria-label',uiText("ui.closing-view")+title.textContent);
        close.addEventListener('click',()=>void vnCloseMobileLeaf(plugin,leaf));row.append(close);
      }
      root.classList.add('vn-mobile-closable-view');root.prepend(row);
    }
    const noteToolbar=compact?vnCreateMobileNoteToolbar(plugin,leaf,root,isModal):null;
    if(noteToolbar){noteToolbar.element.style.setProperty('--vn-mobile-view-top',offset);if(row)row.after(noteToolbar.element);else root.prepend(noteToolbar.element);noteToolbar.update();}
    const record={root,row,noteToolbar,isModal,managedNavigation};
    if(managedNavigation)vnUpdateMobilePrimaryNavigation(plugin,record,leaf);
    controls.set(leaf,record);
  }
  for(const [leaf,record]of controls)if(!seen.has(leaf)){vnRemoveMobileCloseRecord(record);controls.delete(leaf);}
}
function vnScheduleMobileCloseControls(plugin) {
  if(!vnIsMobile() || plugin.mobileCloseDisposed || plugin.mobileCloseFrame!=null)return;
  plugin.mobileCloseFrame=requestAnimationFrame(()=>{plugin.mobileCloseFrame=null;if(!plugin.mobileCloseDisposed)vnRefreshMobileCloseControls(plugin);});
}

function vnPlaceDesktopNoteClose(modal, toolbar) {
  if (vnIsMobile()) return;
  const close=modal.modalEl.querySelector(':scope > :is(.modal-close-button,.modal-header-button)');
  if (!close) return;
  close.classList.add('ovn-note-window-close');
  toolbar.append(close);
}

function vnInstallModalResizeHandles(modal, resize, finish = resize) {
  let drag = null;
  const win = modal.modalEl.ownerDocument.defaultView;
  for (const axis of ['e', 's', 'se']) {
    const handle = modal.modalEl.createDiv({cls:`lms-modal-editor-resize-handle lms-modal-editor-resize-${axis}`});
    handle.setAttribute('role','separator');
    handle.setAttribute('aria-label',axis === 'e' ? uiText("ui.change-the-window-width") : axis === 's' ? uiText("ui.change-the-window-height") : uiText("ui.change-the-window-size"));
    handle.setAttribute('aria-orientation',axis === 'e' ? 'vertical' : 'horizontal');
    handle.addEventListener('pointerdown',event=>{
      if (modal.closed || drag || event.button !== 0 || event.isPrimary === false) return;
      const {width,height} = modal.modalEl.getBoundingClientRect();
      drag = {id:event.pointerId,x:event.clientX,y:event.clientY,width,height};
      modal.modalEl.classList.add('ovn-modal-resizing');
      event.preventDefault();
      event.stopPropagation();
      try { handle.setPointerCapture(event.pointerId); } catch (_) { /* Capture can be lost when closing. */ }
    });
    handle.addEventListener('pointermove',event=>{
      if (modal.closed || drag?.id !== event.pointerId) return;
      if (axis.includes('e')) modal.modalEl.style.width = vnClampModalPx(drag.width + event.clientX - drag.x,win.innerWidth,420)+'px';
      if (axis.includes('s')) modal.modalEl.style.height = vnClampModalPx(drag.height + event.clientY - drag.y,win.innerHeight,320)+'px';
      event.preventDefault();
      resize?.();
    });
    const end = event=>{
      if (drag?.id !== event.pointerId) return;
      drag = null;
      modal.modalEl.classList.remove('ovn-modal-resizing');
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      if (!modal.closed) finish?.();
    };
    for (const event of ['pointerup','pointercancel','lostpointercapture']) handle.addEventListener(event,end);
  }
}

class VnNativeEditorModal extends Modal {
  constructor(app, plugin, file, navigationPaths = null, {newNote = false, originLeaf = null} = {}) {
    super(app);
    vnModalPrimeEntrance(this);
    this.plugin = plugin;
    this.file = file;
    this.newNote = newNote;
    this.originLeaf = originLeaf;
    this.navigationPaths = vnModalNavigationPaths(navigationPaths, file.path);
    this.navigationBusy = false;
    this.navigationTitle = null;
    this.navigationRoot = null;
    this.navigationPrevious = null;
    this.navigationNext = null;
    this.navigationKeyHandler = null;
    this.navigationKeyTarget = null;
    this.clipboardKeyHandler = null;
    this.clipboardKeyTarget = null;
    this.leaf = null;
    this.previousLeaf = null;
    this.modalLeafLayout = null;
    this.closed = false;
    this.mountTask = null;
    this.hostEl = null;
    this.messageEl = null;
    this.overlayObserver = null;
    this.portaledLmsOverlays = new Set();
    this.portaledLmsHoverMarkers = new Set();
    this.editorResizeTask = null;
    this.nativeEditorReady = false;
    this.sizeObserver = null;
    this.listAlignment = null;
  }

  onOpen() {
    this.closed = false;
    this.modalEl.addClass('lms-modal-editor-window');
    this.containerEl.addClass('ovn-note-modal-container');
    vnModalStageEntrance(this);
    vnLightenMobileNoteBackdrop(this);
    applyNoteBackdrop(this,this.plugin.store.data.noteBackdrop,{allowMobile:true});
    this.contentEl.addClass('lms-modal-editor-content');
    this.applyPresetSize();
    if(vnIsMobile()){
      const back=this.modalEl.createEl('button',{cls:'ovn-mobile-modal-back'});back.type='button';
      back.setAttribute('aria-label',uiText("calendar.back"));back.title=uiText("calendar.back");
      this.modalEl.querySelector(':scope > :is(.modal-close-button,.modal-header-button)')?.remove();
      setIcon(back,'arrow-left');back.addEventListener('click',()=>this.close());
    }
    this.stabilizeMobileTopInset();
    vnInstallModalResizeHandles(this,()=>this.scheduleNativeEditorResize(),()=>{
      this.scheduleNativeEditorResize();
      this.reconcileLmsOverlay();
    });
    if (typeof ResizeObserver === 'function') {
      this.sizeObserver = new ResizeObserver(() => { this.stabilizeMobileTopInset(); this.scheduleNativeEditorResize(); });
      this.sizeObserver.observe(this.modalEl);
    }

    const toolbar = this.contentEl.createDiv({ cls: 'lms-modal-editor-toolbar' });
    const title = toolbar.createDiv({ cls: 'lms-modal-editor-title', text: this.file.basename });
    title.setAttribute('title', this.file.path);
    this.navigationTitle = title;
    // Reuse Obsidian's rename dialog: it owns validation, collisions and link
    // updates. The fixed filename remains outside the editable Markdown body.
    this.updateTitleRenameAvailability();
    const rename = () => {
      if (this.closed || this.navigationBusy || !vnIsMarkdownFile(this.file) || this.leaf?.view?.getMode?.() !== 'source') return;
      void this.plugin.promptNoteRename(this.file);
    };
    title.addEventListener('click', rename);
    title.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); event.stopPropagation(); rename();
    });
    this.titleRenameListener = this.app.vault.on('rename', (file, oldPath) => {
      if (this.closed) return;
      this.navigationPaths = this.navigationPaths.map(path => path === oldPath ? file.path :
        file instanceof TFolder && path.startsWith(oldPath + '/') ? file.path + path.slice(oldPath.length) : path);
      title.setText(this.file.basename);
      this.toc?.ready();
      title.setAttribute('title', this.file.path);
      this.updateTitleRenameAvailability();
      this.updateNavigationButtons();
    });

    const actions = toolbar.createDiv({ cls: 'lms-modal-editor-actions' });
    let properties;
    if (vnIsMobile()) {
      properties = actions.createEl('button', { text: 'CAT/SUB', cls: 'ovn-note-properties' });
      properties.type = 'button';
      properties.addEventListener('click', () => this.plugin.editNoteProperties(this.file));
    } else {
      // Keep Obsidian's close control and align it in the same toolbar row.
      vnPlaceDesktopNoteClose(this, toolbar);
      const openTab = actions.createEl('button', { cls: 'lms-modal-editor-open-tab', text: uiText("ui.open-in-tab") });
      openTab.setAttribute('type', 'button');
      openTab.setAttribute('aria-label', uiText("ui.open-note-in-an-obsidian-tab"));
      openTab.addEventListener('click', () => void this.openRegularTab());
      const noteMenu = actions.createEl('button', {cls:'ovn-note-actions-toggle', type:'button'});
      const menuLabel = uiText("ui.note-menu");
      noteMenu.setAttribute('aria-label',menuLabel);
      noteMenu.setAttribute('aria-haspopup','menu');
      noteMenu.setAttribute('aria-expanded','false');
      noteMenu.title=menuLabel;
      setIcon(noteMenu,'ellipsis');
      noteMenu.addEventListener('click',()=>this.toggleNoteActions(noteMenu));
      this.installNativeDeleteConfirmation();
    }
    if (this.navigationPaths.length > 1) {
      const navigation = actions.createDiv({ cls: 'vn-modal-note-navigation' });
      navigation.setAttribute('role', 'group');
      navigation.setAttribute('aria-label', uiText("ui.browse-notes-in-this-collection"));
      // The native editor receives focus automatically on mount. Give plain
      // arrows a non-editing keyboard target without adding another Tab stop.
      navigation.tabIndex = -1;
      navigation.setAttribute('title', uiText("ui.use-the-left-and-right-arrow-keys"));
      this.navigationRoot = navigation;
      const makeArrow = (icon, label, direction) => {
        const button = navigation.createEl('button', { cls: 'vn-modal-note-arrow' });
        button.type = 'button';
        button.setAttribute('aria-label', label);
        setIcon(button, icon);
        button.addEventListener('click', () => {
          // Clicking a paging button switches back to navigation mode.
          // Otherwise the native editor's focus would steal subsequent arrows.
          this.focusNavigation();
          void this.navigateNote(direction);
        });
        return button;
      };
      this.navigationPrevious = makeArrow('chevron-left', uiText("ui.previous-note"), -1);
      this.navigationNext = makeArrow('chevron-right', uiText("ui.next-note"), 1);
      this.updateNavigationButtons();
      this.navigationKeyHandler = event => {
        // Observe on window capture: Obsidian/CodeMirror may consume arrow
        // events before they reach the modal node. Scope strictly to this
        // active modal, never another tab, popup, or text field.
        if (this.closed || !this.navigationPaths.length || event.defaultPrevented ||
            !this.modalEl.contains(event.target)) return;
        const editorHasFocus = Boolean((this.hostEl?.contains(event.target) && !this.navigationRoot?.contains(event.target)) ||
          event.target?.closest?.('input, textarea, select, [contenteditable="true"]'));
        const direction = vnModalArrowDirection(event, editorHasFocus);
        if (!direction) return;
        event.preventDefault();
        event.stopPropagation();
        void this.navigateNote(direction);
      };
      this.navigationKeyTarget = this.modalEl.ownerDocument?.defaultView || this.modalEl.ownerDocument;
      this.navigationKeyTarget?.addEventListener('keydown', this.navigationKeyHandler, true);
    }
    // The native editor is a registered workspace leaf inside an Obsidian
    // Modal. Let Chromium deliver clipboard events to its CodeMirror field
    // before the outer modal's keyboard-scope handlers can consume the keys.
    // When navigation has focus, no clipboard shortcut is rerouted.
    this.clipboardKeyTarget = this.modalEl.ownerDocument?.defaultView || this.modalEl.ownerDocument;
    this.clipboardKeyHandler = event => {
      if (this.closed) return;
      const editorRoot = this.leaf?.view?.editor?.cm?.dom;
      if (!vnModalNativeClipboardShortcut(event, editorRoot, this.modalEl)) return;
      event.stopImmediatePropagation(); // crucially NO preventDefault()
    };
    this.clipboardKeyTarget?.addEventListener('keydown', this.clipboardKeyHandler, true);


    // Keep exactly one close affordance: Obsidian's native Modal close control.
    // It also preserves the normal Escape handling and keyboard semantics.

    this.messageEl = this.contentEl.createDiv({ cls: 'lms-modal-editor-message', text: uiText("ui.opening-the-editor") });
    this.hostEl = this.contentEl.createDiv({ cls: 'lms-modal-editor-host' });
    this.toc = new ModalToc({locale:getLanguage?.(),app:this.app,host:this.hostEl,portal:vnModalEntrancePortal(this),actions,getView:()=>this.leaf?.view,getFile:()=>this.file,setIcon});
    actions.insertBefore(this.toc.button, properties ? properties.nextSibling : actions.firstChild);
    this.installLmsOverlayBridge();
    this.mountTask = this.mountNativeEditor();
  }

  // Android can change its status-bar safe inset while the user scrolls.
  // Keep this window's top margin steady; remeasure only for a new width
  // (rotation/split-screen). Height remains fluid for the software keyboard.
  stabilizeMobileTopInset() {
    if (!vnIsMobile() || this.closed || !this.modalEl?.isConnected) return;
    const win = this.modalEl.ownerDocument.defaultView;
    if (this.mobileInsetWidth === win.innerWidth) return;
    this.modalEl.style.removeProperty('--ovn-note-stable-top');
    const top = Number.parseFloat(win.getComputedStyle(this.modalEl).marginTop);
    if (!Number.isFinite(top) || top <= 0) return;
    this.mobileInsetWidth = win.innerWidth;
    this.modalEl.style.setProperty('--ovn-note-stable-top', top + 'px');
  }

  updateTitleRenameAvailability() {
    const title = this.navigationTitle;
    if (!title || this.closed) return;
    const editable = this.leaf?.view?.getMode?.() === 'source';
    title.tabIndex = editable ? 0 : -1;
    title.setAttribute('aria-label', editable ? uiText("ui.rename-note") + this.file.basename : this.file.basename);
    if (editable) title.setAttribute('aria-haspopup', 'dialog');
    else title.removeAttribute('aria-haspopup');
  }

  focusNavigation() {
    if (this.closed || !this.navigationRoot?.isConnected) return;
    this.navigationRoot.focus({ preventScroll: true });
  }

  navigationTarget(direction) {
    const index = this.navigationPaths.indexOf(this.file.path);
    if (index < 0) return null;
    for (let i = index + direction; i >= 0 && i < this.navigationPaths.length; i += direction) {
      const file = this.app.vault.getAbstractFileByPath(this.navigationPaths[i]);
      if (vnIsMarkdownFile(file)) return file;
    }
    return null;
  }

  updateNavigationButtons() {
    if (!this.navigationPrevious || !this.navigationNext) return;
    this.navigationPrevious.disabled = this.navigationBusy || !this.navigationTarget(-1);
    this.navigationNext.disabled = this.navigationBusy || !this.navigationTarget(1);
  }

  async navigateNote(direction) {
    if (this.closed || this.navigationBusy || (direction !== -1 && direction !== 1) ||
        !this.navigationTarget(direction)) return;
    this.noteActionsMenu?.close();
    // Preserve text editing only if the user intentionally navigated from
    // inside CodeMirror using the documented modified-arrow shortcut.
    const mobile = vnIsMobile();
    const editingBeforeNavigation = !mobile && Boolean(this.hostEl?.contains?.(this.modalEl?.ownerDocument?.activeElement));
    this.navigationBusy = true;
    this.updateNavigationButtons();
    try {
      // The initial native editor must be fully mounted before switching its file.
      if (this.mountTask) await this.mountTask;
      const leaf = this.leaf;
      if (this.closed || !leaf || !vnModalLeafIsPresent(this.app.workspace, leaf)) return;
      const file = this.navigationTarget(direction);
      if (!file) return;
      const managedWeblink = await vnModalIsWeblink(this.app,file);
      if (this.closed || this.app.vault.getAbstractFileByPath(file.path) !== file) return;
      const originalFile = this.file;
      const originalState = leaf.view?.getState?.();
      const options = mobile || managedWeblink
        ? {active:!mobile,state:{mode:'preview',source:false}}
        : {active:true};
      this.listAlignment?.dispose();
      this.listAlignment = null;
      try {
        await leaf.openFile(file,options);
        if (this.closed) return;
        if (leaf.view?.file?.path !== file.path)
          throw new Error(uiText("ui.the-native-editor-did-not-load-the-next-note"));
      } catch (error) {
        console.error(PLUGIN_TAG, uiText("ui.modal-note-change-failed"), error);
        if (!this.closed && leaf.view?.file?.path !== originalFile.path) {
          try { await leaf.openFile(originalFile,{active:!mobile,state:originalState}); } catch (_) {}
        }
        if (!this.closed && leaf.view?.editor?.cm?.dom?.isConnected)
          this.listAlignment = new VnModalListAlignment(leaf.view.editor.cm, this.modalEl);
        if (!this.closed) new Notice(uiText("ui.could-not-open-the-next-note"));
        return;
      }
      if (leaf.containerEl?.parentElement !== this.hostEl)
        this.hostEl.appendChild(leaf.containerEl);
      this.file = file;
      this.navigationTitle?.setText(file.basename);
      this.toc?.ready();
      this.navigationTitle?.setAttribute('title', file.path);
      this.updateTitleRenameAvailability();
      this.reconcileLmsOverlay();
      leaf.onResize?.();
      if (leaf.view?.editor?.cm?.dom?.isConnected)
        this.listAlignment = new VnModalListAlignment(leaf.view.editor.cm, this.modalEl);
      this.app.workspace.trigger('visual-navigator:modal-opened', file.path, managedWeblink);
      this.plugin.refreshActiveNoteCards();
      if (editingBeforeNavigation && !managedWeblink) leaf.view?.editor?.focus?.();
      else this.focusNavigation();
    } catch (error) {
      console.error(PLUGIN_TAG, uiText("ui.modal-navigation-failed"), error);
      if (!this.closed) new Notice(uiText("ui.could-not-navigate-to-the-note"));
    } finally {
      this.navigationBusy = false;
      if (!this.closed) this.updateNavigationButtons();
    }
  }

  applyPresetSize() {
    if (this.closed) return;
    const size = this.plugin.modalSizeSettings || VN_MODAL_SIZE_DEFAULTS;
    this.modalEl.style.width = `min(${size.maxWidthPx}px, ${size.widthPercent}vw)`;
    this.modalEl.style.height = `${size.heightPercent}vh`;
    this.scheduleNativeEditorResize();
  }

  // Coalesce mounting, ResizeObserver and drag notifications into one viewport
  // measurement after a rendering opportunity. Never measure an unloaded view.
  scheduleNativeEditorResize() {
    if (this.closed || !this.nativeEditorReady || !this.leaf) return Promise.resolve(false);
    if (this.editorResizeTask) return this.editorResizeTask.promise;
    const leaf = this.leaf;
    const task = vnModalLayoutTask(this, () => {
      if (this.closed || this.leaf !== leaf || !this.nativeEditorReady) return false;
      if (typeof leaf.onResize === 'function') leaf.onResize();
      this.listAlignment?.refresh();
      this.toc?.position();
      return true;
    });
    this.editorResizeTask = task;
    task.promise.then(() => { if (this.editorResizeTask === task) this.editorResizeTask = null; });
    return task.promise;
  }

  // LMS marks both mouse surfaces with the exact owning EditorView DOM.
  // Portal only this modal editor's surfaces out of the modal clipping context.
  // Mobile editor-local surfaces keep their existing parent inside CodeMirror.
  installLmsOverlayBridge() {
    const portal = this.modalEl.closest('.modal-container');
    if (!portal) {
      console.warn(PLUGIN_TAG, 'Modal container not available for LMS overlay.');
      return;
    }
    this.overlayPortal = portal;
    portal.classList.add('lms-modal-editor-portal');
    if (typeof MutationObserver === 'function') {
      // Direct children ONLY. CodeMirror's many inner DOM changes are never
      // watched; this observer processes only LMS overlay insertions.
      this.overlayObserver = new MutationObserver(records => {
        for (const record of records) {
          if(vnIsMobile() && record.target===this.hostEl && this.nativeEditorReady &&
             Array.from(record.removedNodes).includes(this.leaf?.containerEl))
            vnScheduleMobileCloseControls(this.plugin);
          for (const node of record.addedNodes) {
            if (node.nodeType === 1 && node.classList?.contains(LMS_OVERLAY_CLASS)) {
              this.portalLmsOverlay(node);
              // MutationObserver runs after the same CodeMirror constructor
              // attached its hover marker to the body. No body-wide observer.
              this.reconcileLmsHoverMarker();
            }
          }
        }
      });
      this.overlayObserver.observe(this.modalEl, { childList: true });
      if(vnIsMobile())this.overlayObserver.observe(this.hostEl,{childList:true});
    }
  }

  portalLmsOverlay(overlay) {
    if (this.closed || !this.overlayPortal || !overlay?.classList?.contains(LMS_OVERLAY_CLASS)) return false;
    if (overlay.parentElement !== this.modalEl) return false;
    const editorDom = this.leaf?.view?.editor?.cm?.dom ||
      this.leaf?.containerEl?.querySelector?.('.cm-editor');
    if (!editorDom || !Object.hasOwn(overlay, '__lmsOwnerEditorDom') ||
        overlay.__lmsOwnerEditorDom !== editorDom) return false;
    this.overlayPortal.appendChild(overlay);
    this.portaledLmsOverlays.add(overlay);
    return true;
  }

  reconcileLmsHoverMarker() {
    if (this.closed || !this.overlayPortal || !this.portaledLmsOverlays.size) return false;
    const modalEditor = this.leaf?.view?.editor?.cm?.dom ||
      this.leaf?.containerEl?.querySelector?.('.cm-editor');
    if (!modalEditor) return false;
    const marker = Array.from(document.body.children).find(el =>
      el.classList?.contains(LMS_HOVER_MARKER_CLASS) &&
      Object.hasOwn(el, '__lmsOwnerEditorDom') && el.__lmsOwnerEditorDom === modalEditor
    );
    if (!marker) return false;
    this.overlayPortal.appendChild(marker);
    this.portaledLmsHoverMarkers.add(marker);
    return true;
  }

  reconcileLmsOverlay() {
    if (this.closed || !this.overlayPortal) return;
    const modalEditor = this.leaf?.view?.editor?.cm?.dom ||
      this.leaf?.containerEl?.querySelector?.('.cm-editor');
    if (!modalEditor) return;
    for (const el of Array.from(this.modalEl.children)) {
      if (el.classList?.contains(LMS_OVERLAY_CLASS)) this.portalLmsOverlay(el);
    }
    for (const el of Array.from(document.body.children)) {
      if (!el.classList?.contains(LMS_OVERLAY_CLASS) ||
          !Object.hasOwn(el, '__lmsOwnerEditorDom') || el.__lmsOwnerEditorDom !== modalEditor) continue;
      this.overlayPortal.appendChild(el);
      this.portaledLmsOverlays.add(el);
    }
    this.reconcileLmsHoverMarker();
  }

  diagnoseLmsOverlay() {
    if (!this.leaf || this.closed) {
      new Notice(uiText("ui.editor-dialog-no-obsidian-editor-is-open"));
      return;
    }
    this.reconcileLmsOverlay();
    const editor = this.leaf.containerEl?.querySelector?.('.cm-editor');
    const overlays = Array.from(this.portaledLmsOverlays).filter(el => el.isConnected);
    const overlay = overlays[overlays.length - 1];
    const hoverMarkers = Array.from(this.portaledLmsHoverMarkers).filter(el => el.isConnected);
    const rect = overlay?.getBoundingClientRect?.();
    const style = overlay ? getComputedStyle(overlay) : null;
    let hit = uiText("ui.non-testable");
    if (rect?.width > 0 && rect?.height > 0 && typeof document.elementsFromPoint === 'function') {
      const x = Math.max(0, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
      const y = Math.max(0, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
      hit = document.elementsFromPoint(x, y).some(el => el === overlay || overlay.contains(el)) ? 'ja' : 'nein';
    }
    const status = {
      editor: Boolean(editor), lmsOverlayCount: overlays.length,
      hoverMarkerCount: hoverMarkers.length,
      hoverMarkerParent: hoverMarkers[0]?.parentElement?.className || uiText("shared.missing"),
      overlayParent: overlay?.parentElement?.className || uiText("shared.missing"),
      overlayRect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
      display: style?.display || null, visibility: style?.visibility || null,
      pointerEvents: style?.pointerEvents || null, hitTest: hit
    };
    console.info(PLUGIN_TAG, 'LMS overlay diagnosis:', status);
    if (!overlay) {
      new Notice(uiText("ui.pkm-suite-diagnostics-no-block-margin-found"), 8000);
    } else if (!rect || !rect.width || !rect.height || style?.display === 'none') {
      new Notice(uiText("ui.pkm-suite-diagnostics-the-block-margin-is"), 8000);
    } else if (!hoverMarkers.length) {
      new Notice(uiText("ui.pkm-suite-diagnostics-the-block-margin-is-2"), 8000);
    } else {
      new Notice(uiText("ui.pkm-suite-diagnosis-mouse-surface-detected-mouse") + hit + '. Details in der Konsole.', 8000);
    }
  }

  async mountNativeEditor() {
    const workspace = this.app.workspace;
    try {
      if (this.closed) return;
      const managedWeblink = await vnModalIsWeblink(this.app,this.file);
      const initialMode = vnIsMobile() || managedWeblink ? 'preview' : 'source';
      if (this.closed) return;
      const origin = vnAttachedModalOrigin(workspace,this.originLeaf);
      this.previousLeaf = origin || workspace.activeLeaf || null;
      // A WORKSPACE-REGISTERED leaf is intentional: LMS maps CodeMirror
      // editors to files via workspace.getLeavesOfType('markdown').
      // Detached leaves (new WorkspaceLeaf(app)) do not meet that contract.
      this.modalLeafLayout = vnModalCreateRegisteredLeaf(this.plugin,origin);
      const leaf = this.modalLeafLayout.leaf;
      if (!leaf || leaf === this.previousLeaf) {
        throw new Error(uiText("ui.obsidian-could-not-create-a-new-editor-tab"));
      }
      this.leaf = leaf;
      const el = leaf.containerEl;
      if (!el || typeof el !== 'object' || !el.classList) {
        throw new Error('Der Editor besitzt kein einbettbares Workspace-Element.');
      }
      // Initialize CodeMirror only after placing the leaf in the modal (0.1.1).
      // LMS creates a separate fixed overlay when the CM extension starts.
      // 0.1.2 portals that overlay from the clipped modal into its full-window
      // modal container; the host must exist before setViewState runs.
      el.classList.add('lms-modal-editor-embedded-leaf');
      this.hostEl.appendChild(el);
      if (this.closed) return;
      // Keep the new leaf active while the modal is shown. Obsidian may defer
      // inactive tab views, which would break the embedded native editor.
      workspace.setActiveLeaf(leaf, { focus: false });
      await leaf.setViewState({
        type: VN_MODAL_NATIVE_VIEW_TYPE,
        state: { file: this.file.path, mode: initialMode, source: false },
        active: true
      }, { focus: false });
      await leaf.loadIfDeferred?.();
      if (this.closed) return;
      if (!vnModalLeafIsPresent(workspace, leaf)) {
        throw new Error(uiText("ui.the-markdown-editor-is-not-registered-as-a-workspace"));
      }
      const view = leaf.view;
      if (!view || view.getViewType() !== VN_MODAL_NATIVE_VIEW_TYPE || view.file?.path !== this.file.path) {
        throw new Error(uiText("ui.the-native-markdown-editor-was-not-fully-loaded"));
      }
      // Obsidian may internally reparent a registered workspace leaf during
      // setViewState. Return it to the same host if necessary, but only after
      // checking ownership. Normally this is already in place (no extra move).
      if (el.parentElement !== this.hostEl) this.hostEl.appendChild(el);
      this.messageEl.style.display = 'none';
      this.reconcileLmsOverlay();
      // Complete workspace/DOM writes first; do not force the viewport read in
      // the setViewState continuation while the document is still dirty.
      vnModalStabilizeWorkspace(this);
      // Native visibility preference remains unchanged; expand only this
      // freshly opened Weblink view, without saving a global fold preference.
      try {
        this.plugin.suiteApplyNoteProperties?.();
        if (managedWeblink) expandWeblinkProperties(view, this.file);
        else if (this.newNote && view.canShowProperties?.() !== false) {
          const editor = view.metadataEditor;
          const properties = Object.entries(editor?.serialize?.() || {});
          const onlyEmptyCategories = properties.length === 2 && properties.every(([key, value]) =>
            ['cat', 'sub'].includes(key.toLowerCase()) && Array.isArray(value) && !value.length)
            && new Set(properties.map(([key]) => key.toLowerCase())).size === 2;
          if (onlyEmptyCategories) editor.setCollapse?.(true, false);
        }
      } catch (error) { console.warn('[VN] Eigenschaften konnten nicht aufgeklappt werden:', error); }
      this.nativeEditorReady = true;
      this.toc?.ready();
      this.app.workspace.trigger('visual-navigator:modal-opened', this.file.path, managedWeblink);
      this.updateTitleRenameAvailability();
      vnScheduleMobileCloseControls(this.plugin);
      const sized = await this.scheduleNativeEditorResize();
      if (this.closed || this.leaf !== leaf) return;
      if (!sized) throw new Error(uiText("ui.the-editor-area-could-not-be-adjusted"));
      // Deferred LMS mounting is reconciled once after the settled viewport.
      this.reconcileLmsOverlay();
      // Correct visual list continuation alignment only if runtime geometry
      // confirms the correction. No changes to native Markdown transactions.
      if (view.editor?.cm && view.editor.cm.dom?.isConnected) {
        this.listAlignment = new VnModalListAlignment(view.editor.cm, this.modalEl);
      }
      // Default to paging rather than cursor movement when opening a
      // collection modal; clicking into the editor restores native arrow keys.
      if (this.navigationRoot && !this.newNote) this.focusNavigation();
      else if(vnIsMobile()){this.modalEl.tabIndex=-1;this.modalEl.focus({preventScroll:true});}
      else if (typeof view.editor?.focus === 'function') view.editor.focus();
      vnModalFinishEntrance(this, false);
    } catch (error) {
      if (this.closed) return;
      console.error(PLUGIN_TAG, 'Native editor initialization failed:', error);
      if(vnIsMobile()){await this.openRegularTab();return;}
      this.messageEl.setText(uiText("ui.could-not-embed-the-obsidian-editor"));
      this.messageEl.style.display = '';
      new Notice('Modal Editor: ' + (error?.message || String(error)), 8000);
      this.cleanupLeaf();
      vnModalFinishEntrance(this);
    }
  }

  toggleNoteActions(trigger) {
    if(this.noteActionsMenu){this.noteActionsMenu.close();return;}
    const file=this.file;
    if(this.closed || this.navigationBusy || this.app.vault.getFileByPath(file.path)!==file)return;
    const collection=this.plugin.store.get(this.plugin.store.data.selectedId);
    const collectionId=collection?.source?.paths?.includes(file.path)?collection.id:null;
    const menu=anchoredActionMenu(trigger.ownerDocument,trigger,[
      {title:uiText("ui.move-note"),icon:'folder-input',run:()=>new MoveNotesFilesModal(this.app,this.plugin,[file.path]).open()},
      {title:uiText('collections.duplicateNote'),icon:'copy-plus',run:()=>this.plugin.duplicateNote(file.path,collectionId)},
      {title:uiText("ui.delete-note-2"),icon:'trash-2',run:()=>this.confirmNoteDeletion(file)}
    ]);
    this.noteActionsMenu=menu;
    trigger.setAttribute('aria-expanded','true');
    // Escape closes the popup before the parent modal's Obsidian key scope.
    const scope=new Scope(this.scope);
    scope.register([], 'Escape', ()=>{
      menu.close();
      trigger.focus();
      return false;
    });
    this.app.keymap.pushScope(scope);
    menu.setOnClose(()=>{
      this.app.keymap.popScope(scope);
      this.noteActionsMenu=null;
      trigger.setAttribute('aria-expanded','false');
    });
  }

  confirmNoteDeletion(file) {
    if(this.closed || file!==this.file || this.app.vault.getFileByPath(file.path)!==file)return Promise.resolve(false);
    if(!this.noteDeletionDialog){
      const dialog=this.plugin.trashNotes([file.path]);
      this.noteDeletionDialog=dialog;
      void dialog.finished.then(()=>{if(this.noteDeletionDialog===dialog)this.noteDeletionDialog=null;});
    }
    return this.noteDeletionDialog.finished;
  }

  installNativeDeleteConfirmation() {
    // The native menu uses promptForDeletion, which can show a second
    // attachment prompt after the note is already gone. Scope redirection
    // to this open editor's note and keep the original method for other files.
    const manager=this.app.fileManager;
    const original=manager?.promptForDeletion;
    if(typeof original!=='function')return;
    const inherited=!Object.hasOwn(manager,'promptForDeletion');
    const modal=this;
    function promptForDeletion(file,...args){
      if(!modal.closed && modal.plugin.nativeEditorModal===modal && file===modal.file)
        return modal.confirmNoteDeletion(file);
      return original.call(this,file,...args);
    }
    manager.promptForDeletion=promptForDeletion;
    this.restoreNativeDeleteConfirmation=()=>{
      if(manager.promptForDeletion!==promptForDeletion)return;
      if(inherited)delete manager.promptForDeletion;
      else manager.promptForDeletion=original;
    };
  }

  async openRegularTab() {
    // Escape hatch: never leave a registered leaf behind when transitioning
    // to a standard Obsidian tab.
    const file = this.file;
    // Explicitly opening a normal tab is different from dismissing the modal
    // with Escape; only this action may reveal the underlying editor column.
    this.openingRegularTab = true;
    this.close();
    try {
      const leaf = this.app.workspace.getLeaf('tab');
      await leaf.openFile(file);
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
    } catch (error) {
      new Notice(uiText("ui.could-not-open-the-note-in-a"));
      console.error(PLUGIN_TAG, 'Failed to open regular tab:', error);
    }
  }

  cleanupLeaf() {
    const leaf = this.leaf;
    this.leaf = null;
    if (leaf) {
      try { leaf.detach(); } catch (e) {
        console.warn(PLUGIN_TAG, 'Leaf cleanup failed:', e);
      }
    }
    vnModalReleaseRegisteredLeaf(this.modalLeafLayout);
    this.modalLeafLayout = null;
    // Escape / the normal close button in Modal mode must return to the VN
    // gallery, NOT activate an old editor tab. Activating that tab fires
    // active-leaf-change and makes VN restore the native editor column.
    // The existing native leaf is preserved (never detached); the explicit
    // "Im Tab öffnen" action above is the only path that reveals it.
    const original = this.previousLeaf;
    this.previousLeaf = null;
    const modalWorkflow = this.plugin.store?.data?.noteCardOpenMode === 'modal' || (vnIsMobile() && !!this.mobileOriginView);
    const ws = this.app.workspace;
    const gallery = !this.originLeaf && modalWorkflow && !this.openingRegularTab
      ? ws.getLeavesOfType(VIEW_TYPE).find(item => this.mobileOriginView ? item.view===this.mobileOriginView : vnVtnPathInRoot(ws, item)) : null;
    const destination = gallery || (this.originLeaf ? vnAttachedModalOrigin(ws,original) : original);
    if (destination && destination !== leaf && ws.activeLeaf !== destination) {
      try {
        ws.setActiveLeaf(destination, { focus: false });
      } catch (error) {
        console.warn(PLUGIN_TAG, 'Could not restore previous tab:', error);
      }
    }
    if (gallery) {
      this.plugin.modalNativeEditorVisible = false;
      this.plugin.scheduleWorkspaceWidths();
    }
  }

  onClose() {
    this.closed = true;
    this.noteActionsMenu?.close();
    this.restoreNativeDeleteConfirmation?.();
    this.restoreNativeDeleteConfirmation=null;
    this.modalEl.style.removeProperty('--ovn-note-stable-top');
    this.mobileInsetWidth = null;
    this.toc?.dispose();
    this.toc=null;
    if (this.titleRenameListener) this.app.vault.offref(this.titleRenameListener);
    this.titleRenameListener = null;
    if (this.navigationKeyHandler) {
      this.navigationKeyTarget?.removeEventListener('keydown', this.navigationKeyHandler, true);
      this.navigationKeyHandler = null;
      this.navigationKeyTarget = null;
    }
    if (this.clipboardKeyHandler) {
      this.clipboardKeyTarget?.removeEventListener('keydown', this.clipboardKeyHandler, true);
      this.clipboardKeyHandler = null;
      this.clipboardKeyTarget = null;
    }
    this.listAlignment?.dispose();
    this.listAlignment = null;
    this.overlayObserver?.disconnect();
    this.sizeObserver?.disconnect();
    this.sizeObserver = null;
    this.nativeEditorReady = false;
    this.editorResizeTask?.cancel();
    this.editorResizeTask = null;
    this.overlayObserver = null;
    this.cleanupLeaf();
    // A native Obsidian Modal may restore keyboard focus to the triggering
    // preview card after closing. In modal workflow there is no persistent
    // native note tab: do not leave a blue current-note/focus frame behind.
    if (!this.originLeaf && !this.openingRegularTab && this.plugin.store?.data?.noteCardOpenMode === 'modal') {
      this.plugin.refreshActiveNoteCards();
      const doc = this.modalEl?.ownerDocument;
      const win = doc?.defaultView;
      win?.requestAnimationFrame?.(() => {
        const focused = doc?.activeElement;
        if (focused?.matches?.('.ovn-root .ovn-card')) focused.blur();
      });
    }
    // A native Markdown view normally destroys its own LMS overlays. If an
    // asynchronous teardown did not, do not leave a clickable ghost surface.
    for (const overlay of this.portaledLmsOverlays) overlay.remove();
    this.portaledLmsOverlays.clear();
    // Destroy the modal's moved marker only; never touch background editors.
    for (const marker of this.portaledLmsHoverMarkers) marker.remove();
    this.portaledLmsHoverMarkers.clear();
    this.overlayPortal?.classList?.remove('lms-modal-editor-portal');
    this.overlayPortal = null;
    clearNoteBackdrop(this);
    vnModalEndEntrance(this);
    // A slow view initialization may leave a temporary DOM shell in the host.
    // Remove it explicitly; the editor leaf has already been detached.
    this.hostEl?.empty?.();
    // If setViewState resolves after closing, mountNativeEditor notices the
    // closed flag and does not reattach DOM or activate the leaf.
    this.contentEl.empty();
    if (this.plugin.nativeEditorModal === this) this.plugin.nativeEditorModal = null;
    // Optional, notification-only bridge: when a modal is dismissed, the
    // navigator may clear its transient file highlight. No VTN dependency.
    // The explicit "Im Tab öffnen" action retains normal tab highlighting.
    if (this.file?.path) this.app.workspace.trigger('visual-navigator:modal-session-ended', this.file.path);
    if (!this.openingRegularTab && this.file?.path) {
      this.app.workspace.trigger('visual-navigator:modal-closed', this.file.path);
    }
  }
}


// A separate native media preview, deliberately isolated from the LMS
// Markdown editor. The built-in Obsidian view handles PDF paging and image
// zoom, rather than reproducing or overriding those controls in JavaScript.
function vnKeepWebViewersSessionOnly(workspace) {
  const original = workspace.getLayout;
  const getLayout = function (...args) {
    const snapshot = original.apply(this, args);
    const pending = [snapshot.main, snapshot.left, snapshot.right, snapshot.floating].filter(Boolean);
    while (pending.length) {
      const item = pending.pop();
      if (item.type === 'leaf' && item.state?.type === 'webviewer') {
        // Keep Obsidian's tab indices valid without storing a restorable page.
        item.state = {type:'empty',state:{}};
        delete item.pinned;
        delete item.group;
      }
      if (Array.isArray(item.children)) pending.push(...item.children);
    }
    return snapshot;
  };
  workspace.getLayout = getLayout;
  return () => {
    if (workspace.getLayout === getLayout) workspace.getLayout = original;
  };
}

function vnStopWebViewerPlayback(host) {
  for (const guest of host?.querySelectorAll('webview') || []) guest.remove();
}

function vnDetachWebViewer(leaf) {
  // A deliberately closed viewer should not come back through Undo Close Tab.
  const getViewState = leaf.getViewState;
  leaf.getViewState = () => ({type:'empty',state:{}});
  try { leaf.detach(); }
  finally { leaf.getViewState = getViewState; }
}

let webViewerTitleId = 0;
class VnWebViewerModal extends Modal {
  constructor(app, plugin, originLeaf, url) {
    super(app);
    this.plugin = plugin;
    this.originLeaf = originLeaf;
    this.url = url;
    this.originNoteModal = plugin.nativeEditorModal?.leaf === originLeaf ? plugin.nativeEditorModal : null;
  }

  onOpen() {
    this.modalEl.addClass('lms-modal-editor-window', 'ovn-web-viewer-modal');
    this.contentEl.addClass('lms-modal-editor-content');
    const size = this.plugin.modalSizeSettings || VN_MODAL_SIZE_DEFAULTS;
    this.modalEl.style.width = `min(${size.maxWidthPx}px, ${size.widthPercent}vw)`;
    this.modalEl.style.height = `${size.heightPercent}vh`;
    const title = uiText("ui.web-viewer-dialog-title");
    const toolbar = this.contentEl.createDiv({cls:'lms-modal-editor-toolbar'});
    const titleEl = toolbar.createDiv({cls:'lms-modal-editor-title',text:title});
    titleEl.id = 'pkm-web-viewer-title-' + (++webViewerTitleId);
    this.modalEl.setAttribute('aria-labelledby',titleEl.id);
    const actions = toolbar.createDiv({cls:'lms-modal-editor-actions'});
    this.openTabButton = actions.createEl('button',{cls:'lms-modal-editor-open-tab',text:uiText("ui.open-in-tab"),attr:{type:'button'}});
    this.openTabButton.disabled = true;
    this.openTabButton.addEventListener('click',()=>void this.openInTab());
    this.fullViewButton = actions.createEl('button',{text:uiText('weblink.fullView'),attr:{type:'button','aria-pressed':'false'}});
    this.fullViewButton.addEventListener('click',()=>this.toggleFullView());
    this.openBrowserButton = actions.createEl('button',{text:uiText('weblink.openBrowser'),attr:{type:'button'}});
    this.openBrowserButton.disabled = true;
    this.openBrowserButton.addEventListener('click',()=>void this.openInBrowser());
    vnPlaceDesktopNoteClose(this,toolbar);
    this.host = this.contentEl.createDiv({cls:'lms-modal-editor-host'});
    vnInstallModalResizeHandles(this);
    this.ownerWindow = this.modalEl.ownerDocument.defaultView;
    this.stopPlayback = () => vnStopWebViewerPlayback(this.host);
    this.ownerWindow.addEventListener('pagehide', this.stopPlayback);
    void this.mountViewer();
  }

  async mountViewer() {
    const workspace = this.app.workspace;
    try {
      this.layout = vnModalCreateRegisteredLeaf(this.plugin,this.originLeaf);
      const leaf = this.layout.leaf;
      this.leaf = leaf;
      // Only a real editor tab is allowed to restore a website on restart.
      const serialize = leaf.serialize;
      if (typeof serialize === 'function') leaf.serialize = function (...args) {
        const record = serialize.apply(this, args);
        return {...record, state:{type:'empty',state:{}}};
      };
      leaf.containerEl.classList.add('lms-modal-editor-embedded-leaf');
      await leaf.setViewState({type:'webviewer',state:{},active:false});
      if (this.closed) return;
      if (leaf.view?.getViewType?.() !== 'webviewer')
        throw new Error(uiText("ui.please-activate-the-obsidian-extension-web-viewer"));
      workspace.setActiveLeaf(leaf,{focus:false});
      this.host.append(leaf.containerEl);
      if (this.url) {
        await leaf.setViewState({type:'webviewer',state:{url:this.url,navigate:true},active:false});
        if (this.closed) return;
        if (leaf.containerEl.parentElement !== this.host) this.host.append(leaf.containerEl);
      }
      const win = this.modalEl.ownerDocument.defaultView;
      this.resizeObserver = new win.ResizeObserver(() => leaf.onResize?.());
      this.resizeObserver.observe(this.host);
      this.openTabButton.disabled = false;
      this.openBrowserButton.disabled = false;
      this.openTabButton.focus({preventScroll:true});
    } catch (error) {
      if (this.closed) return;
      this.close();
      new Notice(error?.message || uiText("ui.web-viewer-could-not-be-opened"),8000);
    }
  }

  toggleFullView() {
    const style = this.modalEl.style;
    if (this.normalGeometry) {
      Object.assign(style,this.normalGeometry);
      this.normalGeometry = null;
    } else {
      this.normalGeometry = {width:style.width,height:style.height,top:style.top,left:style.left};
      Object.assign(style,{width:'100vw',height:'100vh',top:'0px',left:'0px'});
    }
    const expanded = Boolean(this.normalGeometry);
    this.modalEl.classList.toggle('ovn-web-viewer-full',expanded);
    this.fullViewButton.setAttribute('aria-pressed',String(expanded));
    this.fullViewButton.textContent = uiText(expanded ? 'weblink.exitFullView' : 'weblink.fullView');
  }

  currentAddress() {
    const address = this.leaf?.getViewState()?.state?.url || this.url;
    if (!address) return null;
    try {
      const url = new URL(address);
      if (['http:','https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return url.href;
    } catch (_) {}
    return null;
  }

  async openInBrowser() {
    this.openBrowserButton.disabled = true;
    try {
      const address = this.currentAddress();
      if (!address) throw new Error(uiText('weblink.noBrowserAddress'));
      await this.ownerWindow.require('electron').shell.openExternal(address);
      if (!this.closed) this.close();
    } catch (error) {
      if (this.closed) return;
      this.openBrowserButton.disabled = false;
      new Notice(uiText('weblink.browserError',{error:error?.message || String(error)}),8000);
    }
  }

  async openInTab() {
    this.openTabButton.disabled = true;
    this.openBrowserButton.disabled = true;
    const workspace = this.app.workspace;
    const url = this.currentAddress();
    const parent = this.originNoteModal;
    let tab;
    try {
      const origin = vnAttachedModalOrigin(workspace,parent ? parent.previousLeaf : this.originLeaf);
      const tabs = origin?.parent;
      if (tabs?.type === 'tabs' && typeof workspace.createLeafInParent === 'function')
        tab = workspace.createLeafInParent(tabs,tabs.children.length);
      else {
        if (origin) workspace.setActiveLeaf(origin,{focus:false});
        tab = workspace.getLeaf('tab');
      }
      await tab.setViewState({type:'webviewer',state:url ? {url,navigate:true} : {},active:false});
      if (this.closed) {
        vnDetachWebViewer(tab);
        return;
      }
      if (tab.view?.getViewType?.() !== 'webviewer')
        throw new Error(uiText("ui.please-activate-the-obsidian-extension-web-viewer"));
    } catch (error) {
      if (tab) vnDetachWebViewer(tab);
      if (this.closed) return;
      this.openTabButton.disabled = false;
      this.openBrowserButton.disabled = false;
      new Notice(error?.message || uiText("ui.web-viewer-could-not-be-opened"),8000);
      return;
    }
    this.openedTab = tab;
    this.close();
    if (parent && !parent.closed) parent.close();
    workspace.setActiveLeaf(tab,{focus:true});
  }

  onClose() {
    this.closed = true;
    this.resizeObserver?.disconnect();
    this.ownerWindow?.removeEventListener('pagehide', this.stopPlayback);
    this.stopPlayback?.();
    try { if (this.leaf) vnDetachWebViewer(this.leaf); }
    catch (error) { console.warn('[Visual Navigator] Web Viewer leaf cleanup:',error); }
    vnModalReleaseRegisteredLeaf(this.layout);
    const workspace = this.app.workspace;
    const next = !this.openedTab && vnAttachedModalOrigin(workspace,this.originLeaf);
    if (next) workspace.setActiveLeaf(next,{focus:false});
    this.contentEl.empty();
    if (this.plugin.webViewerModal === this) this.plugin.webViewerModal = null;
  }
}

class VnAttachmentModal extends Modal {
  constructor(app, plugin, file, originLeaf = null, navigationFiles = []) {
    super(app);
    vnModalPrimeEntrance(this);
    this.plugin = plugin;
    this.file = file;
    this.originLeaf = originLeaf;
    this.navigationFiles = navigationFiles.filter(vnIsModalAttachment);
    this.navigationIndex = this.navigationFiles.indexOf(file);
    this.navigationBusy = false;
    this.previewReady = false;
    this.preloadedImages = new Map();
    this.closed = false;
    this.leaf = null;
    this.previousLeaf = null;
    this.modalLeafLayout = null;
    this.openingRegularTab = false;
    this.resizeObserver = null;
    this.resizeFrame = null;
  }
  onOpen() {
    this.closed = false;
    this.modalEl.addClass('lms-modal-editor-window');
    this.containerEl.addClass('ovn-note-modal-container');
    this.modalEl.addClass('ovn-attachment-modal-window');
    vnModalStageEntrance(this);
    applyNoteBackdrop(this,this.plugin.store.data.noteBackdrop,{allowMobile:true});
    this.contentEl.addClass('lms-modal-editor-content');
    this.applyPresetSize();
    const toolbar = this.contentEl.createDiv({ cls: 'lms-modal-editor-toolbar' });
    this.fileTitle = toolbar.createDiv({ cls: 'lms-modal-editor-title', text: this.file.name });
    this.fileTitle.setAttribute('title', this.file.path);
    const actions = toolbar.createDiv({ cls: 'lms-modal-editor-actions' });
    vnPlaceDesktopNoteClose(this, toolbar);
    const openTab = this.openTab = actions.createEl('button', { cls: 'lms-modal-editor-open-tab', text: uiText("ui.open-in-tab") });
    openTab.type = 'button';
    openTab.addEventListener('click', () => void this.openRegularTab());
    if (this.navigationIndex !== -1 && this.navigationFiles.length > 1) {
      const pager = actions.createDiv({cls:'vn-modal-note-navigation ovn-attachment-pager'});
      pager.setAttribute('role','group');
      pager.setAttribute('aria-label',uiText("attachmentPaging.group"));
      pager.tabIndex = -1;
      this.pager = pager;
      const makeArrow = (label, icon, direction) => {
        const button = pager.createEl('button',{cls:'vn-modal-note-arrow',attr:{type:'button','aria-label':label}});
        setIcon(button,icon);
        button.addEventListener('click',()=>{
          pager.focus({preventScroll:true});
          void this.navigateAttachment(direction);
        });
        return button;
      };
      this.previous = makeArrow(uiText("attachmentPaging.previous"),'chevron-left',-1);
      this.next = makeArrow(uiText("attachmentPaging.next"),'chevron-right',1);
      this.attachmentKeyTarget = pager.ownerDocument.defaultView;
      this.attachmentKeyHandler = event=>{
        const doc=pager.ownerDocument;
        const topModal=Array.from(doc.querySelectorAll('.modal-container .modal'))
          .filter(modal=>modal.getClientRects().length).at(-1);
        if(this.closed || event.defaultPrevented || topModal!==this.modalEl ||
           (!this.modalEl.contains(event.target) && event.target!==doc.body && event.target!==doc) ||
           event.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="slider"]'))return;
        const direction = vnModalArrowDirection(event,false);
        if (!direction || !this.attachmentTarget(direction)) return;
        event.preventDefault();
        event.stopPropagation();
        void this.navigateAttachment(direction);
      };
      this.attachmentKeyTarget?.addEventListener('keydown',this.attachmentKeyHandler,true);
      this.attachmentDeleteEvent = this.app.vault.on('delete',()=>this.updateAttachmentPager());
      this.updateAttachmentPager();
    }
    this.messageEl = this.contentEl.createDiv({ cls: 'lms-modal-editor-message', text: uiText("ui.opening-preview") });
    this.hostEl = this.contentEl.createDiv({ cls: 'lms-modal-editor-host ovn-attachment-modal-host' });
    this.mountTask = this.mountNativeAttachment();
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleResize());
      this.resizeObserver.observe(this.modalEl);
    }
  }
  attachmentTarget(direction) {
    for(let index=this.navigationIndex+direction;index>=0&&index<this.navigationFiles.length;index+=direction){
      const file=this.navigationFiles[index];
      if(this.app.vault.getAbstractFileByPath(file.path)===file)return {file,index};
    }
    return null;
  }

  updateAttachmentPager() {
    if (!this.pager) return;
    this.previous.disabled = !this.previewReady || this.navigationBusy || !this.attachmentTarget(-1);
    this.next.disabled = !this.previewReady || this.navigationBusy || !this.attachmentTarget(1);
    this.openTab.disabled = this.navigationBusy;
  }

  preloadAdjacentImages() {
    const files=[this.attachmentTarget(-1)?.file,this.attachmentTarget(1)?.file]
      .filter(file=>file && file.extension.toLowerCase()!=='pdf');
    for(const file of this.preloadedImages.keys())
      if(!files.includes(file))this.preloadedImages.delete(file);
    const Image=this.hostEl?.ownerDocument.defaultView?.Image;
    if(!Image)return;
    for(const file of files){
      const url=this.app.vault.getResourcePath(file);
      if(this.preloadedImages.get(file)?.src===url)continue;
      const image=new Image();
      image.src=url;
      void image.decode?.().catch(()=>{});
      this.preloadedImages.set(file,image);
    }
  }

  captureAttachmentImage(nextFile) {
    const win=this.hostEl.ownerDocument.defaultView;
    if(nextFile.extension.toLowerCase()==='pdf' || this.leaf?.view?.getViewType?.()!=='image' ||
       win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)return null;
    const viewport=this.hostEl.querySelector('.view-content');
    const image=viewport?.querySelector('img');
    if(!image?.naturalWidth)return null;
    const hostRect=this.hostEl.getBoundingClientRect();
    const viewRect=viewport.getBoundingClientRect();
    const imageRect=image.getBoundingClientRect();
    if(!viewRect.width || !imageRect.width)return null;
    const overlay=this.hostEl.createDiv({cls:'ovn-attachment-transition',attr:{'aria-hidden':'true'}});
    Object.assign(overlay.style,{left:viewRect.left-hostRect.left+'px',top:viewRect.top-hostRect.top+'px',
      width:viewRect.width+'px',height:viewRect.height+'px'});
    const snapshot=overlay.createEl('img',{attr:{src:image.currentSrc||image.src,alt:''}});
    Object.assign(snapshot.style,{left:imageRect.left-viewRect.left+'px',top:imageRect.top-viewRect.top+'px',
      width:imageRect.width+'px',height:imageRect.height+'px',objectFit:win.getComputedStyle(image).objectFit});
    return overlay;
  }

  async fadeAttachmentImage(overlay) {
    const image=this.hostEl.querySelector('.ovn-attachment-embedded-leaf .view-content img');
    if(image?.decode){
      let timeout;
      try{
        await Promise.race([image.decode(),new Promise(resolve=>{timeout=setTimeout(resolve,900);})]);
      }catch(_){}finally{clearTimeout(timeout);}
    }
    if(this.closed || this.transitionOverlay!==overlay)return;
    const animation=overlay.animate?.([{opacity:1},{opacity:0}],{duration:190,easing:'ease-out',fill:'forwards'});
    if(animation)await animation.finished.catch(()=>{});
    overlay.remove();
    if(this.transitionOverlay===overlay)this.transitionOverlay=null;
  }

  async loadAttachment(file) {
    const leaf = this.leaf;
    // Keep using Obsidian's native image and PDF views when switching files.
    await leaf.openFile(file,{active:true});
    if (this.closed || leaf !== this.leaf) return false;
    if (leaf.view?.file !== file) throw new Error(uiText("ui.the-native-preview-could-not-load-the-file"));
    if (leaf.containerEl.parentElement !== this.hostEl) this.hostEl.appendChild(leaf.containerEl);
    leaf.onResize?.();
    this.scheduleResize();
    return true;
  }

  async navigateAttachment(direction) {
    if (this.closed || !this.previewReady || this.navigationBusy) return;
    const target = this.attachmentTarget(direction);
    if (!target) return;
    this.navigationBusy = true;
    this.updateAttachmentPager();
    this.transitionOverlay?.remove();
    this.transitionOverlay=null;
    let overlay;
    try {
      overlay=this.transitionOverlay=this.captureAttachmentImage(target.file);
      if (!await this.loadAttachment(target.file)) return;
      this.file = target.file;
      this.navigationIndex = target.index;
      this.preloadAdjacentImages();
      if(overlay)void this.fadeAttachmentImage(overlay);
      this.fileTitle.setText(this.file.name);
      this.fileTitle.setAttribute('title',this.file.path);
      this.pager.focus({preventScroll:true});
      this.app.workspace.trigger('visual-navigator:modal-opened',this.file.path,false);
    } catch (error) {
      if (this.closed) return;
      overlay?.remove();
      if(this.transitionOverlay===overlay)this.transitionOverlay=null;
      console.warn('[PKM Suite] Attachment navigation:',error);
      if (this.leaf?.view?.file !== this.file) {
        try { await this.loadAttachment(this.file); }
        catch (_) { this.close(); }
      }
      new Notice(uiText("attachmentPaging.failed"));
    } finally {
      this.navigationBusy = false;
      if (!this.closed) this.updateAttachmentPager();
    }
  }

  applyPresetSize() {
    if (this.closed) return;
    const size = this.plugin.modalSizeSettings || VN_MODAL_SIZE_DEFAULTS;
    this.modalEl.style.width = `min(${size.maxWidthPx}px, ${size.widthPercent}vw)`;
    this.modalEl.style.height = `${size.heightPercent}vh`;
    this.scheduleResize();
  }
  scheduleResize() {
    if (this.closed || this.resizeFrame !== null || typeof requestAnimationFrame !== 'function') return;
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = null;
      if (!this.closed) this.leaf?.onResize?.();
    });
  }
  async mountNativeAttachment() {
    const workspace = this.app.workspace;
    try {
      if (this.closed) return false;
      const origin = vnAttachedModalOrigin(workspace,this.originLeaf);
      this.previousLeaf = origin || workspace.activeLeaf || null;
      this.modalLeafLayout = vnModalCreateRegisteredLeaf(this.plugin,origin);
      const leaf = this.modalLeafLayout.leaf;
      if (!leaf || leaf === this.previousLeaf || !leaf.containerEl) {
        throw new Error(uiText("ui.obsidian-could-not-provide-a-preview-view"));
      }
      this.leaf = leaf;
      leaf.containerEl.classList.add('lms-modal-editor-embedded-leaf', 'ovn-attachment-embedded-leaf');
      this.hostEl.appendChild(leaf.containerEl);
      if (this.closed) return false;
      workspace.setActiveLeaf(leaf, { focus: false });
      if (!await this.loadAttachment(this.file)) return false;
      this.messageEl.style.display = 'none';
      this.previewReady = true;
      this.preloadAdjacentImages();
      this.updateAttachmentPager();
      if (this.pager) this.app.workspace.trigger('visual-navigator:modal-opened',this.file.path,false);
      vnModalFinishEntrance(this);
      return true;
    } catch (error) {
      if (this.closed) return false;
      console.error('[Visual Navigator] Native Anhangsvorschau:', error);
      this.messageEl.setText(uiText("ui.could-not-open-the-preview-you-can"));
      if (!this.suppressFailureNotice) new Notice(uiText("ui.pkm-suite-this-attachment-cannot-be-previewed"), 7000);
      // A partly created leaf must not survive an initialization error.
      this.cleanupLeaf();
      vnModalFinishEntrance(this);
      return false;
    }
  }
  async openRegularTab() {
    if(this.navigationBusy)return;
    const file = this.file;
    this.openingRegularTab = true;
    this.close();
    try {
      const leaf = this.app.workspace.getLeaf('tab');
      await leaf.openFile(file, { active: true });
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
    } catch (error) {
      console.error('[Visual Navigator] Native Anhangsansicht:', error);
      new Notice(uiText("ui.could-not-open-the-file-in-a"));
    }
  }
  cleanupLeaf() {
    const leaf = this.leaf;
    this.leaf = null;
    if (leaf) {
      try { leaf.detach?.(); } catch (error) { console.warn('[Visual Navigator] Attachment leaf cleanup:', error); }
    }
    vnModalReleaseRegisteredLeaf(this.modalLeafLayout);
    this.modalLeafLayout = null;
    const workspace = this.app.workspace;
    const gallery = !this.originLeaf && !this.openingRegularTab && this.plugin.store?.data?.noteCardOpenMode === 'modal'
      ? workspace.getLeavesOfType(VIEW_TYPE).find(item => vnVtnPathInRoot(workspace, item)) : null;
    const destination = gallery || (this.originLeaf ? vnAttachedModalOrigin(workspace,this.previousLeaf) : this.previousLeaf);
    this.previousLeaf = null;
    if (destination && destination !== leaf) {
      try { workspace.setActiveLeaf(destination, { focus: false }); }
      catch (error) { console.warn('[Visual Navigator] Attachment focus restoration:', error); }
    }
    if (gallery) {
      this.plugin.modalNativeEditorVisible = false;
      this.plugin.scheduleWorkspaceWidths();
    }
  }
  onClose() {
    this.attachmentKeyTarget?.removeEventListener('keydown',this.attachmentKeyHandler,true);
    if (this.attachmentDeleteEvent) this.app.vault.offref(this.attachmentDeleteEvent);
    this.closed = true;
    this.preloadedImages.clear();
    this.transitionOverlay?.remove();
    this.transitionOverlay=null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.resizeFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.resizeFrame);
    }
    this.resizeFrame = null;
    this.cleanupLeaf();
    if (!this.originLeaf && !this.openingRegularTab && this.plugin.store?.data?.noteCardOpenMode === 'modal') {
      this.plugin.refreshActiveNoteCards();
      const doc=this.modalEl?.ownerDocument;
      doc?.defaultView?.requestAnimationFrame?.(() => {
        const focused=doc.activeElement;
        if (focused?.matches?.('.ovn-root .ovn-card')) focused.blur();
      });
    }
    this.hostEl?.empty?.();
    this.contentEl.empty();
    clearNoteBackdrop(this);
    vnModalEndEntrance(this);
    if (this.plugin.nativeAttachmentModal === this) this.plugin.nativeAttachmentModal = null;
    // Keep attachment and Markdown modals consistent for the optional VTN
    // file-selection lifecycle. No observation or polling is required.
    if (this.pager) this.app.workspace.trigger('visual-navigator:modal-session-ended',this.file.path);
    if (!this.openingRegularTab && this.file?.path) {
      this.app.workspace.trigger('visual-navigator:modal-closed', this.file.path);
    }
  }
}



// Shared implementation; retain each module's native Obsidian API bindings.
const {exclusiveInstall, exclusiveReferences, exclusiveTarget} = require('../asset-ownership.cjs')({TFile,TFolder,Notice});

async function duplicateMarkdownNote(app, sourcePath, target = null) {
  const {vault} = app;
  const source = vault.getAbstractFileByPath(sourcePath);
  if (!vnIsMarkdownFile(source)) throw Error(uiText('ui.this-note-is-no-longer-available'));
  const text = await vault.read(source);
  const checkSource = async () => {
    if (vault.getAbstractFileByPath(sourcePath) !== source || await vault.read(source) !== text || source.path !== sourcePath)
      throw Error(uiText('collections.duplicateSourceChanged'));
    // Reading mode has no pending editing buffer. Never save an open editor
    // as a side effect of duplicating its file.
    if (assetOpenEditors(app, sourcePath).some(view => view.getMode?.() !== 'preview' && view.editor?.getValue?.() !== text))
      throw Error(uiText('collections.duplicateSaveFirst'));
  };
  await checkSource();
  const sourceFolder = sourcePath.slice(0, sourcePath.lastIndexOf('/') + 1);
  const folder = target ? (target.path ? target.path + '/' : '') : sourceFolder;
  const checkTarget = () => {
    if (!target) return;
    const current = target.path ? vault.getAbstractFileByPath(target.path) : vault.getRoot();
    if (current !== target.folder || (target.path && current.path !== target.path))
      throw Error(uiText('ui.the-selected-folder-no-longer-exists'));
  };
  checkTarget();
  const changesFolder = sourceFolder !== folder;
  const basename = source.basename;
  const word = uiText('collections.copySuffix');
  let path;
  for (let number = changesFolder ? 0 : 1; number <= 10000; number++) {
    const suffix = number ? ` (${word}${number === 1 ? '' : ' ' + number})` : '';
    const candidate = `${folder}${basename}${suffix}.md`;
    if (await assetDestinationAvailable(app, candidate)) {
      path = candidate;
      break;
    }
  }
  if (!path) throw Error(uiText('collections.duplicateNameUnavailable'));

  const refs = exclusiveReferences(app, source, text, {includeDocuments:changesFolder});
  const assets = new Map(refs.filter(({file}) => !/\.(?:md|base|canvas)$/i.test(file.name))
    .map(({file}) => [file.path, file]));
  // Check the native index as well. Unknown placement or syntax must not
  // leave the duplicate pointing to an attachment owned by the source.
  const inventory = inspectNoteAssets(app, source, undefined, null, text);
  if (inventory.links.some(({file}) => !/\.(?:md|base|canvas)$/i.test(file.name) && !assets.has(file.path)))
    throw Error(uiText('collections.duplicateAttachmentLink'));
  const targets = new Map();
  const reserved = new Set();
  const destination = {path, basename: path.slice(folder.length, -3)};
  for (const [original, file] of assets) targets.set(original, await exclusiveTarget(app, destination, file, reserved));
  const edits = refs.map(ref => {
    const copiedAsset = targets.get(ref.file.path);
    const targetPath = copiedAsset?.path || ref.file.path;
    const relativePath = assetRelativePath(path, targetPath);
    if (ref.syntax !== 'wiki') return {...ref, new: assetEncodeMarkdownPath(relativePath)};
    if (/[#|\[\]]/.test(targetPath))
      throw Error(uiText(copiedAsset ? 'collections.duplicateAttachmentLink' : 'collections.copyNoteLinkFailed'));
    // Links to other documents continue to point to their original locations.
    const explicitRelativePath = relativePath.startsWith('../') ? relativePath : './' + relativePath;
    return {...ref, new: copiedAsset ? targetPath : explicitRelativePath};
  }).sort((a,b) => b.start - a.start);
  const content = applyAssetLinkEdits(text, edits);
  assertOrdinaryFileTarget(app,path);
  const created = [];
  try {
    for (const [original, {path: target, folder: targetFolder}] of targets) {
      checkTarget();
      const file = assets.get(original);
      if (vault.getAbstractFileByPath(original) !== file) throw Error(uiText('collections.duplicateSourceChanged'));
      if (targetFolder && !vault.getAbstractFileByPath(targetFolder)) {
        try { await vault.createFolder(targetFolder); }
        catch (error) { if (!(vault.getAbstractFileByPath(targetFolder) instanceof TFolder)) throw error; }
      }
      const bytes = await vault.readBinary(file);
      const checksum = await assetSHA256(bytes);
      if (!await assetDestinationAvailable(app, target)) throw Error(uiText('collections.duplicateNameUnavailable'));
      const copy = await vault.createBinary(target, bytes);
      created.push({copy, target, checksum});
      if (copy.path !== target || await assetSHA256(await vault.readBinary(copy)) !== checksum)
        throw Error(uiText('collections.duplicateAttachmentCopyFailed'));
    }
    await checkSource();
    if (!await assetDestinationAvailable(app, path)) throw Error(uiText('collections.duplicateNameUnavailable'));
    checkTarget();
    assertOrdinaryFileTarget(app,path);
    return await vault.create(path, content);
  } catch (error) {
    // If the Markdown file reached disk, keep its attachments. Otherwise
    // remove only files this attempt created and whose contents still match.
    if (await assetDestinationAvailable(app, path).catch(() => false)) {
      for (const {copy,target,checksum} of created.reverse()) try {
        if (vault.getAbstractFileByPath(target) === copy && await assetSHA256(await vault.readBinary(copy)) === checksum)
          await vault.delete(copy);
      } catch (cleanupError) { console.warn('[Visual Navigator] Could not clean up a note copy:', cleanupError); }
    }
    throw error;
  }
}




class VisualNavigatorPlugin extends Plugin {
  trashNotes(paths,onResult,allFiles,options){const modal=new VnNotesTrashModal(this.app,this,paths,onResult,allFiles,options);modal.open();return modal;}
  async onload() {
    let raw = await this.loadData();
    const migrateMobileColumns = raw?.mobileTwoColumnsDefaultApplied !== true;
    // One-time read-only migration of the standalone LME size preferences.
    // Never change or disable the old plugin automatically.
    let migratedModalSettings = false;
    if (raw?.schemaVersion === SCHEMA_VERSION && Array.isArray(raw.containers) &&
        (raw.modalWidthPercent === undefined || raw.modalHeightPercent === undefined)) {
      try {
        const oldPath = `${this.app.vault.configDir}/plugins/lms-modal-editor-test/data.json`;
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(oldPath)) {
          const old = JSON.parse(await adapter.read(oldPath));
          const next = { ...(raw || {}) };
          for (const [target, source] of [['modalWidthPercent', 'widthPercent'], ['modalHeightPercent', 'heightPercent']]) {
            if (next[target] === undefined && old?.[source] !== undefined) {
              next[target] = vnNormalizeModalPercent(old[source], VN_MODAL_SIZE_DEFAULTS[source]);
              migratedModalSettings = true;
            }
          }
          raw = next;
        }
      } catch (error) {
        console.warn('[Visual Navigator] Alte Modal-Fenstergröße konnte nicht übernommen werden:', error);
      }
    }
    this.store = new NavigationStore(raw);
    this.exclusiveAssetOwnership = exclusiveInstall(this);
    // Opening the plugin (including an Obsidian reload) always starts with a
    // collapsed tree. This resets only transient presentation state; it does
    // not change the saved containers, selected collection, or sort order.
    if(!this.suiteResumePresentation){this.store.data.expanded = [];this.store.clearSelectionIfCollapsed();}
    this.previews = new PreviewService(this.app);
    this.saveQueue = Promise.resolve();
    if (migratedModalSettings || migrateMobileColumns) void this.persist();
    this.syncCategoryFilterReferences();
    this.registerEvent(this.app.workspace.on('category-manager:catalog-changed', () => {
      this.syncCategoryFilterReferences();
      for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        leaf.view?.renderNavigation?.();
        leaf.view?.schedulePreviewRefresh?.();
      }
    }));
    this.nativeEditorModal = null;
    this.nativeAttachmentModal = null;
    this.editorLeaf = null;
    this.layoutRepairTimer = null;
    this.layoutGuardDisposed = false;
    this.modalNativeEditorVisible = false;
    this.noteOpenQueue = Promise.resolve();
    this.lastActiveMarkdownPath = null;
    // The Navigator can take focus when '+' is pressed; remember the file
    // most recently opened in a native Markdown editor (e.g. File Explorer).
    this.rememberCurrentNote(this.app.workspace.getActiveFile?.());
    this.registerEvent(this.app.workspace.on('vault-tree-navigator:view-ready',()=>vnScheduleMobileCloseControls(this)));
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      vnScheduleMobileCloseControls(this);
      this.rememberCurrentNote(file);
      this.refreshActiveNoteCards();
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
      vnScheduleMobileCloseControls(this);
      const type = leaf?.getViewState?.()?.type || leaf?.view?.getViewType?.();
      if (type === 'markdown') this.rememberCurrentNote(leaf.view?.file);
      // An EXTERNAL native navigation (e.g. VTN, File Explorer) must reveal
      // its own real editor leaf. The native leaf embedded by Modal Editor is
      // marked before activation and must never reveal the hidden column.
      if (this.store.data.noteCardOpenMode === 'modal') {
        // Gallery controls change presentation; a selected browser must stay visible.
        if (type === VIEW_TYPE && this.modalNativeEditorVisible &&
            !vnHasSelectedRootWebViewer(this.app.workspace)) {
          this.modalNativeEditorVisible = false;
          this.scheduleWorkspaceWidths();
        } else if (VN_VTN_EDITOR_TYPES.has(type) &&
                   vnVtnPathInRoot(this.app.workspace, leaf) &&
                   !leaf.containerEl?.classList?.contains('lms-modal-editor-embedded-leaf') &&
                   !this.modalNativeEditorVisible) {
          this.modalNativeEditorVisible = true;
          this.scheduleWorkspaceWidths();
        }
      }
      this.refreshActiveNoteCards();
    }));
    // A closed editor must not leave behind a highlighted, no-longer-open note.
    if (!vnIsMobile()) {
      const workspace = this.app.workspace;
      this.register(vnKeepWebViewersSessionOnly(workspace));
      const closeForExit = () => {
        if (this.closeAllWebViewers()) return workspace.requestSaveLayout.run();
      };
      this.registerEvent(workspace.on('quit', tasks => {
        const save = closeForExit();
        if (save) tasks.addPromise(save);
      }));
      // On macOS, closing the main window can leave the application running.
      workspace.onLayoutReady(() => {
        const mainWindow = workspace.rootSplit?.containerEl?.ownerDocument.defaultView;
        if (!mainWindow || this.layoutGuardDisposed) return;
        // A pre-upgrade layout can still contain native browser tabs. Close
        // the restored guests and promptly replace that stored snapshot.
        void closeForExit()?.catch(error => console.warn('[Visual Navigator] Restored Web Viewer cleanup:', error));
        this.registerDomEvent(mainWindow, 'pagehide', () => {
          void closeForExit()?.catch(error => console.warn('[Visual Navigator] Web Viewer workspace cleanup:', error));
        });
      });
    }
    this.registerEvent(this.app.workspace.on('layout-change', () => {
      vnScheduleMobileCloseControls(this);
      this.refreshActiveNoteCards();
      this.scheduleEditorLayoutCheck();
      this.scheduleWorkspaceWidths();
    }));
    // Re-establish the right editor only after Obsidian has finished restoring
    // its layout. The delayed check also coalesces short-lived workspace
    // changes during tab moves; never poll or rewrite a healthy layout.
    this.app.workspace.onLayoutReady(() => {
      vnScheduleMobileCloseControls(this);
      this.scheduleEditorLayoutCheck();
      this.scheduleWorkspaceWidths();
    });
    // Electron DevTools dock/undock can change the viewport without changing
    // the Obsidian leaf tree. No polling; one coalesced response to resizing.
    this.registerDomEvent(window, 'resize', () => {this.scheduleWorkspaceWidths();for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))leaf.view?.applyMobileScreen?.();vnScheduleMobileCloseControls(this);});
    this.registerView(VIEW_TYPE, (leaf) => new VisualNavigatorView(leaf, this));
    this.addSettingTab(new VisualNavigatorSettingTab(this.app, this));
    this.addRibbonIcon('layout-dashboard', uiText("welcome.open"), () => this.activateView());
    const openFolderAttachments = () => this.openFolderAttachmentPicker();
    this.addRibbonIcon('folder-search', uiText("ui.check-folder-attachments"), openFolderAttachments);
    this.addCommand({ id: 'open-visual-navigator', name: uiText("welcome.open"), callback: () => this.activateView() });
    this.addCommand({
      id:'close-all-web-viewers', name:uiText('ui.close-all-web-viewers'), isDesktopOnly:true,
      checkCallback:checking=>{
        if(vnIsMobile())return false;
        const leaves=this.app.workspace.getLeavesOfType('webviewer');
        if(!leaves.length&&!this.webViewerModal)return false;
        if(!checking)this.closeAllWebViewers(leaves);
        return true;
      }
    });
    this.addCommand({ id:'open-web-viewer-in-dialog',name:uiText("ui.open-web-viewer-in-dialog"),isDesktopOnly:true,checkCallback:checking=>{
      if (vnIsMobile()) return false;
      if (!checking) this.openWebViewerDialog();
      return true;
    } });
    this.addCommand({ id: 'open-note-in-native-modal', name: uiText("ui.open-active-note-in-editor-dialog"), checkCallback: (checking) => {
      const file = this.app.workspace.getActiveFile();
      if (!vnIsMarkdownFile(file)) return false;
      if (!checking) this.openForFile(file);
      return true;
    } });
    this.addCommand({ id: 'diagnose-native-modal-lms-overlay', name: uiText("ui.note-window-diagnose-block-margin"), checkCallback: (checking) => {
      if (!this.nativeEditorModal || this.nativeEditorModal.closed || !this.nativeEditorModal.leaf) return false;
      if (!checking) this.nativeEditorModal.diagnoseLmsOverlay();
      return true;
    } });
    for(const event of ['file-open','layout-change','active-leaf-change'])this.registerEvent(this.app.workspace.on(event,()=>vnRefreshNotePropertiesActions(this)));
    this.app.workspace.onLayoutReady(()=>vnRefreshNotePropertiesActions(this));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file, source) => {
      if (!vnIsMarkdownFile(file)) return;
      menu.addItem(item=>item.setTitle(uiText("ui.properties")).setIcon('list-checks').onClick(()=>this.editNoteProperties(file)));
      menu.addItem(item => {
        if (source === 'file-explorer-context-menu') item.setSection('open');
        item.setTitle(uiText("ui.open-in-integrated-editor-dialog"))
          .setIcon('panel-top').onClick(() => this.openNoteInModal(file));
      });
    }));
    this.addCommand({ id: 'link-current-note', name: uiText("ui.add-open-note-to-the-selected-collection"), callback: () => this.linkCurrentNote(this.store.data.selectedId) });
    this.addCommand({ id: 'inspect-folder-attachments', name: uiText("ui.check-folder-for-used-and-unused-attachments"), callback: openFolderAttachments });
    this.addCommand({ id: 'open-trash', name: uiText("ui.open-collections-trash"), callback: () => new TrashModal(this.app, this).open() });
    this.addCommand({ id: 'undo-delete', name: uiText("ui.undo-last-collection-deletion"), callback: () => this.undoLastDelete() });
    // Imported/new Markdown files become visible without a navigation write.
    // A short debounce coalesces hundreds of import events into one refresh.
    this.registerEvent(this.app.vault.on('create', (file) => {
      if (!(file instanceof TFolder) && !(file instanceof TFile && ['md', 'base'].includes(file.extension.toLowerCase()))) return;
      this.scheduleFolderRefresh();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (this.lastActiveMarkdownPath === oldPath) this.lastActiveMarkdownPath = file.path;
      else if (file instanceof TFolder && this.lastActiveMarkdownPath?.startsWith(oldPath + '/')) this.lastActiveMarkdownPath = file.path + this.lastActiveMarkdownPath.slice(oldPath.length);
      const navChanged=this.store.renameVaultPath(oldPath, file.path, file instanceof TFolder);
      const coversChanged=this.store.renameManagedCoverPath(oldPath,file.path,file instanceof TFolder);
      let defaultChanged=false;
      if(file instanceof TFolder){
        for (const key of ['newNoteDefaultFolder','newWeblinkDefaultFolder']) {
          const configured=this.store.data[key];
          if(configured!==null && (configured===oldPath || configured.startsWith(oldPath+'/'))){
            this.store.data[key]=file.path+configured.slice(oldPath.length);
            defaultChanged=true;
          }
        }
      }
      const currentTemplate = this.store.data.newNoteTemplatePath;
      if (currentTemplate && (currentTemplate === oldPath ||
          (file instanceof TFolder && currentTemplate.startsWith(oldPath + '/')))) {
        this.store.data.newNoteTemplatePath = file.path + currentTemplate.slice(oldPath.length);
        defaultChanged = true;
      }
      if(navChanged||coversChanged||defaultChanged)this.commit();
      this.previews.clear();
      this.scheduleFolderRefresh();
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      const modal = this.nativeEditorModal;
      const note = modal?.file;
      if (note && (note === file || (file instanceof TFolder && note.path.startsWith(file.path + '/')))) {
        // Let Obsidian's deletion listeners finish updating the embedded view
        // before closing the modal and restoring the gallery.
        queueMicrotask(() => {
          if (this.nativeEditorModal === modal && modal.file === note) modal.close();
        });
      }
      if (this.lastActiveMarkdownPath === file.path || (file instanceof TFolder && this.lastActiveMarkdownPath?.startsWith(file.path + '/'))) this.lastActiveMarkdownPath = null;
      const navChanged=this.store.deleteVaultPath(file.path, file instanceof TFolder);
      const coversChanged=this.store.deleteManagedCoverPath(file.path,file instanceof TFolder);
      if(navChanged||coversChanged)this.commit();
      this.previews.clear();
      this.scheduleFolderRefresh();
    }));
    this.registerEvent(this.app.vault.on('modify', (file) => {
      if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
        this.previews.invalidate(file.path);
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
          leaf.view?.scheduleModifiedPreview?.(file, true);
        }
      } else if(file instanceof TFile && IMAGE_EXTENSIONS.has(file.extension.toLowerCase())) {
        this.previews.clear();
        this.refreshCards();
      }
    }));
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      // Apply the same exact membership check to each open VN view (including
      // the global-query view). Only a changed result set triggers a full cards
      // render; opening an unchanged note must not rebuild hundreds of cards.
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        leaf.view?.refreshCardsForMetadata?.(file);
      }
      // Maintain the independent navigation badge/count refresh. A change in
      // an inactive Property query can still affect the container tree.
      const hasPropertyFilters = this.store.data.containers.some(c => collectionPropertyFilters(c).length > 0);
      if (!hasPropertyFilters) return;
      const views = this.app.workspace.getLeavesOfType(VIEW_TYPE).map(leaf => leaf.view)
        .filter(view => view?.treeEl);
      if (views.some(view => view.navigationMetadataAffectsCounts(file)))
        this.scheduleFolderRefresh({ metadataOnly: true });
    }));
    this.registerEvent(this.app.metadataCache.on('resolved', () => {
      // Re-resolving links in the metadata index is not a Markdown write.
      // Per-file membership changes are handled by 'changed'; vault operations
      // (create/rename/delete) have their own complete refresh paths. A link
      // resolution must not replace the preview grid whenever a query exists.
      const firstResolution = !this.metadataIndexResolvedOnce;
      this.metadataIndexResolvedOnce = true;
      if (!firstResolution) return;
      // Exactly one startup pass: covers/frontmatter may become available
      // only after Obsidian completes its initial metadata indexing.
      this.refreshCards();
      if (this.store.data.containers.some(c => collectionPropertyFilters(c).length))
        this.scheduleFolderRefresh({ metadataOnly: true });
    }));
  }

  scheduleFolderRefresh({ metadataOnly = false } = {}) {
    // Trailing debounce without clearing/recreating a timer for every Vault
    // create event (thousands can arrive during startup or bulk imports).
    // Preserve the 160 ms silence window and full-render precedence.
    if (!metadataOnly) this.folderRefreshNeedsFullRender = true;
    this.folderRefreshLastRequestedAt = performance.now();
    if (this.folderRefreshTimer != null) return;
    const fire = () => {
      const remaining = 160 - (performance.now() - this.folderRefreshLastRequestedAt);
      if (remaining > 0) {
        this.folderRefreshTimer = setTimeout(fire, Math.max(1, Math.ceil(remaining)));
        return;
      }
      this.folderRefreshTimer = null;
      const fullRender = !!this.folderRefreshNeedsFullRender;
      this.folderRefreshNeedsFullRender = false;
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        if (!(leaf.view instanceof VisualNavigatorView)) continue;
        if (fullRender) {
          leaf.view.renderNavigation();
          leaf.view.schedulePreviewRefresh();
        } else {
          // Metadata-triggered card refresh was already requested directly by
          // changed/resolved; don't restart the cards timer 160 ms later.
          leaf.view.refreshNavigationForMetadata();
        }
      }
    };
    this.folderRefreshTimer = setTimeout(fire, 160);
  }

  onunload() {
    this.mobileCloseDisposed=true;
    vnClearNotePropertiesActions(this);
    vnClearMobileCloseControls(this);
    this.nativeAttachmentModal?.close();
    this.nativeEditorModal?.close();
    this.webViewerModal?.close();
    this.layoutGuardDisposed = true;
    if (this.layoutRepairTimer !== null) clearTimeout(this.layoutRepairTimer);
    this.restoreWorkspaceWidths();
    if (this.folderRefreshTimer) clearTimeout(this.folderRefreshTimer);
    // Native editor leaves belong to the user; never close those on unload.
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  async setNoteCoverFromImage(notePath,imagePath) {
    await this.suiteAssertCurrent?.();
    return assignVaultNoteCover(this.app,this,notePath,imagePath);
  }

  async promptNoteRename(file) {
    if (!vnIsMarkdownFile(file) || this.app.vault.getAbstractFileByPath(file.path) !== file) {
      new Notice(uiText('ui.this-markdown-note-no-longer-exists'));
      return;
    }
    if (typeof this.app.fileManager?.promptForFileRename !== 'function') {
      new Notice(uiText('ui.renaming-is-unavailable-in-this-version-of'));
      return;
    }
    try {
      await this.app.fileManager.promptForFileRename(file);
    } catch (error) {
      console.error(PLUGIN_TAG, uiText("ui.renaming-could-not-be-opened"), error);
      new Notice(uiText('ui.could-not-open-the-rename-dialog'));
    }
  }

  collectionDropTarget(hit, file) {
    const row = hit?.closest?.('[data-ovn-link-target]');
    const collectionId = row?.dataset.ovnLinkTarget;
    const collection = this.store.get(collectionId);
    if (!collection) return null;
    if (!vnManualCollection(collection)) {
      const problem = uiText(collectionFolderSources(collection).length
        ? 'collections.dropFolderSource' : 'collections.dropManualOnly');
      return {row, collectionId, problem};
    }
    if (collection.source.paths.includes(file.path)) return null;
    return {row, collectionId};
  }

  async linkDroppedNote(file, collectionId) {
    const path = file.path;
    let collectionName;
    const saved = await vnSaveCollectionSource({plugin: this, collectionId}, store => {
      const collection = store.get(collectionId);
      if (!vnManualCollection(collection) || this.app.vault.getFileByPath(path) !== file)
        throw Error(uiText('collections.linkFailed'));
      if (store.addNote(collectionId, path)) collectionName = vnCollectionPath(store, collection);
    });
    if (!saved) new Notice(uiText('collections.linkFailed'));
    else if (collectionName) new Notice(uiText('collections.linkAdded', {collection: collectionName}));
  }

  duplicateNote(path, collectionId) {
    // Rapid requests recheck the available names after the previous copy.
    this.noteDuplicationQueue = (this.noteDuplicationQueue || Promise.resolve()).then(async () => {
      const copy = await duplicateMarkdownNote(this.app, path);
      if (vnManualCollection(this.store.get(collectionId))) {
        const linked = await vnSaveCollectionSource({plugin:this,collectionId}, store => {
          if (!store.addNote(collectionId, copy.path)) throw Error(uiText('ui.the-collection-is-no-longer-available'));
        });
        if (!linked) {
          new Notice(uiText('collections.duplicateSavedWithoutCollection', {path: copy.path}));
          return;
        }
      }
      new Notice(uiText('collections.noteDuplicated', {path: copy.path}));
    }).catch(error => {
      new Notice(uiText('collections.duplicateFailed', {reason: error.message || String(error)}), 8000);
    });
    return this.noteDuplicationQueue;
  }

  copyNotesToFolder(paths, folder) {
    const path = folder === this.app.vault.getRoot() ? '' : folder.path;
    const originals = uniquePaths(paths);
    this.noteDuplicationQueue = (this.noteDuplicationQueue || Promise.resolve()).then(async () => {
      let copied = 0;
      const failures = [];
      for (const original of originals) {
        try {
          await duplicateMarkdownNote(this.app, original, {path, folder});
          copied++;
        } catch (error) {
          failures.push(uiText('collections.copyNoteError', {path:original, reason:error.message || String(error)}));
        }
      }
      const destination = path || uiText('ui.root-vault-label');
      const result = uiText(copied === 1 ? 'collections.oneNoteCopied' : 'collections.notesCopied', {count:copied, destination});
      if (!failures.length) {
        new Notice(result);
        return;
      }
      const summary = document.createDocumentFragment();
      summary.append(el('div', '', result));
      summary.append(el('div', '', uiText(failures.length === 1 ? 'collections.oneNoteCopyFailed' : 'collections.notesCopyFailed', {count:failures.length})));
      const list = el('ul');
      for (const message of failures) list.append(el('li', '', message));
      summary.append(list);
      new Notice(summary, 12000);
    });
    return this.noteDuplicationQueue;
  }

  async editNoteProperties(file, {categoriesOnly = false} = {}) {
    if(!vnIsMarkdownFile(file))return;
    try {
      const view=this.nativeEditorModal?.file===file?this.nativeEditorModal.leaf?.view:this.app.workspace.activeLeaf?.view;
      if(view?.file===file&&typeof view.save==='function')await view.save();
      if(this.app.vault.getAbstractFileByPath(file.path)!==file)throw Error(uiText("ui.the-note-is-no-longer-there"));
      if(categoriesOnly || this.nativeEditorModal?.file===file){const api=vnCategoryApi(this.app);if(!api)throw Error(uiText("ui.the-category-area-is-currently-not-available-2"));await api.openForFile(file);}
      else new MultiNotePropertiesModal(this.app,this,[file.path]).open();
    } catch(error){new Notice(uiText("ui.properties-could-not-be-opened")+error.message);}
  }

  rememberCurrentNote(file) {
    if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
      this.lastActiveMarkdownPath = file.path;
    }
  }

  activeNoteCardPath() {
    return resolveActiveNoteCardPath(this.app.workspace, this.lastActiveMarkdownPath);
  }

  // Bind legacy name filters once, then refresh display snapshots by stable ID.
  // Only VN's own query configuration changes; note properties are never written.
  syncCategoryFilterReferences() {
    const api=vnCategoryApi(this.app);
    if(!(api?.categoryFilterVersion>=1) || typeof api.resolveCategoryFilters!=='function')return false;
    let changed=false;
    const bind=filters=>{
      const next=ovnBindCategoryFilters(this.app,filters);
      if(JSON.stringify(next)!==JSON.stringify(filters || []))changed=true;
      return next;
    };
    for(const collection of this.store.data.containers || [])if(collection.kind==='collection' && collection.source)
      collection.source.propertyFilters=bind(collection.source.propertyFilters);
    this.store.data.globalPropertyFilters=bind(this.store.data.globalPropertyFilters);
    if(changed)void this.persist();
    return changed;
  }

  refreshActiveNoteCards() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      leaf.view?.updateActiveNoteCardHighlight?.();
    }
  }

  closeAllWebViewers(leaves=this.app.workspace.getLeavesOfType('webviewer')) {
    const modal=this.webViewerModal;
    if (!modal && !leaves.length) return false;
    modal?.close();
    for(const leaf of leaves) {
      if(leaf===modal?.leaf)continue;
      vnStopWebViewerPlayback(leaf.containerEl);
      try { vnDetachWebViewer(leaf); }
      catch (error) { console.warn('[Visual Navigator] Web Viewer leaf cleanup:',error); }
    }
    this.app.workspace.requestSaveLayout();
    return true;
  }

  openWebViewerDialog(address) {
    if (this.webViewerModal) return;
    if (!this.app.commands?.commands?.['webviewer:open']) {
      new Notice(uiText("ui.please-activate-the-obsidian-extension-web-viewer"));
      return;
    }
    const workspace = this.app.workspace;
    let origin = workspace.getMostRecentLeaf?.();
    if (!vnVtnPathInRoot(workspace,origin)) {
      origin = null;
      workspace.iterateRootLeaves(leaf => { origin ||= leaf; });
    }
    const modal = new VnWebViewerModal(this.app,this,origin,address);
    this.webViewerModal = modal;
    vnOpenModalAtOrigin(modal);
  }

  openWeblink(file, info, mode) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md' ||
        this.app.vault.getAbstractFileByPath(file.path) !== file || !info?.url) {
      new Notice(uiText("ui.the-web-link-file-is-no-longer")); return;
    }
    this.openWeblinkAddress(info.url,mode);
  }

  async editWeblink(file) {
    try {
      if (!vnIsMarkdownFile(file)) throw Error(uiText('weblink.unavailable'));
      const path = file.path;
      const markdown = await this.app.vault.read(file);
      const info = vnParseWeblink(markdown,false,true);
      if (!info || file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file)
        throw Error(uiText('weblink.unavailable'));
      new NewWeblinkModal(this.app,this,null,null,{file,path,markdown,info}).open();
    } catch (error) {
      new Notice(error.message || uiText('weblink.unavailable'));
    }
  }

  async chooseWeblinkForNote(source, onSelect) {
    const files = this.app.vault.getMarkdownFiles().filter(file => file !== source);
    const items = [];
    for (let offset = 0; offset < files.length; offset += 32) {
      const batch = await Promise.all(files.slice(offset, offset + 32).map(async file => {
        try {
          const info = vnParseWeblink(await this.app.vault.cachedRead(file));
          return info?.url ? file : null;
        } catch (_) { return null; }
      }));
      items.push(...batch.filter(Boolean));
    }
    new InsertWeblinkPicker(this.app, items, async (file, display) => {
      try {
        const info = vnParseWeblink(await this.app.vault.cachedRead(file));
        if (info?.url && this.app.vault.getAbstractFileByPath(file.path) === file) onSelect(file,info,display);
        else new Notice(uiText('weblink.unavailable'));
      } catch (_) { new Notice(uiText('weblink.unavailable')); }
    }, display => new NewWeblinkModal(this.app, this, null,
      (file, info) => onSelect(file,info,display)).open()).open();
  }

  openWeblinkAddress(address,mode=this.store.data.weblinkOpenMode) {
    let url;
    try { url=new URL(address); } catch { return false; }
    if (!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password)return false;
    if(vnIsMobile())return openMobileWeblink(this.app,url.href);
    if(mode==='tab')void this.openWebsiteTab(url.href);
    else this.openWebViewerDialog(url.href);
    return true;
  }

  async openWebsiteTab(url) {
    let tab;
    try {
      if(!this.app.commands?.commands?.['webviewer:open'])
        throw new Error(uiText("ui.please-activate-the-obsidian-extension-web-viewer"));
      tab=this.app.workspace.getLeaf('tab');
      await tab.setViewState({type:'webviewer',state:{url,navigate:true},active:true});
      if(tab.view?.getViewType?.()!=='webviewer')throw new Error(uiText("ui.web-viewer-could-not-be-opened"));
    } catch (error) {
      tab?.detach();
      new Notice(error?.message||uiText("ui.web-viewer-could-not-be-opened"),8000);
    }
  }

  async openWeblinkOrNote(file, navigationPaths = null) {
    try {
      const preview = await this.previews.preview(file);
      if (this.app.vault.getAbstractFileByPath(file.path) !== file) return;
      if (preview.weblink) this.openWeblink(file, preview.weblink);
      else {
        if (preview.invalidWeblink) {
          new Notice(uiText("ui.invalid-web-link-definition-check-the-callout-2"), 8000);
          this.openNote(file); // Unchanged repair route for invalid web-link definitions.
        } else this.openNoteFromCard(file, navigationPaths);
      }
    } catch (error) {
      console.error('[Visual Navigator] Weblink-Prüfung fehlgeschlagen:', error);
      new Notice(uiText("ui.could-not-read-the-file"), 6000);
    }
  }

  currentMarkdownFile() {
    // Favor an actively focused native editor; otherwise use the most recent
    // Markdown note seen through workspace events. Never use a stale path.
    const activeLeaf = this.app.workspace.activeLeaf;
    const direct = activeLeaf?.view?.getViewType?.() === 'markdown' ? activeLeaf.view.file : null;
    const active = direct || this.app.workspace.getActiveFile?.();
    if (active instanceof TFile && active.extension.toLowerCase() === 'md') return active;
    const candidate = this.lastActiveMarkdownPath && this.app.vault.getAbstractFileByPath(this.lastActiveMarkdownPath);
    return candidate instanceof TFile && candidate.extension.toLowerCase() === 'md' ? candidate : null;
  }

  linkCurrentNote(collectionId) {
    const collection = this.store.get(collectionId);
    if (!collection || collection.kind !== 'collection') {
      new Notice(uiText("ui.select-a-collection-first"));
      return false;
    }
    const file = this.currentMarkdownFile();
    if (!file) {
      new Notice(uiText("ui.no-open-markdown-note-found-open-a"));
      return false;
    }
    if (!this.store.addNote(collectionId, file.path)) {
      new Notice(collectionFolderSources(collection).length || collectionPoolMode(collection) === 'vault'
        ? uiText("ui.this-collection-uses-associated-folders-or-the")
        : uiText("ui.is-already-linked-to", {0: (file.basename), 1: (collection.name)}));
      return false;
    }
    this.commit();
    new Notice(uiText("ui.linked-to", {0: (file.basename), 1: (collection.name)}));
    return true;
  }

  persist(rethrow = false) {
    const snapshot = JSON.parse(JSON.stringify(this.store.data));
    this.saveQueue = this.saveQueue.catch((error) => {
      console.error('[Visual Navigator] Previous save failed:', error);
    }).then(() => this.saveData(snapshot));
    return this.saveQueue.catch((error) => {
      console.error('[Visual Navigator] Saving failed:', error);
      new Notice(uiText("ui.collections-changes-not-saved")+error.message,10000);
      if (rethrow) throw error;
    });
  }

  applyCardDisplayToViews() {for(const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE))leaf.view?.applyCardDisplayMode?.();}
  async setCardDisplayMode(mode) {
    if(!Object.hasOwn(VN_CARD_DISPLAY_MODES,mode))throw new Error(uiText("ui.unknown-card-view"));
    if(this.cardDisplaySaving)return;
    const profile=vnIsMobile()?'mobile':'desktop',previous=vnNormalizeCardDisplayModes(this.store.data);
    if(previous[profile]===mode)return;
    this.cardDisplaySaving=true;this.store.data.cardDisplayModes={...previous,[profile]:mode};this.applyCardDisplayToViews();
    try{await this.persist(true);}catch(error){this.store.data.cardDisplayModes=previous;throw error;}
    finally{this.cardDisplaySaving=false;this.applyCardDisplayToViews();}
  }
  applyCardSizingToViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      leaf.view?.applyCardSizing?.();
    }
  }

  commit({ selectionOnly = false, persist = true } = {}) {
    if(persist)this.persist();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      // Obsidian restores background tabs as deferred placeholders. They render
      // the latest store on activation and cannot receive live view methods.
      if (!(leaf.view instanceof VisualNavigatorView)) continue;
      if (!selectionOnly || !leaf.view.refreshNavigationSelection?.()) leaf.view.renderNavigation();
      leaf.view.renderCards();
    }
    this.suiteDesktopLayout?.schedule();
    // An explicit, actionable Undo; independent of the persistent trash dialog.
    if (this.store.lastTrashId && this.store.lastTrashId !== this.lastAnnouncedTrashId) {
      this.lastAnnouncedTrashId=this.store.lastTrashId;
      const fragment=document.createDocumentFragment();
      fragment.append(document.createTextNode(uiText("ui.moved-to-the-collection-paper-basket")));
      const undo=el('button','ovn-undo-notice',uiText("ui.undo"));
      undo.type='button';
      const id=this.store.lastTrashId;
      undo.addEventListener('click',()=>this.undoLastDelete(id));
      fragment.append(undo);
      new Notice(fragment, 8000);
    }
  }

  undoLastDelete(id=this.store.lastTrashId) {
    if (!id || !this.store.trashEntry(id)) { new Notice(uiText("ui.no-collection-deletion-to-undo")); return false; }
    const result=this.store.restoreTrash(id);
    if (!result.ok) { new Notice(result.reason); return false; }
    this.commit();
    new Notice(result.movedToRoot ? uiText("ui.group-or-collection-restored-at-the-top") : uiText("ui.collection-deletion-is-reversed"));
    return true;
  }

  refreshCards() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view.schedulePreviewRefresh?.();
  }

  // Normal mode keeps the historic dedicated left VN column. Modal mode
  // opens VN as a regular workspace tab instead of forcing a second column.
  // Neither route changes existing Markdown files or closes user-owned tabs.
  createNavigatorLeaf(mainWorkspace=false) {
    const workspace = this.app.workspace;
    if(vnIsMobile()){let empty=null;workspace.iterateRootLeaves?.(leaf=>{if(!empty && leaf.view?.getViewType?.()==='empty')empty=leaf;});return empty || workspace.getLeaf('tab');}
    const editors = [];
    let mainTabs;
    workspace.iterateRootLeaves(leaf => {
      if(leaf.getRoot?.()===workspace.rootSplit)mainTabs ||= leaf.parent;
      if ((!mainWorkspace||leaf.getRoot?.()===workspace.rootSplit) && VN_VTN_EDITOR_TYPES.has(vnVtnEditorType(leaf))) editors.push(leaf);
    });
    const anchor = editors[editors.length - 1]; // rightmost native root leaf
    if (this.store.data.noteCardOpenMode !== 'modal' && anchor && typeof workspace.createLeafBySplit === 'function') {
      return workspace.createLeafBySplit(anchor, 'vertical', true);
    }
    if(mainWorkspace && mainTabs && typeof workspace.createLeafInParent==='function')
      return workspace.createLeafInParent(mainTabs,mainTabs.children.length);
    return workspace.getLeaf('tab'); // initial empty workspace
  }

  async activateView({mainWorkspace=false}={}) {
    try {
      if(vnIsMobile()){this.app.workspace.leftSplit?.collapse?.();this.app.workspace.rightSplit?.collapse?.();}
      let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE).find(leaf=>
        (!mainWorkspace && !vnIsMobile()) || leaf.getRoot?.()===this.app.workspace.rootSplit);
      if (!leaf) {
        leaf = this.createNavigatorLeaf(mainWorkspace);
        await leaf.setViewState({ type: VIEW_TYPE, active: true });
      }
      await this.app.workspace.revealLeaf(leaf);
      if(vnIsMobile()){leaf.view?.showMobileScreen?.('collections',false);this.app.workspace.setActiveLeaf?.(leaf,{focus:false});}
      this.scheduleWorkspaceWidths();
      return leaf;
    } catch (error) {
      console.error('[Visual Navigator] Unable to open view:', error);
      new Notice(uiText("ui.could-not-open-collections"));
    }
  }

  // Compatibility entry points now delegate to the single Suite controller.
  restoreWorkspaceWidths() { this.suiteDesktopLayout?.reset(); }

  openFolderAttachmentPicker() { new FolderAttachmentsPickerModal(this.app,this).open(); }
  scheduleWorkspaceWidths() { this.suiteDesktopLayout?.schedule(); }
  applyWorkspaceWidths() { this.suiteDesktopLayout?.apply(); }

  scheduleEditorLayoutCheck() { this.suiteDesktopLayout?.schedule(); }

  // Base windows are independent of the native right-side LMS editor.
  openBase(file) {
    this.baseOpenQueue = (this.baseOpenQueue || Promise.resolve()).catch(() => {})
      .then(() => vnVtnOpenBasePopout(this.app, file, baseWindowSize(this)))
      .catch(error => {
        console.error('[Visual Navigator] Base-Pop-out:',error);
        new Notice(error?.message || uiText("ui.base-could-not-be-opened-in-the"));
      });
    return this.baseOpenQueue;
  }

  // Native editor modal integrated into Visual Navigator. No standalone LME
  // dependency, and no changes to the existing card/Weblink/Base routing.
  get modalSizeSettings() {
    return { widthPercent: this.store.data.modalWidthPercent, heightPercent: this.store.data.modalHeightPercent, maxWidthPx: this.store.data.modalMaxWidthPx };
  }

  changeNoteBackdrop(key,value){
    editNoteBackdrop(this.store.data.noteBackdrop,key,value);
    const pending=(this.noteBackdropSaveQueue||Promise.resolve()).catch(()=>{}).then(async()=>{
      await this.suiteAssertCurrent?.();const previous=this.store.data.noteBackdrop,next=editNoteBackdrop(previous,key,value);this.store.data.noteBackdrop=next;
      const apply=()=>{for(const modal of [this.nativeEditorModal,this.nativeAttachmentModal])if(modal&&!modal.closed)applyNoteBackdrop(modal,this.store.data.noteBackdrop,{allowMobile:true});this.suiteRefreshDialogBackdrops?.();};apply();
      try{await this.persist(true);}catch(error){if(this.store.data.noteBackdrop===next)this.store.data.noteBackdrop=previous;apply();throw error;}
    });this.noteBackdropSaveQueue=pending;return pending;
  }

  async changeModalSize(key, value) {
    const field = key === 'widthPercent' ? 'modalWidthPercent' : key === 'heightPercent' ? 'modalHeightPercent' : key === 'maxWidthPx' ? 'modalMaxWidthPx' : null;
    if (!field) return;
    const previous = this.store.data[field];
    this.store.data[field] = key === 'maxWidthPx' ? vnNormalizeModalMaxWidthPx(value) : vnNormalizeModalPercent(value, VN_MODAL_SIZE_DEFAULTS[key]);
    this.nativeEditorModal?.applyPresetSize();
    this.nativeAttachmentModal?.applyPresetSize();
    try { await this.persist(true); }
    catch (_) {
      this.store.data[field] = previous;
      this.nativeEditorModal?.applyPresetSize();
      this.nativeAttachmentModal?.applyPresetSize();
      new Notice(uiText("ui.could-not-save-the-note-window-size"));
    }
  }


  openForFile(file, navigationPaths = null, mobileOriginView = null, options) {
    if (!vnIsMarkdownFile(file) || this.app.vault.getAbstractFileByPath(file.path) !== file) {
      new Notice(uiText("ui.this-markdown-note-no-longer-exists"));
      return false;
    }
    this.nativeAttachmentModal?.close();
    this.nativeEditorModal?.close();
    const originLeaf = vnAttachedModalOrigin(this.app.workspace,options?.originLeaf);
    const modal = new VnNativeEditorModal(this.app, this, file, navigationPaths, {...options,originLeaf});
    if(vnIsMobile())modal.mobileOriginView=mobileOriginView;
    this.nativeEditorModal = modal;
    vnOpenModalAtOrigin(modal);
    return true;
  }

  openAttachmentInModal(file, independentMode = false, {originLeaf = null, navigationFiles = []} = {}) {
    // This is an optional public method used only when VTN is configured to
    // delegate attachment previews to VN. No import or hard dependency.
    if (!vnIsModalAttachment(file) || this.app.vault.getAbstractFileByPath(file.path) !== file)
      return false;
    if (!independentMode && this.store?.data?.noteCardOpenMode !== 'modal') return false;
    try {
      this.nativeAttachmentModal?.close();
      this.nativeEditorModal?.close();
      const origin = vnAttachedModalOrigin(this.app.workspace,originLeaf);
      const modal = new VnAttachmentModal(this.app, this, file,origin,navigationFiles);
      this.nativeAttachmentModal = modal;
      vnOpenModalAtOrigin(modal);
      if (!origin) {
        this.modalNativeEditorVisible = false;
        this.scheduleWorkspaceWidths();
      }
      return true;
    } catch (error) {
      console.error('[Visual Navigator] Modal-Anhangsvorschau:', error);
      new Notice(uiText("ui.pkm-suite-could-not-open-the-preview"));
      return false;
    }
  }

  // Confirm the native PDF/image view has actually loaded before VTN treats
  // an attachment modal as successful. The legacy synchronous bridge above
  // remains available to older, independently installed VTN versions.
  async openAttachmentInModalConfirmed(file, independentMode = false, options) {
    if (!this.openAttachmentInModal(file, independentMode, options)) return false;
    const modal = this.nativeAttachmentModal;
    if (!modal) return false;
    // The awaiting VTN bridge reports a single fallback notice; older VTN
    // releases still receive the historic VN notice on asynchronous failures.
    modal.suppressFailureNotice = true;
    try {
      const mounted = await modal.mountTask;
      if (mounted === true && !modal.closed && this.nativeAttachmentModal === modal) return true;
      // A subsequent explicit click may have replaced this modal while the
      // previous attachment was still loading. Do not open a stale fallback tab.
      if (this.nativeAttachmentModal && this.nativeAttachmentModal !== modal) return true;
      if (!modal.closed) modal.close();
      return false;
    } catch (error) {
      console.warn('[Visual Navigator] Modal attachment acknowledgement:', error);
      if (this.nativeAttachmentModal && this.nativeAttachmentModal !== modal) return true;
      if (!modal.closed) modal.close();
      return false;
    }
  }

  openNoteInModal(file, navigationPaths = null, mobileOriginView = null, options) {
    if (!vnIsMarkdownFile(file) || this.app.vault.getAbstractFileByPath(file.path) !== file) {
      new Notice(uiText("ui.this-markdown-note-no-longer-exists"));
      return false;
    }
    try {
      if (!this.openForFile(file, navigationPaths, mobileOriginView, options)) return false;
      if (!this.nativeEditorModal?.originLeaf && this.store.data.noteCardOpenMode === 'modal') {
        this.modalNativeEditorVisible = false;
        this.scheduleWorkspaceWidths();
      }
      return true;
    } catch (error) {
      console.error('[Visual Navigator] Modal-Editor konnte nicht geöffnet werden:', error);
      new Notice(uiText("ui.could-not-open-the-editor-dialog"));
      return false;
    }
  }

  openNoteFromCard(file, navigationPaths = null) {
    const mobile=vnIsMobile(),leaves=mobile?this.app.workspace.getLeavesOfType(VIEW_TYPE):[];
    const origin=mobile?(leaves.find(l=>l===this.app.workspace.activeLeaf)||leaves.find(l=>l.getRoot?.()===this.app.workspace.rootSplit)||leaves[0])?.view:null;
    if(mobile){this.mobileLastCardFile=file;this.mobileLastCardView=origin;}
    if ((mobile || this.store.data.noteCardOpenMode === 'modal') && this.openNoteInModal(file, navigationPaths, origin)) return;
    return this.openNote(file);
  }

  // Serialize clicks so two fast card selections cannot both create a split
  // before the first openFile() has completed.
  openNote(file, focusEditor = false) {
    // An explicit native-editor action must NEVER open into a hidden column.
    if (this.store.data.noteCardOpenMode === 'modal') {
      this.modalNativeEditorVisible = true;
      this.scheduleWorkspaceWidths();
    }
    this.noteOpenQueue = (this.noteOpenQueue || Promise.resolve()).catch(() => {}).then(() => this.openNoteInEditor(file, focusEditor));
    return this.noteOpenQueue;
  }

  async openNoteInEditor(file, focusEditor = false) {
    await this.suiteDesktopLayout?.pendingRepair;
    const current = this.app.vault.getAbstractFileByPath(file.path);
    if (!(current instanceof TFile)) { new Notice(uiText("ui.this-note-no-longer-exists")); return; }
    try {
      const navigatorLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
      if (!navigatorLeaf) {
        new Notice(uiText("ui.open-collections-first"));
        return;
      }
      const workspace = this.app.workspace;
      // Preserve the right native editor split, regardless of the last focused
      // tab. Do not redirect clicks into VN's own tab group. A missing split
      // is recreated beside VN; VTN uses the identical target policy.
      const leaf = vnVtnResolveEditorLeaf(workspace, this.editorLeaf, true);
      if (!leaf) throw new Error(uiText("ui.no-obsidian-content-area-available"));
      // Do not reopen a note which is already displayed: openFile() can
      // reset its editor selection (often to a Markdown heading in line 1).
      // Opening another note should reveal it without focusing its editor.
      if(vnIsMobile() && focusEditor)leaf[VN_MOBILE_EDIT_INTENT]=current;
      const alreadyOpen = leaf.view?.file?.path === current.path;
      // Reopen only on new-note creation to match VTN's first-open path.
      // Regular card clicks must not reset the cursor of an already open note.
      // VTN may have temporarily displayed a Weblink Markdown file in Reading
      // View. Restore the editor mode it had before that Weblink was opened.
      const previousMode = leaf[VN_VTN_WEBLINK_READING_MODE];
      if (!alreadyOpen || focusEditor) {
        const openState = { active: focusEditor };
        if(vnIsMobile())openState.state=focusEditor?{mode:'source',source:false}:{mode:'preview'};
        else if (previousMode) openState.state = { mode: previousMode.mode, source: previousMode.source };
        await leaf.openFile(current, openState);
        if (previousMode && !vnIsMobile() && leaf.view?.getViewType?.() === 'markdown' &&
            leaf.view?.getMode?.() !== previousMode.mode &&
            typeof leaf.view.setMode === 'function') {
          await leaf.view.setMode(previousMode.mode);
        }
        if (typeof workspace.revealLeaf === 'function') await workspace.revealLeaf(leaf);
      } else if (previousMode && !vnIsMobile() && leaf.view?.getViewType?.() === 'markdown' &&
                 leaf.view?.getMode?.() !== previousMode.mode &&
                 typeof leaf.view.setMode === 'function') {
        // A different navigation route may already have opened this note.
        // Restore only the previous mode; do not reopen or move the cursor.
        await leaf.view.setMode(previousMode.mode);
      }
      if (previousMode) delete leaf[VN_VTN_WEBLINK_READING_MODE];
      workspace.setActiveLeaf(leaf, { focus: focusEditor });
      this.editorLeaf = leaf;
      this.rememberCurrentNote(current);
      this.refreshActiveNoteCards();
    } catch (error) {
      console.error('[Visual Navigator] Failed to open note:', error);
      new Notice(uiText("ui.could-not-open-the-note-in-the"));
    }
  }

}

module.exports = VisualNavigatorPlugin;
// Export pure helpers for automated regression tests; ignored by Obsidian.
module.exports.__test = { vnManualCollection,vnCopyTargets, vnNormalizeDesktopCardMinimum, vnDesktopPreviewColumns, vnPrepareNotesTrash, vnApplyNotesTrash, vnNormalizeCardDisplayModes, vnPreviewCategoryValues, createCardCategoryLine, vnNormalizeMobilePanePercent, vnMobileDrawerForLeaf, vnCloseMobileLeaf, vnRefreshMobileDrawerControls, vnMobileNoteMode, vnCreateMobileNoteToolbar, vnRefreshMobileNavigation, vnClearMobileNavigation, vnSetMobileNavigationHidden, vnNormalizeMobileColumnMinWidth, vnAddMobileColumnWidthSetting, vnRefreshMobileCloseControls, vnClearMobileCloseControls, ovnValidCatRef, ovnBindCategoryFilters, ovnCategoryFallbackMatches, vnModalLayoutTask, vnIsInternalPropertyField, vnOpenCategoryEditor, vnIsManagedCategoryField, vnCategoryApi, vnCategoryAccess, collectionEmptyHint, collectionMatchesMarkdownFile, normalizeNewNoteDefaultFolder, vnVtnAssetFolder, vnVtnOwnedMoveSource, synchronizeCoverEditor, normalizePropertyFilters, collectionPropertyFilters, normalizePoolMode, collectionPoolMode, resolveCollectionPool, propertyFilterMatches, resolvePropertyNotes,
  vnSaveCollectionSource, strictFrontmatterFromText, typedPropertySnapshot, strictSnapshotEqual, singleNoteDiff, applySingleNotePropertyDraft, normalizeBatchEdits, planBatchNotePropertyEdits, previewBatchNotePropertyEdits, applyBatchNotePropertyPreview, MultiNotePropertiesModal,
  ovnFilterCatalog, ovnValidSubRef, ovnFilterCategorySubs, ovnFilterDisplayedValues, ovnFilterPruneSubs, ovnComposeCategoryQuery, ovnRestoreCompactCategoryState,
  normalizePropertyExcludedFolders, isExcludedPropertyPath, PropertyExcludedFoldersModal, resolveCollectionNotes, PropertyFilterModal, CONTAINER_COLORS, normalizeContainerColor, containerSourceType, ContainerColorModal, collectVaultPropertySuggestions, validPropertyName, normalizePropertyFields, normalizeRequestedPropertyValues, listPropertyState, nextPropertyValues, parseNoteFrontmatter, previewPropertyChange, applyPropertyPreview, normalizeFolderSources, resolveFolderNotes, folderSourceExcludesNote, FolderSourcesModal, FolderSourceExclusionsModal, TrashModal, BatchNoteLinkPicker, compactCardDragImage, normalizeSort, sortNoteFiles, sortCollectionCards, cardSortLabel, vnPrepareNativeWeblinkProperties, vnRefreshNotePropertiesActions, vnClearNotePropertiesActions, visualMenu, anchoredActionMenu, iconButton, VisualNavigatorView, NavigationStore,
  resolveActiveNoteCardPath, matchingCardOrigins, cardOriginFolderLabel, cardOriginPropertyDescription, createCardOriginLine,
  folderScanLinkTarget, listFolderAttachmentFiles, scanFolderAttachments, FolderAttachmentsPickerModal, FolderAttachmentsResultsModal, folderCleanupTargetFolder, folderCleanupCanvasUsage, prepareFolderCleanup, applyFolderCleanup, FolderCleanupModal,
  vnVtnPathInRoot, vnVtnRightOfNavigator, vnVtnFindRightEditor, vnVtnResolveEditorLeaf, vnVtnCaptureMarkdownMode,
  vnVtnIsBaseFile, vnVtnOpenBasePopout, BasePicker, NotePicker, vnParseWeblink, vnHasSelectedRootWebViewer,
  noteAssetsFolderPath, inspectNoteAssets, captureMovedAssetRecovery, virtualContainerPath, NoteInfoModal, assetReferenceAnalysis, planNoteAssetOrganization, NoteAssetsInspectionModal,
  assetRelativePath, assetEncodeMarkdownPath, parsePositionedAssetLink, buildAssetLinkEdits, applyAssetLinkEdits, assetDestinationAvailable, prepareNoteAssetCopies, applyNoteAssetCopies, waitForMovedAssetIndex, applyMovedNoteAssetCopies, NoteAssetsOrganizationModal,
  physicalNoteMovePath, noteMoveNeedsAssetReview, movedNoteOriginalCandidates, cleanupMovedNoteOriginals, organizeMovedNotesAssets, assetEditorGuard, waitForMovedNoteEditor, MoveNoteFileModal, previewPhysicalNoteMoves, applyPhysicalNoteMovePreview, MoveNotesFilesModal, normalizeNavigationSort, sortContainerSiblings, vnFirstCollectionInGroup, vnActivateContainerClick, DuplicateNoteLinkPicker, MissingLinksModal, MissingLinkRepairPicker, MissingLinkConfirmModal, cleanExcerpt, firstLocalImage, PreviewService, newNotePath, NewNoteModal, NewWeblinkModal, vnNormalizeWeblinkUrl, vnModalNavigationPaths, vnModalArrowDirection, VnNativeEditorModal,
  coverEditorGuard, coverAttachmentDestination, coverConfiguredFolder, coverParentFolder, noteCoverProperty, noteCoverLink, noteCoverFile, positionedCoverEntry, cacheWithCoverEntry, coverEditorText, sameCoverEditorContent, writeOpenEditorCover, writeNoteCover, importNoteCover, assignVaultNoteCover, VaultCoverPicker, NoteCoverModal, normalizeManagedCoverCopies, rememberManagedCoverCopy, coverReplacementProof, cleanupReplacedManagedCover };
