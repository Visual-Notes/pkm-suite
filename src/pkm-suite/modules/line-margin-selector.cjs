const {addWeblinkDisplay} = require('../weblink-display.cjs');
const { normalizeTag: lmsNormalizeTag, tagsFromProperty: lmsTagsFromProperty } = require('../note-tags.cjs');
const { isNoteLocalAttachment: lmsTrashLocalAssetOwnership } = require('../attachment-location.cjs');
const {nativeDeletion,deleteFile:deleteUserFile}=require('../native-delete.cjs');
const {protectionFor}=require('../folder-protection.cjs');
const lmsPdfWidth=require('../pdf-width.cjs');
const {openMobileWeblink}=require('../mobile-weblink.cjs');
const {observeBackdrop,withBackdropChange,normalizeNoteBackdrop,noteBackdropColor}=require('../backdrop.cjs');
const {normalizeLightbox,changeLightbox,lightboxGeometry,lightboxBackground,lightboxInk}=require('../lightbox.cjs');
const { getLanguage, Plugin, PluginSettingTab, Setting, Menu, Modal, Notice, setIcon, TFile, TFolder, MarkdownRenderChild, requestUrl, getFrontMatterInfo, parseYaml, editorLivePreviewField } = require("obsidian");
const uiText = require('../localization.cjs').createUiTranslator(getLanguage);
const { ViewPlugin, EditorView, Decoration, WidgetType, keymap } = require("@codemirror/view");
const { EditorSelection, EditorState, ChangeSet, Transaction, StateField, Prec } = require("@codemirror/state");
const { ensureSyntaxTree } = require('@codemirror/language');

const DEFAULT_WIDTH = 200;
const DEFAULT_MIN_WIDTH_VW = 10; // Prozent der Breite des jeweiligen Notizfensters.
const DEFAULT_GAP = 46;
const DEFAULT_COLOR = "#f3f3f3";
const DEFAULT_AUTO_SCROLL = true;
const DEFAULT_SCROLL_ZONE = 150;
const DEFAULT_SCROLL_SPEED = 500;
const DEFAULT_FINAL_NEWLINE = true;
const DEFAULT_GRID_COLUMNS = 2;
const DEFAULT_YOUTUBE_WIDTH_MODE = 'native'; // Native Obsidian sizing until opted in.
const DEFAULT_YOUTUBE_FIXED_WIDTH = 800;
const DEFAULT_YOUTUBE_POSTER_ENABLED = true; // One-click thumbnail preview, no changes to Markdown.
const MOBILE_BLOCK_MENU_DELAY = 500;
function lmsYoutubeSizingMode(value) {
  return ['native', 'fixed', 'fluid'].includes(value) ? value : DEFAULT_YOUTUBE_WIDTH_MODE;
}
function lmsYoutubeSizingWidth(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(320, Math.min(1200, Math.round(number / 20) * 20))
    : DEFAULT_YOUTUBE_FIXED_WIDTH;
}

// Bestehende Raster ohne Spalten-Metadaten behalten beim Upgrade ihre bisherige Breite.
const LEGACY_GRID_COLUMNS = 3;
const CLASS = "lms-overlay";
const SETTINGS_KEY = "gap";

// Distinguish complete plain LMS blocks from arbitrary clipboard text. Only
// the context-menu Copy/Cut commands establish this provenance, and only an
// exact text match may request block-boundary preservation at paste time.
let lmsPlainBlockClipboardText = null;
// Only a complete LMS virtual selection can establish structured-block clipboard provenance.
let lmsStructuredBlockClipboardText = null;

// Read or write the clipboard only in response to an explicit shortcut.
async function lmsShortcutClipboardWrite(text) {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard?.writeText) throw new Error(uiText("ui.intermediate-storage-not-available-2"));
  await clipboard.writeText(text);
}
async function lmsShortcutClipboardRead() {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard?.readText) throw new Error(uiText("ui.intermediate-storage-not-available-2"));
  return clipboard.readText();
}

function lmsPlainBlockClipboardPayload(view, lineRanges, selections, text) {
  if (!text || !lineRanges?.length || !selections?.length) return null;
  const doc = view.state.doc;
  const completeLines = selections.every(range => {
    if (range.empty) return false;
    const first = doc.lineAt(range.from);
    const last = doc.lineAt(Math.max(range.from, range.to - 1));
    return range.from === first.from && range.to >= last.to;
  });
  if (!completeLines) return null;
  const blocks = selectedLmsBlocksInRanges(view, lineRanges);
  if (!blocks.length || blocks.some(block =>
    !['line', 'heading', 'empty'].includes(block.kind) || block.callout)) return null;
  return text;
}

// Pasting a complete LMS text block at the end of an existing paragraph must
// NOT concatenate the two blocks (e.g. 'X' + 'A' -> 'XA'). Do not insert a
// blank separator: add only the missing line boundary on either side.
// Other clipboard contents, code-block editing and Callout editing are native.
function lmsPlainBlockPasteChanges(view, ranges, text) {
  const doc = view.state.doc;
  return ranges.map(range => {
    const from = range.from;
    const to = range.to;
    const line = doc.lineAt(from).number;
    const block = markdownBlockRange(view, line);
    const plainTarget = block &&
      (block.kind === 'line' || block.kind === 'heading' || block.kind === 'empty') &&
      !block.callout;
    if (!plainTarget) return { from, to, insert: text };
    const left = from > 0 ? doc.sliceString(from - 1, from) : '';
    const right = to < doc.length ? doc.sliceString(to, to + 1) : '';
    const before = from > 0 && left !== '\n' && !text.startsWith('\n') ? '\n' : '';
    const after = to < doc.length && right !== '\n' && !text.endsWith('\n') ? '\n' : '';
    return { from, to, insert: before + text + after };
  });
}


// A full image grid, code block, file card, table or embed has its own rendered
// Live Preview representation. Track only complete LMS block copies, never
// arbitrary source text or the clipboard contents of another application.
function lmsStructuredBlockClipboardPayload(view, lineRanges, selections, text) {
  if (!text || !lineRanges?.length || !selections?.length ||
      selections.some(range => range.empty)) return null;
  const blocks = selectedLmsBlocksInRanges(view, lineRanges);
  if (!blocks.length) return null;
  return blocks.some(block => block.callout || block.gallery ||
    !['line', 'heading', 'empty', 'list-item'].includes(block.kind)) ? text : null;
}

// A rendered LMS block can be fully gutter-selected even when its Live Preview
// source spans/empty quote rows aren't all reported as logical markdown blocks.
// In 0.19.153 this made the structured clipboard flag intermittently null,
// falling back to the old caret-at-end position. Detect unmistakably rendered
// source in the copied text as an independent, conservative fallback.
// Used ONLY for an explicit LMS virtual block paste, never native text editing.
function lmsClipboardContainsRenderableBlock(text) {
  const value = String(text || '');
  if (!value.trim()) return false;
  return /(?:^|\n)\s*>\s*\[![\w-]+(?:[\]|\|])/i.test(value) ||
    /(?:^|\n)\s*(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\s*(?:`{3,}|~{3,})\s*(?:\n|$)/.test(value) ||
    /(?:^|\n)\s*(?:!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\n)]+\))\s*(?:\n|$)/.test(value) ||
    /(?:^|\n)\s*\|[^\n]+\|\s*\n\s*\|[- :|]+\|/.test(value);
}

function lmsRememberBlockClipboard(view, lineRanges, selections, text) {
  lmsPlainBlockClipboardText = lmsPlainBlockClipboardPayload(
    view, lineRanges, selections, text);
  lmsStructuredBlockClipboardText = lmsStructuredBlockClipboardPayload(
    view, lineRanges, selections, text) ||
    (lineRanges?.length && selections?.every(range => !range.empty) &&
      lmsClipboardContainsRenderableBlock(text) ? text : null);
}

// When a rendered block is pasted at a gutter-selected location, do NOT park
// CodeMirror's caret on its closing fence / last callout source line. That
// forces Obsidian Live Preview to expand the whole inserted source. Instead,
// ensure and reuse a neutral empty line AFTER the pasted block, all in the
// SAME editor transaction. Existing blank separators remain unchanged.
// Prefix/suffix are added only when a complete structural block was copied
// via LMS, and never for native editing, generic text or file drops.
function lmsStructuredClipboardPastePlan(view, changes) {
  const doc = view.state.doc;
  const adjusted = changes.map(change => {
    const {from, to} = change;
    const text = String(change.insert || '');
    if (!text) return {...change, _lmsCaret: from};
    const left = doc.sliceString(Math.max(0, from - 2), from);
    const right = doc.sliceString(to, Math.min(doc.length, to + 2));
    const leftBreaks = (left.match(/\n+$/) || [''])[0].length;
    const textHeadBreaks = (text.match(/^\n+/) || [''])[0].length;
    const prefix = '\n'.repeat(from === 0 ? 0 : Math.max(0, 2 - leftBreaks - textHeadBreaks));
    const rightBreaks = (right.match(/^\n+/) || [''])[0].length;
    const textTailBreaks = (text.match(/\n+$/) || [''])[0].length;
    const minimum = to < doc.length ? 2 : 1;
    const suffix = '\n'.repeat(Math.max(0, minimum - rightBreaks - textTailBreaks));
    // The first empty line after the block begins immediately following its
    // first trailing newline (which is now guaranteed). At EOF one newline
    // is enough to provide that neutral final CodeMirror line.
    const caret = from + prefix.length + text.length - textTailBreaks + 1;
    return {from, to, insert: prefix + text + suffix, _lmsCaret: caret};
  });
  if (!adjusted.length) return null;
  return {
    changes: adjusted.map(({from, to, insert}) => ({from, to, insert})),
    cursor: adjusted[0]._lmsCaret
  };
}

function getWidth() {
  const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--lms-width"));
  return Number.isFinite(value) ? value : DEFAULT_WIDTH;
}

function getGap() {
  const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--lms-gap"));
  return Number.isFinite(value) ? value : DEFAULT_GAP;
}

function getMinWidthVw() {
  const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--lms-min-width-vw"));
  return Number.isFinite(value) ? value : DEFAULT_MIN_WIDTH_VW;
}



// LMS 0.19.147: a gap between TWO rendered file cards is a real drop
// destination, even when CodeMirror's posAtCoords() maps its whitespace to
// either neighboring callout (or returns null). Resolve that gap from the
// two actual card DOM boxes AND their explicit source lines, not the editor
// caret. Never bridge text, a grid, an unrelated block, or an invalid card.
function lmsExternalFileCardGap(view, x, y, left, right, top, bottom) {
  const doc=view.state.doc;
  const cards=view.contentDOM.querySelectorAll?.('.callout[data-callout="lms-file"]');
  if (!cards || cards.length<2) return null;
  let previous=null;
  for (const card of cards) {
    const rect=card.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) ||
        rect.bottom<=rect.top) continue;
    // Live Preview only lays out nearby source rows. Stop once the next
    // card starts below the current target's viewport neighborhood.
    if (rect.top>y+160) break;
    if (rect.bottom<top-160) continue;
    const row=card.closest('.cm-line');
    if (!row || !view.contentDOM.contains(row)) { previous=null; continue; }
    let pos;
    try { pos=view.posAtDOM(row,0); } catch (_) { previous=null; continue; }
    if (!Number.isInteger(pos) || pos<0 || pos>doc.length) { previous=null; continue; }
    const info=lmsFileCardAt(doc,doc.lineAt(pos).number);
    if (!info) { previous=null; continue; }
    if (previous && previous.info.last<info.first &&
        y>=previous.rect.bottom && y<rect.top &&
        x>=left && x<right &&
        rect.top-previous.rect.bottom<=320) {
      let onlyBlanks=true;
      for (let n=previous.info.last+1;n<info.first;n++) {
        if (doc.line(n).text.trim()) { onlyBlanks=false; break; }
      }
      if (onlyBlanks) {
        const fm=lmsProtectedFrontmatter(doc);
        if (fm && (!fm.closed || info.first<=fm.lastLine)) return null;
        const markerY=previous.rect.bottom+(rect.top-previous.rect.bottom)/2;
        return {beforeLine:info.first,x:left,
          y:Math.max(top,Math.min(bottom,markerY)),
          width:right-left,doc};
      }
    }
    previous={rect,info};
  }
  return null;
}

// LMS 0.19.144: external Finder/Yoink attachment drops use an honest
// whole-block destination. Never place the marker inside a file card, PDF,
// image, code fence, list or Callout's internal Markdown. This is mouse-
// positional (not the old editor caret); the exact same beforeLine is used
// for the write on drop. File grids retain their own insertion geometry.
function lmsExternalFileTarget(view, x, y, target) {
  if (!view || view.state.readOnly || !(target instanceof Element) ||
      target.closest('.callout[data-callout="lms-grid"]')) return null;
  const viewport=view.scrollDOM?.getBoundingClientRect?.();
  const content=view.contentDOM?.getBoundingClientRect?.();
  if (!viewport || !content) return null;
  const left=Math.max(viewport.left,content.left), right=Math.min(viewport.right,content.right);
  const top=Math.max(viewport.top,content.top), bottom=Math.min(viewport.bottom,content.bottom);
  if (right-left<20 || bottom-top<10 || x<left || x>=right || y<top || y>=bottom) return null;
  try {
    // Real file-card gaps have an explicit source-backed boundary. Test them
    // BEFORE CodeMirror's hit-test, which is ambiguous on collapsed callouts.
    const fileGap=lmsExternalFileCardGap(view,x,y,left,right,top,bottom);
    if (fileGap) return fileGap;
    const pos=view.posAtCoords({x,y},false);
    if (!Number.isInteger(pos)) return null;
    const doc=view.state.doc;
    // A large PDF/image/callout widget can make posAtCoords point at its
    // neighbor. When the pointer is on the widget, use its CodeMirror row.
    const row=target.closest('.cm-line');
    let sourcePos=pos;
    if (row && target.closest('.callout, .pdf-embed, .image-embed, .internal-embed')) {
      try { sourcePos=view.posAtDOM(row,0); } catch (_) { /* native hit-test */ }
    }
    const line=doc.lineAt(sourcePos);
    const block=markdownBlockRange(view,line.number);
    if (!block || !Number.isInteger(block.first) || !Number.isInteger(block.last)) return null;
    // Keep structural blocks, including their REQUIRED neutral separators,
    // intact. The file is always inserted outside source blocks. Also treat
    // consecutive Markdown paragraph lines as a single paragraph: a drop
    // must not turn one paragraph into two by inserting a Callout within it.
    let first=block.callout?.first ?? block.first;
    let last=block.callout?.last ?? block.last;
    const structuralBlocks=lmsStructuralBlockIndex(view).blocks;
    const structural=structuralBlocks.find(entry=>
      entry.first<=line.number && entry.last>=line.number);
    if (structural) {
      first=structural.first; last=structural.last;
    } else if (block.kind==='line' && !block.callout &&
        !/^\s*(?:#{1,6}\s|[-*_](?:\s*[-*_]){2,}\s*$)/.test(line.text)) {
      // Scan adjacent plain source lines without an expensive Markdown block
      // parser for every dragover. A paragraph can contain multiple source
      // rows; splitting it would create a different Markdown paragraph.
      const ordinary=n=>n>=1 && n<=doc.lines &&
        doc.line(n).text.trim() &&
        !/^\s*(?:#{1,6}\s|[-*_](?:\s*[-*_]){2,}\s*$|>|`{3,}|~{3,}|[-+*]\s|\d+[.)]\s|!\[| {4}\S)/.test(doc.line(n).text) &&
        !structuralBlocks.some(entry=>entry.first<=n && entry.last>=n) &&
        !lmsListMarkerAny(doc.line(n).text) &&
        !/^\s*\|/.test(doc.line(n).text);
      while (ordinary(first-1)) first--;
      while (ordinary(last+1)) last++;
    }
    // A rendered callout/PDF/image can occupy hundreds of screen pixels.
    // Prefer the actual rendered geometry, not the tiny Markdown source row.
    let rect=null;
    const rendered=target.closest('.callout, .pdf-embed, .image-embed, .internal-embed, .cm-line');
    if (rendered && view.contentDOM.contains(rendered)) rect=rendered.getBoundingClientRect();
    const start=view.coordsAtPos(doc.line(first).from,1);
    const end=view.coordsAtPos(doc.line(last).to,-1);
    const normalGeometry=start && end && Number.isFinite(start.top) && Number.isFinite(end.bottom) &&
      end.bottom>=start.top && end.bottom-start.top<10000;
    // For multi-line plain blocks the DOM span is authoritative. Embedded
    // widgets are often collapsed to one CM line and require their own rect.
    if (normalGeometry && !target.closest('.callout, .pdf-embed, .image-embed, .internal-embed')) {
      rect={top:start.top,bottom:end.bottom,left,right};
    }
    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) || rect.bottom<=rect.top) return null;
    const before = y < (rect.top+rect.bottom)/2;
    let beforeLine=before ? first : last+1;
    let markerY=before ? rect.top : rect.bottom;
    // A compact mandatory empty line is structural, not a targetable block.
    // Keep every existing separator in its original source location and only
    // permit insertion at the next content block's boundary. The visual line
    // points to that SAME boundary, not the blank line under the pointer.
    if (!doc.line(line.number).text.trim()) {
      let next=line.number;
      while (next<=doc.lines && !doc.line(next).text.trim()) next++;
      beforeLine=next;
      const coords=next<=doc.lines
        ? view.coordsAtPos(doc.line(next).from,1)
        : view.coordsAtPos(doc.length,-1);
      if (!coords) return null;
      markerY=next<=doc.lines ? coords.top : coords.bottom;
    }
    const fm=lmsProtectedFrontmatter(doc);
    if (fm && (!fm.closed || beforeLine<=fm.lastLine)) return null;
    if (beforeLine<1 || beforeLine>doc.lines+1) return null;
    if (markerY<top-10 || markerY>bottom+10) return null;
    return {beforeLine, x:left, y:Math.max(top,Math.min(bottom,markerY)),
      width:right-left, doc};
  } catch (_) { return null; }
}

// A separate block is inserted without changing or splitting any existing
// source line. Preserve blank separators in both directions.
function lmsExternalBlockInsertChange(doc,beforeLine,markdown) {
  if (!doc || !Number.isInteger(beforeLine) || beforeLine<1 || beforeLine>doc.lines+1 ||
      typeof markdown!=='string' || !markdown) return null;
  const fm=lmsProtectedFrontmatter(doc);
  if (fm && (!fm.closed || beforeLine<=fm.lastLine)) return null;
  if (beforeLine>doc.lines) {
    const tail=doc.line(doc.lines).text;
    return {from:doc.length,to:doc.length,insert:(tail.trim()?'\n\n':'\n')+markdown+'\n',
      lmsExternalBlock:true};
  }
  const next=doc.line(beforeLine), previous=beforeLine>1?doc.line(beforeLine-1):null;
  // A zero-width insertion at the START of the next block preserves every
  // existing source line (including any mandatory empty separators) exactly.
  // Add one neutral blank on each side of the new Callout when needed.
  const insertion=(previous?.text.trim()?'\n':'')+markdown+(next.text.trim()?'\n\n':'\n');
  return {from:next.from,to:next.from,insert:insertion,
    lmsExternalBlock:true};
}


function sourceRangeRects(view, from, to) {
  // Ermittelt die tatsächlich gerenderten Rechtecke eines Markdown-
  // Quellbereichs direkt aus dem DOM. Das ist robuster als coordsAtPos(),
  // wenn innerhalb derselben Quellzeile ein großes Obsidian-Widget liegt.
  if (to <= from) return [];

  try {
    const start = view.domAtPos(from, -1);
    const end = view.domAtPos(to, 1);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);

    const rects = [];
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      rects.push({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      });
    }
    return rects;
  } catch (_) {
    return [];
  }
}

function rectUnion(rects) {
  if (!rects.length) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;

  for (const rect of rects) {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top
  };
}


function findInlineObjectTarget(view, y) {
  const doc = view.state.doc;
  const mediaSelector = '.image-embed, .internal-embed.image-embed, .media-embed';
  const elements = view.contentDOM.querySelectorAll(mediaSelector);

  let best = null;
  let bestDistance = Infinity;

  for (const element of elements) {
    if (!(element instanceof Element)) continue;
    if (!view.dom.contains(element)) continue;

    const mediaRect = element.getBoundingClientRect();
    if (mediaRect.width <= 0 || mediaRect.height <= 0) continue;
    if (mediaRect.width < 12 || mediaRect.height < 12) continue;

    const lineEl = element.closest('.cm-line');
    if (!lineEl) continue;
    const lineRect = lineEl.getBoundingClientRect();
    if (lineRect.width <= 0 || lineRect.height <= 0) continue;

    try {
      // Der äußere Embed-Container ist das eigentliche Auswahlobjekt. Das
      // darin enthaltene <img> dient nur als Fallback für posAtDOM().
      const positionElement = element.matches('img')
        ? element
        : element.querySelector('img') || element;
      const pos = view.posAtDOM(positionElement, 0);
      if (pos == null) continue;

      const line = doc.lineAt(pos);
      const relativePos = Math.max(0, Math.min(line.text.length, pos - line.from));
      const embedRegex = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/g;

      let match;
      let selectedMatch = null;
      let nearestDistance = Infinity;

      while ((match = embedRegex.exec(line.text)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        const distance = relativePos < start
          ? start - relativePos
          : relativePos > end
            ? relativePos - end
            : 0;

        if (distance < nearestDistance) {
          nearestDistance = distance;
          selectedMatch = match;
        }
      }

      if (!selectedMatch) continue;

      const mediaFrom = line.from + selectedMatch.index;
      const mediaTo = mediaFrom + selectedMatch[0].length;

      // ---------------------------------------------------------------
      // 1. Bild-Embed inklusive Beschreibung
      // ---------------------------------------------------------------
      // Der gesamte sichtbare Embed-Container ist EIN Auswahlobjekt.
      if (y >= mediaRect.top && y < mediaRect.bottom) {
        const target = {
          kind: 'inline',
          subtype: 'media',
          line: line.number,
          from: mediaFrom,
          to: mediaTo,
          element,
          visualRect: mediaRect
        };
        const center = mediaRect.top + mediaRect.height / 2;
        const distance = Math.abs(y - center);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = target;
        }
        continue;
      }

      // ---------------------------------------------------------------
      // 2. Text vor dem Embed
      // ---------------------------------------------------------------
      // WICHTIG: Hier dürfen wir NICHT mehr davon abhängig sein, ob
      // getClientRects() an exakt dieser Y-Position ein Rechteck liefert.
      // Inline-Text kann aus mehreren kleinen Rects bestehen; zwischen diesen
      // Rects liegen unter Umständen Pixelbereiche, in denen der bisherige
      // Code fälschlich wieder die komplette Quellzeile ausgewählt hat.
      //
      // Stattdessen verwenden wir die geometrische Trennung durch den
      // tatsächlichen Embed-Container: Alles oberhalb des Embeds gehört zum
      // Text davor, sofern vor dem Embed überhaupt Text existiert.
      if (mediaFrom > line.from && y < mediaRect.top && y >= lineRect.top) {
        const rects = sourceRangeRects(view, line.from, mediaFrom);
        const visualRect = rectUnion(rects) || {
          left: lineRect.left,
          top: lineRect.top,
          right: lineRect.right,
          bottom: mediaRect.top,
          width: lineRect.width,
          height: Math.max(1, mediaRect.top - lineRect.top)
        };

        const target = {
          kind: 'inline',
          subtype: 'text-before',
          line: line.number,
          from: line.from,
          to: mediaFrom,
          element: null,
          visualRects: rects,
          visualRect
        };
        const center = visualRect.top + visualRect.height / 2;
        const distance = Math.abs(y - center);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = target;
        }
        continue;
      }

      // ---------------------------------------------------------------
      // 3. Text nach dem Embed
      // ---------------------------------------------------------------
      // Analog zum Bereich davor: Alles unterhalb des Embed-Containers
      // gehört zum nachfolgenden Text, sofern hinter dem Embed Text existiert.
      if (mediaTo < line.to && y >= mediaRect.bottom && y <= lineRect.bottom) {
        const rects = sourceRangeRects(view, mediaTo, line.to);
        const visualRect = rectUnion(rects) || {
          left: lineRect.left,
          top: mediaRect.bottom,
          right: lineRect.right,
          bottom: lineRect.bottom,
          width: lineRect.width,
          height: Math.max(1, lineRect.bottom - mediaRect.bottom)
        };

        const target = {
          kind: 'inline',
          subtype: 'text-after',
          line: line.number,
          from: mediaTo,
          to: line.to,
          element: null,
          visualRects: rects,
          visualRect
        };
        const center = visualRect.top + visualRect.height / 2;
        const distance = Math.abs(y - center);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = target;
        }
      }
    } catch (_) {
      // Live Preview kann während einer Aktualisierung kurzzeitig einen
      // inkonsistenten DOM-Zustand besitzen. Dann wird weitergesucht.
    }
  }

  return best;
}

function lineAtY(view, y) {
  const doc = view.state.doc;

  const contentRect = view.contentDOM.getBoundingClientRect();

  // Wichtig beim Scrollen: y ist eine SCREEN-Koordinate (clientY).
  // Deshalb bestimmen wir die Zeile bevorzugt direkt über posAtCoords().
  // CodeMirror erwartet dort ebenfalls Bildschirmkoordinaten.
  // lineBlockAtHeight() arbeitet dagegen mit einer Höhe relativ zum
  // Dokumentanfang. Das ist zwar grundsätzlich korrekt, kann während eines
  // laufenden Scrollvorgangs aber noch auf der vorherigen Viewport-Messung
  // beruhen. Genau das führte dazu, dass der Hover-Rahmen am alten Block
  // hängen blieb, bis die Maus bewegt wurde.
  const xCandidates = [
    contentRect.left + 8,
    contentRect.left + Math.min(80, Math.max(8, contentRect.width * 0.25)),
    contentRect.left + contentRect.width * 0.5
  ];

  // Eine leere Zeile besitzt keinen Textpunkt, auf den posAtCoords()
  // zuverlässig zeigen kann. CodeMirror ordnet die Koordinate dann je nach
  // Layout gern der Nachbarzeile zu. Für den Line Margin Selector ist die
  // sichtbare .cm-line-Geometrie hier die eindeutigere Information.
  const lineElementsForEmpty = view.contentDOM.querySelectorAll('.cm-line');
  for (const el of lineElementsForEmpty) {
    if (el.textContent !== '') continue;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 || y < rect.top || y > rect.bottom) continue;
    try {
      const pos = view.posAtDOM(el, 0);
      if (pos != null) return doc.lineAt(Math.min(pos, doc.length)).number;
    } catch (_) {}
  }

  for (const x of xCandidates) {
    try {
      const pos = view.posAtCoords({ x, y });
      if (pos != null) return doc.lineAt(pos).number;
    } catch (_) {
      // Nächste X-Position versuchen.
    }
  }

  // Fallback auf die von CodeMirror berechnete Dokumentgeometrie.
  try {
    const height = y - view.documentTop;
    if (typeof view.lineBlockAtHeight === 'function') {
      const block = view.lineBlockAtHeight(height);
      if (block) return doc.lineAt(block.from).number;
    }
  } catch (_) {
    // Weitere DOM-Fallbacks folgen unten.
  }

  /*
   * Zuerst prüfen wir, ob unter dem Mauszeiger ein echtes eingebettetes
   * Medienobjekt liegt. Das ist der einzige Fall, bei dem wir bewusst von
   * der normalen Zeilenlogik abweichen: Ein Bild kann innerhalb derselben
   * Quellzeile wie Text stehen und soll trotzdem als eigenes auswählbares
   * Objekt erkannt werden.
   */
  const inlineTarget = findInlineObjectTarget(view, y);
  if (inlineTarget) return inlineTarget.line;

  /*
   * Normalfall: sichtbare .cm-line-Geometrie.
   */
  const lineElements = view.contentDOM.querySelectorAll('.cm-line');
  for (const el of lineElements) {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (y < rect.top || y >= rect.bottom) continue;

    try {
      const pos = view.posAtDOM(el, 0);
      if (pos != null) return doc.lineAt(pos).number;
    } catch (_) {
      // Fallback folgt unten.
    }
  }

  /*
   * Fallback: CodeMirrors vertikale Blockgeometrie.
   */
  try {
    const block = view.elementAtHeight(y - view.documentTop);
    if (block) return doc.lineAt(block.from).number;
  } catch (_) {
    // Letzter Fallback folgt.
  }

  const er = view.dom.getBoundingClientRect();
  if (y <= er.top) return 1;
  return doc.lines;
}

function fenceInfo(text) {
  const match = text.match(/^\s*(`{3,}|~{3,})/);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length };
}


// Protect literal image examples in Markdown code from the global LMS image
// normalization.  This parser intentionally changes ONLY the detection of
// images eligible for splitting; the actual split/transaction stays as before.
function lmsImageSyntaxEscaped(text, at) {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function lmsImageUnquote(text) {
  let content = text;
  let quoteDepth = 0;
  while (true) {
    const marker = content.match(/^ {0,3}>[ \t]?/);
    if (!marker) break;
    content = content.slice(marker[0].length);
    quoteDepth++;
  }
  return { content, quoteDepth };
}

function lmsImageFenceStart(text) {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  return { char: match[1][0], length: match[1].length };
}

function lmsImageFenceEnd(text, fence) {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  return !!match && match[1][0] === fence.char && match[1].length >= fence.length;
}

// CommonMark code spans use equally long runs of backticks, not necessarily
// a single backtick.  Keep an open run across source lines to protect inline
// code containing line breaks.  An unmatched run is conservatively protected:
// not splitting a real image is preferable to rewriting a literal code example.
function lmsImageCodeRanges(text, state) {
  const ranges = [];
  let openLength = state.length;
  let openFrom = openLength ? 0 : -1;
  const runRegex = /`+/g;
  let run;
  while ((run = runRegex.exec(text)) !== null) {
    if (lmsImageSyntaxEscaped(text, run.index)) continue;
    if (openLength) {
      if (run[0].length === openLength) {
        ranges.push([openFrom, run.index + run[0].length]);
        openLength = 0;
        openFrom = -1;
      }
    } else {
      openLength = run[0].length;
      openFrom = run.index;
    }
  }
  if (openLength) ranges.push([openFrom, text.length]);
  state.length = openLength;
  return ranges;
}

// Enforce LMS block semantics for images that are written inline with text.
// A visually block-rendered image must not share a Markdown line with text.
// Never split an image-looking literal inside fenced/indented/inline code.
// Standalone image lines and the existing split mechanics remain untouched.
function inlineImageNormalizationChanges(view) {
  const doc = view.state.doc;
  const changes = [];
  const embedRegex = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/g;
  let fence = null;
  const inlineCode = { length: 0 };

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const text = line.text;
    const quoted = lmsImageUnquote(text);

    // A standalone image in a Markdown quote or Callout is already a whole
    // logical image line. The quote marker is syntax, NOT mixed paragraph
    // content. Never split `> ![[image.png]]` into `>` + `![[image.png]]`:
    // that removes the image from the LMS-GRID Callout on the next update.
    // Keep the earlier mixed ordinary paragraph normalization unchanged.
    // A single image with LMS caption HTML remains one logical image block.
    // Never split its image and caption during inline-image normalization.
    const quotedImage = quoted.quoteDepth > 0 &&
      (lmsGridImageSource(quoted.content.trim()) ||
       /^(?:!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\))$/.test(quoted.content.trim()));
    if (quotedImage && !fence) { inlineCode.length = 0; continue; }
    if (!quoted.quoteDepth && lmsGridImageSource(text)) {
      inlineCode.length = 0;
      continue;
    }

    if (fence) {
      if (quoted.quoteDepth === fence.quoteDepth &&
          lmsImageFenceEnd(quoted.content, fence)) fence = null;
      continue;
    }
    const opening = lmsImageFenceStart(quoted.content);
    if (opening) {
      fence = { ...opening, quoteDepth: quoted.quoteDepth };
      inlineCode.length = 0;
      continue;
    }
    // Four-space/tab-indented code is literal text, not Markdown images.
    // Conservative for nested/list indentation: never rewrite uncertain code.
    if (/^(?: {4}|\t)/.test(quoted.content)) {
      inlineCode.length = 0;
      continue;
    }

    const codeRanges = lmsImageCodeRanges(text, inlineCode);
    embedRegex.lastIndex = 0;
    const matches = [...text.matchAll(embedRegex)].filter(m =>
      !lmsImageSyntaxEscaped(text, m.index) &&
      !codeRanges.some(([from, to]) => m.index < to && m.index + m[0].length > from)
    );
    if (!matches.length) continue;

    let hasMixedContent = false;
    for (const m of matches) {
      const before = text.slice(0, m.index);
      const after = text.slice(m.index + m[0].length);
      if (before.trim() || after.trim()) {
        hasMixedContent = true;
        break;
      }
    }
    if (!hasMixedContent) continue;

    // Identical split procedure to 0.18.209.  Other image-like text (including
    // protected literal code spans) remains part of the ordinary text segments.
    const parts = [];
    let cursor = 0;
    for (const m of matches) {
      const before = text.slice(cursor, m.index).replace(/\s+$/g, '');
      if (before.trim()) parts.push(before);
      parts.push(m[0]);
      cursor = m.index + m[0].length;
    }
    const after = text.slice(cursor).replace(/^\s+/g, '');
    if (after.trim()) parts.push(after);

    if (parts.length < 2) continue;
    const replacement = parts.join('\n');
    if (replacement !== text) {
      changes.push({ from: line.from, to: line.to, insert: replacement });
    }
  }
  return changes;
}

// Shared semantic separation for standalone PDF embeds, generic attachments,
// fenced code blocks, whole Callout containers and horizontal rules. Only actual Markdown lines
// are inserted; CSS geometry and native cursor interaction remain untouched.
// The same indexed block boundaries serve insertion, deletion and the menu.
const lmsRenderedMediaCache = new WeakMap();
function lmsRenderedMediaBlocks(doc) {
  const cached=lmsRenderedMediaCache.get(doc);
  if(cached)return cached;
  const blocks=[];
  const fm=lmsProtectedFrontmatter(doc);
  let fence=null,comment=false,rawTag=null;
  for(let n=1;n<=doc.lines;n++) {
    const text=doc.line(n).text;
    if(fm && n<=fm.lastLine)continue;
    if(fence) {if(lmsImageFenceEnd(text,fence))fence=null;continue;}
    if(comment) {if(text.includes('-->'))comment=false;continue;}
    if(rawTag) {if(new RegExp('</'+rawTag+'\\s*>','i').test(text))rawTag=null;continue;}
    const opening=lmsImageFenceStart(text);
    if(opening) {fence=opening;continue;}
    if(text.includes('<!--')) {comment=!text.slice(text.indexOf('<!--')+4).includes('-->');continue;}
    const raw=/^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(text);
    if(raw) {if(!new RegExp('</'+raw[1]+'\\s*>','i').test(text))rawTag=raw[1];continue;}
    if(/^(?: {4}|\t)/.test(text))continue;
    if(/^ {0,3}!\[\]\(https?:\/\//i.test(text) && lmsYoutubeLineSource(text)?.embedded) {
      blocks.push({first:n,last:n,kind:'youtube'});continue;
    }
    const marker = parseLmsCalloutMarker(text);
    if (marker?.type === 'LMS-WEB' || (marker?.type === 'INFO' && marker.title === 'Weblink')) {
      let last = n, firstContent = '';
      while (last < doc.lines && /^\s*>/.test(doc.line(last + 1).text) &&
          !parseLmsCalloutMarker(doc.line(last + 1).text)) {
        const content = doc.line(++last).text.replace(/^\s*>/, '').trim();
        if (!firstContent) firstContent = content;
      }
      if (marker.type === 'LMS-WEB' ||
          lmsWebStandaloneLink(firstContent)?.title === 'Webseite öffnen') {
        blocks.push({first:n,last,kind:'weblink'});
        n = last;
        continue;
      }
    }
    if(marker?.type==='LMS-GRID') {
      let last=n,images=0,valid=true;
      while(last<doc.lines && /^\s*>/.test(doc.line(last+1).text) &&
          !parseLmsCalloutMarker(doc.line(last+1).text)) {
        const child=doc.line(++last).text.replace(/^ {0,3}>[ \t]?/,'');
        if(!child.trim())continue;
        if(lmsGridImageSource(child))images++;else valid=false;
      }
      if(images && valid)blocks.push({first:n,last,kind:'grid'});
      n=last;
    }
  }
  lmsRenderedMediaCache.set(doc,blocks);
  return blocks;
}

function lmsLivePreviewState(state) {
  return !!editorLivePreviewField && state.field(editorLivePreviewField,false)===true;
}

function lmsBackspaceOnRequiredSeparator(view) {
  const ranges=view.state.selection.ranges;
  if(ranges.length!==1 || !ranges[0].empty)return false;
  const line=view.state.doc.lineAt(ranges[0].head);
  return line.text==='' && isRequiredLmsSelectionSeparatorLine(view,line.number);
}

// Only a collapsed caret at an ATX heading's visible start is a format
// action. Source Mode, selections, code examples and ordinary prose stay native.
function lmsHeadingBackspacePlan(state) {
  if (!lmsLivePreviewState(state) || state.selection.ranges.length !== 1) return null;
  const range = state.selection.main;
  if (!range.empty) return null;
  const doc = state.doc, line = doc.lineAt(range.head);
  const candidate = /^(?: {0,3}>[ \t]?)? {0,3}#{1,6}[ \t]+/.exec(line.text);
  if (!candidate || range.head > line.from + candidate[0].length) return null;
  const block = markdownBlockRange({ state }, line.number);
  if (!block || !['heading', 'line'].includes(block.kind)) return null;
  const quote = block.callout && line.number > block.callout.first
    ? (line.text.match(/^( {0,3}>[ \t]?)/)?.[1] || '') : '';
  const body = line.text.slice(quote.length);
  const heading = /^( {0,3})(#{1,6})([ \t]+)(.*)$/.exec(body);
  if (!heading) return null;
  const from = line.from + quote.length + heading[1].length;
  const contentFrom = from + heading[2].length + heading[3].length;
  if (range.head < from || range.head > contentFrom) return null;
  // Native raw HTML and comments may contain literal Markdown-looking lines.
  let comment = false, rawTag = null, fence = null;
  const frontmatter = lmsProtectedFrontmatter(doc);
  for (let n = frontmatter ? frontmatter.lastLine + 1 : 1; n < line.number; n++) {
    const source = doc.line(n).text;
    const text = block.callout && n > block.callout.first && n <= block.callout.last
      ? source.replace(/^ {0,3}>[ \t]?/, '') : source;
    if (fence) { if (isClosingFence(text, fence)) fence = null; continue; }
    if (comment) { if (text.includes('-->')) comment = false; continue; }
    if (rawTag) {
      if (new RegExp('</' + rawTag + '\\s*>', 'i').test(text)) rawTag = null;
      continue;
    }
    const openingFence = fenceInfo(text);
    if (openingFence) { fence = openingFence; continue; }
    const opening = /^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(text);
    if (opening && !new RegExp('</' + opening[1] + '\\s*>', 'i').test(text)) rawTag = opening[1];
    const at = text.indexOf('<!--');
    if (at >= 0 && !text.slice(at + 4).includes('-->')) comment = true;
  }
  if (comment || rawTag || fence) return null;
  const content = heading[4].replace(/[ \t]+#+[ \t]*$/, '');
  // A closing marker can also be the entire (otherwise empty) heading body.
  const insert = /^#+[ \t]*$/.test(content) ? '' : content;
  return { change: { from, to: line.to, insert }, cursor: from, contentFrom };
}

function lmsHeadingBackspaceTransaction(tr) {
  if (!tr.docChanged || !tr.isUserEvent('delete.backward') || !lmsLivePreviewState(tr.state)) return tr;
  const changes = [];
  tr.changes.iterChanges((from, to, _a, _b, inserted) => changes.push({from, to, inserted: inserted.length}));
  // Fallback for native content deletion without our keydown/beforeinput.
  // Do not rewrite text selections, word deletion or arbitrary edit batches.
  if (changes.length !== 1 || changes[0].inserted || changes[0].to - changes[0].from !== 1) return tr;
  const plan = lmsHeadingBackspacePlan(tr.startState);
  if (!plan || changes[0].to !== plan.contentFrom ||
      tr.startState.selection.main.head !== plan.contentFrom) return tr;
  return { changes: plan.change, selection: { anchor: plan.cursor }, effects: tr.effects,
    scrollIntoView: tr.scrollIntoView, userEvent: tr.annotation(Transaction.userEvent) };
}

function lmsRenderedMediaTransaction(tr) {
  if(!lmsLivePreviewState(tr.state))return tr;
  if(tr.isUserEvent('delete.backward') &&
      lmsBackspaceOnRequiredSeparator({state:tr.startState}))return [];
  const doc=tr.newDoc;
  // Native cursor commands use "select"; native pointer selection and
  // programmatic editing can still intentionally enter a Weblink's source.
  const cursorNavigation = !tr.docChanged && tr.isUserEvent('select') && !tr.isUserEvent('select.pointer');
  const blocks = lmsRenderedMediaBlocks(doc).filter(block => cursorNavigation || block.kind !== 'weblink');
  if(!blocks.length)return tr;
  let changed=false;
  const ranges=tr.newSelection.ranges.map((range,i)=>{
    // Native text ranges, including cross-block copying and gutter block
    // selections, remain intact. Only an empty caret activates raw media.
    if(!range.empty)return range;
    const line=doc.lineAt(range.head).number;
    const block=blocks.find(b=>line>=b.first && line<=b.last);
    if(!block)return range;
    const previous=tr.startState.selection.ranges[i] || tr.startState.selection.main;
    if (block.kind === 'weblink') {
      const previousLine = doc.lineAt(previous.head).number;
      if (previousLine >= block.first && previousLine <= block.last) return range;
    }
    const forward=range.head>=previous.head;
    const outside=step=>{
      for(let n=step>0?block.last+1:block.first-1;n>=1&&n<=doc.lines;n+=step) {
        if(!blocks.some(b=>n>=b.first&&n<=b.last))return step>0?doc.line(n).from:doc.line(n).to;
      }
      return null;
    };
    const pos=outside(forward?1:-1) ?? outside(forward?-1:1);
    if(pos==null)return range;
    changed=true;return EditorSelection.cursor(pos);
  });
  return changed ? [tr,{selection:EditorSelection.create(ranges,tr.newSelection.mainIndex),
    sequential:true,scrollIntoView:tr.scrollIntoView}] : tr;
}

function lmsStructuralBlockIndex(view) {
  const doc = view.state.doc;
  const starts = new Set();
  const ends = new Set();
  const blocks = [];
  const add = (first, last, kind) => {
    starts.add(first);
    ends.add(last);
    blocks.push({ first, last, kind });
  };
  let fence = null;
  const inlineCode = { length: 0 };
  const frontmatter = lmsProtectedFrontmatter(doc);
  const youtubeLines=new Set(lmsRenderedMediaBlocks(doc).filter(b=>b.kind==='youtube').map(b=>b.first));
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    if(frontmatter && n<=frontmatter.lastLine)continue;
    if (fence) {
      const unquoted = lmsImageUnquote(text);
      if (unquoted.quoteDepth === 0 && lmsImageFenceEnd(unquoted.content, fence)) {
        add(fence.first, n, 'codeblock');
        fence = null;
      }
      continue;
    }
    if(youtubeLines.has(n)) {add(n,n,'youtube');continue;}
    const marker = parseLmsCalloutMarker(text);
    if (marker) {
      const first = n;
      while (n < doc.lines && /^\s*>/.test(doc.line(n + 1).text) &&
             !parseLmsCalloutMarker(doc.line(n + 1).text)) n++;
      add(first, n, 'callout');
      inlineCode.length = 0;
      continue;
    }
    // Native Markdown quote groups are structural blocks in LMS. A Callout
    // above was already recognized and remains an independent container.
    // Use source lines, never the rendered DOM, as the block identity.
    if (/^ {0,3}>/.test(text)) {
      const first = n;
      while (n < doc.lines && /^ {0,3}>/.test(doc.line(n + 1).text) &&
             !parseLmsCalloutMarker(doc.line(n + 1).text)) n++;
      // Unknown/custom Obsidian callouts are not plain Markdown quotes.
      // The old LMS structural index ignored them, which must not regress.
      const containsCallout = Array.from({length:n-first+1},(_,i)=>doc.line(first+i).text)
        .some(line=>/^ {0,3}>\s*\[![^\]]+\]/.test(line));
      if (!containsCallout && (!frontmatter || first>frontmatter.lastLine))
        add(first, n, 'quote');
      inlineCode.length = 0;
      continue;
    }
    const unquoted = lmsImageUnquote(text);
    if (unquoted.quoteDepth) { inlineCode.length = 0; continue; }
    const opening = lmsImageFenceStart(unquoted.content);
    if (opening) {
      fence = { ...opening, quoteDepth: 0, first: n };
      inlineCode.length = 0;
      continue;
    }
    const codeRanges = lmsImageCodeRanges(text, inlineCode);
    if (/^(?: {4}|\t)/.test(text)) continue;
    const trimmed = text.trim();
    // Standalone horizontal rules share precisely one real Markdown separator
    // with other structural blocks. `---` directly after text can be a Setext
    // heading, so don't silently transform such a heading into a rule.
    if (/^(?:\*{3,}|_{3,}|-{3,})$/.test(trimmed) &&
        !(trimmed.startsWith('-') && n > 1 && doc.line(n - 1).text.trim())) {
      add(n, n, 'horizontal-rule');
      continue;
    }
    const wiki = /^!\[\[([^\]\n]+)\]\]$/i.exec(trimmed);
    const md = /^!\[[^\]\n]*\]\(([^)\n]+)\)$/i.exec(trimmed);
    const target = wiki?.[1]?.split('|')[0].split('#')[0].split('?')[0].trim()
      || md?.[1]?.split(/[?#]/)[0].trim() || '';
    if (!target || !/\.[a-z0-9]{1,12}$/i.test(target)) continue;
    const embedAt = text.indexOf('![', text.search(/\S/));
    if (embedAt < 0 || lmsImageSyntaxEscaped(text, embedAt) ||
        codeRanges.some(([from,to]) => embedAt >= from && embedAt < to)) continue;
    if (/\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|ico|heic|heif)$/i.test(target)) continue;
    add(n, n, /\.pdf$/i.test(target) ? 'pdf' : 'file');
  }
  if (fence) add(fence.first, doc.lines, 'codeblock');
  return { starts, ends, blocks };
}

function structuralBlankLineNormalizationChanges(view) {
  const doc = view.state.doc;
  // Existing native quotes must NEVER be silently reformatted just
  // because the note opened. Their spacing is normalized only by an
  // explicit quote conversion or block move. Other structural blocks keep
  // their long-standing mandatory-separator normalization.
  const structural = lmsStructuralBlockIndex(view).blocks
    .filter(block => block.kind !== 'quote');
  const starts = new Set(structural.map(block => block.first));
  const ends = new Set(structural.map(block => block.last));
  const tables = lmsStandaloneTableSeparatorBoundaries(doc);
  const changes = [];
  const media=lmsRenderedMediaBlocks(doc).filter(block=>block.kind!=='weblink');
  if(media.some(b=>b.first===1))changes.push({from:0,insert:'\n'});
  // A single separator belongs to BOTH neighboring special blocks. Normal
  // user-created extra spacing by an ordinary paragraph is not collapsed.
  for (let n = 1; n < doc.lines;) {
    if (!doc.line(n).text.trim()) { n++; continue; }
    let following = n + 1;
    while (following <= doc.lines && !doc.line(following).text.trim()) following++;
    if (following > doc.lines) break;
    const leftSpecial = ends.has(n) || tables.ends.has(n);
    const rightSpecial = starts.has(following) || tables.starts.has(following);
    if (leftSpecial || rightSpecial) {
      const blanks = following - n - 1;
      if (blanks === 0) {
        changes.push({ from: doc.line(n).to, to: doc.line(n).to, insert: '\n' });
      }
      // Do not collapse existing extra blanks, even between two structural
      // blocks. Only the FIRST is required; any following blanks may have
      // been deliberately inserted through the LMS context menu. Collapsing
      // them on the next transaction made "Zeile unterhalb einfuegen" under
      // a Callout appear to do nothing when a gallery followed it.
      // This normalizer adds one blank ONLY when there was none, so adjoining
      // special blocks still do not create duplicate mandatory separators.
    }
    n = following;
  }
  if(media.some(b=>b.last===doc.lines))changes.push({from:doc.length,insert:'\n'});
  return changes;
}


// One-click cleanup of excessive imported blank lines. With Obsidian's
// "Strict line breaks" OFF, users can intentionally represent successive
// visible text lines with single physical newlines. Remove ALL empty lines
// between ordinary text lines while retaining their physical newline; this
// merges Markdown paragraphs (the user's requested visual convention).
// Preserve structurally significant blanks at lists, literal/raw multiline
// regions, standalone media, LMS block boundaries and the final EOF line.
// This function only calculates changes; the menu handler performs one undoable
// transaction and never gives focus to the adjacent Live Preview block.
function lmsExtraBlankLineRemovalChanges(view) {
  const doc = view.state.doc;
  if (doc.lines < 2) return { changes: [], removed: 0 };

  const protectedBlanks = new Set();
  let fence = null;
  let frontmatter = doc.line(1).text.trim() === '---';
  let htmlComment = false;
  let rawTag = null;
  let mathFence = null;

  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const trimmed = text.trim();
    if (frontmatter) {
      if (!trimmed) protectedBlanks.add(n);
      if (n > 1 && (trimmed === '---' || trimmed === '...')) frontmatter = false;
      continue;
    }
    if (fence) {
      if (!trimmed) protectedBlanks.add(n);
      if (lmsImageFenceEnd(text, fence)) fence = null;
      continue;
    }
    if (htmlComment) {
      if (!trimmed) protectedBlanks.add(n);
      if (text.includes('-->')) htmlComment = false;
      continue;
    }
    if (rawTag) {
      if (!trimmed) protectedBlanks.add(n);
      if (new RegExp('</' + rawTag + '\\s*>', 'i').test(text)) rawTag = null;
      continue;
    }
    if (mathFence) {
      if (!trimmed) protectedBlanks.add(n);
      if ((mathFence === '$$' && trimmed === '$$') ||
          (mathFence === '\\[' && trimmed === '\\]')) mathFence = null;
      continue;
    }
    // Only plain unquoted fences are relevant: quoted `>` lines are not
    // empty document lines and are intentionally never cleaned by this tool.
    const opening = lmsImageFenceStart(text);
    if (opening) { fence = opening; continue; }
    if (text.includes('<!--') && !text.slice(text.indexOf('<!--') + 4).includes('-->')) {
      htmlComment = true;
      continue;
    }
    const rawStart = /^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(text);
    if (rawStart && !new RegExp('</' + rawStart[1] + '\\s*>', 'i').test(text)) {
      rawTag = rawStart[1];
      continue;
    }
    if (trimmed === '$$' || trimmed === '\\[') {
      mathFence = trimmed;
      continue;
    }
  }

  // Purely empty notes should remain unchanged; they may be awaiting the
  // Obsidian Default Template initialization. Never reduce them to one line.
  let containsText = false;
  for (let n = 1; n <= doc.lines; n++) {
    if (doc.line(n).text.trim()) { containsText = true; break; }
  }
  if (!containsText) return { changes: [], removed: 0 };

  const lastIsCallout = lmsEndsWithCallout(doc);
  const boundaries = lmsStructuralBlockIndex(view);
  const remove = new Set();
  for (let n = 1; n <= doc.lines;) {
    if (doc.line(n).text.trim()) { n++; continue; }
    const first = n;
    while (n <= doc.lines && !doc.line(n).text.trim()) n++;
    const end = n - 1;
    let isProtected = false;
    for (let k = first; k <= end; k++) {
      if (protectedBlanks.has(k)) { isProtected = true; break; }
    }
    if (isProtected) continue;

    const before = first > 1 ? doc.line(first - 1).text : '';
    const after = n <= doc.lines ? doc.line(n).text : '';
    // Indented code blocks and list internals can contain significant empty
    // source lines. Leave uncertain runs alone rather than altering structure.
    const listOrIndented = /^(?: {0,3}(?:[-+*]|\d+[.)])\s+|[ \t]{2,}\S)/;
    if (listOrIndented.test(before) || listOrIndented.test(after)) continue;

    // At EOF the final empty document line must survive; after a Callout,
    // the structural separator plus final empty line are both required.
    // Preserve the YAML-sensitive leading blank before an initial `---`.
    // An ATX heading already delimits its content; its surrounding blank is
    // unnecessary unless an LMS structural boundary is involved.
    const selfDelimitedHeading = (line) => /^ {0,3}#{1,6}(?:[ \t]+|$)/.test(line);
    const canDropHeadingGap = before.trim() && after.trim() &&
      (selfDelimitedHeading(before) || selfDelimitedHeading(after)) &&
      !boundaries.ends.has(first - 1) && !boundaries.starts.has(n) &&
      before.trim() !== '---' && after.trim() !== '---' &&
      !/^\s*>/.test(before) && !/^\s*>/.test(after);
    // For the user's single-line-paragraph convention, adjacent ordinary
    // text lines need no blank between them. Restrict this to unmistakably
    // ordinary content: a blank may otherwise delimit a list, table, HTML,
    // Markdown link definition, Setext heading, image, or fenced/quoted block.
    const ordinaryTextLine = (line) => {
      if (/^(?: {4}|\t)/.test(line)) return false;
      const t = line.trim();
      return Boolean(t) && !/^(?:#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|\d+[.)](?:[ \t]|$)|`{3,}|~{3,}|\$\$|\\\[|\\\]|(?:=+|[-*_]{3,})$|-->|<|!\[|\[\[|\[[^\]]+\]:|\|)/.test(t);
    };
    const canDropOrdinaryGap = ordinaryTextLine(before) && ordinaryTextLine(after) &&
      !boundaries.ends.has(first - 1) && !boundaries.starts.has(n);
    const keep = !before.trim()
      ? (after.trim() === '---' ? 1 : 0)
      : (!after.trim() ? (lastIsCallout ? 2 : 1) : ((canDropHeadingGap || canDropOrdinaryGap) ? 0 : 1));
    const toRemove = Math.max(0, end - first + 1 - keep);
    for (let k = first; k < first + toRemove; k++) remove.add(k);
  }

  // Whole-line removals include the trailing newline. Because at least one
  // EOF blank is retained, these ranges never consume the final document line.
  const changes = [];
  for (let n = 1; n <= doc.lines;) {
    if (!remove.has(n)) { n++; continue; }
    const start = n;
    while (remove.has(n)) n++;
    if (n > doc.lines) return { changes: [], removed: 0 }; // fail safe
    changes.push({ from: doc.line(start).from, to: doc.line(n).from, insert: '' });
  }
  return { changes, removed: remove.size };
}

function isRequiredStructuralSeparatorLine(view, n) {
  const doc = view.state.doc;
  if (n <= 1 || n >= doc.lines || doc.line(n).text.trim()) return false;
  if (!doc.line(n - 1).text.trim() || !doc.line(n + 1).text.trim()) return false;
  const idx = lmsStructuralBlockIndex(view);
  const tables = lmsStandaloneTableSeparatorBoundaries(doc);
  return idx.ends.has(n - 1) || idx.starts.has(n + 1) ||
    tables.ends.has(n - 1) || tables.starts.has(n + 1);
}

// Required Markdown separators must remain visible via Hover, but they are
// not independent LMS selection targets. Extra (user-added) blank lines are
// still ordinary selectable blocks. This changes neither Markdown nor drag
// insertion targets.
function isRequiredLmsSelectionSeparatorLine(view, n) {
  const doc = view.state.doc;
  if (!Number.isInteger(n) || n < 1 || n > doc.lines) return false;
  const text = doc.line(n).text;

  if (/^\s*>\s*$/.test(text)) {
    // In a run of quoted blanks between two surviving Callout paragraphs,
    // ONLY the first is structurally required. The rest remain selectable.
    let first = n, last = n;
    while (first > 1 && /^\s*>\s*$/.test(doc.line(first - 1).text)) first--;
    while (last < doc.lines && /^\s*>\s*$/.test(doc.line(last + 1).text)) last++;
    if (n !== first) return false;
    const removedRun = new Set();
    for (let k = first; k <= last; k++) removedRun.add(k);
    return requiredCalloutParagraphSeparators(view, removedRun).has(first);
  }

  if (text.trim()) return false;
  // One blank in each gap is the mandatory separator, even if additional
  // user-created blank lines have not yet been collapsed. Prefer the first
  // blank after a structural block; otherwise the last before one. All
  // remaining blanks in that gap keep their normal LMS selection behavior.
  let first = n, last = n;
  while (first > 1 && !doc.line(first - 1).text.trim()) first--;
  while (last < doc.lines && !doc.line(last + 1).text.trim()) last++;
  const idx = lmsStructuralBlockIndex(view);
  const tables = lmsStandaloneTableSeparatorBoundaries(doc);
  const afterStructural = first > 1 &&
    (idx.ends.has(first - 1) || tables.ends.has(first - 1));
  const beforeStructural = last < doc.lines &&
    (idx.starts.has(last + 1) || tables.starts.has(last + 1));
  return (afterStructural && n === first) ||
    (!afterStructural && beforeStructural && n === last);
}

// Context-menu insertion under a structural block: keep the mandatory
// separator and place the editable NEW line after it. This is deliberately
// separate from native caret behavior in existing separator lines.
function lmsStructuralLineBelowPlan(view, block) {
  const doc = view.state.doc;
  if (!block || !Number.isInteger(block.last) ||
      !(lmsStructuralBlockIndex(view).ends.has(block.last) ||
        lmsStandaloneTableSeparatorBoundaries(doc).ends.has(block.last))) return null;
  const separatorNo = block.last + 1;
  if (separatorNo > doc.lines) {
    // A block at bare EOF has no separator: create both blank rows.
    return { from: doc.length, insert: '\n\n', cursor: doc.length + 2 };
  }
  const separator = doc.line(separatorNo);
  if (separator.text !== '') {
    // Legacy document without a separator: create both blank rows.
    return { from: separator.from, insert: '\n\n', cursor: separator.from + 1 };
  }
  if (separatorNo === doc.lines) {
    // Separator is the last, unterminated document line.
    return { from: doc.length, insert: '\n', cursor: doc.length + 1 };
  }
  // Insert after the required blank and before optional additional blanks.
  const from = separator.to + 1;
  return { from, insert: '\n', cursor: from };
}

// Context-menu insertion ABOVE a structural block must preserve its mandatory
// separator directly adjacent to the block and put the caret into an independent
// editable row BEFORE that separator. In a shared gap between two structural
// blocks, preserve separation on BOTH sides of the new editable row.
function lmsStructuralLineAbovePlan(view, block) {
  const doc = view.state.doc;
  if (!block || !Number.isInteger(block.first) ||
      !(lmsStructuralBlockIndex(view).starts.has(block.first) ||
        lmsStandaloneTableSeparatorBoundaries(doc).starts.has(block.first))) return null;
  // A verified table-format comment belongs to the table itself.
  // Insert a new line before the COMMENT, never between comment and table.
  const tablePrefix = lmsStandaloneTableSeparatorBoundaries(doc).starts.has(block.first)
    ? lmsTableFormat(doc, { first: block.first }).metaLine : null;
  const first = tablePrefix ?? block.first;
  const beforeNo = first - 1;
  const blockFrom = doc.line(first).from;
  if (beforeNo < 1) {
    // First document element: prepare the editable row and its future separator
    // now, so typing does not trigger a second blank-line insertion.
    return { from: blockFrom, insert: '\n\n', cursor: blockFrom };
  }
  const before = doc.line(beforeNo);
  const idx = lmsStructuralBlockIndex(view);
  const tables = lmsStandaloneTableSeparatorBoundaries(doc);
  if (!before.text.trim()) {
    const sharedSeparator = beforeNo > 1 &&
      (idx.ends.has(beforeNo - 1) || tables.ends.has(beforeNo - 1));
    if (sharedSeparator) {
      // Two structural blocks currently share ONE mandatory blank. Inserting
      // one editable row requires a protected blank on each side.
      return { from: before.from, insert: '\n\n', cursor: before.from + 1 };
    }
    // The last blank before the block is mandatory. Insert an editable one
    // immediately BEFORE it; preserve any additional existing blank rows.
    return { from: before.from, insert: '\n', cursor: before.from };
  }
  const previousStructural = idx.ends.has(beforeNo) || tables.ends.has(beforeNo);
  if (previousStructural) {
    // Legacy adjacent blocks without any blank: special / required / editable
    // / required / special, in this order.
    return { from: blockFrom, insert: '\n\n\n', cursor: blockFrom + 1 };
  }
  // Ordinary paragraph immediately before a structural block with no separator.
  return { from: blockFrom, insert: '\n\n', cursor: blockFrom };
}

function pdfBlankLineNormalizationChanges(view) {
  return structuralBlankLineNormalizationChanges(view);
}


// ---------------------------------------------------------------------------
// LMS image grids: a native Obsidian Callout as a portable Markdown container.
// The only accepted children are standalone image embeds. All image links
// remain ordinary Markdown, and no changes are made to attachment files.
// ---------------------------------------------------------------------------
function lmsGridUpgradeDefaultSettings(settings, stored) {
  const migrated = !stored.gridColumnsPerGridDefault17;
  if (migrated) {
    settings.gridLegacyColumns = Math.max(1, Math.min(8,
      Math.round(Number(stored.gridColumns) || LEGACY_GRID_COLUMNS)));
    settings.gridColumns = DEFAULT_GRID_COLUMNS;
    settings.gridColumnsPerGridDefault17 = true;
  }
  settings.gridColumns = Math.max(1, Math.min(8,
    Math.round(Number(settings.gridColumns) || DEFAULT_GRID_COLUMNS)));
  settings.gridLegacyColumns = Math.max(1, Math.min(8,
    Math.round(Number(settings.gridLegacyColumns) || LEGACY_GRID_COLUMNS)));
  return migrated;
}

// The optional inline <span> is standard Markdown-compatible HTML. It
// renders in native Live Preview/Reading View, needs no external database or
// renderer postprocessor, and travels WITH its source image during a move.
// Only this exact LMS-generated element is accepted: arbitrary HTML is never
// treated as a caption. Escaping prevents HTML or Markdown injection.
const LMS_GRID_CAPTION_SUFFIX = /^(.*?)(?: <span class="lms-grid-caption">([^<>]*)<\/span>)?$/;
function lmsGridCaptionEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
}
function lmsGridCaptionUnescape(value) {
  return String(value ?? '').replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) =>
    ({ amp:'&', lt:'<', gt:'>', quot:'"', '#39':"'" })[entity]);
}
function lmsGridCaptionMarkdown(embed, caption) {
  const clean = String(caption ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return embed + (clean ? ` <span class="lms-grid-caption">${lmsGridCaptionEscape(clean)}</span>` : '');
}
function lmsGridImageSource(text) {
  const t = String(text || '').trim();
  const match = LMS_GRID_CAPTION_SUFFIX.exec(t);
  if (!match) return null;
  // Imported Markdown can leave a literal full stop after an angle-bracket
  // image link. Keep it with the original Markdown when the image moves.
  const suffix = match[1].endsWith('>).') ? '.' : '';
  const embed = suffix ? match[1].slice(0, -1) : match[1];
  const wiki = /^!\[\[([^\]\n]+)\]\]$/.exec(embed);
  const md = /^!\[(?:\\.|[^\]\\\r\n])*\]\(([^\r\n]+)\)$/.exec(embed);
  let markdownTarget = md?.[1]?.trim() || '';
  if (markdownTarget.startsWith('<') && markdownTarget.endsWith('>')) {
    markdownTarget = markdownTarget.slice(1, -1);
    if (/[<>]/.test(markdownTarget)) markdownTarget = '';
  } else if (markdownTarget) {
    // Obsidian keeps balanced filename parentheses in generated Markdown
    // links (only spaces are percent-encoded). A [^)] regex rejects those
    // valid embeds. Validate nesting/escapes without changing the link text.
    let depth = 0;
    for (let i = 0; i < markdownTarget.length; i++) {
      const char = markdownTarget[i];
      if (char === '\\') { i++; continue; }
      if (char === '(') depth++;
      else if (char === ')' && --depth < 0) break;
    }
    if (depth !== 0 || /[<>]/.test(markdownTarget)) markdownTarget = '';
  }
  const target = wiki?.[1]?.split('|')[0]?.split('#')[0]?.split('?')[0]?.trim()
    || markdownTarget.split(/[?#]/)[0]?.trim() || '';
  return /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|ico|heic|heif)$/i.test(target)
    ? { markdown: t, embed, suffix, target,
        caption: match[2] == null ? '' : lmsGridCaptionUnescape(match[2]) } : null;
}

// Native, portable YouTube embeds. Obsidian itself renders the standard
// ![](https://www.youtube.com/watch?v=...) Markdown form in both reading and
// Live Preview. LMS only validates URLs and offers explicit editing commands;
// it creates no iframe, player instance, resource request or new CM decoration.
function lmsYoutubeSeconds(value) {
  const t=String(value ?? '').trim().toLowerCase();
  if (!t || t==='0' || t==='0s') return 0;
  let seconds;
  if (/^\d{1,6}s?$/.test(t)) seconds=Number(t.replace(/s$/,''));
  else if (/^\d{1,3}:\d{1,2}(?::\d{1,2})?$/.test(t))
    seconds=t.split(':').reduce((n,p)=>n*60+Number(p),0);
  else if (/^(?:(?:\d+h)?(?:\d+m)?(?:\d+s)?)$/.test(t) && /\d/.test(t)) {
    const matched=/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);
    seconds=matched ? Number(matched[1]||0)*3600+Number(matched[2]||0)*60+Number(matched[3]||0) : NaN;
  } else return null;
  return Number.isSafeInteger(seconds) && seconds>=0 && seconds<=86400 ? seconds : null;
}
function lmsYoutubeUrl(value) {
  try {
    const raw=String(value||'').trim();
    if (!raw || /[\s\\<>"'\u0000-\u001f]/.test(raw)) return null;
    const url=new URL(raw);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host=url.hostname.toLowerCase();
    const paths=url.pathname.split('/').filter(Boolean);
    let id='';
    if (['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','www.youtube-nocookie.com','youtube-nocookie.com'].includes(host)) {
      if (url.pathname==='/watch') id=url.searchParams.get('v')||'';
      else if (['shorts','live','embed'].includes(paths[0]) && paths.length===2) id=paths[1];
    } else if (['youtu.be','www.youtu.be'].includes(host) && paths.length===1) id=paths[0];
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    const start=lmsYoutubeSeconds(url.searchParams.get('start')||url.searchParams.get('t')||'0');
    if (start===null) return null;
    return {id,start};
  } catch (_) { return null; }
}
function lmsYoutubeLineSource(value) {
  const text=String(value||'').trim();
  const embedded=/^!\[\]\((https?:\/\/[^)\n]+)\)$/.exec(text);
  if (embedded) {
    const video=lmsYoutubeUrl(embedded[1]);
    return video ? {...video, embedded:true, url:embedded[1]} : null;
  }
  const link=lmsWebStandaloneLink(text);
  if (!link) return null;
  const video=lmsYoutubeUrl(link.url);
  return video ? {...video,embedded:false,url:link.url} : null;
}
function lmsYoutubeMarkdown(id,start=0) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id||'')) ||
      !Number.isSafeInteger(start) || start<0 || start>86400) return null;
  return `![](https://www.youtube.com/watch?v=${id}${start ? '&t='+start+'s' : ''})`;
}
function lmsYoutubeEditChange(view,lineNumber,snapshot,markdown) {
  const doc=view?.state?.doc;
  if (!doc || !Number.isInteger(lineNumber) || lineNumber<1 || lineNumber>doc.lines ||
      typeof markdown!=='string' || !lmsYoutubeLineSource(snapshot) ||
      doc.line(lineNumber).text!==snapshot ||
      lmsTableIsFrontmatterLine(doc,lineNumber)) return null;
  const line=doc.line(lineNumber);
  return {from:line.from,to:line.to,insert:markdown};
}

// ---------------------------------------------------------------------------
// LMS website cards. A deliberately chosen, standalone Markdown URL becomes
// a native portable Obsidian callout. Link and optional local preview image
// remain readable without LMS. No automatic network fetch on note opening.
// ---------------------------------------------------------------------------
const LMS_WEB_IMAGE_LIMIT = 6 * 1024 * 1024;
function lmsWebUrl(value) {
  try {
    if (/[\r\n\t<>]/.test(value)) return null;
    const url = new URL(String(value).trim());
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username && !url.password ? url.href : null;
  } catch (_) { return null; }
}
// A standalone www.-link is an absolute website address even when the
// protocol is omitted. Convert only such complete, well-formed hostnames;
// don't reinterpret arbitrary relative Markdown links or prose as URLs.
function lmsWebSourceUrl(value) {
  const text = String(value || '').trim();
  if (/^https?:\/\//i.test(text)) return lmsWebUrl(text);
  if (!/^www\./i.test(text) || /\s/.test(text)) return null;
  const url = lmsWebUrl('https://' + text);
  if (!url) return null;
  const hostname = new URL(url).hostname;
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  return new RegExp('^www\\.(?:' + label + '\\.)+' + label + '$', 'i').test(hostname)
    ? url : null;
}
function lmsWebStandaloneLink(raw) {
  const text = String(raw || '').trim();
  let m = /^\[([^\]\n]+)\]\(\s*<((?:https?:\/\/|www\.)[^>\n]+)>\s*\)$/i.exec(text);
  if (!m) m = /^\[([^\]\n]+)\]\(\s*((?:https?:\/\/|www\.)\S+)\s*\)$/i.exec(text);
  if (m) { const url = lmsWebSourceUrl(m[2]); return url ? {url, title:m[1].replace(/\\([\[\]\\])/g, '$1')} : null; }
  const url = lmsWebSourceUrl(text);
  return url && /^(?:https?:\/\/|www\.)\S+$/i.test(text)
    ? {url, title:new URL(url).hostname} : null;
}
function lmsWebCleanText(text, limit = 350) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
function lmsWebMarkdownLabel(value) {
  // An OG title is external text: never let its HTML be interpreted as markup.
  return lmsWebCleanText(value, 180).replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/([\\\[\]])/g, '\\$1');
}
function lmsWebCardMarkdown(data, imageEmbed = '', noteWeblink = false) {
  const url = lmsWebUrl(data.url);
  if (!url) return null;
  const title = lmsWebMarkdownLabel(data.title) || new URL(url).hostname;
  const domain = new URL(url).hostname.replace(/^www\./i, '');
  const desc = noteWeblink ? String(data.description || '').trim() : lmsWebCleanText(data.description);
  const components = [`[${title}](<${url}>)`];
  if (desc) components.push(`<span class="lms-web-description">${lmsGridCaptionEscape(desc).replace(/\r?\n/g,'&#10;')}</span>`);
  components.push(`<span class="lms-web-domain">${lmsGridCaptionEscape(domain)}</span>`);
  const marker = noteWeblink ? '> [!LMS-WEB|pkm-weblink]' : '> [!LMS-WEB]';
  return marker + '\n> ' + components.join(' ') +
    (imageEmbed ? '\n>\n> ' + imageEmbed : '');
}
function lmsWebInlineMarkdown(data) {
  const url = lmsWebUrl(data.url);
  if (!url) return null;
  const title = lmsWebMarkdownLabel(data.title) || new URL(url).hostname;
  const description = encodeURIComponent(JSON.stringify(data.description?.trim() || '')).replace(/-/g,'%2D');
  return `[${title}](<${url}>) <!-- pkm-weblink:${description} -->`;
}

const lmsManagedInlineWeblink = /^\[((?:\\.|[^\]\\\n])+)\]\(<(https?:\/\/[^>\n]+)>\)( <!-- pkm-weblink:([^\s]+) -->)$/u;

function lmsWebInlineData(raw) {
  const managed = lmsManagedInlineWeblink.exec(raw.trim());
  if (!managed) {
    const link = lmsWebStandaloneLink(raw);
    return link && {...link, display:'inline'};
  }
  const url = lmsWebUrl(managed[2]);
  if (!url) return null;
  let description;
  try { description = JSON.parse(decodeURIComponent(managed[4])); }
  catch (_) { return null; }
  if (typeof description !== 'string') return null;
  const title = lmsGridCaptionUnescape(managed[1].replace(/\\([\[\]\\])/g,'$1'));
  return {url,title,description,display:'inline'};
}

function lmsHideInlineWeblinkMetadata(view) {
  if (!lmsLivePreviewState(view.state)) return Decoration.none;
  const {doc} = view.state;
  const hidden = Decoration.replace({});
  const ranges = [];
  let lastLine = 0;
  for (const {from,to} of view.visibleRanges) {
    const endLine = doc.lineAt(to).number;
    for (let n = Math.max(lastLine + 1, doc.lineAt(from).number); n <= endLine; n++) {
      const line = doc.line(n);
      const text = line.text.trimEnd();
      const match = lmsManagedInlineWeblink.exec(text.trimStart());
      if (!match || !lmsWebInlineData(text) || lmsTableIsFrontmatterLine(doc,n) ||
          markdownBlockRange(view,n)?.kind === 'codeblock') continue;
      const end = line.from + text.length;
      ranges.push(hidden.range(end - match[3].length, end));
    }
    lastLine = endLine;
  }
  return ranges.length ? Decoration.set(ranges) : Decoration.none;
}

const lmsInlineWeblinkMetadata = ViewPlugin.fromClass(class {
  constructor(view) {
    this.decorations = lmsHideInlineWeblinkMetadata(view);
  }
  update(update) {
    if (update.docChanged || update.viewportChanged ||
        lmsLivePreviewState(update.state) !== lmsLivePreviewState(update.startState))
      this.decorations = lmsHideInlineWeblinkMetadata(update.view);
  }
}, {
  decorations: plugin => plugin.decorations,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations ?? Decoration.none),
});

function lmsYoutubeWebCardData(raw) {
  const video = lmsYoutubeLineSource(raw);
  if (!video?.embedded) return null;
  const url = new URL(video.url);
  if (url.pathname.startsWith('/embed/')) {
    url.hostname = 'www.youtube.com';
    url.pathname = '/watch';
    url.searchParams.set('v', video.id);
  }
  if (url.searchParams.has('start')) {
    url.searchParams.delete('start');
    if (video.start) url.searchParams.set('t', video.start + 's');
  }
  return {url: url.href, title: 'YouTube', display: 'card', fromYoutubeEmbed: true};
}

function lmsWebCardData(view, lineNumber) {
  const info = calloutLineInfo(view, lineNumber);
  if (!info || info.type !== 'LMS-WEB' || info.first !== lineNumber ||
      info.contentFirst > info.last) return null;
  const doc = view.state.doc;
  const source = doc.line(info.contentFirst).text.replace(/^\s*> ?/, '').trim();
  const link = /^\[((?:\\.|[^\]\\\n])+)\]\(<(https?:\/\/[^>\n]+)>\)/.exec(source);
  if (!link) return null;
  const url = lmsWebUrl(link[2]);
  if (!url) return null;
  const descMatch = /<span class="lms-web-description">([^<>]*)<\/span>/.exec(source);
  const image = Array.from({length: Math.max(0, info.last - info.contentFirst)},(_,i)=>
    doc.line(info.contentFirst+1+i).text.replace(/^\s*> ?/, '').trim())
    .find(line => /^!\[\[[^\]\n]+\]\]$/.test(line) ||
      /^!\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\n]+)\)$/.test(line)) || '';
  return {info, url, display:'card', title:lmsGridCaptionUnescape(link[1].replace(/\\([\[\]\\])/g,'$1')),
    description: descMatch ? lmsGridCaptionUnescape(descMatch[1].replace(/&#10;/g,'\n')) : '', image};
}
function lmsWebCardCanBecomeVideo(doc, card) {
  // Only replace the entire callout when it contains just the card fields.
  const {first, contentFirst, last} = card.info;
  if (contentFirst !== first + 1) return false;
  const body = n => doc.line(n).text.replace(/^\s*> ?/, '').trim();
  const linkAndDetails = /^\[(?:\\.|[^\]\\\n])+\]\(<https?:\/\/[^>\n]+>\)(?: <span class="lms-web-description">[^<>]*<\/span>)?(?: <span class="lms-web-domain">[^<>]*<\/span>)?$/;
  if (!linkAndDetails.test(body(contentFirst))) return false;
  const rest = [];
  for (let n = contentFirst + 1; n <= last; n++) {
    const text = body(n);
    if (text) rest.push(text);
  }
  return rest.length === 0 || (rest.length === 1 && rest[0] === card.image);
}
async function lmsWebMetadata(url) {
  // Explicit user click only. DOMParser does not execute remote scripts.
  const response = await requestUrl({url, headers:{'Accept':'text/html,application/xhtml+xml'}});
  const type = String(response.headers?.['content-type'] || response.headers?.['Content-Type'] || '').toLowerCase();
  if (response.status < 200 || response.status >= 300 || response.text.length > 2_000_000 ||
      (type && !type.includes('html'))) throw new Error(uiText("ui.no-suitable-html-page-can-be-accessed"));
  const document = new DOMParser().parseFromString(response.text, 'text/html');
  const meta = (...keys) => {
    for (const key of keys) {
      for (const node of document.querySelectorAll('meta[property],meta[name]')) {
        if ((node.getAttribute('property') || node.getAttribute('name') || '').toLowerCase() === key) {
          const value = lmsWebCleanText(node.getAttribute('content'), 600);
          if (value) return value;
        }
      }
    }
    return '';
  };
  const title = meta('og:title','twitter:title') || lmsWebCleanText(document.title,180);
  const description = meta('og:description','twitter:description','description');
  const imageRaw = meta('og:image:secure_url','og:image','twitter:image');
  let image = '';
  try { image = imageRaw ? lmsWebUrl(new URL(imageRaw, url).href) || '' : ''; } catch (_) {}
  return {title, description, image};
}
function lmsWebImageExtension(bytes, mime) {
  if (bytes.length < 12) return '';
  const starts = (...prefix) => prefix.every((v,i)=> bytes[i] === v);
  if (starts(0xff,0xd8,0xff)) return 'jpg';
  if (starts(0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a)) return 'png';
  if (String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8,12)) === 'WEBP') return 'webp';
  if (String.fromCharCode(...bytes.slice(0,4)) === 'GIF8') return 'gif';
  return ''; // Never write active SVG/XML/HTML as an image.
}
async function lmsWebSaveThumbnail(app, sourceFile, remoteUrl) {
  const url = lmsWebUrl(remoteUrl);
  if (!url) throw new Error(uiText("ui.invalid-image-address"));
  const response = await requestUrl({url, headers:{'Accept':'image/png,image/jpeg,image/webp,image/gif'}});
  if (response.status < 200 || response.status >= 300 ||
      response.arrayBuffer.byteLength < 12 || response.arrayBuffer.byteLength > LMS_WEB_IMAGE_LIMIT)
    throw new Error(uiText("ui.the-thumbnail-image-is-not-available-or-larger-than"));
  const bytes = new Uint8Array(response.arrayBuffer);
  const ext = lmsWebImageExtension(bytes);
  if (!ext) throw new Error(uiText("ui.the-preview-image-does-not-have-a-supported-secure"));
  // Obsidian chooses the actual attachment folder for THIS note, including
  // folder-relative or vault-global settings.
  const target = await app.fileManager.getAvailablePathForAttachment(`lms-web-preview.${ext}`, sourceFile.path);
  if (app.vault.getAbstractFileByPath(target)) throw new Error(uiText("ui.preview-image-target-already-exists"));
  const file = await app.vault.createBinary(target, response.arrayBuffer);
  return {file, markdown:'!' + app.fileManager.generateMarkdownLink(file, sourceFile.path)};
}

// Edit exactly ONE quoted image line. Do not rebuild the gallery, since its
// original separators, image-link syntax and ordering must be preserved.
function lmsGridSetCaption(view, markerLine, imageIndex, caption) {
  const data = lmsGridItems(view, markerLine);
  if (!data || imageIndex < 0 || imageIndex >= data.images.length) return null;
  const doc = view.state.doc;
  let ordinal = 0;
  for (let n = data.info.contentFirst; n <= data.info.last; n++) {
    const line = doc.line(n);
    const image = lmsGridImageSource(line.text.replace(/^\s*> ?/, ''));
    if (!image) continue;
    if (ordinal++ !== imageIndex) continue;
    const replacement = line.text.replace(/^(\s*> ?).*/, (_, prefix) =>
      prefix + lmsGridCaptionMarkdown(image.embed + image.suffix, caption));
    return replacement === line.text ? null :
      { from:line.from, to:line.to, insert:replacement };
  }
  return null;
}

function lmsGridItems(view, markerLine) {
  const info = calloutLineInfo(view, markerLine);
  if (!info || info.first !== markerLine || info.type !== 'LMS-GRID') return null;
  const doc = view.state.doc;
  const images = [];
  for (let n = info.contentFirst; n <= info.last; n++) {
    const text = doc.line(n).text;
    if (!/^\s*>/.test(text)) return null;
    const child = text.replace(/^\s*> ?/, '').trim();
    if (!child) continue;
    const image = lmsGridImageSource(child);
    if (!image) return null;
    images.push(image.markdown);
  }
  return images.length ? { info, images } : null;
}

// 0.19.65 – rebuilt native GFM pipe tables as complete, source-backed LMS blocks.
// This is intentionally conservative: never infer a table from visual DOM
// geometry, ordinary prose with pipes or a partially parsed Markdown table.
function lmsTableSplitRow(text) {
  if (typeof text !== 'string' || /^(?: {4}|\t|\s*>)/.test(text)) return null;
  const source = text.trim();
  if (!source || !source.includes('|') || /^#{1,6}\s/.test(source)) return null;
  const cells = [];
  let part = '', fence = 0, sawSeparator = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      part += source.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === '`') {
      let count = 1;
      while (source[i + count] === '`') count++;
      if (!fence) fence = count;
      else if (fence === count) fence = 0;
      part += '`'.repeat(count);
      i += count - 1;
      continue;
    }
    if (ch === '|' && fence === 0) {
      cells.push(part.trim());
      part = '';
      sawSeparator = true;
    } else part += ch;
  }
  if (!sawSeparator || fence) return null;
  cells.push(part.trim());
  // Outer pipes are delimiters, not blank cells. Interior empty cells remain.
  if (source.startsWith('|')) cells.shift();
  if (/(?<!\\)\|$/.test(source)) cells.pop();
  return cells.length >= 2 ? cells : null;
}
function lmsTableDelimiter(cells) {
  return cells?.length >= 2 && cells.every(cell => /^:?-{1,}:?$/.test(cell));
}
function lmsTableAlign(cell) {
  return cell.startsWith(':') && cell.endsWith(':') ? 'center' :
    cell.endsWith(':') ? 'right' : 'left';
}
function lmsTableIsFrontmatterLine(doc, n) {
  if (!doc?.lines || n < 1 || doc.line(1).text.trim() !== '---') return false;
  for (let k=2;k<=doc.lines;k++) {
    if (/^(?:---|\.\.\.)$/.test(doc.line(k).text.trim())) return n <= k;
  }
  return true; // Unterminated YAML: fail safe.
}
const lmsTableIndexCache = new WeakMap();
function lmsTableAtLine(doc, lineNumber) {
  if (!doc || lineNumber < 1 || lineNumber > doc.lines) return null;
  let known=lmsTableIndexCache.get(doc);
  if (!known) {known=new Map(); lmsTableIndexCache.set(doc,known);}
  if (known.has(lineNumber)) return known.get(lineNumber);
  const result=lmsTableAtLineUncached(doc,lineNumber);
  known.set(lineNumber,result);
  if (result) for (let n=result.first;n<=result.last;n++) known.set(n,result);
  return result;
}
function lmsTableAtLineUncached(doc, lineNumber) {
  if (!doc || lineNumber < 1 || lineNumber > doc.lines ||
      lmsTableIsFrontmatterLine(doc,lineNumber)) return null;
  const current = lmsTableSplitRow(doc.line(lineNumber).text);
  if (!current) return null;
  // Limit the scan to a predictable bound. Oversized or structurally
  // ambiguous imported tables stay native and are never rewritten.
  const lower = Math.max(1, lineNumber - 200);
  for (let headerLine = lineNumber; headerLine >= lower; headerLine--) {
    const header = lmsTableSplitRow(doc.line(headerLine).text);
    if (!header) break;
    if (headerLine + 1 > doc.lines) continue;
    const delimiter = lmsTableSplitRow(doc.line(headerLine + 1).text);
    if (!delimiter || !lmsTableDelimiter(delimiter) ||
        delimiter.length !== header.length) continue;
    const rows = [];
    let last = headerLine + 1;
    for (let n = headerLine + 2; n <= Math.min(doc.lines, headerLine + 200); n++) {
      const row = lmsTableSplitRow(doc.line(n).text);
      if (!row) break;
      // A continuing pipe row with an unexpected width is ambiguous. Do
      // not treat the valid prefix as a complete table and rewrite it.
      if (row.length !== header.length || lmsTableDelimiter(row)) return null;
      rows.push(row);
      last = n;
    }
    if (last === headerLine + 200 && last < doc.lines &&
        lmsTableSplitRow(doc.line(last + 1).text)) return null;
    if (lineNumber > last || lineNumber < headerLine) return null;
    return {first:headerLine, last, headers:header,
      aligns:delimiter.map(lmsTableAlign), rows,
      from:doc.line(headerLine).from, to:doc.line(last).to};
  }
  return null;
}
// The LMS table block is rendered and edited natively by Obsidian.
// Creation inserts a minimal, standards-compatible GFM table; no second
// cell editor or text normalization is involved.
function lmsNewTableMarkdown(columns, rows) {
  if (!Number.isInteger(columns) || columns < 2 || columns > 8 ||
      !Number.isInteger(rows) || rows < 1 || rows > 20) return null;
  const header='| '+Array.from({length:columns},(_,i)=>`Spalte ${i+1}`).join(' | ')+' |';
  const delimiter='| '+Array(columns).fill('---').join(' | ')+' |';
  const data='| '+Array(columns).fill(' ').join(' | ')+' |';
  return [header,delimiter,...Array(rows).fill(data)].join('\n');
}
function lmsCanInsertAfterBlock(view, block) {
  const doc=view.state.doc;
  return !doc.length || Boolean(block && !block.callout && Number.isInteger(block.last) &&
    block.last >= 1 && block.last <= doc.lines &&
    !lmsTableIsFrontmatterLine(doc,block.first) &&
    !isRequiredStructuralSeparatorLine(view,block.first));
}

function lmsTableInsertAfterChange(view, block, text) {
  if (!text || !lmsCanInsertAfterBlock(view,block)) return null;
  const doc=view.state.doc;
  if (!doc.length) return {from:0,to:0,insert:text+'\n'};
  const at=block.last < doc.lines ? doc.line(block.last).to + 1 : doc.length;
  const before=doc.sliceString(0,at), after=doc.sliceString(at);
  const beforeGap=before.endsWith('\n\n') ? '' : (before.endsWith('\n')?'\n':'\n\n');
  const afterGap=after.startsWith('\n') ? '\n' : (after ? '\n\n' : '\n');
  return {from:at,to:at,insert:beforeGap+text+afterGap};
}


// Update only the delimiter line of a fully verified native table. The
// original header, cells and <br> line breaks remain byte-for-byte intact.
function lmsOpenNativeTableInsertDialog(app, onConfirm) {
  const modal=new Modal(app);
  modal.onOpen=()=>{
    modal.setTitle(uiText("ui.insert-table"));
    modal.contentEl.empty();
    modal.contentEl.createEl('p',{text:uiText("ui.edit-cells-directly-in-obsidian-press-shift")});
    let columns=3, rows=2;
    new Setting(modal.contentEl).setName(uiText("ui.columns")).addDropdown(d=>{
      for(let n=2;n<=8;n++) d.addOption(String(n),String(n));
      d.setValue('3');d.onChange(v=>{columns=Number(v);});
    });
    new Setting(modal.contentEl).setName(uiText("ui.data-rows")).addDropdown(d=>{
      for(let n=1;n<=12;n++) d.addOption(String(n),String(n));
      d.setValue('2');d.onChange(v=>{rows=Number(v);});
    });
    const buttons=modal.contentEl.createDiv({cls:'lms-table-modal-actions'});
    const cancel=buttons.createEl('button',{text:uiText("calendar.cancel")});
    cancel.addEventListener('click',()=>modal.close());
    const apply=buttons.createEl('button',{text:uiText("ui.insert-table"),cls:'mod-cta'});
    apply.addEventListener('click',()=>{modal.close();onConfirm(columns,rows);});
  };
  modal.open();
}
// Optional LMS table decoration metadata. Native cells stay native and editable.
// A comment followed by one empty line belongs semantically to the next table.
const LMS_TABLE_FORMAT_RE=/^<!-- LMS-TABLE-FORMAT: header=(0|1); first-column=(0|1) -->$/;
function lmsTableFormat(doc,table) {
  const result={header:false,firstColumn:false,metaLine:null};
  if (!table || table.first<3 || doc.line(table.first-1).text.trim()!=='') return result;
  const n=table.first-2, match=LMS_TABLE_FORMAT_RE.exec(doc.line(n).text.trim());
  if(match) return {header:match[1]==='1',firstColumn:match[2]==='1',metaLine:n};
  return result;
}
// 0.19.84 – A verified LMS table-format comment is structural metadata,
// not an independently deletable paragraph. Backspace in the comment,
// its mandatory blank, or at the start of its table must not detach it.
// Deliberately inspect only the 0–2 lines around an ordinary caret: typing
// in large notes must not scan all tables. A selection scan is only needed
// for explicit Backspace over a nonempty native text selection.
function lmsBackspaceTouchesAttachedTableFormat(doc, ranges) {
  if (!doc || !ranges?.length) return false;
  for (const range of ranges) {
    if (range.empty || range.from === range.to) {
      const pos = range.from;
      const lineNo = doc.lineAt(pos).number;
      for (let first = lineNo; first <= Math.min(doc.lines, lineNo + 2); first++) {
        const table = lmsTableAtLine(doc, first);
        if (!table || table.first !== first) continue;
        const fmt = lmsTableFormat(doc, table);
        if (fmt.metaLine == null) continue;
        if (pos >= doc.line(fmt.metaLine).from && pos <= doc.line(first).from) return true;
      }
      continue;
    }
    // A deliberately selected complete table (for example Select All) may
    // still be deleted with its comment. A partial selection that reaches
    // only the metadata or its separator is prevented from damaging it.
    for (const first of lmsStandaloneTableSeparatorBoundaries(doc).starts) {
      const table = lmsTableAtLine(doc, first);
      if (!table) continue;
      const fmt = lmsTableFormat(doc, table);
      if (fmt.metaLine == null) continue;
      const metaFrom = doc.line(fmt.metaLine).from;
      const headerFrom = doc.line(table.first).from;
      if (range.from >= headerFrom || range.to <= metaFrom) continue;
      const wholeTable = range.from <= metaFrom && range.to >= doc.line(table.last).to;
      if (!wholeTable) return true;
    }
  }
  return false;
}

// LMS virtual/margin Backspace uses its own block-deletion path rather than
// CodeMirror's native keymap. The same attached metadata is protected there,
// unless the selected range(s) explicitly include its complete table.
function lmsSelectionWouldOrphanTableFormat(doc, lineRanges) {
  for (const first of lmsStandaloneTableSeparatorBoundaries(doc).starts) {
    const table = lmsTableAtLine(doc, first);
    if (!table) continue;
    const fmt = lmsTableFormat(doc, table);
    if (fmt.metaLine == null) continue;
    const hitsMetadata = lineRanges.some(([start, end]) => start <= fmt.metaLine && end >= fmt.metaLine);
    if (hitsMetadata && !lineRanges.some(([start, end]) => start <= table.first && end >= table.last)) return true;
  }
  return false;
}

function lmsTableFormatChange(doc,table,attribute,enabled) {
  const fresh=lmsTableAtLine(doc,table?.first);
  if (!fresh || fresh.first!==table.first || fresh.last!==table.last ||
      !['header','firstColumn'].includes(attribute)) return null;
  const prior=lmsTableFormat(doc,fresh);
  const value={...prior,[attribute]:Boolean(enabled)};
  const raw=`<!-- LMS-TABLE-FORMAT: header=${value.header?1:0}; first-column=${value.firstColumn?1:0} -->`;
  if(prior.metaLine!==null) {
    const meta=doc.line(prior.metaLine);
    if(!value.header&&!value.firstColumn) return {from:meta.from,to:doc.line(fresh.first).from,insert:''};
    return meta.text===raw?null:{from:meta.from,to:meta.to,insert:raw};
  }
  if(!value.header&&!value.firstColumn || lmsTableIsFrontmatterLine(doc,fresh.first)) return null;
  // If an imported table lacks a blank above it, add the boundary as
  // part of this explicit formatting action; do not rewrite any cell text.
  const boundary=fresh.first>1 && doc.line(fresh.first-1).text.trim() ? '\n' : '';
  return {from:doc.line(fresh.first).from,to:doc.line(fresh.first).from,
    insert:boundary+raw+'\n\n'};
}
function lmsTableAttachedStart(doc,table) {
  const m=lmsTableFormat(doc,table);
  return m.metaLine===null?table.first:m.metaLine;
}
// An atomic diff, not a whole-document replacement, keeps CodeMirror undo
// and native text selection stable after a drag/drop.
function lmsTableMinimalDiff(before,after) {
  if(before===after) return null;
  let head=0, tail=0;
  while(head<before.length && head<after.length && before[head]===after[head]) head++;
  while(tail<before.length-head && tail<after.length-head &&
      before[before.length-1-tail]===after[after.length-1-tail]) tail++;
  return {from:head,to:before.length-tail,insert:after.slice(head,after.length-tail)};
}
function lmsTableDuplicateChange(view,block) {
  const doc=view.state.doc,table=lmsTableAtLine(doc,block?.first);
  if(!table || table.first!==block.first || table.last!==block.last) return null;
  const beginning=lmsTableAttachedStart(doc,table);
  const body=doc.sliceString(doc.line(beginning).from,doc.line(table.last).to);
  const at=doc.line(table.last).to;
  // Original trailing newline(s) remain. Insert a blank boundary both sides.
  const following=doc.sliceString(at);
  const insert='\n\n'+body+(following.startsWith('\n\n')?'':following.startsWith('\n')?'\n':following?'\n\n':'\n');
  return {from:at,to:at,insert,cursor:at+insert.length};
}
// Move exactly one complete table via the existing LMS margin drag pipeline.
// Table + attached format comment are indivisible; this code is deliberately
// separate from the long-standing paragraph/Callout drag rules.
function lmsTableMoveChange(view,source,insertAt) {
  const doc=view.state.doc,table=lmsTableAtLine(doc,source?.first);
  if(!table || table.first!==source.first || table.last!==source.last ||
      !Number.isInteger(insertAt) || insertAt<0 || insertAt>doc.length) return null;
  const sourceFirst=lmsTableAttachedStart(doc,table);
  const frontmatter=lmsProtectedFrontmatter(doc);
  if (frontmatter && (!frontmatter.closed ||
      doc.line(sourceFirst).from < frontmatter.bodyStart ||
      insertAt < frontmatter.bodyStart)) return null;
  const from=doc.line(sourceFirst).from;
  const to=table.last<doc.lines?doc.line(table.last+1).from:doc.line(table.last).to;
  if(insertAt>=from && insertAt<=to) return null;
  const atLine=doc.lineAt(insertAt);
  // Drop only at an actual Markdown line boundary or physical EOF.
  if(insertAt!==doc.length && insertAt!==atLine.from && insertAt!==atLine.to) return null;
  const raw=doc.sliceString(0,doc.length),body=doc.sliceString(from,doc.line(table.last).to);
  const remaining=raw.slice(0,from)+raw.slice(to);
  const shifted=insertAt>=to?insertAt-(to-from):insertAt;
  const before=remaining.slice(0,shifted),after=remaining.slice(shifted);
  const pre=before.length?(before.endsWith('\n\n')?'':before.endsWith('\n')?'\n':'\n\n'):'';
  const post=after.length?(after.startsWith('\n\n')?'':after.startsWith('\n')?'\n':'\n\n'):'\n';
  const result=before+pre+body+post+after;
  return lmsTableMinimalDiff(raw,result);
}
function lmsTableCurrency(root) {
  for(const cell of root.querySelectorAll('td'))
    cell.classList.toggle('lms-table-euro-amount',!cell.querySelector('br') && /^[−+-]?\d[\d.,\u00a0\u202f ]*\s*€$/u.test(cell.textContent.trim()));
}
function lmsTableFormatLive(view) {
  if(!view?.contentDOM?.isConnected) return;
  lmsTableCurrency(view.contentDOM);
  const doc=view.state.doc;
  for(const table of view.contentDOM.querySelectorAll('table')) {
    const block=lmsRenderedTableSource(view,table);
    const fmt=block?.kind==='table'?lmsTableFormat(doc,block):null;
    table.classList.toggle('lms-table-header-accent',Boolean(fmt?.header));
    table.classList.toggle('lms-table-first-column-accent',Boolean(fmt?.firstColumn));
  }
}
function lmsTableFormatRendered(root,markdown) {
  lmsTableCurrency(root);
  const lines=String(markdown).split(/\r?\n/);
  const offsets=[];let pos=0;
  for(const line of lines){offsets.push(pos);pos+=line.length+1;}
  const doc={lines:lines.length,length:markdown.length,line(n){
    const text=lines[n-1]||'';return {text,from:offsets[n-1],to:offsets[n-1]+text.length};
  }};
  const source=[];
  for(let n=1;n<=doc.lines;n++) {
    const table=lmsTableAtLine(doc,n);
    if(!table || table.first!==n) continue;
    const format=lmsTableFormat(doc,table);
    if(format.header||format.firstColumn)
      source.push({signature:table.headers.map(h=>h.replace(/<br\s*\/?>/gi,' ').replace(/\s+/g,' ').trim()).join('\u0001'),format});
    n=table.last;
  }
  for(const table of root.querySelectorAll('table')) {
    const heads=[...table.querySelectorAll('thead th')];
    const signature=heads.map(h=>h.textContent.replace(/\s+/g,' ').trim()).join('\u0001');
    const matching=source.filter(s=>s.signature===signature);
    const rendered=[...root.querySelectorAll('table')].filter(t=>
      [...t.querySelectorAll('thead th')].map(h=>h.textContent.replace(/\s+/g,' ').trim()).join('\u0001')===signature);
    if(matching.length!==1 || rendered.length!==1) continue; // no guessing
    table.classList.toggle('lms-table-header-accent',matching[0].format.header);
    table.classList.toggle('lms-table-first-column-accent',matching[0].format.firstColumn);
  }
}

// Portable local grid settings are native Obsidian callout metadata.
// 4:3 remains implicit for EVERY preexisting grid. All other formats get
// a per-grid suffix; existing cols-N and cols-N-ratio-3x4 remain unchanged.
// Obsidian supplies data-callout-metadata in both Live Preview/Reading View.
const LMS_GRID_RATIO_SUFFIX = Object.freeze({
  '1:1': '-ratio-1x1', '4:3': '', '3:4': '-ratio-3x4', '3:2': '-ratio-3x2',
  '2:3': '-ratio-2x3', '16:9': '-ratio-16x9',
  'original': '-ratio-original'
});
function lmsGridBorder(settings = {}) {
  return { borderEnabled: settings?.borderEnabled === true,
    borderColor: /^#[0-9a-f]{6}$/i.test(settings?.borderColor || '')
      ? settings.borderColor.toLowerCase() : '#cccccc' };
}
function lmsGridMarker(columns = null, aspectRatio = '4:3', settings = {}) {
  const valid = Number.isInteger(columns) && columns >= 1 && columns <= 8;
  if (!valid) return '> [!LMS-GRID]';
  const ratio = Object.prototype.hasOwnProperty.call(LMS_GRID_RATIO_SUFFIX, aspectRatio)
    ? aspectRatio : '4:3';
  const border = lmsGridBorder(settings);
  const suffix = border.borderEnabled ? '-border-' + border.borderColor.slice(1)
    : border.borderColor !== '#cccccc' ? '-border-off-' + border.borderColor.slice(1) : '';
  return `> [!LMS-GRID|cols-${columns}${LMS_GRID_RATIO_SUFFIX[ratio]}${suffix}]`;
}
function lmsGridMarkdown(images, columns = null, aspectRatio = '4:3', settings = {}) {
  return lmsGridMarker(columns, aspectRatio, settings) + '\n' +
    images.map(image => '> ' + image).join('\n>\n');
}

// Change only the marker; a combined column/ratio edit is one undoable CM6
// change and never rewrites image paths, captions or internal separators.
function lmsGridSetLayout(view, markerLine, columns, aspectRatio, settings = null) {
  if (!Number.isInteger(columns) || columns < 1 || columns > 8 ||
      !Object.prototype.hasOwnProperty.call(LMS_GRID_RATIO_SUFFIX, aspectRatio)) return null;
  const data = lmsGridItems(view, markerLine);
  if (!data) return null;
  const effectiveColumns = data.info.columns ??
    Math.max(1, Math.min(8, Math.round(Number(lmsPluginSettings.gridLegacyColumns) || LEGACY_GRID_COLUMNS)));
  const border = lmsGridBorder(settings ?? data.info), previous = lmsGridBorder(data.info);
  if (effectiveColumns === columns && data.info.aspectRatio === aspectRatio &&
      border.borderEnabled === previous.borderEnabled && border.borderColor === previous.borderColor) return null;
  const line = view.state.doc.line(markerLine);
  const match = /\[!LMS-GRID(?:\|cols-[1-8](?:-ratio-(?:1x1|3x4|3x2|2x3|16x9|original))?(?:-border-(?:off-)?[0-9a-f]{6})?)?\]/i.exec(line.text);
  if (!match) return null;
  return { from:line.from, to:line.to,
    insert:line.text.replace(match[0], lmsGridMarker(columns, aspectRatio, border).slice(2)) };
}


// For a Shift selection between two standalone images, select ONLY image
// blocks even if blank rows lie between them. Regular Shift selection of
// text, PDFs, callouts, etc. stays exactly as before.
function lmsImageOnlyShiftRanges(view, anchorFirst, anchorLast, targetFirst, targetLast) {
  if (anchorFirst !== anchorLast || targetFirst !== targetLast) return null;
  const doc = view?.state?.doc;
  if (!doc) return null;
  const first = Math.min(anchorFirst,targetFirst), last = Math.max(anchorLast,targetLast);
  if (first < 1 || last > doc.lines) return null;
  if (!lmsGridImageSource(doc.line(anchorFirst).text) ||
      !lmsGridImageSource(doc.line(targetFirst).text)) return null;
  const images=[];
  for (let n=first;n<=last;n++) {
    const text=doc.line(n).text;
    if (text.trim() === '') continue;
    const image=lmsGridImageSource(text);
    if (!image) return null;
    const block=markdownBlockRange(view,n);
    if (!block || block.kind!=='image' || block.first!==n || block.last!==n || block.callout)
      return null;
    images.push([n,n]);
  }
  return images.length ? images : null;
}

// Keep the full blocks on both sides of each required outer separator.
function lmsShiftBlockRanges(view, anchor, target) {
  const images = lmsImageOnlyShiftRanges(view, anchor.first, anchor.last, target.first, target.last);
  if (images) return images;

  const doc = view.state.doc;
  let first = Math.min(anchor.first, target.first);
  const last = Math.max(anchor.last, target.last);
  const end = doc.line(last).to;
  const ranges = [];
  for (const position of lmsRequiredOuterSeparatorPositions(doc)) {
    if (position < doc.line(first).from) continue;
    if (position > end) break;
    const separator = doc.lineAt(position).number;
    if (first < separator) ranges.push([first, separator - 1]);
    first = separator + 1;
    if (first > last) break;
  }
  if (first <= last) ranges.push([first, last]);
  return ranges;
}

// 0.19.163: Only actual image/grid blocks participate in a Shift selection
// for grid creation and appending. Ordinary empty Markdown rows are ignored;
// they are NEVER selected as grid items and NEVER removed or moved by these
// actions. This leaves all unrelated source content, including whitespace,
// intact. Other LMS block operations retain their original selection rules.
function lmsGridSelectionBlocks(view, ranges) {
  if (!ranges?.length) return null;
  const doc = view?.state?.doc;
  if (!doc) return null;
  const blocks = selectedLmsBlocksInRanges(view, ranges);
  if (!blocks.length) return null;
  const meaningful = blocks.filter(block => block.kind !== 'empty');
  if (!meaningful.length || meaningful.some(block =>
      !(block.kind === 'image' && block.first === block.last && !block.callout &&
        lmsGridImageSource(doc.line(block.first).text)) &&
      !(block.kind === 'callout' && block.gallery &&
        lmsGridItems(view, block.first)?.info.last === block.last))) return null;
  // Only complete image/grid blocks and arbitrary empty rows may lie within
  // each selected range. Even one character of ordinary text, PDF, another
  // callout or a clipped grid invalidates the whole operation.
  for (const [firstRaw, lastRaw] of ranges) {
    const first = Math.min(firstRaw, lastRaw);
    const last = Math.max(firstRaw, lastRaw);
    if (first < 1 || last > doc.lines) return null;
    const occupied = new Set();
    for (const block of meaningful) {
      if (block.first < first || block.last > last) continue;
      for (let n = block.first; n <= block.last; n++) occupied.add(n);
    }
    for (let n = first; n <= last; n++) {
      if (!occupied.has(n) && doc.line(n).text.trim() !== '') return null;
    }
  }
  return meaningful;
}

// Returns edits for selected image LINES only. Every line removed owns one
// newline, but adjacent blank lines are never included. Consecutive images
// are grouped so a final image at EOF is removed without overlapping edits.
function lmsGridRemoveImageLines(doc, imageBlocks) {
  const runs = [];
  for (const block of imageBlocks) {
    const last = runs[runs.length - 1];
    if (last && block.first === last[last.length - 1].last + 1) last.push(block);
    else runs.push([block]);
  }
  return runs.map(run => {
    const first = doc.line(run[0].first), last = doc.line(run[run.length - 1].last);
    if (last.number < doc.lines)
      return {from: first.from, to: doc.line(last.number+1).from, insert: ''};
    if (first.number > 1)
      return {from: doc.line(first.number-1).to, to: last.to, insert: ''};
    return {from: first.from, to: last.to, insert: ''};
  });
}

function lmsGridCreate(view, ranges) {
  const doc = view.state.doc;
  const blocks = lmsGridSelectionBlocks(view, ranges);
  if (!blocks || blocks.some(b => b.kind !== 'image')) return null;
  const images = blocks.map(b => lmsGridImageSource(doc.line(b.first).text));
  if (images.some(i => !i)) return null;
  const grid = lmsGridMarkdown(images.map(i => i.markdown),
    Math.max(1, Math.min(8, Math.round(Number(lmsPluginSettings.gridColumns) || DEFAULT_GRID_COLUMNS))));
  // The first image is replaced by the raster. Other selected image lines
  // are removed, while every original empty Markdown line stays untouched.
  const changes = [{from: doc.line(blocks[0].first).from,
    to: doc.line(blocks[0].first).to, insert: grid},
    ...lmsGridRemoveImageLines(doc, blocks.slice(1))];
  changes.sort((a,b) => a.from-b.from);
  for (let i=1; i<changes.length; i++)
    if (changes[i].from < changes[i-1].to) return null;
  return {changes, anchor: doc.line(blocks[0].first).from};
}

// 0.19.45: The margin hover frame already resolves a complete LMS block.
// Reuse exactly that source block for the grid menu. Never expand an inline
// hit, a partial callout child, or an unrelated paragraph into an image/grid.
// A selected multi-block range is intentionally handled by the existing
// selection functions instead of this single-block hover resolver.
function lmsGridHoverRanges(view, target) {
  if (!target || target.kind !== 'block' || !Number.isInteger(target.line)) return [];
  const block = markdownBlockRange(view, target.line);
  if (!block || !Number.isInteger(block.first) || !Number.isInteger(block.last)) return [];
  if (block.kind === 'image' && block.first === block.last && !block.callout &&
      lmsGridImageSource(view.state.doc.line(block.first).text)) {
    return [[block.first, block.last]];
  }
  if (block.kind === 'callout' && block.gallery === true &&
      lmsGridItems(view, block.first)?.info.last === block.last) {
    return [[block.first, block.last]];
  }
  return [];
}

// 0.19.49: A right-click on the margin identifies a complete source-backed
// LMS block independently of CodeMirror's text caret. Use exactly this range
// for every single-block context action. An inline hit is deliberately NOT
// promoted to its entire containing paragraph: that could delete unrelated
// text. Never accept a stale/partial callout container or invalid line.
function lmsMenuHoverRanges(view, target) {
  if (!target || target.kind === 'inline' || target.kind === 'none' ||
      !Number.isInteger(target.line)) return [];
  const doc = view.state.doc;
  if (target.line < 1 || target.line > doc.lines) return [];
  const block = markdownBlockRange(view, target.line);
  if (!block || block.kind === 'inline' || block.kind === 'document-end' ||
      !Number.isInteger(block.first) || !Number.isInteger(block.last) ||
      block.first < 1 || block.last > doc.lines || block.last < block.first) return [];
  if (block.kind === 'callout') {
    const info = calloutLineInfo(view, block.first);
    if (!info || info.first !== block.first || info.last !== block.last) return [];
  }
  return [[block.first, block.last]];
}

// Generic clipboard text is inserted AFTER a hovered block, with a separate
// Markdown paragraph boundary on each side. No editor-caret dependency.
// Preserve the original following newline(s) and terminal document line.
function lmsMenuHoverPasteChange(view, ranges, text) {
  if (ranges?.length !== 1 || !text || typeof text !== 'string') return null;
  const [first,last] = ranges[0];
  const doc=view.state.doc;
  if (first < 1 || last > doc.lines || last < first) return null;
  const block=markdownBlockRange(view, first);
  if (!block || block.first !== first || block.last !== last ||
      block.callout && block.kind !== 'callout') return null;
  // Do not inject clipboard text into a protected structural gap or source.
  if (isRequiredStructuralSeparatorLine(view, first) ||
      isCalloutTrailingEmptyLine(view, block)) return null;
  const at=doc.line(last).to;
  const existing=doc.sliceString(at, doc.length);
  const normalized=text.replace(/\r\n/g,'\n').replace(/\n+$/,'');
  if (!normalized) return null;
  const afterBlank=existing.startsWith('\n\n');
  const insert='\n\n'+normalized+(afterBlank?'':'\n');
  return {from:at,to:at,insert};
}

// Eligible target grids for separately selected images. A gallery can be
// selected together with image blocks, but this is NOT required when the
// note contains one grid. For multiple grids, the user chooses the target.
function lmsGridAppendTargets(view, ranges) {
  const blocks=lmsGridSelectionBlocks(view,ranges);
  if (!blocks) return [];
  const galleries=blocks.filter(b=>b.gallery===true&&b.kind==='callout');
  const images=blocks.filter(b=>b.kind==='image');
  if (!images.length || galleries.length>1 ||
      blocks.length!==images.length+galleries.length) return [];
  if (galleries.length===1) {
    const b=galleries[0],data=lmsGridItems(view,b.first);
    return data&&b.last===data.info.last ? [{line:b.first,count:data.images.length}]:[];
  }
  const doc=view.state.doc,targets=[];
  for(let n=1;n<=doc.lines;n++) {
    if (!/^\s*>\s*\[!LMS-GRID(?:\|cols-[1-8](?:-ratio-(?:1x1|3x4|3x2|2x3|16x9|original))?(?:-border-(?:off-)?[0-9a-f]{6})?)?\]/i.test(doc.line(n).text)) continue;
    const data=lmsGridItems(view,n);
    if(data){targets.push({line:n,count:data.images.length});n=data.info.last;}
  }
  return targets;
}

// Append source images without treating interleaved blank rows as blocks.
// Rewrite only the raster and the exact selected image text. All whitespace
// remains untouched, and each physical asset is still referenced only once.
function lmsGridAppendSelected(view, ranges, targetGridLine = null) {
  const targets = lmsGridAppendTargets(view, ranges);
  const target = targetGridLine == null
    ? (targets.length === 1 ? targets[0] : null)
    : targets.find(t => t.line === targetGridLine);
  if (!target) return null;
  const doc = view.state.doc;
  const blocks = lmsGridSelectionBlocks(view, ranges);
  if (!blocks) return null;
  const images = blocks.filter(b => b.kind === 'image');
  const stored = lmsGridItems(view, target.line);
  if (!stored || !images.length) return null;
  const additional = images.map(b => lmsGridImageSource(doc.line(b.first).text));
  if (additional.some(item => !item)) return null;
  const changes = [{
    from: doc.line(stored.info.first).from,
    to: doc.line(stored.info.last).to,
    insert: lmsGridMarkdown([...stored.images, ...additional.map(item => item.markdown)],
      stored.info.columns, stored.info.aspectRatio, stored.info)
  }];
  changes.push(...lmsGridRemoveImageLines(doc, images));
  changes.sort((a,b) => a.from-b.from);
  for (let i = 1; i < changes.length; i++) {
    if (changes[i].from < changes[i-1].to) return null;
  }
  return {changes, count: additional.length};
}

function lmsGridAction(view, markerLine, action, index = -1) {
  const data = lmsGridItems(view, markerLine);
  if (!data) return null;
  const { info } = data;
  const images = data.images.slice();
  let output;
  if (action === 'dissolve') {
    output = images.join('\n\n');
  } else if (action === 'left' || action === 'right') {
    const other = index + (action === 'left' ? -1 : 1);
    if (index < 0 || other < 0 || other >= images.length) return null;
    [images[index], images[other]] = [images[other], images[index]];
    output = lmsGridMarkdown(images, data.info.columns, data.info.aspectRatio, data.info);
  } else if (action === 'remove') {
    if (!Number.isInteger(index) || index < 0 || index >= images.length) return null;
    images.splice(index,1);
    output=images.length>=2?lmsGridMarkdown(images,data.info.columns,data.info.aspectRatio,data.info):(images[0]||'');
  } else if (action === 'extract') {
    if (index < 0 || index >= images.length) return null;
    const item = images.splice(index, 1)[0];
    output = (images.length >= 2 ? lmsGridMarkdown(images, data.info.columns, data.info.aspectRatio, data.info) : (images[0] || '')) + '\n\n' + item;
  } else return null;
  return { from: view.state.doc.line(info.first).from,
    to: view.state.doc.line(info.last).to, insert: output };
}

// Image-grid drag/drop operates on Markdown source, not thumbnail DOM. Images
// never change physical attachment locations; captions stay with the embed.
// A destination position is a slot BEFORE image N (0..number of images).
function lmsGridDragOrigin(view, source) {
  const origin = Number.isInteger(source.marker) ? lmsGridItems(view, source.marker) : null;
  if (!origin || !Number.isInteger(source.index) || !origin.images[source.index]) return null;
  const {images, info} = origin;
  const retained = source.all ? [] : images.filter((_, index) => index !== source.index);
  const doc = view.state.doc;
  return {
    info,
    moved: source.all ? images : [images[source.index]],
    change: {
      from: doc.line(info.first).from,
      to: doc.line(info.last).to,
      insert: retained.length >= 2
        ? lmsGridMarkdown(retained, info.columns, info.aspectRatio, info)
        : retained[0] || ''
    }
  };
}

function lmsGridDragChange(view, source, destination) {
  if (destination.position === undefined)
    return lmsGridDragMoveChange(view, source, destination.marker, destination.slot);
  if (source.kind !== 'grid') return null;
  const origin = lmsGridDragOrigin(view, source);
  if (!origin) return null;
  const doc = view.state.doc;
  const at = destination.position;
  const removal = origin.change;
  if ((at > removal.from && at < removal.to) ||
      !lmsMoveChangesRespectFrontmatter(doc, [{from: at}, removal])) return null;
  const grid = lmsGridMarkdown(origin.moved, origin.info.columns, origin.info.aspectRatio, origin.info);

  // At a shared boundary replace the old range in one edit. Use the same
  // blank lines as when inserting at a separate block boundary.
  const touchesOrigin = at === removal.from || at === removal.to;
  if (touchesOrigin && !removal.insert) return null;
  const from = touchesOrigin ? removal.from : at;
  const to = touchesOrigin ? removal.to : at;
  const before = doc.sliceString(Math.max(0, from - 2), from);
  const after = doc.sliceString(to, Math.min(doc.length, to + 2));
  const beforeGap = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const afterGap = !after || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  let insert = grid;
  if (touchesOrigin) insert = at === removal.from
    ? grid + '\n\n' + removal.insert
    : removal.insert + '\n\n' + grid;
  const placement = {from, to, insert: beforeGap + insert + afterGap};
  return touchesOrigin ? placement : {changes: [removal, placement].sort((a, b) => a.from - b.from)};
}

function lmsGridDragMoveChange(view, source, targetMarker, slot) {
  if (!source || !Number.isInteger(targetMarker)) return null;
  const doc = view.state.doc;
  const destination = lmsGridItems(view, targetMarker);
  if (!destination || !Number.isInteger(slot) || slot < 0 || slot > destination.images.length) return null;
  const dest = destination.images.slice();
  if (source.kind === 'grid') {
    const origin = lmsGridDragOrigin(view, source);
    if (!origin) return null;
    if (source.marker === targetMarker) {
      if (source.all) return null;
      const at = source.index;
      const insert = slot > at ? slot - 1 : slot;
      if (insert === at) return null;
      const [image] = dest.splice(at, 1);
      dest.splice(insert, 0, image);
      return {from:doc.line(destination.info.first).from, to:doc.line(destination.info.last).to,
        insert:lmsGridMarkdown(dest, destination.info.columns, destination.info.aspectRatio, destination.info)};
    }
    dest.splice(slot, 0, ...origin.moved);
    return {changes:[
      origin.change,
      {from:doc.line(destination.info.first).from, to:doc.line(destination.info.last).to,
        insert:lmsGridMarkdown(dest, destination.info.columns, destination.info.aspectRatio, destination.info)}
    ].sort((a,b)=>a.from-b.from)};
  }
  if (source.kind !== 'standalone' || !Number.isInteger(source.line) ||
      source.line < 1 || source.line > doc.lines ||
      (source.line >= destination.info.first && source.line <= destination.info.last)) return null;
  const image = lmsGridImageSource(doc.line(source.line).text);
  if (!image) return null;
  dest.splice(slot, 0, image.markdown);
  const line = doc.line(source.line);
  const to = source.line < doc.lines ? doc.line(source.line + 1).from : line.to;
  return {changes:[
    {from:line.from, to, insert:''},
    {from:doc.line(destination.info.first).from, to:doc.line(destination.info.last).to,
      insert:lmsGridMarkdown(dest, destination.info.columns, destination.info.aspectRatio, destination.info)}
  ].sort((a,b)=>a.from-b.from)};
}

// Import ONLY real external image files into an already valid LMS grid.
// Never interpret text/URLs, arbitrary files or internal grip drags as imports.
const LMS_GRID_EXTERNAL_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic|heif)$/i;
const lmsGridExternalImportLocks = new Set();
function lmsGridExternalImageFiles(transfer) {
  if (!transfer || !Array.from(transfer.types || []).includes('Files')) return null;
  const files = Array.from(transfer.files || []);
  if (!files.length || !files.every(file =>
      file && typeof file.name === 'string' &&
      LMS_GRID_EXTERNAL_IMAGE_EXT.test(file.name) &&
      typeof file.arrayBuffer === 'function')) return null;
  return files;
}

// Construct one CodeMirror change AFTER all attachments have been safely
// imported. Existing grid metadata (columns, aspect ratio, captions, order)
// is retained, and a failed import never edits the Markdown source.
function lmsGridExternalInsertChange(view, marker, slot, markdownImages) {
  const gallery = lmsGridItems(view, marker);
  if (!gallery || !Array.isArray(markdownImages) || !markdownImages.length ||
      markdownImages.some(image => !lmsGridImageSource(image)) ||
      !Number.isInteger(slot) || slot < 0 || slot > gallery.images.length) return null;
  const result = gallery.images.slice();
  result.splice(slot, 0, ...markdownImages);
  const doc = view.state.doc;
  return {from:doc.line(gallery.info.first).from, to:doc.line(gallery.info.last).to,
    insert:lmsGridMarkdown(result, gallery.info.columns, gallery.info.aspectRatio, gallery.info)};
}

// Use Obsidian's actual attachment-location and Markdown-link APIs, including
// the user's attachment folder setting and collision-free filenames. Avoid
// creating an independent LMS attachment store or writing into the source
// folder by assumption. Delete ONLY files created by this specific failed
// import; pre-existing user files are never touched.
async function lmsImportExternalImagesForGrid(app, cmView, files, destination, apply) {
  const note = lmsFileForEditor(app, cmView);
  if (!note || app.vault.getAbstractFileByPath(note.path) !== note ||
      cmView.state.readOnly || !lmsGridExternalImageFiles({types:['Files'],files}))
    throw new Error(uiText("ui.no-valid-note-or-image-files-for-import"));
  const notePath = note.path;
  if (lmsGridExternalImportLocks.has(notePath))
    throw new Error(uiText("ui.for-this-note-an-image-import-is-already-running"));
  const oldDoc = cmView.state.doc;
  if (!lmsGridItems(cmView, destination.marker))
    throw new Error(uiText("ui.the-image-grid-is-no-longer-available"));
  lmsGridExternalImportLocks.add(notePath);
  const created = [];
  let committed = false;
  try {
    const markdown = [];
    for (const dropped of files) {
      const name = lmsSafeDroppedName(dropped.name)?.replace(/\?/g, '_');
      if (!name || !LMS_GRID_EXTERNAL_IMAGE_EXT.test(name)) throw new Error(uiText("ui.only-image-files-can-be-inserted"));
      const path = await app.fileManager.getAvailablePathForAttachment(name, notePath);
      if (!path || app.vault.getAbstractFileByPath(path))
        throw new Error(uiText("ui.the-destination-path-for-the-attachment-is-already-occupied"));
      const bytes = await dropped.arrayBuffer();
      if (!bytes?.byteLength) throw new Error(uiText("ui.the-image-file-is-empty-or-unreadable", [name]));
      // Abort before creating a file if the user's editor changed meanwhile.
      if (cmView.state.doc !== oldDoc || lmsFileForEditor(app, cmView) !== note ||
          app.vault.getAbstractFileByPath(notePath) !== note || cmView.state.readOnly)
        throw new Error(uiText("ui.the-note-was-changed-during-the-import"));
      const saved = await app.vault.createBinary(path, bytes);
      created.push(saved);
      const image = '!' + app.fileManager.generateMarkdownLink(saved, notePath);
      if (!lmsGridImageSource(image))
        throw new Error(uiText("ui.the-image-reference-for-could-not-be-recognized-as", [name]));
      markdown.push(image);
    }
    if (cmView.state.doc !== oldDoc || lmsFileForEditor(app, cmView) !== note ||
        app.vault.getAbstractFileByPath(notePath) !== note || cmView.state.readOnly)
      throw new Error(uiText("ui.the-note-was-changed-during-the-import"));
    const change = lmsGridExternalInsertChange(cmView, destination.marker,
      destination.slot, markdown);
    if (!change) throw new Error(uiText("ui.the-image-grid-was-changed-during-the-import"));
    // apply() uses the existing guarded LMS CodeMirror change path.
    apply(change);
    committed = true;
    return files.length;
  } catch (error) {
    if (!committed) {
      // A defensive source check prevents deleting a newly referenced image
      // if a dispatch actually took effect before throwing an exception.
      const text = cmView.state.doc.toString();
      for (const asset of created.reverse()) {
        try {
          const link = app.fileManager.generateMarkdownLink(asset, notePath);
          if (text.includes(link) || text.includes(asset.path)) continue;
          if (app.vault.getAbstractFileByPath(asset.path) === asset)
            await app.vault.delete(asset);
        } catch (cleanupError) {
          console.warn('[LMS] Cleanup of failed grid import incomplete:', asset.path, cleanupError);
          new Notice(uiText("ui.import-stopped-check-remaining-attachment", {0: (asset.path)}), 12000);
        }
      }
    }
    throw error;
  } finally {
    lmsGridExternalImportLocks.delete(notePath);
  }
}

// DOM hit-testing is restricted to one SOURCE-VALIDATED rendered grid. If the
// image is between tiles, choose the nearest tile; never infer a different grid
// from page coordinates alone (split editors can show duplicate filenames).
function lmsGridDragDestination(view, target, x, y, markerAt = null) {
  if (!(target instanceof Element)) return null;
  const gallery = target.closest('.callout[data-callout="lms-grid"]');
  if (!gallery || !view.dom.contains(gallery)) return null;
  const marker = markerAt ? markerAt(gallery) : lmsGridMarkerAtElement(view, gallery);
  const data = marker != null ? lmsGridItems(view, marker) : null;
  if (!data) return null;
  const tiles = Array.from(gallery.querySelectorAll(':scope > .callout-content > p'))
    .filter(p => p.querySelector('img'));
  if (tiles.length !== data.images.length) return null;
  let best = null, bestDistance = Infinity;
  for (let i=0; i<tiles.length; i++) {
    const r = tiles[i].getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    const dx = x < r.left ? r.left-x : x > r.right ? x-r.right : 0;
    const dy = y < r.top ? r.top-y : y > r.bottom ? y-r.bottom : 0;
    const distance = dx*dx + dy*dy;
    if (distance < bestDistance) { best = {index:i, rect:r}; bestDistance = distance; }
  }
  if (!best) return null;
  const after = x >= best.rect.left + best.rect.width / 2;
  return {marker, slot: best.index + (after ? 1 : 0),
    x: after ? best.rect.right : best.rect.left,
    y: best.rect.top, height:best.rect.height};
}

function lmsGridDragInternalDestination(view, source, target, x, y, reading = null) {
  if (!(target instanceof Element) || !view.dom.contains(target) ||
      target.closest('.markdown-embed,.metadata-container,.inline-title,button,input,textarea')) return null;
  if (target.closest('.callout[data-callout="lms-grid"]'))
    return lmsGridDragDestination(view, target, x, y, reading?.markerAt);
  if (source.kind !== 'grid') return null;

  const doc = view.state.doc;
  const fm = lmsProtectedFrontmatter(doc);
  let first, last, rect;
  if (reading) {
    let section = target.closest('.markdown-preview-section > div');
    let info = section && reading.sectionInfo(section);
    if (!section && target.matches('.markdown-preview-section')) {
      // The visual gap between rendered blocks belongs to the section root.
      // Use the nearest rendered edge with a verified Markdown location.
      let distance = Infinity;
      for (const child of target.children) {
        const bounds = child.getBoundingClientRect();
        const next = Math.max(bounds.top - y, y - bounds.bottom, 0);
        if (!bounds.height || next >= distance) continue;
        const candidate = reading.sectionInfo(child);
        if (!candidate || candidate.lineStart < (fm?.lastLine ?? 0)) continue;
        section = child;
        info = candidate;
        distance = next;
      }
    }
    if (!info) return null;
    first = info.lineStart + 1;
    last = info.lineEnd + 1;
    rect = section.getBoundingClientRect();
  } else {
    if (!view.scrollDOM.contains(target)) return null;
    const point = view.posAtCoords({x, y}, false);
    if (point == null) return null;
    const line = doc.lineAt(point);
    const block = markdownBlockRange(view, line.number);
    if (!block) return null;
    let list = lmsListGroupAtLine(view, line.number);
    if (!list && !line.text.trim()) {
      const previous = lmsListGroupAtLine(view, line.number - 1);
      if (previous && previous === lmsListGroupAtLine(view, line.number + 1)) list = previous;
    }
    first = list?.first ?? block.callout?.first ?? block.first;
    last = list?.last ?? block.callout?.last ?? block.last;
    // Adjacent source lines can belong to a multiline paragraph, list, or
    // Setext heading even when LMS exposes individual movable lines.
    if (line.text.trim()) {
      const bodyStart = (fm?.lastLine ?? 0) + 1;
      while (first > bodyStart && doc.line(first - 1).text.trim()) first--;
      while (last < doc.lines && doc.line(last + 1).text.trim()) last++;
      // When a run borders a fenced block, anchor outside the complete fence.
      first = markdownBlockRange(view, first)?.first ?? first;
      last = markdownBlockRange(view, last)?.last ?? last;
    }
    const content = view.contentDOM.getBoundingClientRect();
    const top = view.documentTop + view.lineBlockAt(doc.line(first).from).top;
    const bottom = view.documentTop + view.lineBlockAt(doc.line(last).to).bottom;
    rect = {left: content.left, width: content.width, top, bottom};
  }
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > doc.lines ||
      first > last || (fm && first <= fm.lastLine) || !rect.width) return null;
  const after = y >= (rect.top + rect.bottom) / 2;
  const edge = markdownBlockRange(view, after ? last : first);
  if (after && edge?.kind === 'codeblock' &&
      (edge.first === edge.last || !isClosingFence(doc.line(edge.last).text, fenceInfo(doc.line(edge.first).text)))) return null;
  const position = after ? doc.line(last).to : doc.line(first).from;
  return {position, x: rect.left, y: after ? rect.bottom : rect.top, width: rect.width};
}

function lmsDrawGridDragLine(marker, destination) {
  const horizontal = destination.position !== undefined;
  Object.assign(marker.style, {
    display: 'block',
    left: Math.round(destination.x - (horizontal ? 0 : 2)) + 'px',
    top: Math.round(destination.y - (horizontal ? 2 : 0)) + 'px',
    width: (horizontal ? Math.round(destination.width) : 4) + 'px',
    height: (horizontal ? 4 : Math.round(destination.height)) + 'px'
  });
}

// Find the *actual* source container of a rendered grid. CM6 can render the
// widget outside a .cm-line; consequently .closest('.cm-line') is optional,
// and equating the count of visible grids with ALL grids in the file is wrong
// when the document is scrolled/virtualized.
function lmsGridSourceForElement(view, element) {
  if (!element || element.getAttribute?.('data-callout')?.toLowerCase() !== 'lms-grid') return null;
  const doc = view.state.doc;
  const validated = n => {
    if (!Number.isInteger(n) || n < 1 || n > doc.lines) return null;
    const block = markdownBlockRange(view, n);
    return block?.gallery && lmsGridItems(view, block.first) ? block : null;
  };
  // A widget may be a child of a CM line, a sibling of it, or an embed block.
  // Only accept an actual grid source; never guess a neighboring paragraph.
  for (const el of [element.closest('.cm-line'), element.closest('.cm-embed-block'), element]) {
    if (!el) continue;
    try { const b = validated(doc.lineAt(view.posAtDOM(el, 0)).number); if (b) return b; }
    catch (_) {}
  }
  // Full source/DOM ordinal matching is deterministic when all callouts are
  // mounted; include ordinary types (INFO/WARNING/NOTE), otherwise the nth gallery can be confused
  // with the nth callout.
  const domCallouts = Array.from(view.dom.querySelectorAll('.callout'));
  const infos = [];
  for (let n=1; n<=doc.lines; n++) {
    if (!parseLmsCalloutMarker(doc.line(n).text)) continue;
    const info = calloutLineInfo(view, n);
    if (info) { infos.push(info); n = info.last; }
  }
  const index = domCallouts.indexOf(element);
  if (index >= 0 && domCallouts.length === infos.length) {
    const info = infos[index];
    if (info.type === 'LMS-GRID') return validated(info.first);
  }
  // In a long note only some CM widgets may be rendered. Restrict to source
  // callouts overlapping the actual CM viewport before matching by order.
  if (index >= 0 && view.viewport) {
    const visible = infos.filter(info =>
      doc.line(info.first).from <= view.viewport.to &&
      doc.line(info.last).to >= view.viewport.from);
    if (visible.length === domCallouts.length && visible[index]?.type === 'LMS-GRID')
      return validated(visible[index].first);
  }
  // A single grid in a note has an unambiguous identity independent of the
  // number of rendered ordinary callouts or the current viewport.
  const grids = infos.filter(info => info.type === 'LMS-GRID' && lmsGridItems(view, info.first));
  if (grids.length === 1) return validated(grids[0].first);
  return null;
}

function lmsGridEndCaretPlan(view, target, y) {
  const content = view.contentDOM;
  const row = target.closest('.cm-line');
  if (target !== content && (row?.parentElement !== content || row.textContent.trim() ||
      target.closest('a,button,input,[contenteditable="false"]'))) return null;
  const doc = view.state.doc;
  let last = doc.lines;
  while (last > 1 && !doc.line(last).text.trim()) last--;
  const terminal = calloutLineInfo(view, last);
  if (terminal?.type !== 'LMS-GRID' || terminal.last !== last) return null;

  // Gate the click on the real rendered block, including its bottom padding
  // and any quoted blank rows. Grid tiles and nested embeds keep their actions.
  const grid = Array.from(content.querySelectorAll('.callout[data-callout="lms-grid"]')).at(-1);
  if (!grid || lmsGridSourceForElement(view, grid)?.first !== terminal.first) return null;
  const bounds = (grid.closest('.cm-embed-block') || grid).getBoundingClientRect();
  if (!bounds.height || y < bounds.bottom) return null;

  const firstEditable = last + 2;
  if (firstEditable > doc.lines) {
    // Keep an unquoted separator plus an editable line outside the grid.
    const insert = '\n'.repeat(firstEditable - doc.lines);
    return {anchor: doc.length + insert.length, changes: {from: doc.length, insert}, protect: true};
  }
  let clickedLine = doc.lines;
  if (row) {
    try { clickedLine = doc.lineAt(view.posAtDOM(row, 0)).number; }
    catch (_) { return null; }
  }
  const line = doc.line(Math.max(firstEditable, clickedLine));
  return {anchor: line.from, protect: !row || clickedLine < firstEditable};
}

function lmsGalleryTargetAtY(view, y) {
  const elements = Array.from(view.dom.querySelectorAll('.callout')).filter(el =>
    el.getAttribute('data-callout')?.toLowerCase() === 'lms-grid');
  for (const el of elements) {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && y >= rect.top && y < rect.bottom)) continue;
    const block = lmsGridSourceForElement(view, el);
    if (!block) return null;
    return { kind:'block', line:block.first, first:block.first, last:block.last,
      block, visualElement:el, visualRect:rect, isCalloutTarget:true };
  }
  return null;
}

// Source mapping uses the existing guarded callout pairing; never infer the
// wrong note block from merely a matching Y coordinate in a split editor.
function lmsWebCardTargetAtY(view, y) {
  for (const { el, info } of lmsCalloutPairs(view)) {
    if (info.type !== 'LMS-WEB') continue;
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && y >= rect.top && y < rect.bottom)) continue;
    const block = markdownBlockRange(view, info.first);
    if (!block?.webCard || block.last !== info.last) return null;
    return {kind:'block', line:block.first, first:block.first, last:block.last,
      block, visualElement:el, visualRect:rect, isCalloutTarget:true};
  }
  return null;
}

function lmsGridDomImageNodes(gallery) {
  return Array.from(gallery.querySelectorAll('.callout-content .internal-embed[src], .callout-content img')).filter(node=>node.closest('.callout')===gallery && (node.matches('.internal-embed[src]') || !node.parentElement.closest('.internal-embed[src]')));
}
function lmsGridDomImageIndex(gallery, eventTarget) {
  if (!eventTarget || eventTarget.nodeType!==1) return -1;
  const imageNode=eventTarget.closest('.internal-embed[src], img, .image-embed');
  if(!imageNode||!gallery.contains(imageNode))return -1;
  const clicked=imageNode.closest('.internal-embed[src]')|| (imageNode.matches('img')?imageNode:imageNode.querySelector('img'));
  return lmsGridDomImageNodes(gallery).indexOf(clicked);
}

function lmsGridMarkerAtElement(view, gallery) {
  return lmsGridSourceForElement(view, gallery)?.first ?? null;
}

function lmsNoteImageSources(view) {
  const images = [];
  const doc = view.state.doc;
  let fence = null;
  for (let n=1;n<=doc.lines;n++) {
    let text = doc.line(n).text;
    const raw = text.replace(/^\s*> ?/, '').trim();
    const f = lmsImageFenceStart(raw);
    if (f && !fence) { fence = f; continue; }
    if (fence) { if (lmsImageFenceEnd(raw, fence)) fence = null; continue; }
    // A note-wide slideshow includes individual and inline image embeds,
    // not just the gallery thumbnails. Ignore escaped tokens and inline code.
    const chunks = lmsImageCodeRanges(raw, { length:0 });
    const matches = /!\[\[([^\]\n]+)\]\]|!\[[^\]\n]*\]\(([^)\n]+)\)/g;
    let found;
    while ((found = matches.exec(raw)) !== null) {
      if (lmsImageSyntaxEscaped(raw, found.index) ||
          chunks.some(([from,to]) => found.index >= from && found.index < to)) continue;
      const item = lmsGridImageSource(found[0]);
      if (item) images.push({ ...item, line:n,
        caption:lmsGridImageSource(raw)?.caption || '' });
    }
  }
  return images;
}

// Note-level tag management. This deliberately does not modify CodeMirror's
// document, block selection, drag/drop, or the LMS virtual container model.
// Tags are native Obsidian frontmatter properties, not LMS metadata.
function lmsLeafForEditor(app, cmView) {
  const leaves = app.workspace.getLeavesOfType('markdown') || [];
  return leaves.find(leaf => leaf?.view?.file?.extension === 'md' && (
    leaf.view.editor?.cm === cmView ||
    leaf.view.contentEl?.contains?.(cmView.dom) ||
    leaf.view.containerEl?.contains?.(cmView.dom)
  )) || null;
}

function lmsInvokeNativeAddProperty(app, cmView) {
  const leaf = lmsLeafForEditor(app, cmView);
  if (!leaf) return false;
  // Obsidian's built-in Add file property command owns the entire native UI.
  // Activate the originating editor leaf first, not an unrelated split pane.
  try {
    app.workspace.setActiveLeaf(leaf, true);
    if (typeof app.commands?.executeCommandById !== 'function') return false;
    return app.commands.executeCommandById('markdown:add-metadata-property') !== false;
  } catch (error) {
    console.warn('[LMS] Obsidian native Add file property unavailable:', error);
    return false;
  }
}

function lmsFileForEditor(app, cmView) {
  // In a split workspace, workspace.getActiveFile() is not necessarily the
  // file containing the LMS mouse surface. Prefer the actual editor leaf.
  const leaves = app.workspace.getLeavesOfType('markdown') || [];
  for (const leaf of leaves) {
    const view = leaf?.view;
    if (view?.file?.extension !== 'md') continue;
    if (view.editor?.cm === cmView || view.contentEl?.contains?.(cmView.dom) ||
        view.containerEl?.contains?.(cmView.dom)) return view.file;
  }
  // A wrong file would be worse than a disabled action if editor ownership
  // cannot be established in a multi-pane layout.
  if (leaves.length) return null;
  const active = app.workspace.getActiveFile();
  return active?.extension === 'md' ? active : null;
}

// 0.19.91 – Standalone, conservative single-note + exclusive-asset cleanup.
// Align with VN 0.1.159 / VTN 0.1.46: Vault.trash, complete Markdown-index
// coverage, persisted cover resolution, Canvas checks, local ownership rules,
// editor guards, identity checks and a fresh read-only preflight. Never remove
// attachment folders; a mere filename/folder association proves no ownership.
const LMS_TRASH_ATTACHMENT_EXTENSIONS = new Set([
  'png','jpg','jpeg','gif','webp','svg','avif','bmp','heic','heif','tif','tiff',
  'pdf','mp3','m4a','wav','ogg','flac','aiff','mp4','mov','webm','mkv',
  'zip','7z','rar','tar','gz','doc','docx','xls','xlsx','ppt','pptx','epub','txt',
  'ttf','otf','woff','woff2','psd','ai','eps','indd','raw','dng','cr2','nef'
]);
function lmsTrashFileStamp(file) {
  return [file?.path, file?.stat?.size, file?.stat?.mtime].join('|');
}
function lmsTrashStableHash(value) {
  let hash=2166136261;
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619);
  return (hash>>>0).toString(16);
}
function lmsTrashTargetFromLink(raw) {
  if(typeof raw!=='string')return null;
  let text=raw.trim();
  if(!text || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(text))return null;
  text=text.split('#',1)[0].split('|',1)[0].replace(/^<|>$/g,'');
  try {text=decodeURIComponent(text);} catch (_) {return null;}
  return text||null;
}
function lmsTrashResolveLink(app, note, raw) {
  const target=lmsTrashTargetFromLink(raw);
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
function lmsTrashStoredCover(text) {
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
function lmsTrashCachedLinks(cache, text, verifyPositions=false) {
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
function lmsTrashSnapshotFiles(app) {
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
function lmsTrashReferenceTokens(text) {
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
async function lmsTrashOtherNotesAudit(app, noteFile, targets) {
  const candidates=[...targets];
  if(!candidates.length)return {safe:true,reason:'',usage:new Set(),sources:new Map(),signature:''};
  const notes=lmsTrashSnapshotFiles(app);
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
    const link=lmsTrashTargetFromLink(raw);
    if(!link)return;
    let file=null;
    // Canvas file nodes store vault-relative paths, not note-relative links.
    if(vaultRelative)file=app.vault.getAbstractFileByPath(link);
    else file=lmsTrashResolveLink(app,owner,raw);
    if(file instanceof TFile){
      if(targetPaths.has(file.path))mark(file.path,source);
      return; // same basename but DIFFERENT physical file is not a reference
    }
    // A broken/unresolvable reference with a matching filename is ambiguous.
    // Keep attachments rather than interpreting it as proof of non-use.
    const basename=link.split('/').pop().normalize('NFC').toLocaleLowerCase();
    if(targetNames.has(basename) || [...targetPaths].some(path=>link===path))uncertain=true;
    if(/[{}*]/.test(link))uncertain=true;
  }
  for(const md of notes){
    if(md===noteFile)continue;
    const cache=app.metadataCache.getFileCache?.(md);
    if(!cache){uncertain=true;continue;}
    let text;
    try{text=await app.vault.read(md);}catch(_){uncertain=true;continue;}
    signature.push(md.path+'|'+lmsTrashFileStamp(md)+'|'+lmsTrashStableHash(text));
    const entries=lmsTrashCachedLinks(cache,text);
    if(entries.uncertain)uncertain=true;
    for(const link of entries.entries)check(link,md,md.path);
    // Parse actual link/embed syntax missed by caches, including HTML and CSS.
    // A casual mention of "03.png" in prose is NOT a file reference.
    for(const link of lmsTrashReferenceTokens(text))check(link,md,md.path);
    const cover=lmsTrashStoredCover(text);
    if(cover.uncertain)uncertain=true;
    if(cover.value)check(cover.value,md,md.path);
  }
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if(!Array.isArray(leaves))uncertain=true;
  else for(const leaf of leaves){
    const md=leaf?.view?.file;
    if(!(md instanceof TFile) || md===noteFile)continue;
    const editor=leaf.view.editor;
    if(typeof editor?.getValue!=='function'){uncertain=true;continue;}
    try {if(editor.getValue()!==await app.vault.read(md))uncertain=true;}
    catch(_){uncertain=true;}
  }
  const canvases=app.vault.getFiles?.().filter(f=>f instanceof TFile && f.extension.toLowerCase()==='canvas');
  if(!Array.isArray(canvases))uncertain=true;
  else for(const canvas of canvases){
    if(!Number.isFinite(canvas.stat?.size)||canvas.stat.size>4*1024*1024){uncertain=true;continue;}
    try{
      const content=await app.vault.read(canvas);
      const data=JSON.parse(content);
      if(!Array.isArray(data.nodes)){uncertain=true;continue;}
      signature.push(canvas.path+'|'+lmsTrashFileStamp(canvas)+'|'+lmsTrashStableHash(content));
      for(const node of data.nodes){
        if(!node || typeof node!=='object'){uncertain=true;continue;}
        if(node.type==='file' && typeof node.file==='string')check(node.file,canvas,canvas.path,true);
        else if(node.type==='text' && typeof node.text==='string'){
          for(const link of lmsTrashReferenceTokens(node.text))check(link,canvas,canvas.path);
        }else if(node.type==='link' && typeof node.url==='string')check(node.url,canvas,canvas.path);
      }
    }catch(_){uncertain=true;}
  }
  return {safe:!uncertain,reason:uncertain?uiText("ui.other-notes-or-canvas-references-are-not-fully-verifiable"):'',
    usage,sources,signature:signature.sort().join('\n')};
}
async function lmsTrashAssetPreview(app, file, storedText) {
  const result={deletionMode:nativeDeletion(app).mode,assets:[],retained:[],warnings:[],signature:null,sourceText:storedText};
  const cache=app.metadataCache.getFileCache?.(file);
  const links=lmsTrashCachedLinks(cache,storedText,true);
  const cover=lmsTrashStoredCover(storedText);
  if(!cache || links.uncertain || cover.uncertain) {
    result.warnings.push(uiText("ui.the-link-index-or-the-cover-property-of-this"));
    return result;
  }
  const found=new Map();
  for(const raw of [...links.entries,...(cover.value?[cover.value]:[])]) {
    const dest=lmsTrashResolveLink(app,file,raw);
    if(dest)found.set(dest.path,dest);
  }
  const targets=[];
  for(const dest of found.values()) {
    if(!LMS_TRASH_ATTACHMENT_EXTENSIONS.has(dest.extension.toLowerCase()) ||
       !lmsTrashLocalAssetOwnership(app,file.path,dest.path)){
      result.retained.push({path:dest.path,reason:uiText("ui.attachment-ownership-is-unclear-or-the-file")});
    }else targets.push(dest);
  }
  const audit=await lmsTrashOtherNotesAudit(app,file,targets);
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
    else result.assets.push({path:dest.path,file:dest,stamp:lmsTrashFileStamp(dest)});
  }
  return result;
}
async function lmsTrashValidateNote(app,file,originatingEditor,expectedPath) {
  if(!(file instanceof TFile) || file.extension.toLowerCase()!=='md' ||
     !app?.vault || typeof app.fileManager?.trashFile!=='function' || typeof app.vault.read!=='function')
    throw new Error(uiText("ui.this-note-cannot-be-safely-moved-to-the-trash"));
  if(file.path!==expectedPath || app.vault.getAbstractFileByPath(expectedPath)!==file ||
     lmsFileForEditor(app,originatingEditor)!==file)
    throw new Error(uiText("ui.the-open-note-has-changed-please-start-again"));
  const text=await app.vault.read(file);
  const leaves=app.workspace?.getLeavesOfType?.('markdown');
  if(!Array.isArray(leaves))throw new Error(uiText("ui.opened-editor-views-could-not-be-checked"));
  let matched=false;
  for(const leaf of leaves){
    if(leaf?.view?.file!==file)continue;
    const editor=leaf.view.editor,cm=editor?.cm;
    if(cm===originatingEditor||leaf.view.contentEl?.contains?.(originatingEditor.dom))matched=true;
    const buffer=typeof editor?.getValue==='function' ? editor.getValue():cm?.state?.doc?.toString?.();
    if(typeof buffer!=='string'||buffer!==text)
      throw new Error(uiText("ui.unsaved-changes-please-save-first-and-try-again-2"));
  }
  if(!matched || app.vault.getAbstractFileByPath(expectedPath)!==file ||
     lmsFileForEditor(app,originatingEditor)!==file || await app.vault.read(file)!==text)
    throw new Error(uiText("ui.the-note-was-changed-during-the-exam-please-start"));
  return text;
}
async function lmsTrashCurrentNoteSafely(app,file,originatingEditor,expectedPath,preview) {
  const text=await lmsTrashValidateNote(app,file,originatingEditor,expectedPath);
  if(!preview || text!==preview.sourceText)
    throw new Error(uiText("ui.the-contents-of-the-note-have-changed-since-the"));
  const fresh=await lmsTrashAssetPreview(app,file,text);
  const compact=p=>JSON.stringify([p.assets.map(a=>[a.path,a.stamp]),
    p.retained.map(x=>[x.path,x.reason]),p.warnings,p.signature]);
  if(compact(fresh)!==compact(preview))
    throw new Error(uiText("ui.linkages-or-attachments-have-changed-please-reopen-the-preview"));
  if(await lmsTrashValidateNote(app,file,originatingEditor,expectedPath)!==text)
    throw new Error(uiText("ui.the-content-was-changed-during-the-final-exam-please"));
  const deletionMode=preview.deletionMode||nativeDeletion(app).mode;
  // First trash the note. If this fails, absolutely no attachment is touched.
  await deleteUserFile(app,file,deletionMode);
  const outcome={trashed:[],retained:[...fresh.retained],warnings:[...fresh.warnings]};
  if(!fresh.assets.length)return outcome;
  // After the note disappears from the Vault index, inspect all OTHER notes
  // again; a changed or incomplete index must retain every remaining asset.
  let audit;
  try {audit=await lmsTrashOtherNotesAudit(app,file,fresh.assets.map(a=>a.file));}
  catch(error) {
    outcome.warnings.push(uiText("ui.the-verification-of-the-links-has-failed-2")+(error?.message||error));
    for(const asset of fresh.assets)outcome.retained.push({path:asset.path,reason:uiText("ui.failure-of-verification")});
    return outcome;
  }
  if(!audit.safe || audit.signature!==fresh.signature){
    outcome.warnings.push(uiText("ui.after-deletion-the-link-index-has-changed"));
    for(const asset of fresh.assets)outcome.retained.push({path:asset.path,reason:uiText("ui.verification-not-clear")});
    return outcome;
  }
  for(const asset of fresh.assets){
    const current=app.vault.getAbstractFileByPath(asset.path);
    if(current!==asset.file || lmsTrashFileStamp(current)!==asset.stamp || audit.usage.has(asset.path)){
      outcome.retained.push({path:asset.path,reason:uiText("ui.file-or-reference-changed-since-checking")});continue;
    }
    try {await deleteUserFile(app,current,deletionMode);outcome.trashed.push(asset.path);}
    catch(error){outcome.retained.push({path:asset.path,reason:uiText("ui.deletion-failed")});
      outcome.warnings.push(`${asset.path}: ${error?.message||error}`);}
  }
  return outcome;
}

class LmsNoteTrashConfirmModal extends Modal {
  constructor(app,file,originatingEditor){
    super(app);this.deletion=nativeDeletion(app);this.file=file;this.expectedPath=file.path;
    this.originatingEditor=originatingEditor;this.busy=false;this.preview=null;
  }
  async onOpen(){
    this.setTitle(uiText("ui.delete-note"));
    this.contentEl.empty();
    this.contentEl.createEl('p',{text:this.expectedPath,cls:'lms-trash-note-path'});
    const summary=this.contentEl.createEl('p',{text:uiText("ui.checking-linked-attachments-and-other-references")});
    const detail=this.contentEl.createEl('div',{cls:'lms-trash-note-details'});
    const error=this.contentEl.createDiv({cls:'lms-trash-note-error'});
    const footer=this.contentEl.createDiv({cls:'lms-trash-note-actions'});
    const cancel=footer.createEl('button',{text:uiText("calendar.cancel")});
    cancel.addEventListener('click',()=>{if(!this.busy)this.close();});
    const confirm=footer.createEl('button',{text:this.deletion.action,cls:'mod-warning'});
    confirm.disabled=true;
    try {
      const text=await lmsTrashValidateNote(this.app,this.file,this.originatingEditor,this.expectedPath);
      if(!this.contentEl.isConnected)return;
      const preview=await lmsTrashAssetPreview(this.app,this.file,text);
      if(!this.contentEl.isConnected)return;
      preview.deletionMode=this.deletion.mode;this.preview=preview;
      summary.setText(uiText("ui.attachment-checked-count",{count:preview.assets.length,attachment:uiText(preview.assets.length===1?"ui.single-attachment-count":"ui.multiple-attachments-count")}));
      detail.createEl('p',{text:uiText("ui.linked-files-kept-due-to-other-references", {0: (preview.retained.length)})});
      for(const asset of preview.assets)detail.createEl('div',{text:uiText("ui.delete-2")+asset.path});
      for(const kept of preview.retained)detail.createEl('div',{text:uiText("ui.keep")+kept.path+' – '+kept.reason});
      for(const warning of preview.warnings)detail.createEl('p',{text:warning});
      detail.createEl('p',{text:uiText("ui.the-attachments-are-never-deleted")+this.deletion.destination});
      confirm.disabled=false;
    }catch(e){error.setText(uiText("ui.test-failed")+(e?.message||e));}
    confirm.addEventListener('click',async()=>{
      if(this.busy || !this.preview)return;
      this.busy=true;confirm.disabled=true;cancel.disabled=true;error.setText('');
      try{
        const result=await lmsTrashCurrentNoteSafely(this.app,this.file,this.originatingEditor,this.expectedPath,this.preview);
        this.close();
        new Notice(uiText("ui.note-and-attachments-attachments-kept", {0: (result.trashed.length), 1: (this.deletion.completed), 2: (result.retained.length), 3: (result.warnings.length?uiText("ui.observe-test-instructions"):'')}),10000);
        if(result.warnings.length)console.warn('[LMS] Notiz-Papierkorb: Anhänge wurden vorsichtshalber erhalten:',result);
      }catch(e){
        const message=e?.message||String(e);error.setText(message);
        new Notice(uiText("ui.note-not-postponed")+message,8500);
      }finally {this.busy=false;confirm.disabled=false;cancel.disabled=false;}
    });
  }
  onClose(){this.contentEl.empty();}
}

class LmsNoteTagsModal extends Modal {
  constructor(app, file) {
    super(app);
    this.file = file;
    this.initial = new Map();
    this.selected = new Map();
    this.known = new Map();
    this.inlineTags = new Map();
    this.collapsed = new Set();
    this.busy = false;
  }

  onOpen() {
    this.modalEl.addClass('lms-tags-modal');
    this.setTitle(uiText("ui.edit-note-tags"));
    this.contentEl.empty();
    const fileName = this.contentEl.createDiv({ cls: 'lms-tags-file', text: this.file.basename });
    fileName.setAttribute('title', this.file.path);
    this.contentEl.createDiv({
      cls: 'lms-tags-help',
      text: uiText("ui.tags-are-saved-in-this-note-s")
    });
    const frontmatter = this.app.metadataCache.getFileCache(this.file)?.frontmatter || {};
    const parsed = lmsTagsFromProperty(frontmatter.tags);
    if (!parsed.valid) {
      this.contentEl.createDiv({ cls: 'lms-tags-error',
        text: uiText("ui.the-existing-tags-property-has-an-unsupported") });
      return;
    }
    for (const tag of parsed.tags) this.initial.set(tag.toLocaleLowerCase(), tag);
    this.selected = new Map(this.initial);
    const cache = this.app.metadataCache.getFileCache(this.file);
    for (const entry of cache?.tags || []) {
      const tag = lmsNormalizeTag(entry?.tag || '');
      if (tag) this.inlineTags.set(tag.toLocaleLowerCase(), tag);
    }
    const vaultTags = this.app.metadataCache.getTags?.() || {};
    for (const tagName of Object.keys(vaultTags)) {
      const tag = lmsNormalizeTag(tagName);
      if (tag) this.known.set(tag.toLocaleLowerCase(), tag);
    }
    for (const tag of [...this.initial.values(), ...this.inlineTags.values()]) {
      this.known.set(tag.toLocaleLowerCase(), tag);
    }

    this.summary = this.contentEl.createDiv({ cls: 'lms-tags-summary' });
    this.contentEl.createDiv({ cls: 'lms-tags-help lms-tags-inline-hint',
      text: uiText("ui.selecting-a-tag-assigns-only-that-tag") });
    const searchWrap = this.contentEl.createDiv({ cls: 'lms-tags-search' });
    this.searchInput = searchWrap.createEl('input', {
      type: 'search', cls: 'lms-tags-search-input',
      attr: { placeholder: uiText("ui.search-existing-tags"), 'aria-label': 'Tags durchsuchen' }
    });
    this.searchInput.addEventListener('input', () => this.renderTree());
    const treeActions = this.contentEl.createDiv({ cls: 'lms-tags-tree-actions' });
    const expandAll = treeActions.createEl('button', { text: uiText("ui.expand-all") });
    expandAll.addEventListener('click', () => { this.collapsed.clear(); this.renderTree(); });
    const collapseAll = treeActions.createEl('button', { text: uiText("ui.collapse-all") });
    collapseAll.addEventListener('click', () => {
      for (const key of this.branchKeys()) this.collapsed.add(key);
      this.renderTree();
    });
    this.treeHost = this.contentEl.createDiv({ cls: 'lms-tags-tree', attr: { role: 'group', 'aria-label': uiText('editor.tagHierarchy') } });
    const newWrap = this.contentEl.createDiv({ cls: 'lms-tags-new' });
    this.newInput = newWrap.createEl('input', {
      type: 'text', attr: { placeholder: uiText("ui.new-tag-e-g-photography-digital"), 'aria-label': uiText("ui.enter-a-new-day") }
    });
    this.addButton = newWrap.createEl('button', { text: uiText("ui.add-tag"), cls: 'mod-cta' });
    this.addButton.addEventListener('click', () => this.addCustomTag());
    this.newInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.addCustomTag(); }
    });
    const footer = this.contentEl.createDiv({ cls: 'lms-tags-footer' });
    const cancel = footer.createEl('button', { text: uiText("calendar.cancel") });
    cancel.addEventListener('click', () => this.close());
    this.saveButton = footer.createEl('button', { text: uiText("calendar.save"), cls: 'mod-cta' });
    this.saveButton.addEventListener('click', () => this.save());
    this.render();
    this.searchInput.focus();
  }

  onClose() { this.contentEl.empty(); }

  treeData() {
    const root = { key: '', label: '', children: new Map() };
    for (const tag of this.known.values()) {
      let parent = root;
      let path = '';
      for (const part of tag.split('/')) {
        path = path ? path + '/' + part : part;
        const key = path.toLocaleLowerCase();
        if (!parent.children.has(key)) parent.children.set(key, { key, label: part, path, children: new Map() });
        parent = parent.children.get(key);
      }
    }
    return root;
  }

  branchKeys() {
    const keys = [];
    const visit = node => {
      if (node.children.size) {
        if (node.key) keys.push(node.key);
        for (const child of node.children.values()) visit(child);
      }
    };
    visit(this.treeData());
    return keys;
  }

  dirty() {
    return this.initial.size !== this.selected.size ||
      [...this.initial.keys()].some(key => !this.selected.has(key));
  }

  render() {
    this.summary.empty();
    const count = this.summary.createDiv({ cls: 'lms-tags-summary-count',
      text: uiText("ui.in-properties", {0: (this.selected.size), 1: (this.selected.size === 1 ? 'Tag' : 'Tags')}) });
    count.setAttribute('aria-live', 'polite');
    const chips = this.summary.createDiv({ cls: 'lms-tags-chips' });
    if (!this.selected.size) chips.createSpan({ cls: 'lms-tags-muted', text: uiText("ui.no-tags-assigned-yet") });
    for (const [key, tag] of [...this.selected].sort((a,b) => a[1].localeCompare(b[1], 'de'))) {
      const chip = chips.createEl('button', { cls: 'lms-tags-chip', text: `${tag} ×`,
        attr: { 'aria-label': uiText("ui.remove-tag-2", [tag]), title: uiText("ui.remove-tag") } });
      chip.addEventListener('click', () => this.toggleTag(key, tag));
      chip.disabled = this.busy;
    }
    this.saveButton.disabled = this.busy || !this.dirty();
    this.addButton.disabled = this.busy;
    this.newInput.disabled = this.busy;
    this.renderTree();
  }

  renderTree() {
    if (!this.treeHost) return;
    this.treeHost.empty();
    const query = this.searchInput.value.trim().toLocaleLowerCase().replace(/^#/, '');
    const root = this.treeData();
    const sorted = node => [...node.children.values()].sort((a,b) => a.label.localeCompare(b.label, 'de'));
    const matches = node => !query || node.path.toLocaleLowerCase().includes(query) ||
      [...node.children.values()].some(matches);
    let shown = 0;
    const renderNode = (node, depth) => {
      if (!matches(node) || shown >= 500) return;
      shown++;
      const row = this.treeHost.createDiv({ cls: 'lms-tags-row' });
      row.style.setProperty('--lms-tag-depth', String(Math.min(depth, 8)));
      const hasChildren = node.children.size > 0;
      const expanded = Boolean(query) || !this.collapsed.has(node.key);
      if (hasChildren) {
        const disclosure = row.createEl('button', { cls: 'lms-tags-disclosure',
          text: expanded ? '▾' : '▸', attr: { 'aria-label': uiText(expanded ? 'editor.collapseTag' : 'editor.expandTag', {path: node.path}), 'aria-expanded': String(expanded) } });
        disclosure.addEventListener('click', () => {
          if (expanded) this.collapsed.add(node.key); else this.collapsed.delete(node.key);
          this.renderTree();
        });
      } else row.createSpan({ cls: 'lms-tags-disclosure-placeholder' });
      const isAssigned = this.selected.has(node.key);
      const rowButton = row.createEl('button', { cls: 'lms-tags-row-button',
        attr: { 'aria-pressed': String(isAssigned), 'aria-label': `${node.path}${isAssigned ? ', zugewiesen' : uiText("ui.not-allocated")}` } });
      if (isAssigned) rowButton.addClass('is-selected');
      rowButton.createSpan({ cls: 'lms-tags-check', text: isAssigned ? '✓' : '' });
      rowButton.createSpan({ cls: 'lms-tags-label', text: node.label });
      if (this.inlineTags.has(node.key)) rowButton.createSpan({ cls: 'lms-tags-inline-label', text: uiText("ui.in-text") });
      rowButton.addEventListener('click', () => this.toggleTag(node.key, node.path));
      rowButton.disabled = this.busy;
      if (expanded) for (const child of sorted(node)) renderNode(child, depth + 1);
    };
    for (const node of sorted(root)) renderNode(node, 0);
    if (!shown) this.treeHost.createDiv({ cls:'lms-tags-muted', text:uiText("ui.no-matching-tags") });
    if (shown >= 500) this.treeHost.createDiv({ cls:'lms-tags-muted', text:uiText("ui.more-tags-are-available-use-search-to") });
  }

  toggleTag(key, path) {
    if (this.busy) return;
    if (this.selected.has(key)) this.selected.delete(key);
    else this.selected.set(key, this.known.get(key) || path);
    this.render();
  }

  addCustomTag() {
    if (this.busy) return;
    const tag = lmsNormalizeTag(this.newInput.value);
    if (!tag) { new Notice(uiText("ui.invalid-tag-avoid-spaces-commas-and-empty")); return; }
    const key = tag.toLocaleLowerCase();
    this.known.set(key, this.known.get(key) || tag);
    this.selected.set(key, this.known.get(key));
    this.newInput.value = '';
    this.searchInput.value = '';
    let prefix = '';
    for (const part of tag.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      this.collapsed.delete(prefix.toLocaleLowerCase());
    }
    this.render();
  }

  async save() {
    if (this.busy || !this.dirty()) return;
    const added = [...this.selected].filter(([key]) => !this.initial.has(key));
    const removed = new Set([...this.initial.keys()].filter(key => !this.selected.has(key)));
    this.busy = true;
    this.render();
    try {
      if (this.app.vault.getAbstractFileByPath(this.file.path) !== this.file) {
        throw new Error(uiText("ui.the-note-is-no-longer-available-3"));
      }
      await this.app.fileManager.processFrontMatter(this.file, frontmatter => {
        const current = lmsTagsFromProperty(frontmatter.tags);
        if (!current.valid) throw new Error(uiText("ui.the-tags-property-has-been-changed-in-the-meantime"));
        const merged = new Map(current.tags.map(tag => [tag.toLocaleLowerCase(), tag]));
        for (const key of removed) merged.delete(key);
        for (const [key, tag] of added) if (!merged.has(key)) merged.set(key, tag);
        if (merged.size) frontmatter.tags = [...merged.values()];
        else delete frontmatter.tags;
      });
      new Notice(uiText("ui.note-tags-saved"));
      this.close();
    } catch (error) {
      new Notice(uiText("ui.could-not-save-tags", {0: (error?.message || error)}));
      this.busy = false;
      this.render();
    }
  }
}

// 0.19.22: Read-only Notiz-Info, independently based on the established VN
// note information UX. Count unique, resolvable LOCAL attachments from native
// Obsidian metadata. No VN reference, plugin data, markdown or file writes.
function lmsInspectNoteAttachments(app, noteFile) {
  const cache = app.metadataCache.getFileCache(noteFile);
  if (!cache) return { cacheAvailable: false, count: null, unresolved: [] };
  const seen = new Set();
  const unresolved = new Set();
  for (const kind of ['embeds', 'links']) {
    for (const entry of Array.isArray(cache[kind]) ? cache[kind] : []) {
      const raw = typeof entry?.link === 'string' ? entry.link.trim() : '';
      if (!raw || /^(?:https?:|data:|file:|obsidian:|mailto:|\/\/)/i.test(raw)) continue;
      const ref = raw.split('#', 1)[0].split('|', 1)[0];
      let target = ref.replace(/^<|>$/g, '');
      try { target = decodeURIComponent(target); } catch (_) { /* preserve raw path */ }
      let file = null;
      try { file = app.metadataCache.getFirstLinkpathDest(target, noteFile.path); }
      catch (_) { /* unresolved link */ }
      if (file instanceof TFile) {
        if (file.extension.toLowerCase() !== 'md') seen.add(file.path);
      } else if (kind === 'embeds' || /\.(?:png|jpe?g|gif|svg|webp|bmp|avif|pdf|mp3|wav|m4a|mp4|mov|webm|zip|heic)$/i.test(target)) {
        unresolved.add(raw);
      }
    }
  }
  return { cacheAvailable: true, count: seen.size, unresolved: [...unresolved] };
}

class LmsYoutubeEmbedModal extends Modal {
  constructor(app, view, noteFile, mode, lineNumber, sourceSnapshot, sourceDoc, applyChange, webLink = null) {
    super(app);
    this.view=view;
    this.noteFile=noteFile;
    this.mode=mode; // insert, convert standalone link, or edit existing native embed
    this.lineNumber=lineNumber;
    this.sourceSnapshot=sourceSnapshot;
    this.sourceDoc=sourceDoc;
    this.applyChange=applyChange;
    this.webLink=webLink;
    this.initial=webLink ? {...lmsYoutubeUrl(webLink.url), url:webLink.url}
      : mode==='insert' ? null : lmsYoutubeLineSource(sourceSnapshot);
  }
  onOpen() {
    this.setTitle(this.mode==='edit' ? uiText("ui.editing-youtube-video") : uiText("ui.embedding-youtube-video"));
    this.contentEl.empty();
    this.contentEl.createEl('p',{text:uiText("ui.insert-a-youtube-link-obsidian-displays-it")});
    let url=this.initial?.url || '';
    let start=String(this.initial?.start||'');
    const urlSetting=new Setting(this.contentEl).setName(uiText("ui.youtube-link")).addText(t=>{
      t.setPlaceholder('https://www.youtube.com/watch?v=…')
        .setValue(url).onChange(v=>{url=v;});
      t.inputEl.style.width='100%';
      this.urlInput=t;
    });
    urlSetting.settingEl.addClass('lms-youtube-url');
    new Setting(this.contentEl).setName(uiText("ui.start-time-optional"))
      .setDesc(uiText("ui.enter-seconds-or-a-time-such-as"))
      .addText(t=>t.setPlaceholder('0').setValue(start).onChange(v=>{start=v;}));
    const error=this.contentEl.createEl('p',{cls:'lms-youtube-error'});
    const actions=this.contentEl.createDiv({cls:'lms-table-modal-actions'});
    actions.createEl('button',{text:uiText("calendar.cancel")}).addEventListener('click',()=>this.close());
    const save=actions.createEl('button',{text:this.mode==='edit'?uiText("ui.save-changes"):uiText("ui.embedding-video"),cls:'mod-cta'});
    save.addEventListener('click',()=>{
      const video=lmsYoutubeUrl(url);
      if (!video) {error.setText(uiText("ui.enter-a-valid-youtube-video-link"));return;}
      // An explicit time wins over the time embedded in the pasted URL.
      const time=start.trim()==='' ? video.start : lmsYoutubeSeconds(start);
      if (time===null) {error.setText(uiText("ui.invalid-start-time"));return;}
      const markdown=lmsYoutubeMarkdown(video.id,time);
      if (!markdown) {error.setText(uiText("ui.could-not-process-the-youtube-link"));return;}
      const doc=this.view?.state?.doc;
      if (!doc || doc!==this.sourceDoc || this.view.destroyed || this.view.state.readOnly ||
          lmsFileForEditor(this.app,this.view)?.path!==this.noteFile.path) {
        error.setText(uiText("ui.the-note-changed-open-it-again"));return;
      }
      let change;
      if (this.mode==='insert') {
        const block=this.lineNumber>0 ? markdownBlockRange(this.view,this.lineNumber) : null;
        if (block && (!this.insertAnchor || block.first!==this.insertAnchor.first ||
            block.last!==this.insertAnchor.last || block.kind!==this.insertAnchor.kind)) {
          error.setText(uiText("ui.the-insertion-point-is-no-longer-valid"));return;
        }
        if (this.lineNumber>0 && !block) {error.setText(uiText("ui.cannot-insert-here"));return;}
        change=lmsTableInsertAfterChange(this.view,block,markdown);
      } else if (this.webLink) {
        const from = doc.line(this.lineNumber).from;
        const to = doc.line(this.webLink.last).to;
        change = {from, to, insert:markdown};
      } else {
        const latest=lmsYoutubeLineSource(this.sourceSnapshot);
        if (!latest || latest.embedded!==(this.mode==='edit')) {
          error.setText(uiText("ui.the-original-youtube-block-is-no-longer"));return;
        }
        change=lmsYoutubeEditChange(this.view,this.lineNumber,this.sourceSnapshot,markdown);
      }
      if (!change) {error.setText(uiText("ui.cannot-insert-the-youtube-block-here"));return;}
      this.applyChange(change);
      this.close();
    });
    this.urlInput?.inputEl?.focus();
  }
}

class LmsWebCardModal extends Modal {
  constructor(app, cmView, noteFile, lineNumber, sourceSnapshot, original = null, applyChange = null) {
    super(app);
    this.cmView=cmView;
    this.noteFile=noteFile;
    this.lineNumber=lineNumber;
    this.snapshot=sourceSnapshot;
    this.applyChange=applyChange;
    const link=original || lmsWebInlineData(sourceSnapshot);
    this.fromYoutubeEmbed=link.fromYoutubeEmbed;
    this.display=link.display;
    this.isCard=Boolean(link.info);
    this.details={url:link.url, title:link.title || new URL(link.url).hostname,
      description:link.description || '', image:link.image || ''};
    this.remoteImage='';
  }
  onOpen() {
    this.modalEl.addClass('lms-web-modal');
    this.setTitle(this.fromYoutubeEmbed ? uiText('weblink.convertYoutube') : uiText('weblink.edit'));
    const root=this.contentEl;
    root.empty();
    root.addClass('lms-web-dialog');
    addWeblinkDisplay(root,uiText,this.display,value=>{this.display=value;});
    const addressSetting=new Setting(root).setName(uiText("ui.web-address-2")).addText(field=>{
      field.setValue(this.details.url).onChange(value=>{
        this.details.url=value;
        this.remoteImage='';
      });
      field.inputEl.inputMode='url';
      field.inputEl.setAttribute('aria-label',uiText("ui.web-address-2"));
    });
    addressSetting.settingEl.addClass('lms-web-field');
    const titleSetting=new Setting(root).setName(uiText("calendar.eventTitle")).addText(t=> {
      t.setValue(this.details.title).onChange(v=>this.details.title=v);
      t.inputEl.setAttribute('aria-label',uiText("calendar.eventTitle"));
      this.titleInput=t;
    });
    titleSetting.settingEl.addClass('lms-web-field');
    const descriptionSetting=new Setting(root).setName(uiText("calendar.description")).addTextArea(t=> {
      t.setValue(this.details.description).onChange(v=>this.details.description=v);
      t.inputEl.rows=3;
      t.inputEl.setAttribute('aria-label',uiText("calendar.description"));
      this.descInput=t;
    });
    descriptionSetting.settingEl.addClass('lms-web-field');
    const fetchRow=root.createDiv({cls:'lms-web-actions'});
    this.fetchButton=fetchRow.createEl('button',{text:uiText("ui.load-website-details"),cls:'lms-web-secondary-action'});
    this.fetchButton.addEventListener('click',async()=>{
      this.fetchButton.disabled=true;
      try {
        const url=lmsWebSourceUrl(this.details.url);
        if (!url) throw new Error(uiText("ui.invalid-web-address"));
        const address=this.details.url;
        const metadata=await lmsWebMetadata(url);
        if (this.details.url !== address) return;
        if (metadata.title) { this.details.title=metadata.title; this.titleInput.setValue(metadata.title); }
        if (metadata.description) { this.details.description=metadata.description; this.descInput.setValue(metadata.description); }
        this.remoteImage=metadata.image;
        this.previewStatus.setText(metadata.image ? uiText("ui.thumbnail-found-it-will-load-when-you") : uiText("ui.no-thumbnail-found-map-without-image-possible"));
      } catch(e) {
        this.previewStatus.setText(uiText("ui.retrieval-not-possible")+(e?.message||String(e))+uiText("ui.manual-input-remains-possible"));
      } finally { this.fetchButton.disabled=false; }
    });
    this.previewStatus=root.createEl('p',{cls:'lms-web-hint',text:uiText("ui.optional-fetch-metadata-once-when-requested")});
    if (!this.details.image) {
      const imageRow=new Setting(root).setName(uiText("ui.save-the-detected-thumbnail-locally"))
        .setDesc(uiText("ui.uses-the-obsidian-attachment-folder-configured-for"))
        .addToggle(t=>t.setValue(true).onChange(v=>this.includeImage=v));
      this.includeImage=true;
    }
    const buttons=root.createDiv({cls:'lms-web-actions lms-web-footer'});
    buttons.createEl('button',{text:uiText("calendar.cancel"),cls:'lms-web-secondary-action'}).addEventListener('click',()=>this.close());
    const save=buttons.createEl('button',{text:uiText("ui.save-changes"),cls:'mod-cta'});
    save.addEventListener('click',async()=>{
      save.disabled=true;
      let created=null;
      try {
        const doc=this.cmView.state.doc;
        const at=this.lineNumber;
        if (at<1 || at>doc.lines || !(this.app.vault.getAbstractFileByPath(this.noteFile.path) instanceof TFile) ||
            lmsFileForEditor(this.app,this.cmView)?.path !== this.noteFile.path)
          throw new Error(uiText("ui.the-original-note-is-no-longer-open-in-this"));
        const current=this.isCard
          ? lmsWebCardData(this.cmView,at) : lmsWebInlineData(doc.line(at).text);
        const originalNow=this.isCard
          ? current && doc.sliceString(doc.line(current.info.first).from,doc.line(current.info.last).to)
          : doc.line(at).text;
        if (originalNow !== this.snapshot) throw new Error(uiText("ui.the-link-has-since-been-changed-please-reopen"));
        let image=this.details.image;
        const address=lmsWebSourceUrl(this.details.url);
        if (!address) throw new Error(uiText("ui.invalid-web-address"));
        const values={...this.details,url:address};
        const display=this.display;
        if (display === 'card' && !image && this.remoteImage && this.includeImage) {
          try {
            created=await lmsWebSaveThumbnail(this.app,this.noteFile,this.remoteImage);
            image=created.markdown;
          } catch (imageError) {
            // An unavailable, unsafe or too-large image must not prevent the
            // user from converting a perfectly valid Web link into a card.
            new Notice(uiText("ui.preview-image-not-saved-the-card-is") +
              (imageError?.message||String(imageError)));
          }
        }
        // Fetching the image takes time: check again before the document edit.
        const after=this.cmView.state.doc;
        const latest=this.isCard ? lmsWebCardData(this.cmView,at) : null;
        const afterText=this.isCard
          ? latest && after.sliceString(after.line(latest.info.first).from,after.line(latest.info.last).to)
          : at<=after.lines ? after.line(at).text : null;
        if (after !== doc || afterText !== this.snapshot || this.cmView.state.readOnly ||
            lmsFileForEditor(this.app,this.cmView)?.path !== this.noteFile.path)
          throw new Error(uiText("ui.the-note-has-changed-during-loading-no-card-inserted"));
        let replacement=display === 'card' ? lmsWebCardMarkdown(values,image,true) : lmsWebInlineMarkdown(values);
        if (replacement && display === 'inline' && image) replacement += '\n\n' + image;
        if (!replacement) throw new Error(uiText("ui.invalid-web-address"));
        const from=after.line(at).from;
        const to=this.isCard ? after.line(latest.info.last).to : after.line(at).to;
        const change={from,to,insert:replacement};
        if (this.applyChange) this.applyChange(change);
        else this.cmView.dispatch({changes:change,
          scrollIntoView:false,userEvent:'input.lms-web-card'});
        created=null; // Successfully referenced from the new Markdown.
        this.close();
      } catch(e) {
        if (created?.file) try { await this.app.vault.delete(created.file); } catch (_) {}
        new Notice(uiText("ui.web-map-not-saved")+(e?.message||String(e)));
      } finally {save.disabled=false;}
    });
  }
}

class LmsNoteInformationModal extends Modal {
  constructor(app, notePath) {
    super(app);
    this.notePath = notePath;
  }
  onOpen() {
    this.modalEl.addClass('lms-note-info-modal');
    this.containerEl.addClass('lms-note-info-container');
    this.setTitle(uiText("ui.note-information"));
    const file = this.app.vault.getAbstractFileByPath(this.notePath);
    const content = this.contentEl;
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
      content.createEl('p', { cls: 'lms-note-info-hint', text: uiText("ui.this-note-is-no-longer-available") });
    } else {
      const details = content.createDiv({ cls: 'lms-note-info-details' });
      const field = (label, value) => {
        const line = details.createDiv({ cls: 'lms-note-info-field' });
        line.createDiv({ cls: 'lms-note-info-label', text: label });
        line.createDiv({ cls: 'lms-note-info-value', text: String(value) });
      };
      field(uiText("ui.note"), file.basename);
      const pathRow = details.createDiv({ cls: 'lms-note-info-field' });
      pathRow.createDiv({ cls: 'lms-note-info-label', text: uiText("ui.note-location") });
      const pathLine = pathRow.createDiv({ cls: 'lms-note-info-path-line' });
      pathLine.createDiv({ cls: 'lms-note-info-value', text: file.path });
      const copy = pathLine.createEl('button', {
        cls: 'lms-note-info-copy', text: uiText("ui.copy-path"), attr: { type: 'button', 'aria-label': uiText("ui.copy-note-path") }
      });
      copy.addEventListener('click', async () => {
        try {
          if (!navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
          await navigator.clipboard.writeText(file.path);
          new Notice(uiText("ui.note-path-copied"));
        } catch (_) { new Notice(uiText("ui.could-not-copy-note-path")); }
      });
      try {
        const inventory = lmsInspectNoteAttachments(this.app, file);
        field(uiText("ui.recognised-annexes"), inventory.cacheAvailable ? String(inventory.count) : uiText("ui.not-yet-determinable"));
        if (!inventory.cacheAvailable || inventory.unresolved.length) {
          details.createEl('p', { cls: 'lms-note-info-hint', text: inventory.cacheAvailable
            ? uiText("ui.linkage-cannot-be-resolved-the-number-displayed", {0: (inventory.unresolved.length), 1: (inventory.unresolved.length === 1 ? ' konnte' : 'en konnten')})
            : uiText("ui.obsidian-s-link-information-is-not-yet") });
        }
      } catch (_) {
        field(uiText("ui.recognised-annexes"), uiText("ui.not-available-yet"));
        details.createEl('p', { cls: 'lms-note-info-hint', text: uiText("ui.could-not-check-attachments-right-now") });
      }
    }
    const actions = content.createDiv({ cls: 'lms-note-info-actions' });
    const close = actions.createEl('button', { text: uiText("dialog.close"), cls: 'mod-cta', attr: { type: 'button' } });
    close.addEventListener('click', () => this.close());
  }
  onClose() { this.contentEl.empty(); }
}

// 0.19.20: File information is read from Obsidian's native vault metadata.
// Never persist this in markdown or plugin settings: filenames, dimensions,
// and sizes may change independently of the image embed.
function lmsImageMetadataSource(app, sourceFile, image) {
  if (!app || !image?.target) return null;
  const target = String(image.target).trim();
  const external = /^(?:https?:)?\/\//i.test(target) || /^data:/i.test(target);
  let file = null;
  if (!external && sourceFile?.path) {
    // Preserve Obsidian's native link resolution (short links, nested paths,
    // ambiguous filenames). A split pane must use its OWN note, not the active note.
    const candidates = [target];
    try {
      const decoded = decodeURIComponent(target);
      if (decoded !== target) candidates.push(decoded);
    } catch (_) {}
    for (const link of candidates) {
      try { file = app.metadataCache.getFirstLinkpathDest(link, sourceFile.path); }
      catch (_) { file = null; }
      if (file?.stat && file?.extension) break;
      file = null;
    }
  }
  return { target, file, external };
}

function lmsAddImageCoverMenuItem(app,menu,note,image,currentNote=()=>note) {
  const getNavigator=()=>app?.plugins?.plugins?.['pkm-suite']?.getModule?.('visual-navigator') || app?.plugins?.plugins?.['visual-navigator'];
  const navigator=getNavigator();
  const file=note&&lmsImageMetadataSource(app,note,image)?.file;
  if(!(note instanceof TFile)||!(file instanceof TFile)||typeof navigator?.setNoteCoverFromImage!=='function')return false;
  const notePath=note.path,imagePath=file.path;
  menu.addItem(item=>item.setTitle(uiText("ui.use-as-note-cover-image")).setIcon('image-plus').onClick(async()=>{
    try {
      if(getNavigator()!==navigator)throw Error(uiText("ui.the-preview-function-is-no-longer-active"));
      if(currentNote()!==note||app.vault.getAbstractFileByPath(notePath)!==note||lmsImageMetadataSource(app,note,image)?.file!==file)
        throw Error(uiText("ui.note-or-image-has-changed-since-opening-the-menu"));
      await navigator.setNoteCoverFromImage(notePath,imagePath);
      new Notice(uiText("ui.cover-image-set-for-this-note"));
    }catch(error){new Notice(uiText("ui.preview-image-could-not-be-specified")+error.message,8000);}
  }));
  return true;
}
function lmsReadingGridSource(app,note,gallery,owner) {
  const views=[];app.workspace.iterateAllLeaves(leaf=>{if(leaf.view?.file===note)views.push(leaf.view);});
  if(views.length!==1||views[0].getMode?.()!=='preview'||views[0].dirty||typeof app.vault.process!=='function')return null;
  const native=views[0],raw=native.getViewData?.();if(typeof raw!=='string')return null;
  const normalize=target=>{try{target=decodeURIComponent(target);}catch(_){}return lmsImageMetadataSource(app,note,{target})?.file?.path||target;};
  const targets=lmsGridDomImageNodes(gallery).map(node=>normalize(node.getAttribute('src')||''));
  const view={state:EditorState.create({doc:raw})},matches=[];
  for(let line=1;line<=view.state.doc.lines;line++)if(/^\s*>\s*\[!LMS-GRID(?:[|\]])/i.test(view.state.doc.line(line).text)){
    const data=lmsGridItems(view,line);if(data&&data.images.length===targets.length&&data.images.every((item,index)=>normalize(lmsGridImageSource(item).target)===targets[index]))matches.push(line);
  }
  if(matches.length!==1)return null;
  const apply=async change=>{await app.vault.process(note,current=>{if(current!==raw||native.file!==note||native.getMode?.()!=='preview'||native.dirty||!gallery.isConnected||owner?.readingCoverDisposed)throw Error(uiText("ui.the-note-changed-open-it-again"));return current.slice(0,change.from)+change.insert+current.slice(change.to);});};apply.persisted=true;
  return{view,marker:matches[0],apply};
}

// A pointer gesture works even when native image dragging is suppressed by
// an embed/widget or platform. Clicks still reach the existing image viewer.
function lmsInstallImageGridPointer(host, createContext) {
  const doc=host.ownerDocument,win=doc.defaultView;let gesture=null,marker=null,dead=false,suppress=false,timer=0;
  const hide=()=>{marker?.remove();marker=null;};
  const clear=()=>{gesture=null;hide();doc.removeEventListener('pointermove',move,true);doc.removeEventListener('pointerup',up,true);doc.removeEventListener('pointercancel',cancel,true);win.removeEventListener('keydown',key,true);win.removeEventListener('blur',blur);doc.removeEventListener('dragstart',native,true);};
  const stopSuppress=()=>{suppress=false;win.clearTimeout(timer);doc.removeEventListener('click',click,true);};
  const suppressClick=()=>{stopSuppress();suppress=true;doc.addEventListener('click',click,true);timer=win.setTimeout(stopSuppress,500);};
  function click(event){if(suppress){stopSuppress();event.preventDefault();event.stopImmediatePropagation();}}
  function native(event){if(gesture){event.preventDefault();event.stopImmediatePropagation();}}
  function cancel(event){if(gesture){gesture.cancelled=true;hide();if(event?.type==='pointercancel'){suppressClick();clear();}}}
  function blur(){if(gesture?.moved)suppressClick();clear();}
  function key(event){if(event.key==='Escape'&&gesture){cancel();event.preventDefault();event.stopImmediatePropagation();}}
  function destination(event){const target=doc.elementFromPoint(event.clientX,event.clientY);return gesture.context.destination(target,event.clientX,event.clientY);}
  function move(event){
    if(!gesture||event.pointerId!==gesture.id)return;
    if(event.buttons!==1){blur();return;}
    if(!gesture.context.current()){cancel();return;}
    if(!gesture.moved&&Math.hypot(event.clientX-gesture.x,event.clientY-gesture.y)<5)return;
    gesture.moved=true;event.preventDefault();event.stopImmediatePropagation();
    if(gesture.cancelled)return;
    const dest=destination(event);hide();if(!dest)return;
    marker=doc.createElement('div');marker.className='lms-grid-drag-insert-line';marker.setAttribute('aria-hidden','true');
    lmsDrawGridDragLine(marker,dest);doc.body.append(marker);
  }
  function up(event){
    if(!gesture||event.pointerId!==gesture.id)return;
    const state=gesture;let change=null;
    if(state.moved&&!state.cancelled&&state.context.current()){
      const dest=destination(event);
      const source={...state.context.source,all:state.all||event.shiftKey};
      if(dest)change=lmsGridDragChange(state.context.view,source,dest);
    }
    if(state.moved||state.cancelled){suppressClick();event.preventDefault();event.stopImmediatePropagation();}
    clear();if(change)Promise.resolve().then(()=>state.context.apply(change)).catch(error=>new Notice(uiText("ui.could-not-move-the-image")+error.message,8000));
  }
  function down(event){
    if(dead||event.defaultPrevented||event.button!==0||event.pointerType==='touch'||event.altKey||event.ctrlKey||event.metaKey||!event.target?.closest?.('.image-embed')||event.target.closest('.image-resize-corner,.edit-block-button,button,a,.lms-grid-caption'))return;
    const context=createContext(event);if(!context||(event.shiftKey&&context.source.kind!=='grid'))return;
    clear();gesture={context,id:event.pointerId,x:event.clientX,y:event.clientY,moved:false,cancelled:false,all:event.shiftKey};
    // Suppress compatibility mousedown: the old grid viewer otherwise opens
    // before a drag threshold can be reached. A simple click remains a click.
    event.preventDefault();event.stopImmediatePropagation();
    doc.addEventListener('pointermove',move,true);doc.addEventListener('pointerup',up,true);doc.addEventListener('pointercancel',cancel,true);win.addEventListener('keydown',key,true);win.addEventListener('blur',blur);doc.addEventListener('dragstart',native,true);
  }
  host.addEventListener('pointerdown',down,true);
  return{dispose(){dead=true;clear();stopSuppress();host.removeEventListener('pointerdown',down,true);}};
}

function lmsReadingImageGridContext(app,note,element,context,owner,event) {
  const root=element.closest('.markdown-preview-view');if(!root||owner?.readingCoverDisposed)return null;
  const views=[];app.workspace.iterateAllLeaves(leaf=>{if(leaf.view?.file===note)views.push(leaf.view);});
  if(views.length!==1||views[0].getMode?.()!=='preview'||views[0].dirty||!views[0].containerEl.contains(root))return null;
  const native=views[0],raw=native.getViewData?.();if(typeof raw!=='string'||typeof app.vault.process!=='function')return null;
  const view={state:EditorState.create({doc:raw}),dom:root},path=note.path;
  const normalize=target=>{try{target=decodeURIComponent(target);}catch(_){}return lmsImageMetadataSource(app,note,{target})?.file?.path||target;};
  const markerAt=gallery=>{
    const targets=lmsGridDomImageNodes(gallery).map(n=>normalize(n.getAttribute('src')||'')),matches=[];
    for(let n=1;n<=view.state.doc.lines;n++)if(/^\s*>\s*\[!LMS-GRID(?:[|\]])/i.test(view.state.doc.line(n).text)){
      const data=lmsGridItems(view,n);if(data&&data.images.length===targets.length&&data.images.every((item,i)=>normalize(lmsGridImageSource(item).target)===targets[i]))matches.push(n);
    }
    return matches.length===1?matches[0]:null;
  };
  const image=event.target.closest('.image-embed'),gallery=image?.closest('.callout[data-callout="lms-grid"]');if(!image||!root.contains(image)||image.closest('.markdown-embed'))return null;
  let source;
  if(gallery){const marker=markerAt(gallery),index=lmsGridDomImageIndex(gallery,image);if(marker==null||index<0)return null;source={kind:'grid',marker,index};}
  else{
    const target=normalize(image.getAttribute('src')||''),section=context.getSectionInfo?.(image),matches=[];
    for(let n=1;n<=view.state.doc.lines;n++){if(section&&(n<section.lineStart+1||n>section.lineEnd+1))continue;const item=lmsGridImageSource(view.state.doc.line(n).text);if(item&&normalize(item.target)===target)matches.push(n);}
    if(matches.length!==1)return null;source={kind:'standalone',line:matches[0]};
  }
  const current=()=>!owner?.readingCoverDisposed&&root.isConnected&&element.isConnected&&note.path===path&&app.vault.getAbstractFileByPath(path)===note&&native.file===note&&native.getMode?.()==='preview'&&!native.dirty&&native.getViewData?.()===raw;
  const reading={markerAt,sectionInfo:section=>context.getSectionInfo?.(section)};
  return{view,source,current,destination:(target,x,y)=>lmsGridDragInternalDestination(view,source,target,x,y,reading),apply:async change=>{if(!current())throw Error(uiText("ui.the-note-has-since-been-changed"));await app.vault.process(note,text=>{if(text!==raw||!current())throw Error(uiText("ui.the-note-has-since-been-changed"));return view.state.update({changes:change.changes||change}).state.doc.toString();});}};
}

function lmsInstallReadingCoverMenu(app,element,context,owner) {
  if(owner?.readingCoverDisposed||typeof MarkdownRenderChild!=='function'||typeof context?.addChild!=='function')return;
  const note=app.vault.getAbstractFileByPath(context.sourcePath);
  if(!(note instanceof TFile)||note.extension!=='md')return;
  class CoverMenu extends MarkdownRenderChild {
    onload(){if(owner?.readingCoverDisposed)return;this.imageGridPointer=lmsInstallImageGridPointer(this.containerEl,event=>lmsReadingImageGridContext(app,note,this.containerEl,context,owner,event));this.registerDomEvent(this.containerEl,'contextmenu',event=>{
      const target=event.target;if(event.defaultPrevented||target?.nodeType!==1)return;
      const imageEl=target.closest('img,.internal-embed[src]');if(!imageEl||!this.containerEl.contains(imageEl)||imageEl.closest('.markdown-embed, .markdown-source-view'))return;
      const gallery=imageEl.closest('.callout[data-callout="lms-grid"]');if(!imageEl.matches('img')&&!gallery)return;
      const link=imageEl.closest('.internal-embed')?.getAttribute('src');if(!link)return;
      const image={target:link},menu=new Menu();
      const cover=lmsAddImageCoverMenuItem(app,menu,note,image,()=>!owner?.readingCoverDisposed&&this.containerEl.isConnected?note:null);
      const grid=gallery&&lmsReadingGridSource(app,note,gallery,owner),index=gallery?lmsGridDomImageIndex(gallery,imageEl):-1;
      if(!cover&&!grid)return;
      if(grid&&index>=0)menu.addItem(item=>item.setTitle(uiText("ui.remove-image-from-grid")).setIcon('trash-2').onClick(()=>new LmsGridRemoveImageModal(app,note,grid.view,grid.marker,index,grid.apply,owner).open()));
      event.preventDefault();event.stopImmediatePropagation();menu.setUseNativeMenu(false);
      menu.addItem(item=>item.setTitle(uiText("ui.image-information")).setIcon('info').onClick(()=>new LmsImageInformationModal(app,note,image).open()));
      const file=lmsImageMetadataSource(app,note,image)?.file;
      if(file)menu.addItem(item=>item.setTitle(uiText("ui.download-image")).setIcon('download').onClick(()=>lmsDownloadResolvedAttachment(app,file)));
      menu.showAtMouseEvent(event);
    },true);}
  }
  const child=new CoverMenu(element);
  child.onunload=()=>{child.imageGridPointer?.dispose();owner?.readingCoverMenus?.delete(child);};
  if(owner)(owner.readingCoverMenus ||= new Set()).add(child);
  context.addChild(child);
}

function lmsInstallPdfWidths(element,context,owner) {
  if(owner.pdfWidthsDisposed||typeof MarkdownRenderChild!=='function'||!context?.addChild||
      !(element.matches?.('.pdf-embed,.internal-embed[src*=".pdf" i]')||element.querySelector?.('.pdf-embed,.internal-embed[src*=".pdf" i]')))return;
  const app=owner.app,file=app.vault.getAbstractFileByPath(context.sourcePath);
  if(!(file instanceof TFile)||file.extension!=='md')return;
  class PdfWidths extends MarkdownRenderChild {
    onload(){
      this.dead=false;this.managed=new Set();this.frame=0;
      this.sidebars=new lmsPdfWidth.PdfSidebars(element);
      this.win=element.ownerDocument.defaultView;
      this.observer=new this.win.MutationObserver(()=>this.schedule());
      this.observer.observe(element,{childList:true,subtree:true,attributes:true,attributeFilter:['class','src']});
      this.schedule();
    }
    schedule(){if(!this.dead&&!this.frame)this.frame=this.win.requestAnimationFrame(()=>{this.frame=0;void this.refresh();});}
    async refresh(){
      const generation=(this.generation||0)+1;this.generation=generation;
      try{
        // This render child belongs to one immutable rendered note section.
        // Native PDF toolbar/page mutations must not repeatedly read the note.
        const source=await (this.sourcePromise ||= app.vault.cachedRead(file));
        if(this.dead||owner.pdfWidthsDisposed||generation!==this.generation||!element.isConnected||app.vault.getAbstractFileByPath(file.path)!==file)return;
        const current=lmsPdfWidth.renderReading(element,context,source,path=>app.metadataCache?.getFirstLinkpathDest?.(path,context.sourcePath)?.path||path);
        for(const old of this.managed)if(!current.has(old))lmsPdfWidth.apply(old,'native');
        this.managed=current;
      }catch(_){/* Native PDF rendering remains available if source lookup fails. */}
    }
    onunload(){this.sidebars?.destroy();this.dead=true;this.observer?.disconnect();if(this.frame)this.win.cancelAnimationFrame(this.frame);for(const pdf of this.managed||[])lmsPdfWidth.apply(pdf,'native');owner.pdfWidthChildren?.delete(this);}
  }
  const child=new PdfWidths(element);(owner.pdfWidthChildren ||= new Set()).add(child);context.addChild(child);
}

function lmsImageSizeText(size) {
  if (!Number.isFinite(size) || size < 0) return uiText("ui.not-available");
  const bytes = `${new Intl.NumberFormat('de-DE').format(size)} Bytes`;
  if (size < 1000) return bytes;
  const unit = size >= 1000000 ? 'MB' : 'kB';
  const amount = size >= 1000000 ? size / 1000000 : size / 1000;
  return `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(amount)} ${unit} (${bytes})`;
}

function lmsImageFormatName(extension) {
  const formats = {
    jpg:'JPEG', jpeg:'JPEG', png:'PNG', gif:'GIF', webp:'WebP',
    avif:'AVIF', svg:'SVG', bmp:'BMP', tif:'TIFF', tiff:'TIFF',
    heic:'HEIC', heif:'HEIF', ico:'ICO'
  };
  return formats[String(extension || '').toLowerCase()] ||
    (extension ? String(extension).toUpperCase() : 'Unbekannt');
}

// Explicit image actions reuse native rename/link updates and the existing
// reference/ownership audit. External filesystem changes are never guessed.
async function lmsRenameImageFromInformation(app,note,source,expectedNotePath,expectedImagePath) {
  const file=source?.file;
  if(!(note instanceof TFile)||!(file instanceof TFile)||note.path!==expectedNotePath||file.path!==expectedImagePath||
     app.vault.getAbstractFileByPath(expectedNotePath)!==note||app.vault.getAbstractFileByPath(expectedImagePath)!==file||
     typeof app.fileManager?.promptForFileRename!=='function')throw Error(uiText("ui.note-or-image-is-no-longer-available-unchanged-please"));
  const views=[];app.workspace?.iterateAllLeaves?.(leaf=>{if(leaf.view?.file===note&&(leaf.view.dirty||leaf.view.savePromise))views.push(leaf.view);});
  if(views.length>1)throw Error(uiText("ui.the-note-has-several-unstored-views-please-save-first"));
  if(views.length)await views[0].save();
  if(note.path!==expectedNotePath||file.path!==expectedImagePath||app.vault.getAbstractFileByPath(expectedImagePath)!==file)throw Error(uiText("ui.image-or-note-has-since-been-changed"));
  await app.fileManager.promptForFileRename(file);
}
async function lmsGridImageTrashPreview(app,note,file,after) {
  const blocked=reason=>({allowed:false,reason});
  if(!(file instanceof TFile)||!lmsTrashLocalAssetOwnership(app,note.path,file.path))return blocked(uiText("ui.the-file-is-not-uniquely-associated-with-this-note"));
  const cover=lmsTrashStoredCover(after);if(cover.uncertain)return blocked(uiText("ui.note-references-are-not-fully-verifiable"));
  for(const raw of [...lmsTrashReferenceTokens(after),...(cover.value?[cover.value]:[])]){
    const resolved=lmsTrashResolveLink(app,note,raw),target=lmsTrashTargetFromLink(raw);
    if(resolved===file||(!resolved&&target?.split('/').pop()?.normalize('NFC').toLocaleLowerCase()===file.name.normalize('NFC').toLocaleLowerCase()))return blocked(uiText("ui.the-image-is-still-used-elsewhere-in-this-note"));
  }
  const audit=await lmsTrashOtherNotesAudit(app,note,[file]);
  if(!audit.safe)return blocked(audit.reason);
  if(audit.usage.has(file.path))return blocked(uiText("ui.the-image-file-is-still-used-in-another-note"));
  return{allowed:true,reason:'',stamp:lmsTrashFileStamp(file),signature:audit.signature,path:file.path};
}
class LmsGridRemoveImageModal extends Modal {
  constructor(app,note,view,marker,index,applyChange,owner=lmsPluginInstance){
    super(app);this.deletion=nativeDeletion(app);this.note=note;this.notePath=note.path;this.view=view;this.sourceDoc=view.state.doc;this.initialDisk=app.vault.read(note).then(text=>({text}),error=>({error}));this.change=lmsGridAction(view,marker,'remove',index);this.applyChange=applyChange;this.owner=owner;this.active=false;this.busy=false;
    const item=lmsGridItems(view,marker)?.images[index];this.source=lmsImageMetadataSource(app,note,item&&lmsGridImageSource(item));
    this.after=this.change?this.sourceDoc.toString().slice(0,this.change.from)+this.change.insert+this.sourceDoc.toString().slice(this.change.to):null;this.persisted=applyChange.persisted===true;
  }
  unchanged(){return this.active&&this.change&&this.view.state.doc===this.sourceDoc&&this.note.path===this.notePath&&this.app.vault.getAbstractFileByPath(this.notePath)===this.note&&(!this.owner||this.owner._loaded!==false);}
  onOpen(){
    this.active=true;this.modalEl.addClass('lms-image-remove-modal');this.setTitle(uiText("ui.remove-image-from-grid-2"));
    const body=this.contentEl;body.createEl('p',{text:uiText("ui.the-image-reference-and-description-are-removed")});
    body.createEl('p',{text:this.source?.file?.path||this.source?.target||uiText("ui.image-reference")});
    const option=body.createEl('label',{cls:'lms-image-remove-option'});this.trash=option.createEl('input',{type:'checkbox'});this.trash.disabled=true;
    option.createSpan({text:uiText("ui.delete-image-file-additionally")+(this.deletion.mode==='none'?uiText("ui.final-date"):this.deletion.mode==='system'?uiText("ui.system-waste-paper-basket"):uiText("ui.obsidian-paper-basket"))+')'});
    this.hint=body.createEl('p',{cls:'lms-image-remove-hint',text:uiText("ui.checking-file-references")});
    this.status=body.createDiv({attr:{role:'alert'}});
    const actions=body.createDiv({cls:'lms-image-remove-actions'});actions.createEl('button',{text:uiText("calendar.cancel")}).onclick=()=>{if(!this.busy)this.close();};
    this.confirm=actions.createEl('button',{text:uiText("ui.remove-from-grid"),cls:'mod-cta'});this.confirm.onclick=()=>void this.apply();
    void this.inspect();
  }
  async inspect(){try{const preview=this.after!==null?await lmsGridImageTrashPreview(this.app,this.note,this.source?.file,this.after):null;if(!this.active)return;this.preview=preview;this.trash.disabled=!preview?.allowed;this.hint.setText(preview?.allowed?uiText("ui.only-if-the-image-file-is-no"):uiText("ui.the-image-file-is-retained")+(preview?.reason||uiText("ui.the-source-is-not-available")));}catch(error){if(this.active)this.hint.setText(uiText("ui.the-image-file-is-retained-2")+error.message);}}
  async apply(){
    if(this.busy)return;this.busy=true;this.confirm.disabled=true;let removed=false;
    try{
      if(!this.unchanged())throw Error(uiText("ui.the-note-changed-open-the-menu-again"));
      const initial=await this.initialDisk;if(initial.error)throw initial.error;const current=await this.app.vault.read(this.note);if(current!==initial.text&&current!==this.sourceDoc.toString())throw Error(uiText("ui.the-saved-note-has-since-been-changed-please-open"));
      const physical=this.trash.checked,file=this.source?.file,preview=this.preview;
      if(physical){await this.owner?.suiteAssertCurrent?.();const fresh=await lmsGridImageTrashPreview(this.app,this.note,file,this.after);if(!preview?.allowed||!fresh.allowed||fresh.path!==preview.path||fresh.stamp!==preview.stamp||fresh.signature!==preview.signature)throw Error(uiText("ui.image-file-or-references-have-since-been-changed-please"));}
      if(!this.unchanged())throw Error(uiText("ui.the-note-has-since-been-changed"));
      await this.applyChange(this.change);removed=true;
      if(physical){
        const leaves=[];this.app.workspace.iterateAllLeaves(leaf=>{if(leaf.view?.file===this.note)leaves.push(leaf.view);});
        if(leaves.length!==1||(this.persisted?(leaves[0].getMode?.()!=='preview'||leaves[0].dirty):leaves[0].editor?.getValue?.()!==this.after))throw Error(uiText("ui.the-note-cannot-be-stored-clearly-the-image-file"));
        if(!this.persisted)await leaves[0].save();
        if(await this.app.vault.read(this.note)!==this.after)throw Error(uiText("ui.the-note-is-not-stored-unchanged-the-image-file"));
        await this.owner?.suiteAssertCurrent?.();const fresh=await lmsGridImageTrashPreview(this.app,this.note,file,this.after);
        if(!this.active||this.owner?._loaded===false||this.app.vault.getAbstractFileByPath(preview.path)!==file||file.path!==preview.path||!fresh.allowed||fresh.stamp!==preview.stamp||fresh.signature!==preview.signature)throw Error(uiText("ui.file-or-references-have-been-changed-the-image-file"));
        if(this.note.path!==this.notePath||this.app.vault.getAbstractFileByPath(this.notePath)!==this.note||(!this.persisted&&leaves[0].editor?.getValue?.()!==this.after)||await this.app.vault.read(this.note)!==this.after)throw Error(uiText("ui.the-note-has-been-changed-again-the-image-file"));
        await deleteUserFile(this.app,file,this.deletion.mode);
      }
      this.close();new Notice(physical?uiText("ui.removed-image-from-raster-and-deleted-image"):uiText("ui.image-removed-from-grid-the-image-file"));
    }catch(error){if(this.active)this.status.setText((removed?uiText("ui.image-removed-from-grid-file-preserved"):'')+error.message);}
    finally{this.busy=false;if(this.active)this.confirm.disabled=removed;}
  }
  onClose(){this.active=false;this.contentEl.empty();}
}

class LmsImageInformationModal extends Modal {
  constructor(app, sourceFile, image) {
    super(app);
    this.sourceFile=sourceFile;this.expectedNotePath=sourceFile?.path;
    this.source = lmsImageMetadataSource(app, sourceFile, image);this.expectedImagePath=this.source?.file?.path;
    this.imageLoading = null;
    this.active = false;
  }
  onOpen() {
    this.active = true;
    this.modalEl.addClass('lms-image-info-modal');
    this.setTitle(uiText("ui.image-information-2"));
    const source = this.source;
    const file = source?.file;
    const content = this.contentEl;
    if (!source) { content.createEl('p', {text:uiText("ui.no-linked-image-found")}); return; }

    const values = content.createDiv({cls:'lms-image-info-values'});
    const row = (label, text) => {
      const el = values.createDiv({cls:'lms-image-info-row'});
      el.createDiv({cls:'lms-image-info-label', text:label});
      return el.createDiv({cls:'lms-image-info-value', text:String(text)});
    };
    const filename=row(uiText("ui.file-name"), file?.name || source.target.split('/').pop() || source.target);
    if(file&&typeof this.app.fileManager?.promptForFileRename==='function'){const rename=filename.createEl('button',{text:uiText("ui.rename-image"),cls:'lms-image-rename-button'});rename.onclick=async()=>{if(!this.active)return;rename.disabled=true;try{await lmsRenameImageFromInformation(this.app,this.sourceFile,this.source,this.expectedNotePath,this.expectedImagePath);this.close();}catch(error){new Notice(error.message,8000);if(this.active)rename.disabled=false;}};}
    row(uiText("ui.path"), file?.path || source.target);
    const dimensions = row(uiText("ui.dimensions"), file ? 'Wird ermittelt …' : uiText("ui.not-available"));
    row(uiText("ui.file-size"), file ? lmsImageSizeText(file.stat?.size) : uiText("ui.not-available"));
    row(uiText("ui.file-type"), file ? lmsImageFormatName(file.extension) :
      lmsImageFormatName(source.target.split(/[?#]/)[0].split('.').pop()));
    if (!file) {
      content.createEl('p', {cls:'lms-image-info-hint',text:source.external
        ? uiText("ui.externally-linked-image-local-file-information-is")
        : uiText("ui.image-file-not-found-in-the-vault")});
    }

    const actions = content.createDiv({cls:'lms-image-info-actions'});
    if (file) {
      const download = actions.createEl('button', {text:uiText("ui.download-image-2")});
      download.addEventListener('click', () => {
        void lmsDownloadResolvedAttachment(this.app, file);
      });
      const copy = actions.createEl('button', {text:uiText("ui.copy-path")});
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(file.path); }
        catch (_) { new Notice(uiText("ui.could-not-copy-image-path")); }
      });
      // Obsidian can reveal local files in the system file manager on desktop.
      if (typeof this.app.vault.adapter?.getFullPath === 'function' &&
          typeof this.app.showInFolder === 'function') {
        const reveal = actions.createEl('button', {text:uiText("ui.show-in-finder-or-file-explorer")});
        reveal.addEventListener('click', () => {
          try { this.app.showInFolder(file.path); }
          catch (_) { new Notice(uiText("ui.could-not-show-the-image-in-the")); }
        });
      }
      try {
        const uri = this.app.vault.getResourcePath(file);
        if (uri) {
          const img = new Image();
          this.imageLoading = img;
          img.onload = () => {
            if (this.active) dimensions.setText(img.naturalWidth > 0 && img.naturalHeight > 0
              ? uiText("ui.pixels", {0: (new Intl.NumberFormat('de-DE').format(img.naturalWidth)), 1: (new Intl.NumberFormat('de-DE').format(img.naturalHeight))})
              : uiText("ui.unavailable"));
          };
          img.onerror = () => { if (this.active) dimensions.setText(uiText("ui.unavailable")); };
          img.src = uri;
        } else dimensions.setText(uiText("ui.unavailable"));
      } catch (_) { dimensions.setText(uiText("ui.unavailable")); }
    }
    actions.createEl('button', {text:uiText("dialog.close")}).addEventListener('click', () => this.close());
  }
  onClose() {
    this.active = false;
    if (this.imageLoading) {
      this.imageLoading.onload = null;
      this.imageLoading.onerror = null;
      this.imageLoading = null;
    }
    this.contentEl.empty();
  }
}

class LmsNoteImageLightbox extends Modal {
  constructor(app, images, index, plugin = lmsPluginInstance) {
    super(app);
    this.plugin = plugin;
    this.ownerWindow = this.modalEl.ownerDocument.defaultView;
    this.controlsTimer = null;
    this.sourcePath=app.workspace.getActiveFile()?.path||'';
    this.presentationStyles = new Map();
    this.backdropControl = null;
    this.images = images;
    this.index = index;
    this.isOpen = false;
    this.isClosing = false;
    this.requestSeq = 0;
    this.loadingImage = null;
    this.imageEl = null;
    this.outgoingImage = null;
    this.swapTimer = null;
    this.closeTimer = null;
    this.keyHandler = (e) => {
      if (this.isClosing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      // Den Fokusrahmen nur bei bewusster Tab-Navigation anzeigen.
      if (e.key === 'Tab') { this.modalEl.addClass('lms-image-lightbox-tab-focus'); return; }
      if (e.key === 'ArrowRight') {
        this.modalEl.removeClass('lms-image-lightbox-tab-focus');
        e.preventDefault(); e.stopPropagation();
        this.showOffset(1);
      } else if (e.key === 'ArrowLeft') {
        this.modalEl.removeClass('lms-image-lightbox-tab-focus');
        e.preventDefault(); e.stopPropagation();
        this.showOffset(-1);
      }
    };
    // Clicking an already disabled native button may focus the document body.
    // Obsidian's modal scope retains arrow ownership there and is suspended
    // automatically when another modal opens above this viewer.
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      this.scope.register([], key, (event) => { this.keyHandler(event); return false; });
    }
    this.pointerHandler = () => { this.modalEl.removeClass('lms-image-lightbox-tab-focus'); this.revealControls(); };
    // The pointer hover must match the existing left/right 50% click regions.
    // Cache the fixed stage rectangle on entry; do not force layout measurements
    // on each pointermove. Update button classes only when the hovered half changes.
    this.activeImageHoverSide = 0;
    this.imageAreaHoverRect = null;
    this.setImageHoverSide = (side) => {
      if (this.activeImageHoverSide === side) return;
      this.activeImageHoverSide = side;
      this.prev.classList.toggle('lms-image-lightbox-area-hover', side === -1);
      this.next.classList.toggle('lms-image-lightbox-area-hover', side === 1);
    };
    this.imageAreaHoverEnterHandler = () => {
      this.imageAreaHoverRect = this.stageEl.getBoundingClientRect();
    };
    this.imageAreaHoverMoveHandler = (e) => {
      // A previously Tab-focused chevron must not remain highlighted when the
      // pointer takes over: keyboard focus can survive pointer movements.
      // Remove the keyboard-focus mode only once, not on every pointermove.
      if (this.modalEl.classList.contains('lms-image-lightbox-tab-focus')) {
        this.modalEl.classList.remove('lms-image-lightbox-tab-focus');
      }
      if (!this.isOpen || this.isClosing || this.images.length < 2) {
        this.setImageHoverSide(0);
        return;
      }
      const rect = this.imageAreaHoverRect ||
        (this.imageAreaHoverRect = this.stageEl.getBoundingClientRect());
      const side = e.clientY >= rect.top && e.clientY < rect.bottom
        ? (e.clientX < rect.left + rect.width / 2 ? -1 : 1) : 0;
      this.setImageHoverSide(side);
    };
    this.imageAreaHoverLeaveHandler = () => {
      this.setImageHoverSide(0);
      this.imageAreaHoverRect = null;
    };
    this.imageAreaHoverResizeHandler = () => { this.imageAreaHoverRect = null; this.applyViewOptions(); };
    // Split the entire picture row at its horizontal center: left = previous,
    // right = next. Use click delegation rather than transparent overlays so
    // the pictures retain their native context-menu interactions.
    this.imageAreaClickHandler = (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
          this.images.length < 2 || this.isClosing) return;
      if (e.target instanceof this.ownerWindow.Element &&
          e.target.closest('.lms-image-lightbox-prev, .lms-image-lightbox-next')) return;
      const rect = this.stageEl.getBoundingClientRect();
      // Caption and controls outside the image row do not trigger navigation.
      if (e.clientY < rect.top || e.clientY >= rect.bottom) return;
      this.showOffset(e.clientX < rect.left + rect.width / 2 ? -1 : 1);
    };
  }
  reducedMotion() {
    return this.ownerWindow.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  }
  setPresentationStyle(element,key,value){
    if(!element)return;let original=this.presentationStyles.get(element);if(!original){original=new Map();this.presentationStyles.set(element,original);}if(!original.has(key))original.set(key,{value:element.style.getPropertyValue(key),priority:element.style.getPropertyPriority(key)});
    if(value===null){const old=original.get(key);if(old.value)element.style.setProperty(key,old.value,old.priority);else element.style.removeProperty(key);}else element.style.setProperty(key,value,'important');
  }
  applyViewOptions(){
    if(!this.isOpen||this.isClosing)return;
    this.backdropControl ||= observeBackdrop(this, {backdropBehind:this.noteModalPortal});
    this.containerEl.classList.add('pkm-single-backdrop');
    return withBackdropChange(this,()=>{
    this.options=normalizeLightbox(this.plugin?.settings?.lightbox);
    const geometry=lightboxGeometry(this.options,{width:this.imageEl?.naturalWidth,height:this.imageEl?.naturalHeight},{width:this.ownerWindow.innerWidth,height:this.ownerWindow.innerHeight});
    this.modalEl.dataset.lightboxSize=this.options.mode;
    this.setPresentationStyle(this.modalEl,'width',geometry.width+'px');this.setPresentationStyle(this.modalEl,'height',geometry.height+'px');
    const backdrop=this.containerEl.querySelector(':scope > .modal-bg');
    const full=this.options.mode==='window',shared=typeof this.plugin?.suiteNoteBackdrop==='function'?normalizeNoteBackdrop(this.plugin.suiteNoteBackdrop()):null,custom=(shared?shared.enabled:this.options.customBackground)&&!full;
    this.modalEl.dataset.lightboxBackground=custom?'custom':'theme';
    // The window is always solid. A full-window viewer needs no backdrop of
    // its own. A note modal keeps its own dimming layer in both viewer modes.
    this.setPresentationStyle(backdrop,'background-color',custom?(shared?noteBackdropColor(shared):lightboxBackground(this.options)):null);
    this.setPresentationStyle(backdrop,'opacity',full?'0':custom?'1':null);
    this.setPresentationStyle(backdrop,'backdrop-filter',full||custom?'none':null);
    this.setPresentationStyle(this.modalEl,'background-color','var(--background-primary)');
    const computed=this.ownerWindow.getComputedStyle(this.modalEl);
    const theme=computed.getPropertyValue('--background-primary').trim()||this.ownerWindow.getComputedStyle(this.modalEl.ownerDocument.body).backgroundColor;
    this.setPresentationStyle(this.modalEl,'--lms-lightbox-ink',lightboxInk(computed.backgroundColor,theme));
    this.imageAreaHoverRect=null;this.revealControls();
    });
  }
  revealControls(){
    if(this.controlsTimer!==null){this.ownerWindow.clearTimeout(this.controlsTimer);this.controlsTimer=null;}
    this.modalEl.removeClass('lms-image-lightbox-controls-hidden');
    if(!this.isOpen||this.isClosing||this.options?.mode!=='window'||this.modalEl.ownerDocument.body.classList.contains('is-mobile')||this.ownerWindow.matchMedia?.('(hover: none)').matches)return;
    this.controlsTimer=this.ownerWindow.setTimeout(()=>{this.controlsTimer=null;if(this.isOpen&&!this.isClosing&&!this.modalEl.classList.contains('lms-image-lightbox-tab-focus'))this.modalEl.addClass('lms-image-lightbox-controls-hidden');},2200);
  }

  onOpen() {
    this.isOpen = true;
    this.isClosing = false;
    this.containerEl.addClass('lms-image-lightbox-container');
    // Keep the previous view and its backdrop intact until the first picture
    // is decoded and its final window dimensions can be applied together.
    this.containerEl.classList.add('pkm-modal-pending');
    const previousPortal = [...this.modalEl.ownerDocument.querySelectorAll('.modal-container')]
      .findLast(portal => portal !== this.containerEl && portal.getClientRects().length &&
        this.ownerWindow.getComputedStyle(portal).visibility !== 'hidden' &&
        portal.querySelector(':scope > .modal-bg'));
    const noteBackdrop = previousPortal?.matches('.ovn-note-modal-container')
      ? previousPortal.querySelector(':scope > .modal-bg') : null;
    this.noteModalPortal = noteBackdrop && this.ownerWindow.getComputedStyle(noteBackdrop).visibility === 'visible'
      ? previousPortal : null;
    this.containerEl.classList.toggle('lms-image-lightbox-stacked',Boolean(previousPortal));
    this.modalEl.addClass('lms-image-lightbox-modal');
    this.contentEl.addClass('lms-image-lightbox');
    this.contentEl.empty();
    this.closeButton=this.modalEl.querySelector('.modal-close-button,.modal-header-button');
    if(!this.closeButton){this.closeButton=this.modalEl.createEl('button',{text:'×'});this.closeButton.addEventListener('click',()=>this.close());}
    this.closeButton.removeClass('mod-raised');this.closeButton.empty();
    this.closeButton.addClass('lms-lightbox-close');this.closeButton.setAttribute('aria-label',uiText("ui.close-image-viewer"));this.closeButton.setAttribute('title',uiText("ui.close-esc"));this.closeButton.setAttribute('role','button');this.closeButton.tabIndex=0;
    this.closeKeyHandler=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();this.close();}};this.closeButton.addEventListener('keydown',this.closeKeyHandler);
    if(this.plugin){this.plugin.lightboxes ||= new Set();this.plugin.lightboxes.add(this);}
    this.prev = this.contentEl.createEl('button', { cls:'lms-image-lightbox-prev', attr:{'aria-label':uiText("ui.previous-image")} });
    // Die Bildfläche behält ihre Geometrie auch dann, wenn die Bilder unterschiedliche Formate besitzen.
    this.stageEl = this.contentEl.createDiv({ cls:'lms-image-lightbox-stage' });
    this.next = this.contentEl.createEl('button', { cls:'lms-image-lightbox-next', attr:{'aria-label':uiText("ui.next-picture")} });
    // 0.19.39: Unlike font glyphs ‹/›, symmetrical SVG viewBoxes have an
    // invariant geometric center across macOS fonts, themes and UI zoom.
    const chevron = (button, direction) => {
      const svg = this.ownerWindow.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      const path = this.ownerWindow.document.createElementNS('http://www.w3.org/2000/svg', 'path');
      // 0.19.43: A longer, finer chevron, symmetrical about x=12.
      path.setAttribute('d', direction === 'close' ? 'M4 4 L20 20 M20 4 L4 20' : direction === 'left' ? 'M16.5 3.5 L7.5 12 L16.5 20.5' : 'M7.5 3.5 L16.5 12 L7.5 20.5');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      button.appendChild(svg);
    };
    chevron(this.prev, 'left');
    chevron(this.next, 'right');
    chevron(this.closeButton, 'close');
    this.captionEl = this.contentEl.createDiv({ cls:'lms-image-lightbox-caption' });
    this.prev.addEventListener('click', () => this.showOffset(-1));
    this.next.addEventListener('click', () => this.showOffset(1));
    this.contentEl.addEventListener('click', this.imageAreaClickHandler);
    this.contentEl.addEventListener('pointerenter', this.imageAreaHoverEnterHandler);
    this.contentEl.addEventListener('pointermove', this.imageAreaHoverMoveHandler);
    this.contentEl.addEventListener('pointerleave', this.imageAreaHoverLeaveHandler);
    this.ownerWindow.addEventListener('resize', this.imageAreaHoverResizeHandler);
    this.containerEl.addEventListener('pointermove', this.pointerHandler);
    this.applyViewOptions();
    this.modalEl.addEventListener('keydown', this.keyHandler);
    this.modalEl.addEventListener('pointerdown', this.pointerHandler);
    this.render();
  }
  showOffset(delta) {
    if (!this.isOpen || this.isClosing || this.images.length < 2) return;
    const next = this.index + delta;
    if (next < 0 || next >= this.images.length) return;
    const focused = this.modalEl.ownerDocument.activeElement;
    this.index = next;
    this.render();
    // Disabling a focused end control blurs it to the document body. Keep
    // subsequent arrow keys in this viewer without adding a global listener.
    if ((focused === this.prev && this.prev.disabled) || (focused === this.next && this.next.disabled)) {
      this.closeButton?.focus({preventScroll:true});
    }
  }
  cancelPendingImage() {
    if (this.loadingImage) {
      this.loadingImage.onload = null;
      this.loadingImage.onerror = null;
      this.loadingImage = null;
    }
  }
  finishSwap() {
    if (this.swapTimer !== null) {
      clearTimeout(this.swapTimer);
      this.swapTimer = null;
    }
    if (this.outgoingImage) {
      this.outgoingImage.remove();
      this.outgoingImage = null;
    }
    if (this.imageEl) this.imageEl.removeClass('lms-image-lightbox-entering');
  }
  setImage(nextImage) {
    // Bei schneller Navigation einen laufenden Übergang abschließen, bevor
    // die nächste Überblendung beginnt. Veraltete Bildladeereignisse ignorieren.
    this.finishSwap();
    const previous = this.imageEl;
    this.imageEl = nextImage;
    this.applyViewOptions();
    this.stageEl.appendChild(nextImage);
    // Opening is one opaque presentation. Crossfade only picture navigation;
    // fading the first picture and its window separately exposes the note.
    if (!previous) return;
    if (this.reducedMotion()) {
      if (previous) previous.remove();
      return;
    }
    this.outgoingImage = previous;
    previous.addClass('lms-image-lightbox-leaving');
    nextImage.addClass('lms-image-lightbox-entering');
    this.swapTimer = setTimeout(() => {
      this.swapTimer = null;
      if (!this.isOpen) return;
      this.finishSwap();
    }, 250);
  }
  render() {
    const request = ++this.requestSeq;
    this.cancelPendingImage();
    const selected = this.index;
    const item = this.images[selected];
    const file = this.app.metadataCache.getFirstLinkpathDest(item.target, this.sourcePath);
    const uri = file ? this.app.vault.getResourcePath(file)
      : /^https?:\/\//i.test(item.target) ? item.target : '';
    this.prev.disabled = selected <= 0;
    this.next.disabled = selected >= this.images.length - 1;

    const show = (img) => {
      if (!this.isOpen || this.isClosing || request !== this.requestSeq) return;
      this.loadingImage = null;
      img.onload = img.onerror = null;
      const first = this.containerEl.classList.contains('pkm-modal-pending');
      withBackdropChange(this,()=>{
        this.setImage(img);
        this.captionEl.setText(`${selected + 1} / ${this.images.length} · ${item.caption || item.target}`);
        this.containerEl.classList.remove('pkm-modal-pending');
      });
      // Native initial autofocus ran while the content was hidden. Restore
      // keyboard ownership on reveal, without stealing a later dialog's focus.
      if(first&&[...this.modalEl.ownerDocument.querySelectorAll('.modal-container')].at(-1)===this.containerEl)this.closeButton?.focus({preventScroll:true});
    };
    // Image() lädt und dekodiert außerhalb des DOM. Das bisherige Bild bleibt
    // bis zum Ladeergebnis sichtbar; ein Fehler blockiert die Navigation nicht.
    const incoming = new this.ownerWindow.Image();
    incoming.addClass('lms-image-lightbox-picture');
    incoming.setAttribute('alt', item.target);
    if (!uri) {
      show(incoming);
      return;
    }
    this.loadingImage = incoming;
    let loadStarted = false;
    const ready = () => {
      if (loadStarted) return;
      loadStarted = true;
      // decode() bereitet das Bild vor dem Crossfade vor, ohne eine Layoutmessung.
      if (typeof incoming.decode === 'function') {
        incoming.decode().then(() => show(incoming), () => show(incoming));
      } else show(incoming);
    };
    incoming.onload = ready;
    incoming.onerror = () => show(incoming);
    incoming.src = uri;
    // Browsercache: complete kann bereits vor einem onload-Event wahr sein.
    if (incoming.complete && incoming.naturalWidth > 0) ready();
  }
  close() {
    if (!this.isOpen) { super.close(); return; }
    if (this.isClosing) return;
    this.isClosing = true;
    ++this.requestSeq;
    this.cancelPendingImage();
    if (!this.imageEl || this.reducedMotion()) { super.close(); return; }
    this.containerEl.addClass('lms-image-lightbox-closing');
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      super.close();
    }, 180);
  }
  onClose() {
    this.isOpen = false;
    ++this.requestSeq;
    this.cancelPendingImage();
    this.finishSwap();
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if(this.controlsTimer!==null){this.ownerWindow.clearTimeout(this.controlsTimer);this.controlsTimer=null;}
    this.backdropControl?.dispose();this.backdropControl=null;
    this.containerEl.classList.remove('pkm-single-backdrop');
    this.plugin?.lightboxes?.delete(this);
    this.closeButton?.removeEventListener('keydown',this.closeKeyHandler);
    this.containerEl.removeEventListener('pointermove', this.pointerHandler);
    this.modalEl.removeEventListener('keydown', this.keyHandler);
    this.modalEl.removeEventListener('pointerdown', this.pointerHandler);
    this.contentEl.removeEventListener('click', this.imageAreaClickHandler);
    this.contentEl.removeEventListener('pointerenter', this.imageAreaHoverEnterHandler);
    this.contentEl.removeEventListener('pointermove', this.imageAreaHoverMoveHandler);
    this.contentEl.removeEventListener('pointerleave', this.imageAreaHoverLeaveHandler);
    this.ownerWindow.removeEventListener('resize', this.imageAreaHoverResizeHandler);
    this.imageAreaHoverLeaveHandler();
    this.containerEl.removeClass('lms-image-lightbox-closing');
    this.containerEl.removeClass('lms-image-lightbox-container');
    this.containerEl.classList.remove('lms-image-lightbox-stacked');
    this.containerEl.classList.remove('pkm-modal-pending');
    this.contentEl.empty();
    this.imageEl = null;
  }
}

// LMS 0.19.139: portable file cards. Never change/move attachment files.
// A card is exactly two native Markdown callout lines. A broken/edited card
// is not automatically transformed (fail closed instead of losing content).
function lmsFileWikiLink(source, embedded) {
  const match = String(source ?? '').trim().match(/^(!?)\[\[([^\]\r\n]+)\]\]$/);
  if (!match || Boolean(match[1]) !== Boolean(embedded)) return null;
  const original = match[2];
  const separator = original.indexOf('|');
  const target = (separator < 0 ? original : original.slice(0,separator)).trim();
  const filePath = target.split('#',1)[0].trim();
  if (!filePath || /[\r\n<>#|\[\]]/.test(filePath)) return null;
  return { target, filePath, original };
}
function lmsStandaloneAttachmentLine(doc, number) {
  if (!doc || number < 1 || number > doc.lines) return null;
  const link=lmsFileWikiLink(doc.line(number).text,false);
  return link && /\.[\w-]+$/i.test(link.filePath) ? link : null;
}
function lmsStandalonePdfLine(doc, number) {
  if (!doc || number < 1 || number > doc.lines) return null;
  const link = lmsFileWikiLink(doc.line(number).text,true);
  return link && /\.pdf$/i.test(link.filePath) ? link : null;
}
function lmsPdfLinkForEmbed(app, note, source) {
  const text = source.trim();
  const wiki = lmsFileWikiLink(text, false);
  if (wiki) {
    const file = lmsFileResolve(app, note.path, wiki.target);
    return file?.extension.toLowerCase() === 'pdf' ? '!' + text : null;
  }
  const markdown = /^\[(?:\\.|[^\]\\])*\]\(\s*(?:<([^>]+)>|([^\s]+))\s*\)$/.exec(text);
  if (!markdown) return null;
  const href = markdown[1] || markdown[2];
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href)) return null;
  let linkPath;
  try { linkPath = decodeURIComponent(href.split(/[?#]/, 1)[0].replace(/\\([()])/g, '$1')); }
  catch (_) { return null; }
  if (!/\.pdf$/i.test(linkPath) || /[\r\n\\]/.test(linkPath)) return null;
  const file = app.metadataCache.getFirstLinkpathDest(linkPath, note.path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'pdf') return null;
  const fragment = href.includes('#') ? href.slice(href.indexOf('#')) : '';
  const target = file.path + fragment;
  return /[\r\n|\[\]]/.test(target) ? null : `![[${target}]]`;
}
// Download-only support for a standalone portable Markdown PDF embed.
// The existing PDF <-> file-card converter intentionally remains wiki-only.
function lmsMarkdownPdfDownloadLine(doc, number) {
  if (!doc || number < 1 || number > doc.lines) return null;
  const source=doc.line(number).text.trim();
  const match=/^!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^()\n]+))\s*\)$/.exec(source);
  if (!match) return null;
  let path=(match[1] || match[2] || '').trim().split(/[?#]/)[0];
  if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) return null;
  try { path=decodeURIComponent(path); } catch (_) { return null; }
  if (!/\.pdf$/i.test(path) || path.includes('\\') ||
      path.startsWith('/') || path.split('/').some(p=>!p || p==='.' || p==='..')) return null;
  return {target:path,filePath:path};
}
function lmsFileCardAt(doc, number) {
  if (!doc || number < 1 || number > doc.lines) return null;
  for (const first of [number,number-1]) {
    if (first < 1 || first + 1 > doc.lines) continue;
    const heading = doc.line(first).text.match(/^>\s*\[!lms-file\]\s+([^\r\n]+)$/i);
    if (!heading) continue;
    // A third quoted row belongs to this callout: do not discard it.
    if (first + 2 <= doc.lines && /^\s*>/.test(doc.line(first+2).text)) continue;
    const body = doc.line(first+1).text.match(/^>\s+(\[\[[^\r\n]+\]\])\s*$/);
    const link = body && lmsFileWikiLink(body[1],false);
    if (!link) continue;
    return { first, last:first+1, heading:heading[1], link };
  }
  return null;
}
function lmsFileCardMarkdown(link) {
  const name = link.filePath.split('/').pop().replace(/[<>\r\n]/g,'_');
  return `> [!lms-file] ${name}\n> [[${link.target}|Download]]`;
}
function lmsFileResolve(app,sourcePath, target) {
  const link = lmsFileWikiLink(`[[${target}]]`,false);
  if (!link) return null;
  // Explicit vault paths take precedence: never resolve an identical basename
  // from another note or split view. Relative links require proven ownership.
  const direct=app.vault.getAbstractFileByPath(link.filePath);
  if (direct instanceof TFile) return direct;
  if (!sourcePath) return null;
  const file=app.metadataCache.getFirstLinkpathDest(link.filePath,sourcePath);
  return file instanceof TFile ? file : null;
}
// Browser-backed export of vault attachments. Never rename, modify or move
// the original. The browser/Electron host decides the download destination.
async function lmsDownloadResolvedAttachment(app, file, safePath=null) {
  try {
    // A path-only fallback is necessary for unsupported extension types not
    // indexed as TFile. Only a canonical vault-relative path may use it.
    const path = !file && typeof safePath==='string' &&
      !safePath.startsWith('/') && !safePath.includes('\\') &&
      safePath.split('/').every(p=>p && p!=='.' && p!=='..') ? safePath : null;
    const bytes=file instanceof TFile ? await app.vault.readBinary(file)
      : path && await app.vault.adapter.exists(path)
        ? await app.vault.adapter.readBinary(path) : null;
    if (!bytes) { new Notice(uiText("ui.file-not-found-the-original-file-was")); return; }
    const name=file?.name || path.split('/').pop();
    const blob=new Blob([bytes],{type:'application/octet-stream'});
    const uri=URL.createObjectURL(blob);
    try {
      const a=document.createElement('a');
      a.href=uri;
      a.download=name;
      a.style.display='none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      new Notice(uiText("ui.download-requested", {0: (name)}));
    } finally {setTimeout(()=>URL.revokeObjectURL(uri),30000);}
  } catch(error) {
    console.warn('[LMS] Anhang-Download fehlgeschlagen',error);
    new Notice(uiText("ui.could-not-export-the-file-the-original"));
  }
}
function lmsDownloadCardAttachment(app, sourcePath, target) {
  const file=lmsFileResolve(app,sourcePath,target);
  const raw=lmsFileWikiLink(`[[${target}]]`,false);
  const safePath=raw?.filePath || null;
  return lmsDownloadResolvedAttachment(app,file,safePath);
}
// LMS 0.19.143: A native CodeMirror editor wraps *every* Live Preview
// callout in .cm-content[contenteditable="true"]. The previous guard used
// closest('[contenteditable="true"]') unconditionally: it always matched that
// OUTER editor and therefore wrongly bypassed click protection for all cards.
// Exempt only an actual native edit/input control INSIDE this exact card.
// The outer editable CodeMirror ancestor must never disable this guard.
function lmsFileCardIsNativeEditTarget(target, card) {
  const control=target.closest('.edit-block-button, [contenteditable="true"], input, textarea');
  return !!(control && card.contains(control));
}
function lmsFileCardPointerDown(event) {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey ||
      event.shiftKey || !(event.target instanceof Element)) return;
  const card=event.target.closest('.markdown-source-view.is-live-preview .callout[data-callout="lms-file"]');
  if (!card || lmsFileCardIsNativeEditTarget(event.target,card)) return;
  // Block the caret/focus transition without swallowing the subsequent click.
  // A separate click handler below performs the explicit Download action.
  event.preventDefault();
  event.stopImmediatePropagation();
}

function lmsFileCardClick(app, event) {
  if (!(event.target instanceof Element)) return;
  const card=event.target.closest('.callout[data-callout="lms-file"]');
  if (!card || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey ||
      event.shiftKey || lmsFileCardIsNativeEditTarget(event.target,card)) return;
  const anchor=event.target.closest('.callout-content a');
  // The explicit Download action must work in Reading View too. Only suppress
  // generic card clicks in Live Preview, where they otherwise reveal source.
  if (!anchor && !card.closest('.markdown-source-view.is-live-preview')) return;
  // Even a body/title click must not reach Obsidian's delegated click handler.
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!anchor || !app) return;
  const leaves=app.workspace.getLeavesOfType('markdown') || [];
  const owner=leaves.find(leaf=>leaf.view?.contentEl?.contains?.(card) ||
    leaf.view?.containerEl?.contains?.(card));
  const sourcePath=card.closest('[data-path]')?.getAttribute('data-path') ||
    owner?.view?.file?.path || (leaves.length===1 ? leaves[0].view?.file?.path : '') || '';
  // Do not guess at a destination: a missing native data-href must not
  // download a different attachment from another note or split editor.
  const raw=anchor.getAttribute('data-href') || '';
  if (!raw) return;
  const target=raw.replace(/^\[\[/,'').replace(/\]\]$/,'').split('|',1)[0];
  void lmsDownloadCardAttachment(app,sourcePath,target);
}
// LMS 0.19.145: A file card is a protected semantic Callout type. Neither
// Obsidian's native "Callout-Typ" menu nor the nonfunctional custom "Bearbeiten"
// entry should appear on right-click. The independent LMS margin menu still
// owns file-card conversion, and normal card/Download clicks stay untouched.
function lmsFileCardContextMenu(event) {
  if (!(event.target instanceof Element)) return;
  if (!event.target.closest('.markdown-source-view.is-live-preview .callout[data-callout="lms-file"]')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

// LMS 0.19.140: collect only complete, explicitly selected file-card or
// standalone embed blocks. Source-backed identities are captured BEFORE the
// edit; never derive an asset path from a partial deleted row.
function lmsBlockDeleteAssets(app, note, doc, ranges, changes) {
  if (!(note instanceof TFile) || !app || !doc || !Array.isArray(changes)) return [];
  const included = (first,last) => {
    const a=doc.line(first), b=doc.line(last);
    return changes.some(c=>c.from<=a.from && c.to>=b.to);
  };
  const candidates=new Map();
  for (const [first,last] of ranges) for(let n=first;n<=last;n++) {
    const card=lmsFileCardAt(doc,n);
    const link=card && included(card.first,card.last) ? card.link :
      included(n,n) ? (lmsStandalonePdfLine(doc,n) ||
        lmsStandaloneAttachmentLine(doc,n) || lmsFileWikiLink(doc.line(n).text,true)) : null;
    if(!link) continue;
    const file=lmsFileResolve(app,note.path,link.target);
    // Never trash shared/global/system assets or Markdown notes. This is a
    // strict, physical path ownership test, not filename matching.
    if(!(file instanceof TFile) || file.extension.toLowerCase()==='md' ||
        !lmsTrashLocalAssetOwnership(app,note.path,file.path)) continue;
    candidates.set(file.path,{file,path:file.path,stamp:lmsTrashFileStamp(file)});
  }
  return [...candidates.values()];
}

// The editor transaction is synchronous, but Obsidian persists it later.
// Only clean up after a verified save of the EXACT post-deletion document.
// Undoing the Markdown edit cannot undo a separate file-trash operation;
// originals therefore go to the reversible LOCAL Obsidian trash, never delete().
async function lmsCleanupDeletedBlockAssets(app,note,cm,expectedText,candidates) {
  if (!candidates.length) return;
  const retain = message => new Notice(uiText("ui.pkm-suite-attachments-preserved", {0: (message)}),8000);
  try {
    if(lmsFileForEditor(app,cm)!==note || cm.state.doc.toString()!==expectedText ||
       app.vault.getAbstractFileByPath(note.path)!==note) return retain(uiText("ui.note-editor-has-changed"));
    const leaves=app.workspace?.getLeavesOfType?.('markdown');
    if(!Array.isArray(leaves)) return retain(uiText("ui.editor-views-could-not-be-checked"));
    const matching=leaves.filter(leaf=>leaf.view?.file===note);
    if(matching.length!==1 || matching[0].view.editor?.cm!==cm ||
       typeof matching[0].view.save!=='function')
      return retain(uiText("ui.note-is-open-multiple-times-or-not-clearly-assigned"));
    await matching[0].view.save();
    if(cm.state.doc.toString()!==expectedText ||
       await app.vault.read(note)!==expectedText) return retain(uiText("ui.storage-was-not-confirmed"));
    // Check all remaining references in THIS note, including YAML cover.
    const selfLinks=lmsTrashReferenceTokens(expectedText);
    const cover=lmsTrashStoredCover(expectedText);
    if(cover.uncertain) return retain(uiText("ui.the-cover-property-cannot-be-safely-checked"));
    if(cover.value)selfLinks.push(cover.value);
    const owned=[];
    for(const candidate of candidates){
      const current=app.vault.getAbstractFileByPath(candidate.path);
      if(current!==candidate.file || lmsTrashFileStamp(current)!==candidate.stamp) continue;
      let used=false;
      for(const raw of selfLinks){
        const link=lmsTrashTargetFromLink(raw);
        if(!link)continue;
        const resolved=lmsTrashResolveLink(app,note,raw);
        if(resolved===current || (!resolved && (
           link===candidate.path || link.split('/').pop()===current.name))) {used=true;break;}
      }
      if(!used) owned.push(candidate);
    }
    if(!owned.length)return; // all remaining in same note
    const audit=await lmsTrashOtherNotesAudit(app,note,owned.map(row=>row.file));
    if(!audit.safe)return retain(audit.reason);
    // Recheck source and editor after a potentially long vault-wide scan.
    if(cm.state.doc.toString()!==expectedText || await app.vault.read(note)!==expectedText ||
       lmsFileForEditor(app,cm)!==note) return retain(uiText("ui.note-was-changed-during-the-exam"));
    let trashed=0,shared=0;
    for(const row of owned){
      if(audit.usage.has(row.path)){shared++;continue;}
      const current=app.vault.getAbstractFileByPath(row.path);
      if(current!==row.file || lmsTrashFileStamp(current)!==row.stamp) continue;
      if(cm.state.doc.toString()!==expectedText || await app.vault.read(note)!==expectedText) break;
      // LOCAL reversible trash independent of trashOption.
      await app.vault.trash(current,false);
      trashed++;
    }
    if(trashed)new Notice(uiText("ui.pkm-suite-moved-unused-file-to-the", {0: (trashed), 1: (trashed===1?'':uiText('grammar.pluralSuffix.en'))}),6500);
    if(shared)retain(uiText("ui.file-used-in-other-notes", [shared, shared===1?' wird':'en werden']));
  } catch(error){
    console.warn('[LMS] Anhangbereinigung nach Blocklöschung abgebrochen',error);
    retain(uiText("ui.security-check-or-trash-operation-failed"));
  }
}

// LMS 0.19.139 – external file drops (Finder/other desktop apps).
// Native Obsidian media drops are left untouched. Only when an unsupported
// attachment is present do we handle the entire drop and preserve native
// media embed syntax for any supported files in that batch.
const LMS_NATIVE_DROP_EXTENSIONS = new Set([
  'md','base','canvas','avif','bmp','gif','jpeg','jpg','png','svg','webp',
  'flac','m4a','mp3','ogg','wav','webm','3gp','mkv','mov','mp4','ogv','pdf'
]);
const LMS_NATIVE_EMBED_EXTENSIONS = new Set([
  'avif','bmp','gif','jpeg','jpg','png','svg','webp',
  'flac','m4a','mp3','ogg','wav','webm','3gp','mkv','mov','mp4','ogv','pdf'
]);
const lmsUnsupportedFileDropLocks = new Set();
function lmsExternalDropBatch(transfer, includeNativeMedia=false) {
  if (!transfer || !Array.from(transfer.types || []).includes('Files')) return null;
  const files = Array.from(transfer.files || []);
  if (!files.length || files.some(f => !f || typeof f.name !== 'string' || !f.name ||
      typeof f.arrayBuffer !== 'function' || !Number.isFinite(f.size) || f.size < 0)) return null;
  // Markdown and native source-file types are not attachments: preserve their
  // normal Obsidian handling, including imports, even for mixed drops.
  const ext = name => name.match(/\.([^.\\/]+)$/)?.[1]?.toLowerCase() || '';
  if (files.some(f => ['md','base','canvas'].includes(ext(f.name)))) return null;
  if (!includeNativeMedia && files.every(f => LMS_NATIVE_DROP_EXTENSIONS.has(ext(f.name)))) return null;
  return files;
}
function lmsSafeDroppedName(name) {
  // A wiki-link must not acquire a fake #subpath, alias or closing bracket.
  // Keep Unicode, whitespace and the extension unchanged whenever safe.
  const cleaned=String(name).replace(/[\\/\x00-\x1f\x7f#|<>\[\]]/g,'_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : null;
}
function lmsExternalDropInsertChange(doc, offset, markdown) {
  if (!doc || !Number.isInteger(offset) || offset < 0 || offset > doc.length ||
      typeof markdown !== 'string' || !markdown.length) return null;
  const line=doc.lineAt(offset);
  const fm=lmsProtectedFrontmatter(doc);
  if (fm && (!fm.closed || line.number <= fm.lastLine)) return null;
  // Do not rewrite fenced code, lists, callouts or editor frontmatter. When a
  // user drops beside a paragraph, insert a separate block AFTER that line.
  const text=line.text;
  if (/^\s*(?:>|`{3,}|~{3,}|[-+*]\s|\d+[.)]\s)/.test(text) || /^ {4,}\S/.test(text)) return null;
  if (!text.trim()) {
    // Replace this empty line with a self-contained block and keep one blank
    // between it and surrounding content. No part of the note is discarded.
    const previous=line.number>1 && doc.line(line.number-1).text.trim();
    const next=line.number<doc.lines && doc.line(line.number+1).text.trim();
    return {from:line.from,to:line.to,
      insert:(previous?'\n':'')+markdown+'\n'};
  }
  return {from:line.to,to:line.to,
    insert:'\n\n'+markdown+'\n'};
}
// A drop must not leave CodeMirror's selection on the new callout source:
// that immediately reveals the Markdown instead of the file card. The source
// block is kept intact, with an empty line at EOF when needed, and the caret
// placed outside the newly inserted content in the SAME CM transaction.
function lmsFileDropCaret(doc,change) {
  if (!doc || !change || typeof change.insert !== 'string') return null;
  const original=doc.lineAt(change.from);
  if (original.text.trim() && change.from===change.to) return change.from;
  return change.from+change.insert.length;
}
function lmsExternalFileDropOwner(app,info,editor) {
  const cm=info?.editor?.cm || editor?.cm;
  if (!cm?.state?.doc || !cm?.dom) return null;
  const note=lmsFileForEditor(app,cm);
  if (!(note instanceof TFile) || note.extension!=='md' ||
      (info?.file && info.file!==note) || cm.state.readOnly) return null;
  return {cm,note};
}
async function lmsImportLocalFiles(app,cm,note,files,offset,{asFileBlock=false}={}) {
  const notePath=note.path, originalDoc=cm.state.doc;
  if (lmsUnsupportedFileDropLocks.has(notePath))
    throw new Error(uiText("ui.a-file-import-is-already-running-for"));
  // Check the entire insertion plan BEFORE reading any external data.
  const changeFor=(doc,markdown)=>typeof offset==='object' && offset?.beforeLine != null
    ? lmsExternalBlockInsertChange(doc,offset.beforeLine,markdown)
    : lmsExternalDropInsertChange(doc,offset,markdown);
  if (!changeFor(originalDoc,'test'))
    throw new Error(uiText("ui.no-independent-file-block-is-possible-here"));
  lmsUnsupportedFileDropLocks.add(notePath);
  const created=[];
  let committed=false;
  const originalSourceValid=()=>!cm.destroyed && cm.state.doc===originalDoc &&
    lmsFileForEditor(app,cm)===note &&
    app.vault.getAbstractFileByPath(notePath)===note && !cm.state.readOnly;
  try {
    const markdown=[];
    for (const f of files) {
      const filename=lmsSafeDroppedName(f.name);
      if (!filename) throw new Error(uiText("ui.invalid-file-name"));
      const bytes=await f.arrayBuffer();
      if (!(bytes instanceof ArrayBuffer) || (!asFileBlock && bytes.byteLength === 0))
        throw new Error(uiText("ui.file-is-empty-or-unreadable", [filename]));
      if (!originalSourceValid()) throw new Error(uiText("ui.the-note-was-changed-during-the-import"));
      const path=await app.fileManager.getAvailablePathForAttachment(filename,notePath);
      if (!path || !lmsFileWikiLink(`[[${path}]]`,false) ||
          path.split('/').some(part=>!part || part==='.' || part==='..') ||
          app.vault.getAbstractFileByPath(path) ||
          await app.vault.adapter.exists(path))
        throw new Error(uiText("ui.the-intended-file-path-is-already-occupied"));
      if (!originalSourceValid()) throw new Error(uiText("ui.the-note-was-changed-during-the-import"));
      const saved=await app.vault.createBinary(path,bytes);
      created.push({file:saved,path});
      if (asFileBlock) {
        markdown.push(lmsFileCardMarkdown({target:path,filePath:path}));
        continue;
      }
      const extension=filename.match(/\.([^.]+)$/)?.[1]?.toLowerCase() || '';
      const imageEmbed='!'+app.fileManager.generateMarkdownLink(saved,notePath);
      // Preserve existing multi-file handling. For a SINGLE image, also
      // support image extensions that the LMS grid already accepts (e.g.
      // HEIC/TIFF) even when the ordinary attachment importer defaults to a
      // file card. No conversion or replacement of the original asset.
      const singleGridImage=files.length===1 &&
        LMS_GRID_EXTERNAL_IMAGE_EXT.test(filename) &&
        Boolean(lmsGridImageSource(imageEmbed));
      if (LMS_NATIVE_EMBED_EXTENSIONS.has(extension) || singleGridImage) {
        markdown.push(imageEmbed);
      } else {
        markdown.push(lmsFileCardMarkdown({target:path,filePath:path}));
      }
    }
    if (!originalSourceValid()) throw new Error(uiText("ui.the-note-was-changed-during-the-import"));
    // 0.19.150: A single image dropped from Finder/Yoink outside an existing
    // grid creates a native, portable LMS image grid. Honor the configured
    // DEFAULT FOR NEW GRIDS (not the legacy fallback for old grids). Other
    // files and mixed/multiple drops retain their previous insertion format.
    // The existing grid drop handler handles images dropped INSIDE a grid.
    let insertedMarkdown=markdown.join('\n\n');
    const createsGrid=files.length===1 && LMS_GRID_EXTERNAL_IMAGE_EXT.test(files[0].name) &&
      Boolean(lmsGridImageSource(markdown[0]));
    if (createsGrid) {
      const cols=Math.max(1,Math.min(8,
        Math.round(Number(lmsPluginSettings?.gridColumns) || DEFAULT_GRID_COLUMNS)));
      insertedMarkdown=lmsGridMarkdown([markdown[0]],cols);
    }
    const change=changeFor(cm.state.doc,insertedMarkdown);
    if (!change) throw new Error(uiText("ui.insertion-position-no-longer-available"));
    let anchor=change.lmsExternalBlock ? change.from+change.insert.length : lmsFileDropCaret(cm.state.doc,change);
    if (createsGrid) {
      const beforeNextBlock=change.lmsExternalBlock && change.insert.endsWith('\n\n');
      anchor=change.from+change.insert.length+(beforeNextBlock?0:1);
      change.insert+=beforeNextBlock?'\n\n':'\n';
    }
    cm.dispatch({changes:{from:change.from,to:change.to,insert:change.insert},
      selection:{anchor},
      scrollIntoView:false,userEvent:asFileBlock?'input.lms-file-insert':'input.lms-file-drop'});
    committed=true;
    return files.length;
  } catch(error) {
    if (!committed) {
      const currentText=cm.state.doc.toString();
      for (const asset of created.reverse()) {
        // Never delete user content: only newly created files from this import
        // can be removed, and only if no reference was committed meanwhile.
        if (currentText.includes(asset.path)) continue;
        try {
          if (app.vault.getAbstractFileByPath(asset.path)===asset.file)
            await app.vault.delete(asset.file);
          else if (await app.vault.adapter.exists(asset.path) && !protectionFor(app)?.covers(asset.path))
            await app.vault.adapter.remove(asset.path);
        } catch(cleanupError) {
          console.warn('[LMS] Unvollständig bereinigter Dateiimport',asset.path,cleanupError);
          new Notice(uiText("ui.check-imported-attachment", {0: (asset.path)}),12000);
        }
      }
    }
    throw error;
  } finally {
    lmsUnsupportedFileDropLocks.delete(notePath);
  }
}
function lmsAddFileBlockInsertItem(menu, app, view, line, {section, separator=false}={}) {
  if (!view?.state || view.state.readOnly) return;
  const note = lmsFileForEditor(app,view);
  if (!(note instanceof TFile) || note.extension !== 'md') return;
  const doc = view.state.doc;
  if (doc.length && !Number.isInteger(line)) return;
  const block = doc.length ? markdownBlockRange(view,line) : null;
  const anchor = block?.callout || block;
  if (!lmsCanInsertAfterBlock(view,anchor)) return;
  if (block?.kind === 'codeblock' && (block.first === block.last ||
      !isClosingFence(doc.line(block.last).text,fenceInfo(doc.line(block.first).text)))) return;
  const beforeLine = block && block.kind !== 'empty' ? anchor.last + 1 : block?.first ?? 1;
  if (!lmsExternalBlockInsertChange(doc,beforeLine,'test')) return;

  if (separator) menu.addSeparator();
  menu.addItem(item => {
    item.setTitle(uiText('editor.insertFileBlock')).setIcon('file-plus');
    if (section) item.setSection(section);
    item.onClick(() => {
      const sourceIsCurrent = () => !view.destroyed && view.state.doc === doc &&
        !view.state.readOnly && lmsFileForEditor(app,view) === note;
      if (!sourceIsCurrent()) return;
      const ownerDocument = view.dom.ownerDocument;
      const input = ownerDocument.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.addEventListener('cancel', () => input.remove(), {once:true});
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        input.remove();
        if (!file) return;
        if (!sourceIsCurrent()) {
          new Notice(uiText("ui.the-note-was-changed-during-the-import"));
          return;
        }
        void lmsImportLocalFiles(app,view,note,[file],{beforeLine},{asFileBlock:true}).catch(error =>
          new Notice(uiText("ui.could-not-insert-the-file-as-a", {0:error.message}),8000));
      }, {once:true});
      ownerDocument.body.appendChild(input);
      input.click();
    });
  });
}
function lmsHandleExternalFileDrop(app,event,editor,info) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const files=lmsExternalDropBatch(event.dataTransfer);
  if (!files || !(event.target instanceof Element) ||
      event.target.closest('.callout[data-callout="lms-grid"]')) return;
  const owner=lmsExternalFileDropOwner(app,info,editor);
  if (!owner) return;
  const {cm,note}=owner;
  const preview=lmsExternalFileTarget(cm,event.clientX,event.clientY,event.target);
  const pos=preview ? {beforeLine:preview.beforeLine} :
    cm.posAtCoords({x:event.clientX,y:event.clientY});
  const plan=typeof pos==='object'
    ? lmsExternalBlockInsertChange(cm.state.doc,pos.beforeLine,'test')
    : lmsExternalDropInsertChange(cm.state.doc,pos,'test');
  if (!plan) return;
  event.preventDefault(); // Obsidian must not perform a second native import.
  if (lmsUnsupportedFileDropLocks.has(note.path)) {
    new Notice(uiText("ui.a-file-import-is-already-running-for"));
    return;
  }
  void lmsImportLocalFiles(app,cm,note,files,pos).catch(error=>{
    console.warn('[LMS] Externer Dateidrop fehlgeschlagen:',error);
    new Notice(uiText("ui.could-not-insert-the-file-as-a", {0: (error.message)}),8000);
  });
}

// A Live Preview click to the right of a narrow embedded PDF otherwise puts
// CodeMirror's caret on the PDF source line, revealing ![[...]]. Intercept
// left-button down only in the horizontal blank region beside an existing PDF.
function lmsPdfBlankMouseDown(event) {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !(event.target instanceof Element)) return;
  const editor=event.target.closest('.markdown-source-view.is-live-preview');
  if (!editor || !event.target.closest('.cm-content')) return;
  for (const pdf of editor.querySelectorAll('.cm-content .pdf-embed')) {
    const rect=pdf.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || event.clientY < rect.top || event.clientY >= rect.bottom ||
        event.clientX <= rect.right || event.clientX >= editor.getBoundingClientRect().right) continue;
    // Disallow a click only in whitespace, never on another interactive element.
    if (event.target.closest('a,button,input,textarea,.pdf-embed')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
}

// LMS 0.19.169: An Obsidian-native YouTube player is backed by ONE portable
// Markdown line. CodeMirror reveals that raw line when a pointer event gives
// the otherwise empty part of the rendered row the caret. The previous guard
// required iframe[src] and x > iframe.right: it missed clicks above/left of
// the player, a still-loading/non-iframe preview and the player wrapper itself.
// Match the exact backing source line from the owning CM6 view, not just an
// incidental iframe or an assumed DOM shape. The real YouTube play/control
// surface stays native: no overlay, player replacement or synthetic click.
function lmsYoutubeAtDocumentPoint(view, x, y) {
  const doc=view?.state?.doc;
  if (!doc || typeof view.posAtCoords!=='function') return false;
  const contentRect=view.contentDOM?.getBoundingClientRect?.();
  // A click in a wide empty row can map to its end or even yield null at x.
  // Retry near the beginning of THAT SAME visual row (same y). Never guess a
  // neighbouring document line from an x/y-independent selection position.
  const xs=[x];
  if (contentRect && Number.isFinite(contentRect.left)) {
    xs.push(contentRect.left+8, contentRect.left+36);
  }
  for (const probeX of xs) {
    let pos;
    try {pos=view.posAtCoords({x:probeX,y});} catch (_) {continue;}
    if (!Number.isInteger(pos) || pos<0 || pos>doc.length) continue;
    if (lmsYoutubeLineSource(doc.lineAt(pos).text)?.embedded) return true;
  }
  return false;
}
// Map the visual CM6 row directly as a fallback when a loading embed has
// no iframe yet and posAtCoords returns the following source line. This is
// restricted to actual visible CM rows, never guessed from editor selection.
function lmsYoutubeAtVisualRow(view, target, y) {
  const content=view?.contentDOM, doc=view?.state?.doc;
  if (!content || !doc || typeof view.posAtDOM!=='function') return false;
  const exact=target.closest('.cm-line');
  const rows=exact && content.contains(exact) ? [exact]
    : content.querySelectorAll('.cm-line');
  for (const row of rows) {
    const rect=row.getBoundingClientRect();
    if (y<rect.top || y>=rect.bottom) continue;
    try {
      const pos=view.posAtDOM(row,0);
      if (Number.isInteger(pos) && pos>=0 && pos<=doc.length &&
          lmsYoutubeLineSource(doc.lineAt(pos).text)?.embedded) return true;
    } catch (_) { /* Ignore a non-CM DOM widget without a position mapping. */ }
  }
  return false;
}
function lmsYoutubeBlankClickGuard(event) {
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const target=event.target;
  const live=target.closest('.markdown-source-view.is-live-preview');
  if (!live) return; // Source Mode and Reading View are never intercepted.
  const root=target.closest('.cm-editor');
  if (!root || !live.contains(root)) return;
  const scroller=root.querySelector('.cm-scroller');
  if (!scroller || !scroller.contains(target)) return; // not toolbars/sidebar
  // Native player controls (including a Play button implemented in host DOM)
  // remain usable. Iframe events originating inside its own document never
  // propagate to this capture handler; an event directly on iframe is exempt.
  if (target.closest('iframe, video, audio, button, input, textarea, select, '
    + '[role="button"], .edit-block-button, .ytp-large-play-button, .ytp-play-button')) return;
  const editorRect=root.getBoundingClientRect();
  if (event.clientX<editorRect.left || event.clientX>=editorRect.right ||
      event.clientY<editorRect.top || event.clientY>=editorRect.bottom) return;
  let backingYoutube=false;
  try {
    const view=typeof EditorView.findFromDOM==='function' ? EditorView.findFromDOM(root) : null;
    if (view) backingYoutube=lmsYoutubeAtDocumentPoint(view,event.clientX,event.clientY) ||
      lmsYoutubeAtVisualRow(view,target,event.clientY);
  } catch (_) { /* Native iframe geometry can still resolve the exact embed. */ }
  if (!backingYoutube) {
    // An inline player may be taller than its CM6 source row, and
    // posAtCoords can map the whitespace to the line AFTER the widget.
    // Recognize its real iframe rectangle, but only for validated YouTube URLs
    // and only at the SAME y and visual row. No generic iframe is protected.
    const clickedRow=target.closest('.cm-line');
    for (const frame of root.querySelectorAll('iframe[src]')) {
      if (!lmsYoutubeUrl(frame.getAttribute('src')||'')) continue;
      const frameRow=frame.closest('.cm-line');
      if (clickedRow && frameRow && clickedRow!==frameRow) continue;
      const r=frame.getBoundingClientRect();
      if (r.width>0 && r.height>0 && event.clientY>=r.top && event.clientY<r.bottom) {
        backingYoutube=true;
        break;
      }
    }
  }
  if (!backingYoutube) return;
  // In the rendered video region there is no text caret to place. Stop
  // pointer/mouse/click before CM6 focuses the portable source, including
  // clicks to the left/right or on the otherwise inert player background.
  event.preventDefault();
  event.stopImmediatePropagation();
}

// LMS 0.19.146: A partially filled image grid has an empty CSS grid track.
// A normal click on its blank area otherwise focuses CodeMirror's callout
// source, although the native <> edit button already provides explicit edit.
// Intercept before the editor receives pointer/mouse/click events. Never intercept
// actual thumbnail clicks, captions, controls, modifier keys or other callouts;
// the image lightbox, grid drag/drop, LMS margin and native edit stay intact.
function lmsGridBlankClickGuard(event) {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey ||
      event.shiftKey || !(event.target instanceof Element)) return;
  const grid=event.target.closest(
    '.markdown-source-view.is-live-preview .callout[data-callout="lms-grid"]');
  if (!grid) return;
  if (event.target.closest('.image-embed, .internal-embed, img, .lms-grid-caption')) return;
  const control=event.target.closest(
    '.edit-block-button, .lms-grid-target-button, a, button, input, textarea, select, ' +
    '[role="button"], [contenteditable="true"]');
  // The entire CM editor is contenteditable. Only an editable element or
  // control INSIDE the gallery can exempt this event; never its CM ancestor.
  if (control && grid.contains(control)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

// Keep horizontal rules and managed Weblink cards rendered on click.
function lmsRenderedCalloutOrRuleClickGuard(event) {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey ||
      event.shiftKey || !(event.target instanceof Element)) return;
  const target = event.target;
  const live = target.closest('.markdown-source-view.is-live-preview');
  if (!live) return;

  const callout = target.closest('.callout');
  if (callout && live.contains(callout)) {
    const kind = (callout.getAttribute('data-callout') || '').toLowerCase();
    // LMS 0.19.161: A rendered LMS-WEB card must remain visual when its
    // background, title area or domain text is clicked. CodeMirror otherwise
    // converts the entire rendered callout back to Markdown on mousedown.
    // Block pointer/mousedown BEFORE that transition; on the following click,
    // let the Web Viewer handler and image previews receive the click.
    // The explicit native edit button remains available.
    if (kind === 'lms-web') {
      const editControl = target.closest(
        '.edit-block-button, input, textarea, select, button, [role="button"], [contenteditable="true"]');
      // CodeMirror's outer contenteditable ancestor is NOT inside the card.
      if (editControl && callout.contains(editControl)) return;
      const nativeAction = target.closest('a[href], .image-embed, .internal-embed, img');
      if (event.type === 'click' && (lmsRenderedWebCardLink(callout) ||
          (nativeAction && callout.contains(nativeAction)))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    // Ordinary callouts enter editing in the view's own mousedown handler.
    return;
  }

  // 0.19.159: Obsidian's rendered horizontal rule uses .cm-line.hr,
  // frequently containing an actual <hr> widget. The previous guard checked
  // HyperMD-hr/.cm-hr but not this native `.hr` class, so a click directly
  // on the line could still reveal the Markdown. In addition, a replaced
  // CodeMirror widget cannot always be mapped reliably via posAtDOM().
  const row = target.closest('.cm-line');
  if (!row || !live.contains(row)) return;
  if (row.classList.contains('hr')) {
    // `.cm-line.hr` itself is Obsidian's rendered HR row, not a textual
    // Markdown line. Its identity is sufficient without a fragile DOM-to-
    // source mapping. Scope remains Live Preview and unmodified left clicks.
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  // Handle older/nonstandard HR renderers conservatively: a recognized HR
  // marker must also correspond to a real Markdown horizontal-rule block.
  if (!(row.classList.contains('HyperMD-hr') || row.classList.contains('cm-hr') ||
        target.closest('hr, .cm-hr'))) return;
  let view;
  try { view = EditorView.findFromDOM(row); } catch (_) { return; }
  if (!view?.state?.doc || !view.dom?.contains(row)) return;
  const positions=[];
  try { positions.push(view.posAtDOM(row,0)); } catch (_) {}
  try { positions.push(view.posAtCoords({x:event.clientX,y:event.clientY})); } catch (_) {}
  const isRule=positions.some(pos => {
    if (!Number.isInteger(pos) || pos<0 || pos>view.state.doc.length) return false;
    const n=view.state.doc.lineAt(pos).number;
    return markdownBlockRange(view,n)?.kind === 'horizontal-rule';
  });
  if (!isRule) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function parseLmsCalloutMarker(text) {
  const match = /^([ \t]*>[ \t]*\[!)([\w-]+)(?:\|([^\]\r\n]*))?\]([-+])?(?:[ \t]+(.*?))?[ \t]*$/.exec(String(text ?? ''));
  if (!match) return null;
  const type = match[2].toUpperCase();
  const marker = {
    type, title: match[5] || '', offset: match[1].length, length: match[2].length,
    columns: null, aspectRatio: '4:3', borderEnabled: false, borderColor: '#cccccc'
  };
  if (!type.startsWith('LMS-')) return marker;
  if (match[4]) return null; // Managed cards do not fold.
  if (type === 'LMS-WEB' && match[3] === 'pkm-weblink') return {...marker, noteWeblink:true};
  if (type === 'LMS-WEB' || type === 'LMS-FILE') return match[3] === undefined ? marker : null;
  if (type !== 'LMS-GRID') return null;
  if (match[3] === undefined) return marker;
  const grid = /^cols-([1-8])(?:-ratio-(1x1|3x4|3x2|2x3|16x9|original))?(?:-border-(off-)?([0-9a-f]{6}))?$/i.exec(match[3]);
  if (!grid) return null;
  marker.columns = Number(grid[1]);
  if (grid[2]) marker.aspectRatio = grid[2].toLowerCase().replace('x', ':');
  marker.borderEnabled = !!grid[4] && !grid[3];
  if (grid[4]) marker.borderColor = '#' + grid[4].toLowerCase();
  return marker;
}

const lmsCalloutTypes = [
  ['note','pencil'], ['abstract','clipboard-list','summary','tldr'], ['info','info'],
  ['todo','check-circle-2'], ['tip','flame','hint','important'],
  ['success','check','check','done'], ['question','help-circle','help','faq'],
  ['warning','alert-triangle','caution','attention'], ['failure','x','fail','missing'],
  ['danger','zap','error'], ['bug','bug'], ['example','list'], ['quote','quote','cite']
];

class LmsCalloutEditIcon extends WidgetType {
  constructor(icon, label) {
    super();
    this.icon = icon;
    this.label = label;
  }
  eq(other) {
    return this.icon === other.icon && this.label === other.label;
  }
  toDOM(view) {
    const element = view.dom.ownerDocument.createElement('span');
    element.className = 'lms-callout-edit-icon';
    element.setAttribute('role', 'img');
    element.setAttribute('aria-label', this.label);
    setIcon(element, this.icon);
    return element;
  }
}

class LmsCalloutEditBullet extends WidgetType {
  toDOM(view) {
    const element = view.dom.ownerDocument.createElement('span');
    element.className = 'lms-callout-edit-bullet';
    element.setAttribute('aria-hidden', 'true');
    element.textContent = '•';
    return element;
  }
}

const lmsCalloutEditBullet = Decoration.replace({widget:new LmsCalloutEditBullet()});

function lmsEditableCalloutAt(state, line) {
  if (!/^ {0,3}>/.test(line.text)) return null;
  const view = {state};
  const info = calloutLineInfo(view, line.number);
  if (!info || info.type.startsWith('LMS-') || info.first === info.last) return null;
  const block = markdownBlockRange(view, info.first);
  if (block?.kind !== 'callout' || block.callout?.first !== info.first) return null;
  return /^ {0,3}>/.test(state.doc.line(info.first).text) ? info : null;
}

function lmsCalloutEditingRanges(doc, info) {
  const first = doc.line(info.first);
  const name = info.type.toLowerCase();
  const type = lmsCalloutTypes.find(([primary,, ...aliases]) => primary === name || aliases.includes(name));
  const colorRole = {abstract:'summary', failure:'fail', danger:'error'}[type?.[0]] ?? type?.[0] ?? 'note';
  const color = name === 'important' ? 'important' : colorRole;
  const title = Decoration.replace({
    widget:new LmsCalloutEditIcon(type?.[1] ?? 'pencil', info.title || name),
  });
  const ranges = [title.range(first.from,first.to)];
  const quoteMarker = Decoration.replace({});
  let fence = null;
  for (let n = info.first; n <= info.last; n++) {
    const line = doc.line(n);
    const role = n === info.first ? 'lms-callout-edit-header' : n === info.last ? 'lms-callout-edit-end' : '';
    ranges.push(Decoration.line({attributes:{
      class:`lms-callout-edit-line ${role}`,
      style:`--lms-callout-edit-tone: var(--callout-${color}, var(--callout-note, 8, 109, 221));`,
    }}).range(line.from));
    if (n === info.first) continue;
    const prefix = /^[ \t]*>[ \t]?/.exec(line.text)?.[0];
    if (!prefix) continue;
    const contentFrom = line.from + prefix.length;
    ranges.push(quoteMarker.range(line.from,contentFrom));
    const text = line.text.slice(prefix.length);
    if (fence) {
      if (isClosingFence(text,fence)) fence = null;
      continue;
    }
    fence = fenceInfo(text);
    if (fence) continue;
    const bullet = /^([ \t]*)[-+*](?=[ \t])/.exec(text);
    if (bullet) {
      const markerFrom = contentFrom + bullet[1].length;
      ranges.push(lmsCalloutEditBullet.range(markerFrom,markerFrom + 1));
    }
  }
  return ranges;
}

const lmsNoCalloutEditing = {starts:[], decorations:Decoration.none};

function lmsCalloutEditingState(state, previous = lmsNoCalloutEditing, changes) {
  if (!lmsLivePreviewState(state)) return lmsNoCalloutEditing;
  const {doc} = state;
  const selected = lmsEditableCalloutAt(state, doc.lineAt(state.selection.main.head));
  const callouts = new Map();
  if (selected) callouts.set(doc.line(selected.first).from, selected);

  // Obsidian can leave the old source lines in place until mouseup, even
  // after the selection has left the callout. Keep their formatting until
  // the native preview takes over. Keep at most two recently edited callouts.
  for (const start of previous.starts) {
    if (callouts.size === 2) break;
    const position = changes ? changes.mapPos(start, 1) : start;
    const line = doc.lineAt(position);
    if (line.from !== position || callouts.has(position)) continue;
    const info = lmsEditableCalloutAt(state, line);
    if (info?.first === line.number) callouts.set(position, info);
  }
  const starts = [...callouts.keys()];
  if (!changes && starts.length === previous.starts.length &&
      starts.every((start, index) => start === previous.starts[index])) return previous;
  const ranges = [...callouts.values()].flatMap(info => lmsCalloutEditingRanges(doc, info));
  return {starts, decorations:Decoration.set(ranges,true)};
}

const lmsCalloutEditingField = StateField.define({
  create: state => lmsCalloutEditingState(state),
  update(value,tr) {
    return tr.docChanged || !tr.startState.selection.eq(tr.state.selection) ||
      lmsLivePreviewState(tr.startState) !== lmsLivePreviewState(tr.state)
      ? lmsCalloutEditingState(tr.state, value, tr.docChanged ? tr.changes : undefined) : value;
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});

// Reading postprocessor and the existing Live Preview render pass share this
// idempotent annotation. Arbitrary Markdown/CSS never becomes a style value.
function lmsStyleRenderedGrids(root) {
  if (!root?.querySelectorAll) return;
  const selector = '.callout[data-callout="lms-grid"]';
  const grids = new Set(root.querySelectorAll(selector));
  const parent = root.closest?.(selector);
  if (parent) grids.add(parent);
  for (const grid of grids) {
    for (const tile of grid.querySelectorAll(':scope > .callout-content > p')) {
      tile.classList.toggle('lms-grid-captioned-tile', !!tile.querySelector('.lms-grid-caption'));
    }
    const metadata = grid.getAttribute('data-callout-metadata');
    const parsed = parseLmsCalloutMarker('> [!LMS-GRID' + (metadata ? '|' + metadata : '') + ']');
    const enabled = parsed?.borderEnabled === true;
    if (grid.classList.contains('lms-grid-border-enabled') !== enabled)
      grid.classList.toggle('lms-grid-border-enabled', enabled);
    if (enabled) {
      if (grid.style.getPropertyValue('--lms-grid-border-color') !== parsed.borderColor)
        grid.style.setProperty('--lms-grid-border-color', parsed.borderColor);
    } else if (grid.style.getPropertyValue('--lms-grid-border-color'))
      grid.style.removeProperty('--lms-grid-border-color');
  }
}

function calloutLineInfo(view, lineNumber) {
  const doc = view.state.doc;
  if (lineNumber < 1 || lineNumber > doc.lines) return null;

  let markerLine = null;
  let marker = null;

  for (let n = lineNumber; n >= 1; n--) {
    const text = doc.line(n).text;
    const parsed = parseLmsCalloutMarker(text);
    if (parsed) {
      markerLine = n;
      marker = parsed;
      break;
    }

    // A non-blockquote line terminates the enclosing callout. A blank line
    // without a blockquote marker does so as well; an empty quoted line (`>`)
    // remains part of the callout.
    if (!/^\s*>/.test(text)) return null;
  }

  if (!markerLine || !marker) return null;

  // Verify that the requested line is still inside the same contiguous
  // blockquote. This prevents a later, unrelated callout from being treated
  // as the parent of the requested line.
  for (let n = markerLine + 1; n <= lineNumber; n++) {
    if (!/^\s*>/.test(doc.line(n).text)) return null;
  }

  let last = markerLine;
  for (let n = markerLine + 1; n <= doc.lines; n++) {
    if (!/^\s*>/.test(doc.line(n).text)) break;
    last = n;
  }

  return {
    type: marker.type,
    noteWeblink: marker.noteWeblink,
    title: marker.title,
    columns: marker.columns,
    aspectRatio: marker.aspectRatio,
    borderEnabled: marker.borderEnabled,
    borderColor: marker.borderColor,
    first: markerLine,
    last,
    contentFirst: markerLine + 1,
    contentLast: last
  };
}

// The LMS title hit-zone selects the complete Callout range, not merely its
// Markdown marker line. Identify the selection using its original container
// target AND the complete selected source range, so individual children and
// unrelated multi-selections can never activate the unwrap command.
function selectedCalloutContainerMarker(view, selectedRanges, selectedTarget) {
  if (!selectedTarget?.isCalloutTarget || selectedTarget.block?.kind !== 'callout' ||
      !Array.isArray(selectedRanges) || selectedRanges.length !== 1) return null;
  const block = selectedTarget.block;
  const info = calloutLineInfo(view, block.first);
  if (!info || ['LMS-GRID', 'LMS-WEB', 'LMS-FILE'].includes(info.type) || block.last !== info.last ||
      selectedRanges[0][0] !== info.first || selectedRanges[0][1] !== info.last) return null;
  return info.first;
}

// 0.19.32: A selected rendered Callout is a structural LMS block, not a
// CodeMirror text selection. Give the user an explicit, safe way to continue
// writing at the end of its last ordinary content line. Only the targeted
// quoted line is touched; a single separating space is added when needed.
// Never append to a title/marker, fenced block, image, list marker or nested
// quoted construct. Other editing gestures keep their native semantics.
// A callout rendered by Live Preview sits UNDER CodeMirror's editable
// .cm-content root. That root must not be treated as an embedded input: doing
// so blocked every click-to-continue handler in 0.19.32. Only nested editable
// controls and genuine interactive elements are excluded.
function lmsCalloutClickIsInteractiveTarget(target, contentDOM) {
  if (target?.nodeType !== 1) return true;
  if (target.closest('a, button, input, textarea, select, [role="button"]')) return true;
  const editable = target.closest('[contenteditable="true"]');
  return Boolean(editable && editable !== contentDOM);
}

function lmsCalloutContinueSpec(view, markerLineNumber) {
  const info = calloutLineInfo(view, markerLineNumber);
  if (!info || info.first !== markerLineNumber ||
      !['INFO', 'WARNING', 'NOTE'].includes(info.type)) return null;
  const doc = view.state.doc;
  // A source-backed `> ` row counts as existing content, even when it is
  // visually empty. Remember it as a fallback, but for a filled callout prefer
  // continuing the last ordinary text paragraph rather than starting another.
  // Never manufacture a second quoted row for an all-blank callout.
  let lastBlank = null;
  for (let n = info.last; n >= info.contentFirst; n--) {
    const line = doc.line(n);
    if (!/^\s*>\s?/.test(line.text)) return null;
    const content = line.text.replace(/^\s*>\s?/, '');
    if (!content.trim()) {
      if (!lastBlank) lastBlank = line;
      continue;
    }
    // Structural Markdown endings are not plain text paragraphs. If a final
    // quoted empty row already exists, the user can type there safely;
    // otherwise leave these structures to native editing.
    if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|`{3,}|~{3,}|>|!\[|\|)/.test(content.trimStart())) {
      if (!lastBlank) return null;
      break;
    }
    const space = /\s$/.test(line.text) ? '' : ' ';
    return {
      ...(space ? { changes: { from: line.to, insert: space } } : {}),
      selection: { anchor: line.to + space.length },
      scrollIntoView: true,
      userEvent: 'input.lms-callout-continue'
    };
  }
  if (!lastBlank) return null;
  const space = /\s$/.test(lastBlank.text) ? '' : ' ';
  return {
    ...(space ? { changes: { from: lastBlank.to, insert: space } } : {}),
    selection: { anchor: lastBlank.to + space.length },
    scrollIntoView: true,
    userEvent: 'input.lms-callout-continue'
  };
}

// Resolve a Callout container into ordinary Markdown lines. A single quoted
// blank between two plain-text paragraphs is the structural separator LMS
// needs inside a Callout; outside the Callout the LMS line-based block model
// does not require it. Remove ONE such separator per run, retaining every
// additional quoted blank and every blank adjacent to headings/boundaries.
// This is an atomic text change; selection and drag behavior stay unchanged.
function unwrapCalloutChange(view, markerLineNumber, removeGeneratedOuterBlank = false) {
  const doc = view.state.doc;
  if (markerLineNumber < 1 || markerLineNumber > doc.lines ||
      !parseLmsCalloutMarker(doc.line(markerLineNumber).text)) return null;
  const info = calloutLineInfo(view, markerLineNumber);
  if (!info || ['LMS-GRID', 'LMS-WEB', 'LMS-FILE'].includes(info.type) || info.first !== markerLineNumber) return null;

  const firstLine = doc.line(info.first);
  const lastLine = doc.line(info.last);
  const lines = [];
  for (let n = info.contentFirst; n <= info.contentLast; n++) {
    const original = doc.line(n).text;
    if (!/^\s*>/.test(original)) return null;
    lines.push(original.replace(/^\s*> ?/, ''));
  }

  const previous = info.first > 1 ? doc.line(info.first - 1) : null;
  const next = info.last < doc.lines ? doc.line(info.last + 1) : null;
  const previousHasText = Boolean(previous?.text.trim());
  const nextHasText = Boolean(next?.text.trim());

  if (!lines.length) {
    // An empty container has no children to preserve. Retain its former line
    // as the necessary separator only when both outer neighbors have text.
    const to = (next && !(previousHasText && nextHasText))
      ? firstLine.to + 1 : firstLine.to;
    return { from: firstLine.from, to, insert: '', info };
  }

  // A heading terminates its own Markdown block. A quoted blank between two
  // ordinary text paragraphs, by contrast, is required inside Callouts for
  // independent block detection. In a run of N quoted blanks, exactly one is
  // this separator, while the remaining N-1 represent additional empty lines.
  // Do not remove any blank before/after headings or at the Callout boundaries.
  const isPlainParagraphLine = text => {
    const t = text.trim();
    return Boolean(t) &&
      !/^#{1,6}(?:[ \t]+|$)/.test(t) &&
      !/^(?:-{3,}|\*{3,}|_{3,})$/.test(t) &&
      !/^(?:`{3,}|~{3,})/.test(t) &&
      !/^(?:[-+*]|\d+[.)])[ \t]+/.test(t) &&
      !/^>/.test(t);
  };
  const unwrapped = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].trim()) {
      unwrapped.push(lines[i++]);
      continue;
    }
    const start = i;
    while (i < lines.length && !lines[i].trim()) i++;
    const requiredSeparator = start > 0 && i < lines.length &&
      isPlainParagraphLine(lines[start - 1]) && isPlainParagraphLine(lines[i]);
    for (let n = start + (requiredSeparator ? 1 : 0); n < i; n++) {
      unwrapped.push(lines[n]);
    }
  }

  // 0.18.175: Original line boundaries remain in the document outside this
  // replacement. Adding another \n here manufactured visible blank lines on
  // BOTH sides of an unwrapped Callout, even when none had existed before.
  // Never synthesize new outside blank lines during the unwrap.
  const insert = unwrapped.join('\n');

  // The one unquoted blank LMS itself inserted below a Callout (to prevent
  // Markdown lazy continuation) must be removed again on unwrapping.  Do so
  // ONLY with proof from the creating transaction. A pre-existing explicit
  // blank has the same Markdown bytes and must not be erased on a guess.
  let to = lastLine.to;
  if (removeGeneratedOuterBlank && next && next.text === '') {
    to = next.to;
  }
  return { from: firstLine.from, to, insert, info };
}


// 0.18.144: A quoted blank line inside a callout has two potential roles:
// (a) an explicit, freely movable extra blank, or (b) the sole separator of
// two independent Markdown paragraphs. CommonMark requires at least one `>`
// blank in case (b). Determine which selected line(s) must be retained at
// their original location when a delete/move removes an entire blank run.
// This is computed solely from Markdown structure, never from DOM spacing.
function requiredCalloutParagraphSeparators(view, removedLines) {
  const keep = new Set();
  const doc = view.state.doc;
  const isQuotedBlank = (n) => n >= 1 && n <= doc.lines && /^\s*>\s*$/.test(doc.line(n).text);
  for (let n = 1; n <= doc.lines;) {
    if (!isQuotedBlank(n)) { n++; continue; }
    const first = n;
    while (n <= doc.lines && isQuotedBlank(n)) n++;
    const last = n - 1;
    const before = first - 1;
    const after = n;
    if (before < 1 || after > doc.lines) continue;
    // A non-quoted blank or the callout's marker is not a paragraph.
    if (!isCalloutContentLine(doc.line(before).text) ||
        !isCalloutContentLine(doc.line(after).text)) continue;
    if (parseLmsCalloutMarker(doc.line(before).text)) continue;
    if (removedLines.has(before) || removedLines.has(after)) continue;
    let allRemoved = true;
    for (let k = first; k <= last; k++) {
      if (!removedLines.has(k)) { allRemoved = false; break; }
    }
    if (!allRemoved) continue;
    // Headings/rules are independent Markdown blocks and need no separator.
    const previous = markdownBlockRange(view, before);
    const following = markdownBlockRange(view, after);
    if (previous?.kind !== 'line' || following?.kind !== 'line' ||
        !previous.callout || !following.callout ||
        previous.callout.first !== following.callout.first) continue;
    keep.add(first);
  }
  return keep;
}

function isCalloutContentLine(text) {
  return /^\s*>/.test(String(text ?? ''));
}

function isClosingFence(text, fence) {
  if (!fence) return false;
  const re = new RegExp(`^\\s*${fence.char}{${fence.length},}\\s*$`);
  return re.test(text);
}

const lmsFrontmatterCache = new WeakMap();

// 0.19.107: YAML-Frontmatter is never an LMS block or drag destination.
// Inspect the LIVE document, not asynchronous metadataCache positions: a
// property editor can update the opening/closing delimiters while LMS is open.
// Only unindented YAML delimiters close frontmatter; indented '---' inside a
// multi-line property value must not terminate the protected region.
function lmsProtectedFrontmatter(doc) {
  if (!doc || doc.lines < 1 || !/^\uFEFF?---[ \t]*$/.test(doc.line(1).text)) return null;
  const cached = lmsFrontmatterCache.get(doc);
  if (cached) return cached;
  for (let n = 2; n <= doc.lines; n++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(n).text)) {
      const result = {
        lastLine: n,
        bodyStart: n < doc.lines ? doc.line(n + 1).from : doc.length,
        closed: true
      };
      lmsFrontmatterCache.set(doc, result);
      return result;
    }
  }
  // Ambiguous/incomplete frontmatter: fail closed for LMS block moves.
  const result = { lastLine: doc.lines, bodyStart: doc.length, closed: false };
  lmsFrontmatterCache.set(doc, result);
  return result;
}

function lmsMoveRespectsFrontmatter(doc, sources, insertAt) {
  const fm = lmsProtectedFrontmatter(doc);
  if (!fm) return true;
  if (!fm.closed || !Number.isInteger(insertAt) || insertAt < fm.bodyStart) return false;
  return Boolean(sources?.length) && sources.every(source =>
    source && Number.isInteger(source.from) && source.from >= fm.bodyStart &&
    Number.isInteger(source.first) && source.first > fm.lastLine &&
    (source.moveTo ?? source.to) <= doc.length);
}

function lmsMoveChangesRespectFrontmatter(doc, changes) {
  const fm = lmsProtectedFrontmatter(doc);
  if (!fm) return true;
  return fm.closed && Array.isArray(changes) && changes.every(change =>
    Number.isInteger(change.from) && change.from >= fm.bodyStart);
}

// Liefert den vollständigen Markdown-Block, zu dem eine Editorzeile gehört.
// In 0.14.1 werden neben normalen Einzelzeilen erstmals Fenced Code Blocks
// als EIN verschiebbarer Block behandelt. Die Erkennung arbeitet ausschließlich
// auf dem vorhandenen Markdown und schreibt keinerlei Metadaten in die Datei.
// Match native Markdown list markers.
// `kind` is used both for the Blocktyp status and atomic Markdown changes.
function lmsListItemParts(text) {
  const match = /^([ \t]{0,3})([-+*]|\d{1,9}[.)])[ \t]+(?:\[([ xX])\](?:[ \t]+|$))?(.*)$/.exec(String(text ?? ''));
  if (!match || isForbiddenCalloutHorizontalRuleLine(text)) return null;
  const marker = match[2];
  return {
    indent: match[1], marker, task: match[3] !== undefined,
    checked: /^[xX]$/.test(match[3] || ''), content: match[4],
    kind: match[3] !== undefined ? 'task' : /^\d/.test(marker) ? 'numbered' : 'bullet'
  };
}

// Native Markdown list-tree index.  One bounded scan per immutable CM Text
// object avoids repeated full-note scans while moving over the LMS margin.
// Root items own their indented descendants and continuation paragraphs.
// Ambiguous special content is protected rather than partially selected.
const lmsListTreeCache = new WeakMap();
const LMS_LIST_SEPARATOR = '<!-- -->';
function lmsListIndentColumns(text) {
  let column = 0;
  for (const ch of String(text || '')) {
    if (ch === ' ') column++;
    else if (ch === '\t') column += 4 - column % 4;
    else break;
  }
  return column;
}
function lmsListMarkerAny(text) {
  const match = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+)(?:\[([ xX])\]([ \t]+|$))?(.*)$/.exec(String(text ?? ''));
  if (!match || isForbiddenCalloutHorizontalRuleLine(text)) return null;
  const column = lmsListIndentColumns(match[1]);
  // Only CommonMark's ordinary list marker spacing; large gaps can denote
  // indented code rather than a list marker.
  if (lmsListIndentColumns(match[3]) > 4) return null;
  const prefixLength = match[0].length - match[6].length;
  const bodyColumn = lmsListIndentColumns(match[1] + ' '.repeat(match[2].length) + match[3]);
  const kind = match[4] !== undefined ? 'task' : /^\d/.test(match[2]) ? 'numbered' : 'bullet';
  return { indentColumn:column, bodyColumn, prefixLength, kind,
    indent:match[1], marker:match[2], spacing:match[3], content:match[6] };
}
function lmsListTree(doc) {
  if (!doc) return {roots:[], owner:[], groups:[], fenced:new Set(), separators:[]};
  const cached = lmsListTreeCache.get(doc);
  if (cached) return cached;
  const owner = new Array(doc.lines + 1);
  const roots = [], groups = [], separators = [];
  const frontmatter = lmsProtectedFrontmatter(doc);
  let fence = null;
  const fenced = new Set();
  for (let n = frontmatter ? frontmatter.lastLine + 1 : 1; n <= doc.lines; n++) {
    const t = doc.line(n).text;
    if (fence) {
      fenced.add(n);
      if (isClosingFence(t, fence)) fence = null;
    } else if (fenceInfo(t)) {
      fence = fenceInfo(t);
      fenced.add(n);
    } else if (t === LMS_LIST_SEPARATOR && n > 1 && !doc.line(n - 1).text.trim()) {
      separators.push(doc.line(n).from);
    }
  }
  for (let n = frontmatter ? frontmatter.lastLine + 1 : 1; n <= doc.lines; n++) {
    if (owner[n] || fenced.has(n) || /^\s*>/.test(doc.line(n).text)) continue;
    const marker = lmsListItemParts(doc.line(n).text);
    const detail = marker && lmsListMarkerAny(doc.line(n).text);
    if (!detail || detail.indentColumn > 3) continue;
    const entry = {...detail,first:n,last:n,valid:true};
    let j = n + 1;
    while (j <= doc.lines) {
      const line = doc.line(j).text;
      const nextMarker = lmsListMarkerAny(line);
      const indent = lmsListIndentColumns(line);
      if (fenced.has(j)) { entry.valid = false; break; }
      if (nextMarker && nextMarker.indentColumn <= entry.indentColumn) break;
      if (/^\s*>/.test(line)) break;
      if (!line.trim()) {
        let k = j + 1;
        while (k <= doc.lines && !doc.line(k).text.trim()) k++;
        if (k > doc.lines) break;
        const ahead = doc.line(k).text;
        const aheadMarker = lmsListMarkerAny(ahead);
        // A blank before the next sibling is a list separator, not a child.
        if (aheadMarker && aheadMarker.indentColumn <= entry.indentColumn) break;
        if (lmsListIndentColumns(ahead) < entry.bodyColumn ||
            fenced.has(k) || /^\s*>/.test(ahead)) break;
        for (let b=j;b<k;b++) owner[b]=entry;
        entry.last=k-1;
        j=k;
        continue;
      }
      if (nextMarker && nextMarker.indentColumn < entry.bodyColumn) break;
      // Lazy (unindented) continuation is valid only without a blank; do not
      // assimilate independently structured headings, rules and tables.
      if (indent < entry.bodyColumn &&
          (/^\s{0,3}#{1,6}(?:\s|$)/.test(line) ||
           isForbiddenCalloutHorizontalRuleLine(line) || /^\s*\|/.test(line))) break;
      if (/^\s*(`{3,}|~{3,}|<!--|<\w+)/.test(line) ||
          /!\[\[|!\[[^\]]*\]\(/.test(line)) entry.valid = false;
      entry.last=j;
      owner[j]=entry;
      j++;
    }
    owner[n]=entry;
    roots.push(entry);
    n=entry.last;
  }
  for (let i=0;i<roots.length;) {
    const start=roots[i]; let end=start; let j=i+1;
    while (j<roots.length) {
      const next=roots[j];
      if (end.kind !== next.kind || end.indentColumn !== next.indentColumn ||
          next.first - end.last > 2) break;
      let betweenBlank = true;
      for (let k=end.last+1;k<next.first;k++) {
        if (doc.line(k).text.trim()) {betweenBlank=false;break;}
      }
      if (!betweenBlank) break;
      end=next; j++;
    }
    const group={first:start.first,last:end.last,count:j-i,
      valid:roots.slice(i,j).every(r=>r.valid),kind:start.kind};
    groups.push(group);
    for(let k=i;k<j;k++) roots[k].group=group;
    i=j;
  }
  const result={roots,owner,groups,fenced,separators};
  lmsListTreeCache.set(doc,result);
  return result;
}
function lmsListRootAtLine(view, n) {
  return lmsListTree(view?.state?.doc).owner[n] || null;
}
function lmsListGroupAtLine(view, n) {
  const item=lmsListRootAtLine(view,n);
  return item?.valid && item.group?.valid ? item.group : null;
}
// Resolve the nearest active nested marker, not just the top-level item.
// A continuation after a child must align with that child's text column;
// after dedenting back to the parent it must align with the parent's text.
function lmsListContinuationMarker(doc, entry, lineNumber) {
  const levels = [{ ...entry, from: doc.line(entry.first).from }];
  for (let n=entry.first+1;n<=lineNumber;n++) {
    const { from, text } = doc.line(n);
    const marker=lmsListMarkerAny(text);
    if (marker && marker.indentColumn>entry.indentColumn) {
      while (levels.length>1 && marker.indentColumn<levels[levels.length-1].bodyColumn)
        levels.pop();
      levels.push({ ...marker, from });
    } else if (text.trim()) {
      const col=lmsListIndentColumns(text);
      while (levels.length>1 && col<levels[levels.length-1].bodyColumn)
        levels.pop();
    }
  }
  return levels[levels.length - 1];
}

function lmsListParagraphContext(view, line) {
  const { doc } = view.state;
  let contextLine = line.number;
  // An indented empty line can still be the paragraph just opened with
  // Shift+Enter. A completely blank separator has no such ownership.
  if (!line.text.trim()) {
    if (!line.text) return null;
    while (contextLine > 1 && !doc.line(contextLine).text.trim()) contextLine--;
  }
  const entry = lmsListRootAtLine(view, contextLine);
  return entry ? { entry, contextLine } : null;
}

function lmsListBreakChange(view) {
  const state=view?.state, doc=state?.doc, selection=state?.selection?.main;
  if (!doc || !selection?.empty || state.readOnly || state.selection.ranges.length !== 1) return null;
  const position=selection.head;
  const line=doc.lineAt(position);
  const context = lmsListParagraphContext(view, line);
  if (!context) return null;
  const { entry, contextLine } = context;
  if (contextLine !== line.number && position !== line.to) return null;
  const marker = lmsListMarkerAny(line.text);
  // Never split the bullet, task checkbox or ordinal itself.
  if (marker && position - line.from <= marker.prefixLength) return null;
  if (!marker && lmsListParagraphBoundary(line.text)) return null;
  const { bodyColumn } = lmsListContinuationMarker(doc, entry, contextLine);
  const indent = ' '.repeat(bodyColumn);
  if (contextLine !== line.number) {
    if (lmsListIndentColumns(line.text) < bodyColumn) return null;
    return { from: line.from, to: line.to, insert: '\n' + indent };
  }
  const before = doc.sliceString(line.from, position).trimEnd();
  if (!before.trim()) return null;
  const after = doc.sliceString(position, line.to);
  return { from: line.from + before.length, to: line.to - after.trimStart().length, insert: '\n\n' + indent };
}

function lmsListParagraphBoundary(text) {
  return isForbiddenCalloutHorizontalRuleLine(text) ||
    /^\s*(?:>|#{1,6}(?:\s|$)|\||<[\w!\/]|!\[|\[[^\]\r\n]+\]:)/.test(text);
}

function lmsIndentSelectedListParagraphs(view) {
  const state = view?.state;
  const selection = state?.selection?.main;
  if (!selection || selection.empty || state.readOnly || state.selection.ranges.length !== 1) return [];
  const doc = state.doc;
  const first = doc.lineAt(selection.from).number;
  const last = doc.lineAt(selection.to - 1).number;
  const tree = lmsListTree(doc);
  const changes = [];
  let item = null;
  for (let n = first; n <= last; n++) {
    const line = doc.line(n);
    if (tree.fenced.has(n)) {
      item = null;
      continue;
    }
    if (lmsListMarkerAny(line.text)) {
      if (tree.owner[n]?.first === n) item = tree.owner[n];
      continue;
    }
    if (!item || !line.text.trim()) continue;
    // The selection expresses ownership of plain paragraphs, never of a
    // separate Markdown block such as an embedded file, heading or table.
    if (lmsListParagraphBoundary(line.text) ||
        (n < doc.lines && /^ {0,3}(?:=+|-+)[ \t]*$/.test(doc.line(n + 1).text))) {
      item = null;
      continue;
    }
    if (lmsListIndentColumns(line.text) < item.bodyColumn) {
      const leading = /^[ \t]*/.exec(line.text)[0];
      changes.push({from:line.from,to:line.from+leading.length,insert:' '.repeat(item.bodyColumn)});
    }
  }
  return changes;
}

// High-priority CodeMirror keymap: the document-level event listener did not
// reliably receive Shift+Enter after native Obsidian view transformations.
// Return false outside recognized list items: normal editor behavior is native.
function lmsApplyListBreak(view, checking = false) {
  const change = lmsListBreakChange(view);
  if (!change) return false;
  if (!checking) view.dispatch({
    changes: change,
    selection: EditorSelection.cursor(change.from + change.insert.length),
    scrollIntoView: true,
    userEvent: 'input.lms-list-paragraph'
  });
  return true;
}

function lmsRenumberFollowingItems(doc, lineNumber, item, digits, delimiter, newMarker) {
  const changes = [];
  let number = Number(digits);
  let bodyColumn = item.bodyColumn;
  // When an ordinal gets wider, keep any following paragraphs and nested
  // items at the same indentation relative to their own marker.
  let indentDelta = lmsListIndentColumns(item.indent + ' '.repeat(newMarker.length) + item.spacing) - bodyColumn;
  let afterBlank = false;
  for (let n = lineNumber + 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (!line.text.trim()) {
      afterBlank = true;
      continue;
    }
    const marker = lmsListMarkerAny(line.text);
    const indent = lmsListIndentColumns(line.text);
    if (marker && indent === item.indentColumn) {
      const expected = String(number + 1).padStart(digits.length, '0') + delimiter;
      if (marker.marker !== expected) break;
      number++;
      const next = String(number + 1).padStart(digits.length, '0') + delimiter;
      if (next.length > 10) break;
      const start = line.from + marker.indent.length;
      changes.push({ from: start, to: start + expected.length, insert: next });
      bodyColumn = marker.bodyColumn;
      indentDelta = lmsListIndentColumns(marker.indent + ' '.repeat(next.length) + marker.spacing) - bodyColumn;
    } else if (indent >= bodyColumn) {
      if (indentDelta) {
        const leading = line.text.match(/^[ \t]*/)[0];
        changes.push({ from: line.from, to: line.from + leading.length, insert: ' '.repeat(indent + indentDelta) });
      }
    } else if (afterBlank || marker || lmsListParagraphBoundary(line.text)) {
      break;
    }
    afterBlank = false;
  }
  return changes;
}

function lmsListParagraphSplit(state, line, cursor) {
  const { doc } = state;
  const contentEnd = line.from + line.text.trimEnd().length;
  if (cursor >= contentEnd) return { from: contentEnd, to: line.to };
  // The caret can sit before closing emphasis in Live Preview. Keep those
  // markers with the preceding text when they are the whole visible tail.
  if (/^[*_~`=]+$/.test(doc.sliceString(cursor, contentEnd))) {
    const tree = ensureSyntaxTree(state, contentEnd, 20);
    let end = cursor;
    while (end < contentEnd) {
      const token = tree?.resolveInner(end, 1);
      if (!token || token.from > end || token.to <= end ||
          !token.name.split('_').some(tag => /^formatting-.*-end$/.test(tag))) break;
      end = token.to;
    }
    if (end === contentEnd) return { from: end, to: line.to };
  }
  const before = doc.sliceString(line.from, cursor).trimEnd();
  if (!before.trim()) return null;
  const rest = doc.sliceString(cursor, line.to).trimStart();
  return { from: line.from + before.length, to: line.to - rest.length };
}

function lmsFinishListOnEmptyItem(view, line, marker, cursor) {
  if (marker.content.trim() || cursor < line.from + marker.prefixLength) return false;
  const { doc } = view.state;
  let previous = line.number - 1;
  while (previous > 0 && !doc.line(previous).text.trim()) previous--;
  const root = lmsListRootAtLine(view, previous);
  if (!root) return false;
  const item = lmsListContinuationMarker(doc, root, previous);
  if (marker.indentColumn !== item.indentColumn || marker.kind !== item.kind ||
      marker.marker.replace(/^\d+/, '') !== item.marker.replace(/^\d+/, '')) return false;

  let following = line.number + 1;
  while (following <= doc.lines && !doc.line(following).text.trim()) following++;
  // An empty marker can have children, or sit before more of the enclosing
  // item. Leave native outdenting in charge while there is content below it.
  if (following <= doc.lines && lmsListIndentColumns(doc.line(following).text) >= root.bodyColumn) return false;

  // Obsidian parses two same-type Markdown lists as one even across repeated
  // blanks. An unindented HTML comment with a blank before it splits them.
  const leadingBlank = previous === line.number - 1 ? '\n' : '';
  const insert = leadingBlank + LMS_LIST_SEPARATOR + '\n';
  const trailingBlank = following === line.number + 1 ? '\n' : '';
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: insert + trailingBlank },
    selection: EditorSelection.cursor(line.from + insert.length),
    scrollIntoView: true,
    userEvent: 'input.finish-list'
  });
  return true;
}

function lmsHandleListEnter(view) {
  const state = view.state;
  const { doc, selection, readOnly } = state;
  if (readOnly || selection.ranges.length !== 1 || !selection.main.empty) return false;
  const cursor = selection.main.head;
  const line = doc.lineAt(cursor);
  const marker = lmsListMarkerAny(line.text);
  if (marker) return lmsFinishListOnEmptyItem(view, line, marker, cursor);
  if (lmsListParagraphBoundary(line.text)) return false;
  const context = lmsListParagraphContext(view, line);
  if (!context || line.number === context.entry.first) return false;
  const { entry, contextLine } = context;
  const indent = lmsListIndentColumns(line.text);
  const empty = contextLine !== line.number;
  let item = lmsListContinuationMarker(doc, entry, contextLine);
  if (indent < item.bodyColumn) {
    if (empty || !doc.line(line.number - 1).text.trim()) return false;
    // Unindented text can continue an existing paragraph on the immediately
    // following source line. A new paragraph after a blank needs indentation.
    item = lmsListContinuationMarker(doc, entry, line.number - 1);
  }
  if (indent >= item.bodyColumn + 4) return false;
  const range = empty ? { from: line.from, to: line.to } : lmsListParagraphSplit(state, line, cursor);
  if (!range) return false;
  const ordered = /^(\d+)([.)])$/.exec(item.marker);
  let prefix = item.marker;
  if (ordered) {
    const next = String(Number(ordered[1]) + 1).padStart(ordered[1].length, '0');
    if (next.length > 9) return false;
    prefix = next + ordered[2];
  }
  const insert = (empty ? '' : '\n') + item.indent + prefix + item.spacing + (item.kind === 'task' ? '[ ] ' : '');
  const changes = [{ ...range, insert }];
  if (ordered) changes.push(...lmsRenumberFollowingItems(doc, line.number, item, ordered[1], ordered[2], prefix));
  view.dispatch({ changes, selection: EditorSelection.cursor(range.from + insert.length),
    scrollIntoView: true, userEvent: 'input.continue-list' });
  return true;
}

const lmsListParagraphKeymap = Prec.highest(keymap.of([
  { key:'Shift-Enter', run:lmsApplyListBreak },
  { key:'Enter', run:lmsHandleListEnter }
]));

function lmsListLineElement(view, position) {
  const { node } = view.domAtPos(position);
  return (node.nodeType === 1 ? node : node.parentElement)?.closest('.cm-line');
}

const lmsListParagraphAlignment = ViewPlugin.fromClass(class {
  constructor(view) {
    this.aligned = new Set();
    this.markerOffsets = new Map();
    this.measure(view);
  }

  update(update) {
    if (update.docChanged) this.markerOffsets.clear();
    this.measure(update.view);
  }

  measure(view) {
    view.requestMeasure({ key: this, read: () => this.measureLines(view), write: lines => {
      for (const element of this.aligned) {
        if (!lines.has(element)) this.resetLine(element);
      }
      for (const [element, { padding, indent }] of lines) {
        element.classList.add('lms-list-paragraph-aligned');
        element.style.setProperty('--lms-list-padding', padding);
        element.style.setProperty('--lms-list-indent', indent);
      }
      this.aligned = new Set(lines.keys());
    } });
  }

  measureLines(view) {
    const lines = new Map();
    if (!view.dom.closest('.markdown-source-view.is-live-preview')) return lines;
    const { doc } = view.state;
    const { owner } = lmsListTree(doc);
    const content = view.contentDOM.getBoundingClientRect();
    const win = view.dom.ownerDocument.defaultView;
    const last = doc.lineAt(view.viewport.to).number;
    for (let n = doc.lineAt(view.viewport.from).number; n <= last; n++) {
      const item = owner[n];
      if (!item || n === item.first) continue;
      const line = doc.line(n);
      const trimmed = line.text.trimStart();
      if (!trimmed.trimEnd() || lmsListMarkerAny(line.text) || lmsListParagraphBoundary(line.text)) continue;
      const start = line.to - trimmed.length;
      const element = lmsListLineElement(view, start);
      if (!element || element.matches('.HyperMD-codeblock, .HyperMD-frontmatter')) continue;
      const { from, prefixLength } = lmsListContinuationMarker(doc, item, n);
      const markerStart = from + prefixLength;
      const style = win.getComputedStyle(element);
      const rtl = style.direction === 'rtl';
      const inlineStart = rect => rtl ? -rect.right : rect.left;
      const rect = element.getBoundingClientRect();
      const firstText = view.coordsAtPos(start, 1);
      if (!firstText) continue;
      const marker = view.coordsAtPos(markerStart, 1);
      if (marker) this.markerOffsets.set(markerStart, inlineStart(marker) - inlineStart(content));
      const markerOffset = this.markerOffsets.get(markerStart);
      if (markerOffset === undefined) continue;
      const target = inlineStart(content) + markerOffset;
      // Move both the first visual row and the wrapped rows. Obsidian's
      // measured hanging indent is otherwise different from the list marker.
      const padding = parseFloat(style.paddingInlineStart);
      const border = parseFloat(style.borderInlineStartWidth);
      const indent = parseFloat(style.textIndent);
      const paddingChange = target - (inlineStart(rect) + border + padding);
      const newPadding = Math.max(0, padding + paddingChange);
      const newIndent = indent + target - inlineStart(firstText) - (newPadding - padding);
      if (!Number.isFinite(newPadding) || !Number.isFinite(newIndent)) continue;
      lines.set(element, { padding: `${newPadding.toFixed(2)}px`, indent: `${newIndent.toFixed(2)}px` });
    }
    return lines;
  }

  resetLine(element) {
    element.classList.remove('lms-list-paragraph-aligned');
    element.style.removeProperty('--lms-list-padding');
    element.style.removeProperty('--lms-list-indent');
  }

  destroy() {
    for (const element of this.aligned) this.resetLine(element);
  }
});


// A normal Markdown blockquote is not an Obsidian Callout. Treat a contiguous
// run of explicitly `>`-prefixed rows (including `>` paragraph separators) as
// ONE movable LMS block. We deliberately do not swallow lazy-continuation
// prose lacking a `>` prefix; conversion inserts an outside separator.
function lmsNativeQuoteRange(view, lineNumber) {
  const doc = view?.state?.doc;
  if (!doc || lineNumber < 1 || lineNumber > doc.lines) return null;
  if (!/^ {0,3}>/.test(doc.line(lineNumber).text) ||
      calloutLineInfo(view, lineNumber)) return null;
  let first = lineNumber, last = lineNumber;
  while (first > 1 && /^ {0,3}>/.test(doc.line(first - 1).text) &&
         !calloutLineInfo(view, first - 1)) first--;
  while (last < doc.lines && /^ {0,3}>/.test(doc.line(last + 1).text) &&
         !calloutLineInfo(view, last + 1)) last++;
  for (let n=first;n<=last;n++) {
    // Explicit custom Obsidian callout markers remain native-only and must
    // never be moved through the plain quote pathway.
    if (/^ {0,3}>\s*\[![^\]]+\]/.test(doc.line(n).text)) return null;
  }
  const from = doc.line(first).from, to = doc.line(last).to;
  const moveTo = last < doc.lines ? to + 1 : to;
  return {kind:'quote',first,last,from,to,moveTo,text:doc.sliceString(from,moveTo)};
}

function markdownBlockRange(view, lineNumber) {
  const doc = view.state.doc;
  if (lineNumber < 1 || lineNumber > doc.lines) return null;
  const frontmatter = lmsProtectedFrontmatter(doc);
  if (frontmatter && lineNumber <= frontmatter.lastLine) return null;

  // Erst das gesamte Dokument nach gepaarten Fences durchsuchen.
  // Dadurch kennen wir auch dann die echte Blockgrenze, wenn die angefragte
  // Zeile mitten im Codeblock liegt.
  let opening = null;
  let fence = null;

  // YAML literal values can contain Markdown-looking fences. Ignore them.
  for (let n = frontmatter ? frontmatter.lastLine + 1 : 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const candidate = fenceInfo(text);

    if (!opening) {
      if (candidate) {
        opening = n;
        fence = candidate;
      }
      continue;
    }

    if (isClosingFence(text, fence)) {
      if (lineNumber >= opening && lineNumber <= n) {
        const firstLine = doc.line(opening);
        const lastLine = doc.line(n);
        const from = firstLine.from;
        // `to` ist die sichtbare/selektierbare Blockgrenze: Der folgende
        // Absatz darf nicht Teil der Codeblock-Auswahl werden.
        // `moveTo` enthält dagegen den abschließenden Zeilenumbruch, damit
        // beim tatsächlichen Verschieben keine Zeilen miteinander verschmelzen.
        const to = lastLine.to;
        const moveTo = n < doc.lines ? lastLine.to + 1 : lastLine.to;
        return {
          kind: 'codeblock',
          first: opening,
          last: n,
          from,
          to,
          moveTo,
          text: doc.sliceString(from, moveTo)
        };
      }

      opening = null;
      fence = null;
    }
  }

  // Eine noch nicht geschlossene Fence wird ebenfalls als Codeblock behandelt,
  // allerdings nur bis zum tatsächlichen Dokumentende.
  if (opening && lineNumber >= opening) {
    const firstLine = doc.line(opening);
    const lastLine = doc.line(doc.lines);
    const from = firstLine.from;
    const to = lastLine.to;
    return {
      kind: 'codeblock',
      first: opening,
      last: doc.lines,
      from,
      to,
      moveTo: to,
      text: doc.sliceString(from, to)
    };
  }

  const current = doc.line(lineNumber);
  const trimmed = current.text.trim();

  // Callout-Kontext: Der Callout-Marker selbst ist ein struktureller Block.
  // Die folgenden `>`-Zeilen werden dagegen als normale LMS-Blöcke erkannt,
  // behalten aber ihren übergeordneten Callout-Kontext.
  const callout = calloutLineInfo(view, lineNumber);
  if (callout?.type === 'LMS-GRID' || callout?.type === 'LMS-WEB' || callout?.type === 'LMS-FILE') {
    const first = doc.line(callout.first);
    const last = doc.line(callout.last);
    return {
      kind: 'callout', gallery: callout.type === 'LMS-GRID', webCard: callout.type === 'LMS-WEB', callout,
      first: callout.first, last: callout.last,
      from: first.from, to: last.to,
      moveTo: callout.last < doc.lines ? last.to + 1 : last.to,
      text: doc.sliceString(first.from, last.to)
    };
  }
  if (callout) {
    if (lineNumber === callout.first) {
      const from = current.from;
      const to = current.to;
      const moveTo = lineNumber < doc.lines ? current.to + 1 : current.to;
      return {
        kind: 'callout',
        first: lineNumber,
        last: lineNumber,
        from,
        to,
        moveTo,
        text: doc.sliceString(from, moveTo),
        callout
      };
    }

    // Innerhalb eines Callouts wird der äußere `>`-Marker für die
    // Blockerkennung logisch entfernt. Der Dokumentbereich bleibt unverändert.
    const innerText = current.text.replace(/^\s*> ?/, '');
    if (!innerText.trim()) {
      if (lineNumber < doc.lines) {
        const from = current.from;
        const moveTo = current.to + 1;
        return {
          kind: 'empty',
          first: lineNumber,
          last: lineNumber,
          from,
          to: current.to,
          moveTo,
          text: doc.sliceString(from, moveTo),
          callout
        };
      }

      return {
        kind: 'empty',
        first: lineNumber,
        last: lineNumber,
        from: current.from,
        to: current.to,
        moveTo: current.to,
        text: doc.sliceString(current.from, current.to),
        callout
      };
    }

    // Ein Callout ist ein Container. Seine normalen Inhaltszeilen sollen
    // deshalb nicht einzeln als Blöcke erscheinen, sondern dieselben
    // Blockgrenzen erhalten wie ein Absatz außerhalb des Callouts.
    // Eine leere quotierte Zeile trennt Absätze; Überschriften und
    // horizontale Linien bleiben eigenständige Blöcke.
    const contentFirst = callout.contentFirst;
    const contentLast = callout.contentLast;
    const inner = (n) => doc.line(n).text.replace(/^\s*> ?/, '');
    const innerTrimmed = (n) => inner(n).trim();
    const isInnerEmpty = (n) => innerTrimmed(n) === '';
    const isInnerHeading = (n) => /^#{1,6}\s+/.test(innerTrimmed(n));
    const isInnerRule = (n) => /^(?:---+|\*\*\*+|___+)$/.test(innerTrimmed(n));

    // A paragraph inside a callout ends at an empty quoted source line.
    // Do not infer paragraph boundaries from the rendered DOM: the DOM is
    // used only for visual geometry. The Markdown source remains authoritative
    // for the logical block boundaries.
    const isParagraphContentLine = (n) => {
      if (n < contentFirst || n > contentLast) return false;
      const t = innerTrimmed(n);
      return t !== '' && !isInnerHeading(n) && !isInnerRule(n);
    };

    let first = lineNumber;
    let last = lineNumber;
    const standalone = isInnerHeading(lineNumber) || isInnerRule(lineNumber);

    if (!standalone && isParagraphContentLine(lineNumber)) {
      // Expand only across immediately adjacent content lines. An explicit
      // quoted blank line is a hard paragraph boundary.
      while (first > contentFirst && isParagraphContentLine(first - 1)) {
        first--;
      }
      while (last < contentLast && isParagraphContentLine(last + 1)) {
        last++;
      }
    }

    const firstLine = doc.line(first);
    const lastLine = doc.line(last);
    const from = firstLine.from;
    const to = lastLine.to;
    const moveTo = last < doc.lines ? lastLine.to + 1 : lastLine.to;

    let kind = 'line';
    if (isInnerHeading(lineNumber)) kind = 'heading';
    else if (isInnerRule(lineNumber)) kind = 'horizontal-rule';

    return {
      kind,
      first,
      last,
      from,
      to,
      moveTo,
      text: doc.sliceString(from, moveTo),
      callout
    };
  }

  // Ordinary `>` Markdown quotes are containers, not unsupported source
  // lines. Prefer the full quote over each individual line for selection,
  // duplication and the established paragraph drag/drop machinery.
  const quote = lmsNativeQuoteRange(view, lineNumber);
  if (quote) return quote;

  // A complete native table is ONE LMS block. No editor cell widgets are
  // replaced; code fences and quoted callouts have already been handled.
  const table=lmsTableAtLine(doc,lineNumber);
  if (table) return {
    kind:'table',first:table.first,last:table.last,
    from:table.from,to:table.to,
    moveTo:table.last<doc.lines?table.to+1:table.to,
    text:doc.sliceString(table.from,table.to)
  };

  // A list root is one logical LMS element, INCLUDING continuation lines
  // and indented child lists. Hovering a child resolves to its safe root.
  // Unsupported complex list contents deliberately remain native-only.
  const listRoot = lmsListRootAtLine(view, lineNumber);
  if (listRoot) {
    if (!listRoot.valid) return null;
    const from=doc.line(listRoot.first).from, to=doc.line(listRoot.last).to;
    return {kind:'list-item', first:listRoot.first,last:listRoot.last,from,to,
      moveTo:listRoot.last<doc.lines ? to+1 : to,
      text:doc.sliceString(from,listRoot.last<doc.lines ? to+1 : to)};
  }
  // Eine leere Zeile ist ebenfalls ein verschiebbarer logischer Block.
  // Innerhalb des Dokuments gehört ihr abschließender Zeilenumbruch zur
  // Verschiebeoperation. Bei der letzten leeren Dokumentzeile liegt dieser
  // Zeilenumbruch dagegen zwischen der vorletzten und der letzten Zeile;
  // deshalb beginnt die Auswahl an `previous.to`.
  if (!trimmed) {
    if (lineNumber < doc.lines) {
      const from = current.from;
      const moveTo = current.to + 1;
      return {
        kind: 'empty',
        first: lineNumber,
        last: lineNumber,
        from,
        to: current.to,
        moveTo,
        text: doc.sliceString(from, moveTo)
      };
    }

    if (lineNumber > 1 && current.from === doc.length) {
      const previous = doc.line(lineNumber - 1);
      const from = previous.to;
      const to = doc.length;
      return {
        kind: 'empty',
        first: lineNumber,
        last: lineNumber,
        from,
        to,
        moveTo: to,
        text: doc.sliceString(from, to)
      };
    }

    return null;
  }

  // Ein alleinstehendes Bild-Embed ist ein eigener logischer Block.
  // Selektionsgrenze und Verschiebegrenze werden wie beim Codeblock getrennt,
  // damit der folgende Absatz nicht Teil der sichtbaren Auswahl wird.
  if (isStandaloneImageEmbed(current.text)) {
    const from = current.from;
    const to = current.to;
    const moveTo = lineNumber < doc.lines ? current.to + 1 : current.to;
    return {
      kind: 'image',
      first: lineNumber,
      last: lineNumber,
      from,
      to,
      moveTo,
      text: doc.sliceString(from, moveTo)
    };
  }

  if (lmsListMarkerAny(current.text) || /^>/.test(trimmed)) return null;

  // Eine horizontale Linie ist ein eigenständiger verschiebbarer Block.
  // Sie ist kein normaler Textblock, darf deshalb aber nicht aus der
  // Blockerkennung herausfallen: Genau das würde dazu führen, dass die
  // Mausfläche zwar auf die Linie zeigen kann, für einen Move jedoch keine
  // gültige Verschiebequelle existiert.
  if (/^---+$|^\*\*\*+$|^___+$/.test(trimmed)) {
    const from = current.from;
    const to = current.to;
    const moveTo = lineNumber < doc.lines ? current.to + 1 : current.to;
    return {
      kind: 'horizontal-rule',
      first: lineNumber,
      last: lineNumber,
      from,
      to,
      moveTo,
      text: doc.sliceString(from, moveTo)
    };
  }

  const from = current.from;
  // `to` ist die sichtbare/selektierbare Absatzgrenze. Der Zeilenumbruch
  // gehört nicht zur Auswahl, weil er sonst visuell in den folgenden
  // Absatz hineinragen kann. `moveTo` enthält ihn dagegen weiterhin,
  // damit das Verschieben den Absatz sauber vom nächsten Block trennt.
  const to = current.to;
  const moveTo = lineNumber < doc.lines ? current.to + 1 : current.to;
  return {
    kind: 'line',
    first: lineNumber,
    last: lineNumber,
    from,
    to,
    moveTo,
    text: doc.sliceString(from, moveTo)
  };
}

function isStandaloneImageEmbed(text) {
  const trimmed = text.trim();
  // Zunächst nur ein reines Bild-Embed als eigener Block.
  // Text + Bild in derselben Markdown-Zeile bleibt vorerst ein Inline-Fall.
  return /^!\[\[[^\]\n]+\]\]$/.test(trimmed) ||
    /^!\[[^\]\n]*\]\([^\)\n]+\)$/.test(trimmed) ||
    // Grid image syntax also accepts captions and balanced filename parentheses.
    Boolean(lmsGridImageSource(trimmed));
}

function calloutBlockSourceText(view, block) {
  if (!block || block.from == null) return '';
  const to = block.to ?? block.moveTo ?? block.from;
  return view.state.doc.sliceString(block.from, to)
    .split('\n')
    .map(line => line.replace(/^\s*> ?/, ''))
    .join('\n')
    .trim();
}

// Horizontal rules are not supported as Callout children, regardless of
// whether they use contiguous markers (***, ---, ___) or spaced CommonMark
// markers (* * *, - - -, _ _ _). Use the same rule for selection and conversion.
function isForbiddenCalloutHorizontalRuleLine(text) {
  const line = text.trim();
  return /^(?:\*\s*){3,}$/.test(line) ||
    /^(?:-\s*){3,}$/.test(line) ||
    /^(?:_\s*){3,}$/.test(line);
}

function isCalloutContentBlockAllowed(view, block) {
  if (!block || block.gallery || block.kind === 'callout' || block.kind === 'codeblock' ||
      block.kind === 'horizontal-rule') {
    return false;
  }

  const text = calloutBlockSourceText(view, block);
  if (!text) return block.kind === 'empty';

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}\s+/.test(line)) continue;

    // Ein Callout enthält ausschließlich Text und Überschriften.
    // Jede Embed-Syntax ist deshalb verboten: Bild, PDF, ZIP oder andere Datei.
    if (/!\[\[[^\]\n]+\]\]/.test(line) ||
        /!\[[^\]\n]*\]\([^\)\n]+\)/.test(line)) {
      return false;
    }

    if (isForbiddenCalloutHorizontalRuleLine(line)) return false;
    if (/^(?:```|~~~)/.test(line)) return false;
  }

  return true;
}

function calloutRangeContainsForbiddenContent(view, first, last) {
  const doc = view.state.doc;
  for (let n = first; n <= last; n++) {
    const line = doc.line(n).text.replace(/^\s*> ?/, '').trim();
    if (!line) continue;
    if (/^#{1,6}\s+/.test(line)) continue;
    if (/!\[\[[^\]\n]+\]\]/.test(line) ||
        /!\[[^\]\n]*\]\([^\)\n]+\)/.test(line)) return true;
    if (isForbiddenCalloutHorizontalRuleLine(line)) return true;
    if (/^(?:```|~~~)/.test(line)) return true;
  }
  return false;
}

// 0.19.39: A hover-only Callout is a NEW empty block inserted after the
// hovered source block. An explicit LMS selection still converts its existing
// content through applyCallout; do not silently wrap hover-only content.
// Resolve structure from Markdown offsets, not visual lines or widget DOM.
function lmsCalloutInsertAfterChange(view, lineNumber, targetBlock, type) {
  if (!['INFO', 'NOTE', 'WARNING'].includes(type)) return null;
  const doc = view.state.doc;
  if (lineNumber < 1 || lineNumber > doc.lines) return null;
  const block = doc.length === 0 ? null : (targetBlock || markdownBlockRange(view, lineNumber));
  if (doc.length > 0 && (!block || block.callout ||
      calloutLineInfo(view, lineNumber))) return null;
  const lastNo = doc.length === 0 ? 0 : block.last;
  if (lastNo && (!Number.isInteger(lastNo) || lastNo > doc.lines)) return null;
  const at = lastNo && lastNo < doc.lines ? doc.line(lastNo).to + 1 : doc.length;
  const before = doc.sliceString(0, at);
  const after = doc.sliceString(at);
  // Respect an existing blank at either boundary. Otherwise add exactly one
  // neutral separating line on both sides; the following content may not be
  // interpreted as lazy continuation of the new Markdown blockquote.
  const beforeSeparator = before.length && !before.endsWith('\n\n')
    ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
  const afterSeparator = after.startsWith('\n') ? '\n' : '\n\n';
  const title = type === 'INFO' ? 'Info' : type === 'WARNING' ? 'Achtung' : uiText("ui.note");
  const content = `> [!${type}] ${title}\n> `;
  return {
    from: at, to: at, insert: beforeSeparator + content + afterSeparator,
    cursor: at + beforeSeparator.length + content.length,
    markerFrom: at + beforeSeparator.length,
    createsOuterSeparator: !after.startsWith('\n')
  };
}

// A native fenced code block is inserted as Markdown. Do not synthesize an
// editor widget: Obsidian/CodeMirror owns editing and syntax highlighting.
// Code blocks inside Callouts are currently forbidden in LMS.
function lmsCodeblockInsertChange(view, lineNumber, targetBlock, language) {
  const doc = view.state.doc;
  if (lineNumber < 1 || lineNumber > doc.lines) return null;
  if (!/^[a-zA-Z0-9_+.#-]{0,40}$/.test(language)) return null;
  if (doc.length === 0) {
    const opening = '```' + language + '\n';
    return { from: 0, to: 0, insert: opening + '\n```\n', cursor: opening.length };
  }
  const block = targetBlock || markdownBlockRange(view, lineNumber);
  if (!block || block.callout || calloutLineInfo(view, lineNumber)) return null;

  // A fenced block is placed AFTER the complete source block, not halfway
  // through a multiline paragraph or an already fenced block.
  const lastNo = block.last;
  if (!Number.isInteger(lastNo) || lastNo < 1 || lastNo > doc.lines) return null;
  const last = doc.line(lastNo);
  const at = lastNo < doc.lines ? last.to + 1 : doc.length;
  // With an unterminated final line, insert the missing newline first.
  // An explicitly empty final line is preserved as its own blank line.
  const prefix = lastNo === doc.lines && doc.length > 0 ? '\n' : '';
  const opening = '```' + language + '\n';
  const insert = prefix + opening + '\n```\n';
  return { from: at, to: at, insert, cursor: at + prefix.length + opening.length };
}

// Reuse the same language picker both when inserting a fenced block and when
// changing its existing info string. An empty language is always permitted.
function openLmsCodeblockLanguageDialog(app, onConfirm, options = {}) {
  const changing = options.mode === 'change';
  const initialLanguage = changing ? String(options.initialLanguage ?? '') : '';
  const modal = new Modal(app);
  modal.onOpen = () => {
    modal.setTitle(changing ? uiText("ui.change-code-block-language") : uiText("ui.insert-code-block"));
    const content = modal.contentEl;
    content.empty();
    const choices = [
      ['', uiText("ui.no-language-specified")],
      ['javascript', 'JavaScript'], ['typescript', 'TypeScript'],
      ['python', 'Python'], ['html', 'HTML'], ['css', 'CSS'],
      ['json', 'JSON'], ['bash', 'Bash'], ['sql', 'SQL'],
      ['yaml', 'YAML'], ['markdown', 'Markdown'], ['other', uiText("ui.other-2")]
    ];
    let selected = choices.some(([value]) => value === initialLanguage)
      ? initialLanguage : 'other';
    let custom = selected === 'other' ? initialLanguage : '';
    const customSetting = new Setting(content)
      .setName(uiText("ui.other-language"))
      .addText(text => text
        .setPlaceholder(uiText("ui.e-g-rust-c-php"))
        .setValue(custom)
        .onChange(value => { custom = value; }));
    customSetting.settingEl.style.display = selected === 'other' ? '' : 'none';
    const selectorSetting = new Setting(content).setName(uiText("ui.programming-language"));
    selectorSetting.addDropdown(dropdown => {
      for (const [value, label] of choices) dropdown.addOption(value, label);
      dropdown.setValue(selected);
      dropdown.onChange(value => {
        selected = value;
        customSetting.settingEl.style.display = value === 'other' ? '' : 'none';
      });
    });
    content.insertBefore(selectorSetting.settingEl, customSetting.settingEl);
    const submit = () => {
      const language = (selected === 'other' ? custom : selected).trim();
      if (!/^[a-zA-Z0-9_+.#-]{0,40}$/.test(language)) {
        new Notice(uiText("ui.invalid-language-identifier-for-the-code-block"));
        return;
      }
      modal.close();
      onConfirm(language);
    };
    new Setting(content).addButton(button => button
      .setButtonText(changing ? uiText("ui.apply") : uiText("ui.insert"))
      .setCta()
      .onClick(submit));
  };
  modal.open();
}

// A language change is only defined for ONE completely selected fenced block.
// Refuse arbitrary extra fence metadata rather than accidentally deleting it.
// Only the opening line is changed; the code, closing fence and line endings
// remain byte-for-byte unchanged.
function lmsSelectedCodeblockForLanguageChange(view, lineRanges) {
  if (!lineRanges || lineRanges.length !== 1) return null;
  const [first, last] = lineRanges[0];
  const block = markdownBlockRange(view, first);
  if (!block || block.kind !== 'codeblock' ||
      block.first !== first || block.last !== last) return null;
  const doc = view.state.doc;
  const opening = doc.line(first);
  const match = opening.text.match(/^([ \t]*)(`{3,}|~{3,})([ \t]*)([a-zA-Z0-9_+.#-]*)([ \t]*)$/);
  if (!match) return null;
  const fence = { char: match[2][0], length: match[2].length };
  if (last <= first || !isClosingFence(doc.line(last).text, fence)) return null;
  return { block, opening, match, language: match[4] };
}

function lmsCodeblockLanguageChange(view, lineRanges, language) {
  if (!/^[a-zA-Z0-9_+.#-]{0,40}$/.test(language)) return null;
  const selected = lmsSelectedCodeblockForLanguageChange(view, lineRanges);
  if (!selected) return null;
  const { opening, match, block } = selected;
  const insert = match[1] + match[2] + match[3] + language + match[5];
  if (insert === opening.text) return null;
  const doc = view.state.doc;
  // Prefer a cursor OUTSIDE the fenced block. Never focus the opening fence.
  const outsideLine = block.last < doc.lines ? doc.line(block.last + 1)
    : (block.first > 1 ? doc.line(block.first - 1) : null);
  return {
    from: opening.from,
    to: opening.to,
    insert,
    cursorBeforeChange: outsideLine ? outsideLine.from :
      (block.last > block.first + 1 ? doc.line(block.first + 1).from : opening.from),
    block
  };
}

// A context-menu command must never insert an unquoted horizontal rule into
// the Callout marker, title or content. The target is resolved from source
// lines as well as from the block, since visual blank-line targets can differ
// from CodeMirror's generic line hit-testing.
function isHorizontalRuleInsertionInsideCallout(view, lineNumber, targetBlock = null) {
  if (targetBlock?.callout) return true;
  return Boolean(calloutLineInfo(view, lineNumber));
}

function selectionIncludesCalloutLine(view, ranges) {
  for (const [first, last] of ranges) {
    for (let n = first; n <= last; n++) {
      if (calloutLineInfo(view, n)) return true;
    }
  }
  return false;
}


function movableLineRange(view, lineNumber) {
  return markdownBlockRange(view, lineNumber);
}

// If a single source is moved downward across the one real empty line
// immediately before a codeblock, only the insertion at the codeblock's
// visible TOP edge is useful. The blank line's upper half is a no-op, and
// its lower half resolves to exactly the same insertion as 'before codeblock'.
// Suppress both intermediate indicators; do not modify the actual move logic
// or any other empty-line destinations (including multi-select and Callouts).
function isRedundantBlankTargetBeforeCodeblock(view, sources, drop) {
  if (!drop || !Array.isArray(sources) || sources.length !== 1) return false;
  const source = sources[0];
  const blank = drop.targetBlock;
  if (!source || source.callout || source.kind === 'empty' || !blank ||
      blank.kind !== 'empty' || blank.callout || blank.first !== blank.last) return false;
  if (source.last !== blank.first - 1 || (source.moveTo ?? source.to) !== blank.from) return false;
  const doc = view.state.doc;
  if (blank.first >= doc.lines) return false;
  const next = markdownBlockRange(view, blank.first + 1);
  if (!next || next.kind !== 'codeblock' || next.first !== blank.first + 1) return false;
  return drop.insertAt === blank.from || drop.insertAt === next.from;
}

// A blank line directly BELOW a paragraph is already at the paragraph's
// trailing edge. When that paragraph directly follows a fenced codeblock,
// displaying an "after paragraph" line while dragging the blank UP is a
// misleading no-op (it can appear inside the paragraph with CodeMirror's
// codeblock margins). Keep the real insertion BEFORE the paragraph / AFTER
// the codeblock intact. Do not suppress other blank-line positions.
function isRedundantParagraphAfterTargetForTrailingBlank(view, sources, drop) {
  if (!drop || !drop.after || !Array.isArray(sources) || sources.length !== 1) return false;
  const source = sources[0];
  const paragraph = drop.targetBlock;
  if (!source || source.kind !== 'empty' || source.callout ||
      !paragraph || paragraph.kind !== 'line' || paragraph.callout ||
      source.first !== paragraph.last + 1 || paragraph.first <= 1) return false;
  // Outside callouts headings are also represented as kind 'line'. They
  // are not part of this paragraph-specific correction.
  if (/^#{1,6}\s+/.test(view.state.doc.line(paragraph.first).text.trim())) return false;
  const previous = markdownBlockRange(view, paragraph.first - 1);
  if (!previous || previous.kind !== 'codeblock' || previous.last !== paragraph.first - 1) return false;
  const paragraphEnd = paragraph.moveTo ?? paragraph.to;
  // Ordinary blanks include their own trailing newline; a final empty line
  // is instead represented by the preceding newline. Both refer to the
  // exact same (unchanged) placement after the paragraph.
  return drop.insertAt === paragraphEnd &&
    (paragraphEnd === source.from || paragraphEnd === (source.moveTo ?? source.to));
}

// 0.18.197: A single paragraph moved UP across the ONE blank line directly
// below a fenced codeblock has exactly one useful destination: AFTER the
// codeblock. The two halves of that intervening blank line are redundant:
// 'after blank' is the paragraph's current location, and 'before blank'
// duplicates the codeblock's bottom-edge target. Only hide the indicators;
// do not alter the text operation, other blanks, headings or multi-selection.
function isRedundantBlankAfterCodeblockForFollowingParagraph(view, sources, drop) {
  if (!drop || !Array.isArray(sources) || sources.length !== 1) return false;
  const paragraph = sources[0];
  const blank = drop.targetBlock;
  if (!paragraph || paragraph.kind !== 'line' || paragraph.callout ||
      !blank || blank.kind !== 'empty' || blank.callout ||
      blank.first !== blank.last || paragraph.first !== blank.first + 1 || blank.first <= 1) return false;
  if (/^#{1,6}\s+/.test(view.state.doc.line(paragraph.first).text.trim())) return false;
  const previous = markdownBlockRange(view, blank.first - 1);
  if (!previous || previous.kind !== 'codeblock' || previous.last !== blank.first - 1) return false;
  return drop.insertAt === blank.from || drop.insertAt === paragraph.from;
}

// 0.18.198: With TWO consecutive ordinary blank lines immediately above
// a single paragraph, the lower blank's trailing-edge destination is exactly
// the paragraph's current position. Hide this no-op indicator while keeping
// the useful destination BEFORE the lower blank (one-position upward move).
// Do not affect one-blank layouts, callouts, headings or multi-selections.
function isRedundantTrailingBlankTargetForParagraphBetweenBlanks(view, sources, drop) {
  if (!drop || !drop.after || !Array.isArray(sources) || sources.length !== 1) return false;
  const paragraph = sources[0];
  const blank = drop.targetBlock;
  if (!paragraph || paragraph.kind !== 'line' || paragraph.callout ||
      !blank || blank.kind !== 'empty' || blank.callout ||
      blank.first !== blank.last || paragraph.first !== blank.first + 1 || blank.first <= 1) return false;
  // Headings may also be classified as 'line' outside callouts.
  if (/^#{1,6}\s+/.test(view.state.doc.line(paragraph.first).text.trim())) return false;
  const upperBlank = markdownBlockRange(view, blank.first - 1);
  if (!upperBlank || upperBlank.kind !== 'empty' || upperBlank.callout ||
      upperBlank.last !== blank.first - 1) return false;
  return drop.insertAt === paragraph.from;
}

// 0.18.200: A single ordinary text block (including an ATX heading) must
// not offer a drop indicator at its own unchanged boundary. These spurious
// indicators come from the AFTER half of the immediately preceding block
// and the BEFORE half of the immediately following block. Only reject those
// exact source-edge positions; genuine moves across intervening empty lines,
// multi-selection and the special Callout targets retain their own rules.
function isRedundantOwnEdgeTargetForTextSource(sources, drop) {
  if (!drop || !Array.isArray(sources) || sources.length !== 1) return false;
  const source = sources[0];
  const target = drop.targetBlock;
  if (!source || (source.kind !== 'line' && source.kind !== 'heading') ||
      source.callout || !target || target.callout ||
      target.kind === 'callout' || target.kind === 'callout-boundary' ||
      target.kind === 'document-end') return false;
  const sourceEnd = source.moveTo ?? source.to;
  // A target must be the directly neighbouring LMS block. Never infer a
  // no-op from screen geometry or suppress a valid drop further away.
  return (drop.after === true && target.last === source.first - 1 &&
          drop.insertAt === source.from) ||
         (drop.after === false && target.first === source.last + 1 &&
          drop.insertAt === sourceEnd);
}

// 0.18.209: A fenced codeblock directly below an ordinary paragraph or
// heading already occupies the position AFTER that text block. While dragging
// the codeblock UP, the target's lower half would display an apparently valid
// line at the codeblock's own top edge, but inserting there changes nothing.
// Hide only this exact no-op; keep the target BEFORE the preceding text block
// (the first useful upward move), genuine empty-line targets, Callouts and
// all multi-source selections unchanged.
function isRedundantCodeblockOwnStartTarget(sources, drop) {
  if (!drop || !drop.after || !Array.isArray(sources) || sources.length !== 1) return false;
  const source = sources[0];
  const target = drop.targetBlock;
  if (!source || source.kind !== 'codeblock' || source.callout ||
      !target || target.callout ||
      (target.kind !== 'line' && target.kind !== 'heading') ||
      !Number.isInteger(target.last) || !Number.isInteger(source.first)) return false;
  return target.last === source.first - 1 && drop.insertAt === source.from;
}

// A single REQUIRED Markdown separator next to a structural block is NOT
// an independently movable blank. When the immediately adjacent paragraph
// is dragged across that separator (or to the structural block's facing
// edge), the document normalization has to recreate the separator and can
// leave a spurious additional empty line. Both UI destinations represent
// the paragraph's unchanged structural position: show no drop indicator.
// This is intentionally limited to a SINGLE ordinary external text source,
// exactly ONE blank, a source-adjacent structural block and the corresponding
// two edge destinations. Additional user blanks remain genuine drag stops.
function isRedundantRequiredSeparatorEdgeForParagraph(view, sources, drop) {
  if (!drop || !Array.isArray(sources) || sources.length !== 1) return false;
  const source = sources[0], target = drop.targetBlock;
  if (!source || !target || source.callout ||
      (target.callout && target.kind !== 'callout') ||
      source.kind !== 'line' || !Number.isInteger(source.first) ||
      !Number.isInteger(source.last) ||
      !Number.isInteger(target.first) || !Number.isInteger(target.last)) return false;
  const doc = view.state.doc;
  if (/^ {0,3}#{1,6}[ \t]+/.test(doc.line(source.first).text)) return false;
  // Below a structural block: [block] [required blank] [SOURCE].
  // Suppress both halves of the blank AND the block's facing (lower) edge.
  const upperBlank = source.first - 1;
  const upperStructural = source.first - 2;
  if (upperStructural >= 1 && !doc.line(upperBlank).text.trim() &&
      (target.first === upperBlank && target.last === upperBlank &&
       target.kind === 'empty' &&
       (drop.insertAt === doc.line(upperBlank).from || drop.insertAt === source.from) ||
       target.last === upperStructural && drop.after === true &&
       drop.insertAt === (target.moveTo ?? target.to))) {
    if (lmsStructuralBlockIndex(view).ends.has(upperStructural)) return true;
  }
  // Above a structural block: [SOURCE] [required blank] [block].
  // Suppress both halves of the blank AND the block's facing (upper) edge.
  const lowerBlank = source.last + 1;
  const lowerStructural = source.last + 2;
  if (lowerStructural <= doc.lines && !doc.line(lowerBlank).text.trim() &&
      (target.first === lowerBlank && target.last === lowerBlank &&
       target.kind === 'empty' &&
       (drop.insertAt === doc.line(lowerBlank).from || drop.insertAt === doc.line(lowerStructural).from) ||
       target.first === lowerStructural && drop.after === false &&
       drop.insertAt === target.from)) {
    if (lmsStructuralBlockIndex(view).starts.has(lowerStructural)) return true;
  }
  return false;
}

// 0.18.201: A single codeblock moved UP across the immediately preceding
// ordinary empty line has only ONE useful target: BEFORE that empty line.
// The bottom half of the blank currently resolves to source.from, i.e. the
// codeblock's unchanged position, even though LMS still displays a line.
// Normalize only this one adjacent codeblock/blank case. No other targets,
// callouts, selection modes or Markdown move operations are affected.
// 0.19.82: The mandatory blank directly adjacent to a verified native
// table is NOT an independent LMS drop target. A target on the table-facing
// side of that blank must resolve OUTSIDE the blank, otherwise a dragged
// paragraph can consume the table's Markdown boundary. Apply this to normal
// text, images, embeds and whole table sources without changing their mover.
function lmsTableProtectedDrop(view, drop) {
  if (!drop || !Number.isInteger(drop.insertAt)) return drop;
  const doc = view.state.doc;
  const bounds = lmsStandaloneTableSeparatorBoundaries(doc);
  const position = drop.insertAt;
  const line = doc.lineAt(position);
  if (position !== line.from) return drop;
  // Before the header: keep the last blank IN FRONT of the table.
  // If there is an attached LMS table-format comment, the comment and its
  // blank are one table prefix. Never insert between comment and header.
  if (bounds.starts.has(line.number) && line.number > 1 &&
      doc.line(line.number - 1).text === '') {
    const format = lmsTableFormat(doc, { first: line.number });
    const protectedStart = format.metaLine ?? line.number - 1;
    const anchor = doc.line(protectedStart).from;
    return { ...drop, insertAt: anchor, after: false,
      lmsTableIndicatorAt: anchor };
  }
  // Also catch an explicit drop onto the blank before an attached table.
  if (line.text === '' && bounds.starts.has(line.number + 1)) {
    const format = lmsTableFormat(doc, { first: line.number + 1 });
    if (format.metaLine != null) {
      const anchor = doc.line(format.metaLine).from;
      return { ...drop, insertAt: anchor, after: false,
        lmsTableIndicatorAt: anchor };
    }
  }
  // After the table: keep the first blank DIRECTLY AFTER the table.
  if (line.text === '' && line.number > 1 &&
      bounds.ends.has(line.number - 1)) {
    const afterBlank = line.number < doc.lines
      ? doc.line(line.number + 1).from : doc.length;
    return { ...drop, insertAt: afterBlank, after: true,
      lmsTableIndicatorAt: afterBlank };
  }
  return drop;
}

function normalizeCodeblockUpwardBlankDrop(view, sources, drop) {
  if (!drop || !Array.isArray(sources) || sources.length !== 1) return drop;
  const source = sources[0];
  const blank = drop.targetBlock;
  if (source?.kind !== 'codeblock' || source.callout ||
      !blank || blank.kind !== 'empty' || blank.callout ||
      blank.first !== blank.last || source.first !== blank.last + 1) return drop;
  if (drop.insertAt !== source.from && drop.insertAt !== blank.from) return drop;
  if (drop.insertAt === blank.from && drop.after === false) return drop;
  return { ...drop, insertAt: blank.from, after: false };
}

function dragInsertionPoint(view, source, targetLine, clientY, targetInfo = null) {
  const doc = view.state.doc;
  if (targetLine < 1 || targetLine > doc.lines) return null;

  const sources = Array.isArray(source) ? source : [source];
  // No indicator in the property editor or above the YAML closing delimiter.
  // A valid top-of-note drop remains available BEFORE the first body block.
  const frontmatter = lmsProtectedFrontmatter(doc);
  if (frontmatter && (!frontmatter.closed || targetLine <= frontmatter.lastLine ||
      !lmsMoveRespectsFrontmatter(doc, sources,
        Math.max(frontmatter.bodyStart, 0)))) return null;
  const sourceLines = new Set();
  for (const item of sources) {
    for (let n = item.first ?? item.line; n <= (item.last ?? item.line); n++) sourceLines.add(n);
  }

  // Die Dropzone ganz am Anfang des Dokuments muss unabhängig davon
  // funktionieren, welche Zeile lineAtY() unter dem Mauszeiger liefert.
  // Insbesondere kann CodeMirror bei einer Y-Position oberhalb des ersten
  // LineBlocks bereits die erste Zeile zurückgeben. Deshalb prüfen wir die
  // oberste Einfügeposition VOR der normalen Target-/Overlap-Prüfung.
  const firstDocLine = doc.line(1);
  let firstBlock = null;
  try { firstBlock = view.lineBlockAt(firstDocLine.from); } catch (_) {}
  if (firstBlock) {
    const mouseHeight = clientY - view.documentTop;
    const firstTop = firstBlock.top;
    // Alles oberhalb des oberen Randes des ersten LineBlocks bedeutet:
    // vor dem ersten Markdown-Block einfügen.
    if (mouseHeight < firstTop) {
      const topTarget = markdownBlockRange(view, 1);
      if (topTarget && ![...Array(topTarget.last - topTarget.first + 1)].some((_, i) => sourceLines.has(topTarget.first + i))) {
        return {
          insertAt: topTarget.from,
          after: false,
          targetLine: 1,
          targetFrom: topTarget.from,
          targetTo: topTarget.to,
          targetBlock: topTarget
        };
      }
    }
  }

  const target = targetInfo?.block || markdownBlockRange(view, targetLine);

  // 0.18.160: Das virtuelle Dokumentende ist ein eigenständiges äußeres
  // Drop-Ziel. Es ist weder das letzte Callout-Kind noch dessen geschützte
  // unquotierte Trennzeile. Niemals das Ziel aus der Quellzeile ableiten.
  if (targetInfo?.kind === 'document-end') {
    if (sources.length === 1) {
      const moving = sources[0];
      const lastContent = targetInfo.lastContentLine;
      // Ein bereits letzter äußerer Block/Callout darf kein Eigenziel erhalten.
      if (!moving.callout && moving.first <= lastContent && moving.last >= lastContent) return null;
    }
    return {
      insertAt: doc.length,
      after: true,
      targetLine: doc.lines,
      targetFrom: doc.length,
      targetTo: doc.length,
      targetBlock: targetInfo.block
    };
  }

  // Spezielle Dropzone direkt unter dem letzten Inhalt eines Callouts: Das
  // Ziel liegt bereits AUSSERHALB des Callouts. Dadurch darf moveTextRanges()
  // die Quelle aus dem Callout heraus normalisieren, statt sie erneut zu
  // quotieren.
  // Eine Lücke zwischen zwei gerenderten Callout-Blöcken ist beim Drag
  // immer genau EINE semantische Einfügeposition. Die Y-Position innerhalb
  // dieser Lücke darf deshalb niemals erneut über die normale before/after-
  // Halbierung ausgewertet werden.
  if (targetInfo?.kind === 'callout-drop') {
    const targetBlock = targetInfo.targetBlock;
    if (!targetBlock) return null;
    // A callout-specific target is resolved before the generic source-overlap
    // filter. Do not display a drop line at either edge of a dragged block
    // itself: inserting before/after the same source is a no-op, and visually
    // creates two false stops before the real following empty-line targets.
    // This applies to each member of a Cmd/Shift multi-selection as well.
    const overlapsSource = sources.some(source =>
      (source.first ?? source.line) <= targetBlock.last &&
      (source.last ?? source.line) >= targetBlock.first);
    if (overlapsSource) return null;
    const insertAt = targetInfo.after ? (targetBlock.moveTo ?? targetBlock.to) : targetBlock.from;
    // A neighbouring quoted blank line can resolve to the exact start or
    // end of the dragged paragraph. This is its current position, not a
    // meaningful Drop. Suppress its indicator but keep the position BEFORE
    // that blank line available (so a paragraph can trade places with it).
    // Limit this to a single source inside the SAME callout: moving into or
    // out of a callout must still permit text-prefix normalization.
    if (sources.length === 1) {
      const moving = sources[0];
      const sameCallout = moving.callout && targetBlock.callout &&
        moving.callout.first === targetBlock.callout.first;
      if (sameCallout &&
          (insertAt === moving.from || insertAt === (moving.moveTo ?? moving.to))) {
        return null;
      }
    }
    return {
      insertAt,
      after: Boolean(targetInfo.after),
      targetLine: targetInfo.targetLine ?? targetBlock.first,
      targetFrom: targetBlock.from,
      targetTo: targetBlock.to,
      targetBlock
    };
  }

  if (targetInfo?.isCalloutInsertionGap) {
    const gapBlock = targetInfo.block || target;
    if (!gapBlock) return null;
    return {
      insertAt: gapBlock.moveTo ?? gapBlock.to,
      after: true,
      targetLine: gapBlock.first,
      targetFrom: gapBlock.from,
      targetTo: gapBlock.to,
      targetBlock: gapBlock
    };
  }

  if (targetInfo?.isCalloutBoundary) {
    const boundaryLine = targetInfo.last ?? targetLine;
    const boundaryLast = doc.line(boundaryLine);
    const insertAt = boundaryLast < doc.lines
      ? boundaryLast.to + 1
      : boundaryLast.to;
    return {
      insertAt,
      after: true,
      targetLine: boundaryLine,
      targetFrom: boundaryLast.from,
      targetTo: boundaryLast.to,
      targetBlock: {
        kind: 'callout-boundary',
        first: targetInfo.first,
        last: targetInfo.last,
        from: doc.line(targetInfo.first).from,
        to: boundaryLast.to,
        moveTo: insertAt,
        text: doc.sliceString(doc.line(targetInfo.first).from, boundaryLast.to),
        callout: null
      }
    };
  }

  // Eine wirklich leere Markdown-Zeile ist kein Markdown-Block und wird
  // deshalb von markdownBlockRange() bewusst mit null beantwortet. Sie muss
  // beim Verschieben trotzdem als gültige Drop-Zone behandelt werden: Die
  // leere Zeile stellt eine sichtbare Einfügeposition zwischen zwei Blöcken
  // dar. Bisher wurde sie hier verworfen, weshalb weder Drop noch Ziellinie
  // möglich waren.
  if (!target) {
    const emptyLine = doc.line(targetLine);
    if (emptyLine.text.trim() !== '' || sourceLines.has(targetLine)) return null;

    let emptyBlock = null;
    try { emptyBlock = view.lineBlockAt(emptyLine.from); } catch (_) {}
    if (!emptyBlock) return null;

    const editorRect = view.dom.getBoundingClientRect();
    const top = editorRect.top + emptyBlock.top;
    const bottom = editorRect.top + emptyBlock.bottom;
    const after = clientY >= top + (bottom - top) / 2;

    // Vor der leeren Zeile: direkt an deren Anfang.
    // Nach der leeren Zeile: an den Anfang der folgenden Zeile; bei einer
    // letzten Dokumentzeile bleibt die Einfügeposition an ihrem Ende.
    const insertAt = after
      ? (targetLine < doc.lines ? doc.line(targetLine + 1).from : emptyLine.to)
      : emptyLine.from;

    return {
      insertAt,
      after,
      targetLine,
      targetFrom: emptyLine.from,
      targetTo: emptyLine.to,
      targetBlock: {
        kind: 'empty',
        first: targetLine,
        last: targetLine,
        from: emptyLine.from,
        to: emptyLine.to,
        moveTo: targetLine < doc.lines ? emptyLine.to + 1 : emptyLine.to,
        text: emptyLine.text
      }
    };
  }

  if ([...Array(target.last - target.first + 1)].some((_, i) => sourceLines.has(target.first + i))) return null;

  let rect = null;
  if (targetInfo?.visualRect) {
    rect = { top: targetInfo.visualRect.top, bottom: targetInfo.visualRect.bottom };
  } else {
    const targetTop = view.lineBlockAt(doc.line(target.first).from);
    const targetBottom = view.lineBlockAt(doc.line(target.last).to);
    if (targetTop && targetBottom) {
      // lineBlockAt() liefert dokumentrelative Höhen; die zugehörige
      // Bildschirmkoordinate ist documentTop + Höhe (nicht Editor-DOM.top).
      // Andernfalls kippt die before/after-Entscheidung bei verschobener
      // Dokumentoberkante, insbesondere vor langen Absätzen nach Callouts.
      const documentTop = view.documentTop;
      rect = {
        top: documentTop + targetTop.top,
        bottom: documentTop + targetBottom.bottom
      };
    }
  }

  const after = targetInfo?.isCalloutAboveBoundary
    ? true
    : (rect ? clientY >= rect.top + (rect.bottom - rect.top) / 2 : true);
  const insertAt = after ? (target.moveTo ?? target.to) : target.from;
  return { insertAt, after, targetLine: target.first, targetFrom: target.from, targetTo: target.to, targetBlock: target };
}

function inlineMoveSource(view, from, to) {
  if (to <= from) return null;
  const doc = view.state.doc;
  const line = doc.lineAt(from);
  if (doc.lineAt(Math.max(from, to - 1)).number !== line.number) return null;

  const lineText = line.text;
  const relFrom = from - line.from;
  const relTo = to - line.from;
  const embedRegex = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/g;
  let match;
  while ((match = embedRegex.exec(lineText)) !== null) {
    const embedFrom = match.index;
    const embedTo = embedFrom + match[0].length;
    if (relFrom === embedFrom && relTo === embedTo) {
      return {
        kind: 'inline',
        subtype: 'media',
        first: line.number,
        last: line.number,
        from,
        to,
        moveTo: to,
        text: doc.sliceString(from, to)
      };
    }
  }

  // Text vor/nach einem Inline-Bild ist ebenfalls ein echter LMS-Block. Sein genauer
  // Dokumentbereich muss bei der Umwandlung vom visuellen Ziel zur Verschiebequelle
  // erhalten bleiben; andernfalls reduziert markdownBlockRange() ihn wieder auf die gesamte
  // Quellzeile.
  const imageRanges = [];
  embedRegex.lastIndex = 0;
  while ((match = embedRegex.exec(lineText)) !== null) {
    imageRanges.push([match.index, match.index + match[0].length]);
  }
  if (imageRanges.length) {
    const firstImage = imageRanges[0];
    if (relFrom === 0 && relTo === firstImage[0] && relTo > relFrom) {
      return { kind: 'inline', subtype: 'text-before', first: line.number, last: line.number, from, to, moveTo: to, text: doc.sliceString(from, to) };
    }
    const lastImage = imageRanges[imageRanges.length - 1];
    if (relFrom === lastImage[1] && relTo === lineText.length && relTo > relFrom) {
      return { kind: 'inline', subtype: 'text-after', first: line.number, last: line.number, from, to, moveTo: to, text: doc.sliceString(from, to) };
    }
  }
  return null;
}

function moveSourcesForLmsSelection(view, snapshotRanges, lineRanges) {
  const exact = (snapshotRanges || []).filter(r => Array.isArray(r) && r[1] > r[0]);
  if (!exact.length) return normalizeMoveSources(view, lineRanges);

  const blocks = [];
  for (const [from, to] of exact) {
    const inline = inlineMoveSource(view, from, to);
    if (inline) {
      blocks.push(inline);
      continue;
    }
    const doc = view.state.doc;
    // The final empty line is encoded by its preceding newline. Without
    // this mapping, a drag reconstructs the preceding paragraph as its source.
    const trailingEmptySelected = doc.lines > 1 &&
      to === doc.length && doc.line(doc.lines).text === '';
    const finalEmptyOnly = trailingEmptySelected &&
      from === doc.line(doc.lines - 1).to;
    const first = finalEmptyOnly ? doc.lines : doc.lineAt(from).number;
    const last = trailingEmptySelected
      ? doc.lines
      : doc.lineAt(Math.max(from, to - 1)).number;
    let n = first;
    while (n <= last) {
      const block = movableLineRange(view, n);
      if (!block) return null;
      // Never promote a clipped native text selection to an entire list.
      if ((block.kind === 'list-item' || block.kind === 'quote') &&
          (block.first < first || block.last > last)) return null;
      // The title selects the COMPLETE callout container. markdownBlockRange()
      // deliberately exposes only its marker as an ordinary block; reconstruct
      // the full container here when (and only when) the saved LMS selection
      // actually covers every quoted child. Otherwise the marker and its
      // children become separate move sources and the child quote prefixes
      // can be removed during a move across the callout boundary.
      const info = block.kind === 'callout' && n === block.first
        ? block.callout : null;
      if (info && first <= info.first && last >= info.last) {
        const endLine = doc.line(info.last);
        const moveTo = info.last < doc.lines ? endLine.to + 1 : endLine.to;
        blocks.push({
          ...block,
          last: info.last,
          to: endLine.to,
          moveTo,
          text: doc.sliceString(block.from, endLine.to)
        });
        n = info.last + 1;
        continue;
      }
      blocks.push(block);
      n = Math.max(n + 1, block.last + 1);
    }
  }

  blocks.sort((a, b) => a.from - b.from);
  const merged = [];
  for (const block of blocks) {
    const previous = merged[merged.length - 1];
    // Benachbarte Leerzeilen dürfen niemals mit einem Nachbarblock verschmelzen.
    // Ebenso bleiben unterschiedliche Blocktypen getrennt. Sonst würde z. B.
    // „Leerzeile + PDF“ als ein gemeinsamer Move-Block behandelt und das PDF
    // könnte beim Verschieben der Leerzeile ungewollt mitwandern.
    const canMerge = previous && previous.kind !== 'inline' && block.kind !== 'inline' &&
      previous.kind !== 'empty' && block.kind !== 'empty' &&
      previous.kind === block.kind &&
      block.from <= (previous.moveTo ?? previous.to);
    if (canMerge) {
      previous.to = Math.max(previous.to, block.to);
      previous.moveTo = Math.max(previous.moveTo ?? previous.to, block.moveTo ?? block.to);
      previous.last = Math.max(previous.last, block.last);
      previous.text = view.state.sliceDoc(previous.from, previous.moveTo ?? previous.to);
    } else {
      merged.push({ ...block });
    }
  }
  return merged;
}

function normalizeMoveSources(view, ranges) {
  const blocks = [];
  for (const [first, last] of ranges) {
    for (let lineNumber = first; lineNumber <= last; lineNumber++) {
      const block = movableLineRange(view, lineNumber);
      if (!block) return null;
      if (block.kind === 'list-item' || block.kind === 'quote') {
        if (block.first < first || block.last > last) return null;
        // One logical multiline item or quote must enter the plan only once.
        if (lineNumber !== block.first) continue;
      }
      blocks.push(block);
    }
  }
  blocks.sort((a, b) => a.from - b.from);
  const merged = [];
  for (const block of blocks) {
    const previous = merged[merged.length - 1];
    const canMerge = previous &&
      previous.kind !== 'empty' && block.kind !== 'empty' &&
      previous.kind === block.kind &&
      block.from <= (previous.moveTo ?? previous.to);
    if (canMerge) {
      previous.to = Math.max(previous.to, block.to);
      previous.moveTo = Math.max(previous.moveTo ?? previous.to, block.moveTo ?? block.to);
      previous.last = Math.max(previous.last, block.last);
      previous.text = view.state.sliceDoc(previous.from, previous.moveTo ?? previous.to);
    } else {
      merged.push({ ...block });
    }
  }
  return merged;
}

// Cutting a block must never remove a required quoted paragraph separator or
// the outside separator protecting a surviving Callout from lazy continuation.
// Check BEFORE writing to the clipboard: an invalid Cut must be entirely inert.
function lmsCutWouldRemoveProtectedSeparator(view, lineRanges) {
  const doc = view.state.doc;
  const removed = new Set();
  for (const [a, b] of lineRanges || []) {
    const first = Math.max(1, Math.min(a, b));
    const last = Math.min(doc.lines, Math.max(a, b));
    for (let n = first; n <= last; n++) removed.add(n);
  }
  if (!removed.size) return false;
  if (requiredCalloutParagraphSeparators(view, removed).size) return true;
  const tables = lmsStandaloneTableSeparatorBoundaries(doc);
  for (const n of removed) {
    if (doc.line(n).text === '' && isRequiredLmsSelectionSeparatorLine(view, n)) {
      const upperTableSurvives = tables.ends.has(n - 1) && !removed.has(n - 1);
      const lowerTableSurvives = tables.starts.has(n + 1) && !removed.has(n + 1);
      if (upperTableSurvives || lowerTableSurvives) return true;
    }
  }
  for (const n of removed) {
    const block = markdownBlockRange(view, n);
    if (!isCalloutTrailingEmptyLine(view, block)) continue;
    const parent = calloutLineInfo(view, n - 1);
    // The outside separator is dispensable only when its Callout marker
    // is being cut as well (i.e. the entire Callout is removed).
    if (!parent || !removed.has(parent.first)) return true;
  }
  return false;
}

// 0.18.179: Duplicate the *complete* selected LMS blocks in one document
// transaction. A selected Callout title represents its whole container; an
// embed represents its Markdown reference, never a copy of its physical file.
// Unsupported partial/inline selections remain disabled atomically.
function duplicateLmsBlocksChange(view, lineRanges) {
  const doc = view.state.doc;
  if (!lineRanges?.length) return null;
  const selected = selectedLmsBlocksInRanges(view, lineRanges);
  if (!selected.length) return null;
  if (lineRanges.length === 1) {
    const [a,b]=lineRanges[0];
    const group=lmsListGroupAtLine(view,a);
    if (group && group.count>1 && group.first===a && group.last===b) {
      const last=doc.line(b);
      const copy=doc.sliceString(doc.line(a).from,last.to);
      // One original newline separates the duplicate from the next block.
      // When followed by prose, add a blank to prevent lazy continuation.
      const next=b<doc.lines ? doc.line(b+1).text : '';
      const boundary=next.trim() && !lmsListItemParts(next) ? '\n' : '';
      const insert='\n'+copy+boundary;
      return {from:last.to,to:last.to,insert,cursor:doc.line(a).from};
    }
  }
  if(selected.length===1 && selected[0].kind==='table' &&
      lineRanges.some(([a,b])=>a<=selected[0].first && b>=selected[0].last))
    return lmsTableDuplicateChange(view,selected[0]);

  const blocks = [];
  for (const block of selected) {
    // The selected title of a Callout uses the full container range. Rebuild
    // that semantic range once, skipping the children from the same selection.
    if (blocks.some(parent => parent.kind === 'callout' &&
        block.first >= parent.first && block.last <= parent.last)) continue;
    if (block.kind === 'callout') {
      const info = calloutLineInfo(view, block.first);
      if (!info || info.first !== block.first ||
          !lineRanges.some(([first, last]) => first <= info.first && last >= info.last)) return null;
      blocks.push({ ...block, first: info.first, last: info.last, callout: null });
    } else {
      blocks.push(block);
    }
  }

  const owner = blocks[0].callout?.first ?? null;
  const allowed = new Set(['line', 'heading', 'empty', 'image', 'horizontal-rule', 'callout', 'quote', 'list-item']);
  if (blocks.some(block => {
    if (!allowed.has(block.kind) ||
        (block.callout?.first ?? null) !== owner ||
        isCalloutTrailingEmptyLine(view, block)) return true;
    if (block.kind === 'horizontal-rule' && owner !== null) return true;
    if (block.kind === 'callout') return owner !== null;
    const text = Array.from({ length: block.last - block.first + 1 }, (_, i) =>
      doc.line(block.first + i).text).join('\n');
    // Only standalone embeds can be safely duplicated. In particular, an
    // inline widget must not clone the rest of its source Markdown line.
    const containsEmbed = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/.test(text);
    if (containsEmbed && (block.kind !== 'image' ||
        block.first !== block.last || !isStandaloneImageEmbed(text))) return true;
    return false;
  })) return null;

  // Every LMS-selected line must belong to a complete eligible block. This
  // also rejects accidental selection of the protected outer Callout blank.
  for (const [first, last] of lineRanges) {
    for (let n = first; n <= last; n++) {
      if (!blocks.some(block => block.first <= n && n <= block.last)) return null;
    }
  }

  const quoteBlank = (a, b) => owner !== null && a?.kind === 'line' && b?.kind === 'line';
  const delimiter = (a, b) => {
    if (quoteBlank(a, b)) return '\n>\n';
    // Without a genuine outside blank the duplicated Callout would become
    // part of the neighbouring quote (or absorb an unquoted following line).
    if (a?.kind === 'callout' || b?.kind === 'callout' ||
        a?.kind === 'quote' || b?.kind === 'quote') return '\n\n';
    return '\n';
  };
  const source = blocks.map(block => ({
    block,
    text: Array.from({ length: block.last - block.first + 1 }, (_, i) =>
      doc.line(block.first + i).text).join('\n')
  }));
  let copy = source[0].text;
  for (let i = 1; i < source.length; i++) {
    copy += delimiter(source[i - 1].block, source[i].block) + source[i].text;
  }

  const last = blocks[blocks.length - 1];
  const insertAt = doc.line(last.last).to;
  let insert = delimiter(last, blocks[0]) + copy;

  // The old newline after the insertion point still belongs to the original
  // document. Preserve a separate Markdown boundary if the duplicate ends in
  // a Callout or the next original block starts another Callout.
  if (owner !== null && last.last < doc.lines) {
    const next = markdownBlockRange(view, last.last + 1);
    if (next?.callout?.first === owner && quoteBlank(last, next) &&
        blocks[blocks.length - 1].kind === 'line') insert += '\n>';
  } else if (owner === null && last.last < doc.lines) {
    const nextText = doc.line(last.last + 1).text;
    if (nextText.trim() &&
        (blocks[blocks.length - 1].kind === 'callout' ||
         blocks[blocks.length - 1].kind === 'quote' ||
         Boolean(parseLmsCalloutMarker(nextText)))) insert += '\n';
  }

  // Never move CodeMirror focus into a copied embed or Callout source.
  let cursor = doc.line(last.last).from;
  if (owner !== null) {
    const info = calloutLineInfo(view, owner);
    if (info?.last < doc.lines) cursor = doc.line(info.last + 1).from;
    else if (info?.first > 1) cursor = doc.line(info.first - 1).from;
    else cursor = 0;
  } else if (blocks.some(block => block.kind === 'callout' || block.kind === 'image')) {
    const preceding = blocks[0].first > 1 ? doc.line(blocks[0].first - 1) : null;
    const following = last.last < doc.lines ? doc.line(last.last + 1) : null;
    cursor = (following && !/!\[\[|!\[[^\]]*\]\(|^\s*>/.test(following.text))
      ? following.from
      : (preceding && !/!\[\[|!\[[^\]]*\]\(|^\s*>/.test(preceding.text))
        ? preceding.from : 0;
  }
  if (cursor > insertAt) cursor += insert.length;
  return { from: insertAt, to: insertAt, insert, cursor };
}

const LMS_DASH_RULE = /^ {0,3}-{3,}[ \t]*$/;

function lmsRetainDashRuleSeparator(tr) {
  const state = tr.startState;
  if (!lmsMayNormalizeTransaction(tr) || !tr.isUserEvent('input') ||
      !lmsLivePreviewState(state) || state.selection.ranges.length !== 1 ||
      !state.selection.main.empty) return tr;
  const { doc } = state;
  const separator = doc.lineAt(state.selection.main.head);
  if (separator.number === doc.lines || separator.text.trim()) return tr;
  const rule = doc.line(separator.number + 1);
  if (!LMS_DASH_RULE.test(rule.text) ||
      !lmsRequiredOuterSeparatorPositions(doc).includes(separator.from)) return tr;

  let local = true;
  tr.changes.iterChanges((from, to) => {
    if (from < separator.from || to > separator.to) local = false;
  });
  if (!local) return tr;
  const mappedRule = tr.newDoc.lineAt(tr.changes.mapPos(rule.from, 1));
  if (mappedRule.text !== rule.text || mappedRule.number === 1 ||
      !tr.newDoc.line(mappedRule.number - 1).text.trim()) return tr;

  // Preserve the typed text, then restore the blank before Markdown can
  // interpret the original rule as a Setext underline.
  const blank = ChangeSet.of({ from: mappedRule.from, insert: '\n' }, tr.newDoc.length);
  return [tr, { changes: blank, selection: tr.newSelection.map(blank, -1), sequential: true }];
}

function lmsDashRuleMovePadding(before, leadingBreaks) {
  // At offset zero one blank also keeps the rule out of YAML frontmatter.
  if (!before) return leadingBreaks ? '' : '\n';
  const endsWithBreak = before.endsWith('\n');
  const end = before.length - Number(endsWithBreak);
  const previous = before.lastIndexOf('\n', end - 1);
  const previousLineIsBlank = !before.slice(previous + 1, end).trim();
  const required = (endsWithBreak ? 0 : 1) + (previousLineIsBlank ? 0 : 1);
  return '\n'.repeat(Math.max(0, required - leadingBreaks));
}

function moveTextRanges(view, sources, insertAt, destinationBlock = null, destinationLine = null, destinationAfter = null) {
  if (!sources?.length || insertAt == null) return false;
  const doc = view.state.doc;
  // Hard write-side guard. Never trust a visual drop target alone: all LMS
  // mover paths (including tables) must stay entirely BELOW YAML properties.
  if (!lmsMoveRespectsFrontmatter(doc, sources, insertAt)) return false;
  // Never let the paragraph mover rewrite a mixed selection containing a table.
  if(sources.some(source=>source?.kind==='table') && sources.length!==1) return false;
  if(sources.length===1 && sources[0]?.kind==='table') {
    if(destinationBlock?.callout || (destinationLine!=null &&
        markdownBlockRange(view,destinationLine)?.callout)) return false;
    const change=lmsTableMoveChange(view,sources[0],insertAt);
    if(!change || !lmsMoveChangesRespectFrontmatter(doc, [change])) return false;
    view.dispatch({changes:change,scrollIntoView:false,userEvent:'input.lms-table-move'});
    return true;
  }

  // A Callout title represents the WHOLE container. Most input paths already
  // provide that full range, but a source reconstructed from its Markdown
  // marker (or from a stale selection fallback) may contain just the first
  // line. Moving such a partial source leaves a second, orphaned quoted body
  // behind. Recheck the source against the document before ANY text changes.
  const fullCallouts = new Map();
  sources = sources.map(source => {
    if (source?.kind !== 'callout') return source;
    const info = calloutLineInfo(view, source.first);
    if (!info || info.first !== source.first) return null;
    const lastLine = doc.line(info.last);
    const whole = {
      ...source, first: info.first, last: info.last,
      from: doc.line(info.first).from, to: lastLine.to,
      moveTo: info.last < doc.lines ? lastLine.to + 1 : lastLine.to,
      text: doc.sliceString(doc.line(info.first).from, lastLine.to),
      callout: info
    };
    fullCallouts.set(info.first, whole);
    return whole;
  });
  if (sources.some(source => !source)) return false;
  // If an old selection snapshot also included children separately, they
  // are already contained in the full Callout and must not be moved twice.
  sources = sources.filter(source => source.kind === 'callout' ||
    !Array.from(fullCallouts.values()).some(parent =>
      source.from >= parent.from && (source.moveTo ?? source.to) <= parent.moveTo));
  if (sources.some(source => insertAt > source.from && insertAt < (source.moveTo ?? source.to))) return false;

  // The mandatory first empty line outside a callout must remain in place.
  // A second explicit empty line remains movable in either direction.
  if (sources.some(source => isCalloutTrailingEmptyLine(view, source))) return false;

  // Der Zielblock kann beim visuellen Drop in einem Callout als gerendertes
  // DOM-Ziel zurückkommen. Für die eigentliche Markdown-Operation ist aber
  // die Quellstruktur maßgeblich. Deshalb ermitteln wir den Callout-Kontext
  // zusätzlich noch einmal direkt aus der Zielzeile. Dadurch bleibt die
  // Callout-Zugehörigkeit auch dann erhalten, wenn targetBlock nur die
  // visuelle Zielrepräsentation enthält oder an der Callout-Grenze verloren
  // gegangen ist.
  let resolvedDestinationBlock = destinationBlock || null;
  let destinationCallout = resolvedDestinationBlock?.callout || null;
  if (!destinationCallout && destinationLine != null &&
      resolvedDestinationBlock?.kind !== 'document-end') {
    try {
      const targetFromSource = markdownBlockRange(view, destinationLine);
      if (targetFromSource) {
        resolvedDestinationBlock = targetFromSource;
        destinationCallout = targetFromSource.callout || null;
      }
    } catch (_) {}
  }

  // The quote is a full source-backed block. Never let a stale drop
  // geometry insert a different block BETWEEN its `>`-prefixed lines;
  // ordinary before/after targets remain supported.
  if (resolvedDestinationBlock?.kind === 'quote' &&
      insertAt > resolvedDestinationBlock.from &&
      insertAt < (resolvedDestinationBlock.moveTo ?? resolvedDestinationBlock.to))
    return false;

  // 0.18.161: Eine Einfügeposition DIREKT VOR dem Callout-Marker gehört zum
  // äußeren Dokument, auch wenn der visuelle Zielblock den ganzen Callout
  // repräsentiert. Sonst würde z. B. eine von unten kommende Überschrift
  // irrtümlich mit `> ` quotiert und vor den Marker eingefügt.
  const beforeCalloutMarker = insertAt < doc.length &&
    doc.lineAt(insertAt).from === insertAt &&
    Boolean(parseLmsCalloutMarker(doc.lineAt(insertAt).text));
  if (beforeCalloutMarker) {
    destinationCallout = null;
    resolvedDestinationBlock = { kind: 'callout-before', callout: null };
  }

  // Harte Inhaltsgrenze: In einen Callout dürfen ausschließlich Absatz,
  // Überschrift und Leerzeile gelangen. Die Prüfung erfolgt für ALLE Quellen,
  // bevor deren Markdown-Struktur angepasst wird. Dadurch können auch
  // bestehende/problematische Embed-Blöcke nicht über eine Leerzeile hinweg
  // „mitgeschleppt“ werden.
  if (destinationCallout && sources.some(source => !isCalloutContentBlockAllowed(view, source))) {
    return false;
  }

  // Beim Verschieben über eine Callout-Grenze muss die Markdown-Struktur
  // automatisch mitwandern. Der LMS-Block bleibt logisch derselbe; nur die
  // äußere `>`-Struktur ändert sich abhängig vom Zielcontainer.
  // Eigenständige Embeds/Dateien unmittelbar vor einem Callout benötigen
  // dieselbe Schutzmaßnahme: Ohne Leerzeile landet der Cursor direkt auf dem
  // Callout-Marker und Obsidian kann dessen Markdown-Quellstruktur anzeigen.
  // Das gilt für Bilder, PDFs und sonstige Datei-Embeds gleichermaßen.
  const isStandaloneEmbedOrFileSource = (source) => {
    const raw = doc.sliceString(source.from, source.moveTo ?? source.to);
    const trimmed = raw.trim();
    return /^!\[\[[^\]\n]+\]\]$/.test(trimmed) ||
      /^!\[[^\]\n]*\]\([^\)\n]+\)$/.test(trimmed);
  };

  const adaptMoveTextForCallout = (source) => {
    let text = doc.sliceString(source.from, source.moveTo ?? source.to);
    if (source.kind === 'callout') return text;

    const sourceInside = Boolean(source.callout);
    const targetInside = Boolean(destinationCallout);
    if (sourceInside === targetInside) return text;

    const trailingNewline = text.endsWith('\n');
    const body = trailingNewline ? text.slice(0, -1) : text;
    const lines = body.split('\n');

    if (sourceInside && !targetInside) {
      text = lines.map(line => line.replace(/^\s*> ?/, '')).join('\n');
    } else if (!sourceInside && targetInside) {
      // 0.18.163: Two adjacent selected LMS text blocks can be merged into a
      // single move source by moveSourcesForLmsSelection(). Each source line
      // was nevertheless an independently selected LMS paragraph. Preserve
      // that semantic boundary inside the callout with one quoted blank line.
      // Never apply this to headings, embeds, or an actual empty-line source.
      const adjacentSelectedParagraphs = source.kind === 'line' &&
        source.first < source.last && lines.length > 1 && lines.every(line => {
          const content = line.trim();
          return content !== '' && !/^#{1,6}\s+/.test(content) &&
            !/^(?:---+|\*\*\*+|___+)$/.test(content) &&
            !/^!\[/.test(content);
        });
      text = lines.map(line => line.trim() ? `> ${line}` : '>')
        .join(adjacentSelectedParagraphs ? '\n>\n' : '\n');
    }

    return trailingNewline ? `${text}\n` : text;
  };

  const moveSourceNeedsBlankSeparator = (left, right) => {
    const leftIsEmbedOrFile = isStandaloneEmbedOrFileSource(left);
    const rightIsEmbedOrFile = isStandaloneEmbedOrFileSource(right);
    const leftIsTextBlock = left?.kind === 'line' || left?.kind === 'heading';
    const rightIsTextBlock = right?.kind === 'line' || right?.kind === 'heading';
    return (leftIsEmbedOrFile && rightIsTextBlock) ||
      (rightIsEmbedOrFile && leftIsTextBlock);
  };

  const isDashRule = source => source.kind === 'horizontal-rule' && !source.callout &&
    LMS_DASH_RULE.test(doc.line(source.first).text);
  // An unspaced run of hyphens immediately below text can be a Setext
  // underline. Do not detach it from its heading as a standalone rule.
  if (sources.some(source => {
    if (!isDashRule(source) || source.first <= 1 || !doc.line(source.first - 1).text.trim()) return false;
    const line = doc.line(source.first);
    const marker = line.from + line.text.indexOf('-');
    const tree = ensureSyntaxTree(view.state, line.to, 20);
    return tree?.resolveInner(marker, 1).name !== 'hr';
  })) return false;
  const firstIsDashRule = isDashRule(sources[0]);

  const adaptedMoveParts = sources.map(source => ({
    source,
    text: adaptMoveTextForCallout(source)
  }));

  // If separately selected external paragraphs were NOT merged upstream,
  // join those move parts with the same quoted separator. Both representations
  // (one merged source / several independent sources) must yield identical
  // paragraph structure after insertion into a callout.
  const isMovedExternalParagraph = (part) => {
    const source = part?.source;
    if (!source || source.callout || source.kind !== 'line') return false;
    const first = doc.sliceString(source.from, source.to).split('\n', 1)[0].trim();
    return Boolean(first) && !/^#{1,6}\s+/.test(first) &&
      !/^(?:---+|\*\*\*+|___+)$/.test(first) && !/^!\[/.test(first);
  };
  let text = '';
  for (let i = 0; i < adaptedMoveParts.length; i++) {
    const part = adaptedMoveParts[i];
    if (destinationCallout && i > 0 &&
        isMovedExternalParagraph(adaptedMoveParts[i - 1]) && isMovedExternalParagraph(part) &&
        !text.endsWith('>\n')) {
      if (!text.endsWith('\n')) text += '\n';
      text += '>\n';
    }
    if (i > 0 && moveSourceNeedsBlankSeparator(adaptedMoveParts[i - 1].source, part.source)) {
      // Spezielle Embed-/Datei-Blöcke und normale Textblöcke sollen auch bei
      // einer gemeinsamen Mehrfachauswahl durch eine neutrale Leerzeile
      // getrennt bleiben. Sonst kleben z. B. ZIP + Absatz am Zielort direkt
      // zusammen und der Absatz wird Teil derselben visuellen Einheit.
      if (!text.endsWith('\n\n')) {
        text += text.endsWith('\n') ? '\n' : '\n\n';
      }
    }
    if (i > 0 && isDashRule(part.source)) {
      text += lmsDashRuleMovePadding(text, 0);
    }
    text += part.text;
  }
  if (!text) return false;
  // Multi-paragraph moves can end at EOF without a terminating newline.
  // Without it, the subsequent quoted separator would attach to the last
  // paragraph as `> Last paragraph>` and corrupt the callout.
  const containsMultipleExternalParagraphLines = destinationCallout && sources.some(source =>
    !source.callout && source.kind === 'line' && source.first < source.last
  );
  if (destinationCallout && !text.endsWith('\n') &&
      (sources.length > 1 || containsMultipleExternalParagraphLines)) text += '\n';

  // Eine Quellüberschrift am Dokumentende hat oft KEIN finales `\n`.
  // Wird sie vor einen Callout-Marker verschoben, müssen trotzdem zwei
  // getrennte Markdown-Zeilen entstehen. Keine zusätzliche Leerzeile.
  if (beforeCalloutMarker && !text.endsWith('\n')) text += '\n';

  // 0.18.213: The virtual EOF target overlaps the ordinary "after the final
  // paragraph" target by a few screen pixels. For a single external text or
  // code block, both targets must produce the SAME Markdown result. Otherwise
  // the 0.18.160 document-end rule adds two newlines before the moved block,
  // while the ordinary target (0.18.212) moves exactly one existing separator.
  // Restrict this equivalence to a real, unterminated final TEXT block; retain
  // all existing document-end boundary behavior for Callouts and embeds.
  const regularTextAtVirtualEof = Boolean(
    resolvedDestinationBlock?.kind === 'document-end' &&
    sources.length === 1 && !sources[0].callout && !destinationCallout &&
    (sources[0].kind === 'line' || sources[0].kind === 'heading' ||
     sources[0].kind === 'codeblock') &&
    (sources[0].moveTo ?? sources[0].to) < insertAt &&
    insertAt === doc.length && doc.length > 0 &&
    doc.sliceString(doc.length - 1) !== '\n' &&
    (() => {
      const last = markdownBlockRange(view, doc.lines);
      return last && !last.callout && last.last === doc.lines &&
        (last.kind === 'line' || last.kind === 'heading');
    })()
  );

  // 0.18.160: Eine virtuelle EOF-Zone benötigt keine vorab gespeicherte
  // Leerzeile. Erst beim tatsächlichen Drop ergänzen wir genau die für die
  // Markdown-Trennung erforderlichen Zeilenumbrüche. Unter einem Callout
  // bleibt dessen äußere (unquotierte) Leerzeile zwingend bestehen.
  if (resolvedDestinationBlock?.kind === 'document-end' && insertAt === doc.length &&
      !regularTextAtVirtualEof) {
    // Nach dem Entfernen der Quelle kann eine andere Anzahl von Newlines am
    // Dokumentende stehen. Besonders beim Herausziehen des LETZTEN Callout-
    // Kindes darf der ursprüngliche Absatz selbst nicht mitgezählt werden.
    const remainingParts = [];
    let cursor = 0;
    for (const source of [...sources].sort((a, b) => a.from - b.from)) {
      remainingParts.push(doc.sliceString(cursor, source.from));
      cursor = source.moveTo ?? source.to;
    }
    remainingParts.push(doc.sliceString(cursor));
    const remainingDoc = remainingParts.join('');
    const lastText = remainingDoc.replace(/\n+$/, '').split('\n').pop() || '';
    const lastIsQuote = /^\s*>/.test(lastText);
    const incomingIsHeading = /^ {0,3}#{1,6}[ \t]+/.test(text);
    const lastIsHeading = /^ {0,3}#{1,6}[ \t]+/.test(lastText);
    const requiredNewlines = !remainingDoc.trim() ? 0 :
      lastIsQuote || (!incomingIsHeading && !lastIsHeading) ? 2 : 1;
    const existingNewlines = (remainingDoc.match(/\n+$/)?.[0] || '').length;
    text = '\n'.repeat(Math.max(0, requiredNewlines - existingNewlines)) + text;
  }

  // Ein vollständiger Callout behält seine eigene `>`-Struktur unverändert.
  // Nach dem Verschieben darf jedoch unmittelbar danach kein unquotierter
  // Block folgen: Andernfalls kann Obsidian diesen als Lazy Continuation des
  // Blockquotes interpretieren. Die Trennung wird deshalb nur für einen
  // verschobenen Callout als Quelle ergänzt; andere Moves bleiben unverändert.
  const movedCallout = sources.length === 1 &&
    (sources[0].kind === 'callout' || sources[0].kind === 'quote');
  // 0.18.218: A Callout dropped AFTER an unterminated final text line must
  // start on a new Markdown line. Ordinary "after" targets and the virtual
  // document-end target can both resolve to this exact EOF character offset.
  // The virtual resolver may already have supplied a leading newline.
  if (movedCallout && !destinationCallout && insertAt === doc.length &&
      doc.lineAt(insertAt).from !== insertAt && !text.startsWith('\n')) {
    text = '\n' + text;
  }
  if (movedCallout && !destinationCallout) {
    const removedBeforeInsertForStructure = sources
      .filter(source => (source.moveTo ?? source.to) <= insertAt)
      .reduce((sum, source) => sum + ((source.moveTo ?? source.to) - source.from), 0);
    const postMoveInsertAt = insertAt - removedBeforeInsertForStructure;
    const remainingParts = [];
    let cursor = 0;
    for (const source of sources) {
      remainingParts.push(doc.sliceString(cursor, source.from));
      cursor = source.moveTo ?? source.to;
    }
    remainingParts.push(doc.sliceString(cursor));
    const remainingDoc = remainingParts.join('');
    const following = remainingDoc.slice(postMoveInsertAt);
    if (following.length > 0) {
      // 0.18.218: A Callout sourced from an unterminated final line may end
      // in "> A" or in a genuine quoted blank ">" without a trailing \n.
      // Its old EOF provides no separator to the text following its new
      // position. Guarantee exactly the missing line breaks at this boundary
      // (two for an outer Callout-to-text transition), without removing or
      // duplicating already-existing intentional blank lines.
      const trailingBreaks = (text.match(/\n+$/)?.[0] || '').length;
      const leadingBreaks = (following.match(/^\n+/)?.[0] || '').length;
      text += '\n'.repeat(Math.max(0, 2 - trailingBreaks - leadingBreaks));
    }
  }

  // Innerhalb eines Callouts sind quotierte Leerzeilen echte Markdown-
  // Absatztrenner. Beim Verschieben vor einen anderen Callout-Absatz kann
  // an der Einfügeposition jedoch keine solche Leerzeile vorhanden sein.
  // Dann würde aus zwei LMS-Blöcken ein einziger Markdown-Absatz.
  //
  // Dasselbe gilt beim Verschieben hinter den letzten Callout-Absatz: Dort
  // existiert naturgemäß keine nachfolgende quotierte Leerzeile. Die visuelle
  // Dropzone allein reicht deshalb nicht; die Markdown-Nachbarschaft muss
  // ebenfalls geprüft werden.
  // A moved blank line is already the separator itself. Do not surround
  // it with two additional quoted blank lines: that turns a one-line move
  // into three lines and changes the user's explicit Markdown structure.
  const movingOnlyEmptyLines = sources.every(source => source.kind === 'empty');
  // The first non-empty block in an empty Callout needs NO quoted paragraph
  // separator. Previous logic prepended and appended `>\n` unconditionally,
  // producing two unrequested blank lines around its first paragraph. Explicit
  // `>` blanks already present in the destination remain untouched.
  const hasExistingCalloutContent = destinationCallout && (() => {
    for (let n = destinationCallout.contentFirst; n <= destinationCallout.contentLast; n++) {
      const inner = doc.line(n).text.replace(/^\s*> ?/, '').trim();
      if (inner) return true;
    }
    return false;
  })();
  // A callout containing ONLY quoted empty lines has no paragraphs yet.
  // When the first external paragraph is dropped on its empty-container target,
  // those lines are pre-content placeholders, not paragraph separators. Replace
  // them with the first paragraph rather than leaving them as trailing blanks.
  // Do not affect populated callouts, explicit moves of empty lines, or drops
  // onto individual empty-line targets.
  let replaceEmptyCalloutPlaceholderTo = null;
  if (destinationCallout && !hasExistingCalloutContent &&
      destinationAfter === true &&
      resolvedDestinationBlock?.kind === 'callout' &&
      sources.length === 1 && !sources[0].callout &&
      (sources[0].kind === 'line' || sources[0].kind === 'heading') &&
      destinationCallout.contentFirst <= destinationCallout.contentLast &&
      insertAt === doc.line(destinationCallout.first).to + 1) {
    const lastEmptyLine = doc.line(destinationCallout.contentLast);
    // The absence of non-empty content was established above, but require
    // actual quoted placeholders rather than consuming unrelated lines.
    let allQuotedEmpty = true;
    for (let n = destinationCallout.contentFirst; n <= destinationCallout.contentLast; n++) {
      if (!/^\s*>\s*$/.test(doc.line(n).text)) { allQuotedEmpty = false; break; }
    }
    if (allQuotedEmpty) {
      replaceEmptyCalloutPlaceholderTo = lastEmptyLine.to +
        (destinationCallout.contentLast < doc.lines ? 1 : 0);
    }
  }

  // If the empty callout marker is the final document line, there is not
  // yet a newline in which to insert the first child. Add a single structural
  // newline, NOT a quoted empty line, before the moved paragraph.
  if (destinationCallout && !hasExistingCalloutContent &&
      destinationAfter === true &&
      destinationCallout.first === doc.lines &&
      insertAt === doc.line(destinationCallout.first).to) {
    text = '\n' + text;
  }

  if (destinationCallout && hasExistingCalloutContent && !movingOnlyEmptyLines) {
    // A single external paragraph needs a separator ONLY where another
    // quoted paragraph actually touches it. The old unconditional prefix AND
    // suffix produced a spurious trailing `>` after the second/last child.
    // 0.18.156: A single paragraph moved WITHIN its own callout must obey
    // exactly the same adjacency rule as a paragraph brought in from outside.
    // Previous generic internal handling inserted `>\n` on BOTH sides even
    // when the target already had a quoted empty line. Moving a paragraph
    // above a leading empty line then produced one new empty line above and
    // two below it instead of simply swapping the two existing blocks.
    // Multi-source moves retain their existing behaviour.
    const singleExternalParagraph = sources.length === 1 && !sources[0].callout &&
      (sources[0].kind === 'line' || sources[0].kind === 'heading');
    const singleInternalParagraph = sources.length === 1 &&
      sources[0].callout?.first === destinationCallout.first &&
      sources[0].kind === 'line';
    // 0.18.157/158: Headings need no `>` paragraph separator on either side.
    // Outside a callout, markdownBlockRange() labels ATX headings as 'line';
    // inside the same callout the exact same syntax is kind 'heading'.
    const singleExternalHeading = singleExternalParagraph &&
      /^ {0,3}#{1,6}[ \t]+/.test(doc.sliceString(sources[0].from, sources[0].to));
    const singleInternalHeading = sources.length === 1 &&
      sources[0].callout?.first === destinationCallout.first &&
      sources[0].kind === 'heading';
    const singleHeading = singleExternalHeading || singleInternalHeading;
    // A populated callout can end at EOF without a terminating '\n'.
    // Moving a heading behind that line must create a LINE break, not `>`.
    const headingAfterUnterminatedCallout = singleHeading &&
      destinationAfter === true && destinationCallout.last === doc.lines &&
      insertAt === doc.length && doc.lineAt(insertAt).from !== insertAt;
    // 0.18.159: The reverse move (a paragraph AFTER a heading at EOF) also
    // needs a physical line break, but never a quoted empty paragraph line.
    const paragraphAfterUnterminatedHeading = singleInternalParagraph &&
      destinationAfter === true && destinationCallout.last === doc.lines &&
      insertAt === doc.length && doc.lineAt(insertAt).from !== insertAt &&
      /^#{1,6}\s+/.test(doc.lineAt(insertAt).text.replace(/^\s*> ?/, '').trim());
    // 0.18.164: A genuine quoted empty line at the end of a populated
    // callout belongs to the user. When a new external paragraph is dropped
    // AFTER that blank, it must not be consumed as the sole structural
    // separator between two paragraphs. Supply one independent `>` line,
    // keeping the existing blank intact. Never do this for headings or when
    // the last non-empty callout child is itself a heading.
    const externalParagraphAfterTrailingBlank = singleExternalParagraph && !singleHeading &&
      destinationAfter === true && resolvedDestinationBlock?.kind === 'empty' &&
      resolvedDestinationBlock.callout?.first === destinationCallout.first &&
      /^\s*>\s*$/.test(doc.line(resolvedDestinationBlock.first).text) &&
      (() => {
        for (let n = resolvedDestinationBlock.first + 1; n <= destinationCallout.contentLast; n++) {
          if (!/^\s*>\s*$/.test(doc.line(n).text)) return false;
        }
        for (let n = resolvedDestinationBlock.first - 1; n >= destinationCallout.contentFirst; n--) {
          if (/^\s*>\s*$/.test(doc.line(n).text)) continue;
          return markdownBlockRange(view, n)?.kind === 'line';
        }
        return false;
      })();
    // 0.18.221: Beim Umordnen eines mittleren Absatzes an das Ende eines
    // Callouts ohne abschliessendes Newline muss der bisherige Zeilenumbruch
    // der Quelle VOR den neuen `>`-Trenner wandern. Andernfalls entsteht
    // `> C>` statt zweier separater Absätze. Kein abschliessendes `>` und
    // auch kein zusätzliches finales Newline erzeugen.
    const internalParagraphAfterUnterminatedParagraph = singleInternalParagraph &&
      destinationAfter === true && resolvedDestinationBlock?.kind === 'line' &&
      resolvedDestinationBlock.callout?.first === destinationCallout.first &&
      destinationCallout.last === doc.lines && insertAt === doc.length &&
      doc.lineAt(insertAt).from !== insertAt &&
      (() => {
        const inner = doc.lineAt(insertAt).text.replace(/^\s*> ?/, '').trim();
        return Boolean(inner) && !/^#{1,6}\s+/.test(inner);
      })();
    if (internalParagraphAfterUnterminatedParagraph) {
      text = '\n>\n' + text.replace(/\n$/, '');
    } else if ((singleExternalParagraph || singleInternalParagraph || singleInternalHeading) &&
        (insertAt === doc.lineAt(insertAt).from || headingAfterUnterminatedCallout ||
         paragraphAfterUnterminatedHeading || externalParagraphAfterTrailingBlank)) {
      if (singleHeading) {
        // Source at EOF may have no terminal newline. Preserve two lines
        // while never manufacturing a quoted empty line around a heading.
        if (!text.endsWith('\n')) text += '\n';
        if (headingAfterUnterminatedCallout) text = '\n' + text;
      }
      if (paragraphAfterUnterminatedHeading) text = '\n' + text;
      if (externalParagraphAfterTrailingBlank) {
        // A quoted blank at EOF may lack the physical newline needed before
        // the new structural separator; all other positions already have it.
        const needsLineBreak = insertAt === doc.length && doc.lineAt(insertAt).from !== insertAt;
        text = (needsLineBreak ? '\n' : '') + '>\n' + text;
      }
      const previous = insertAt > 0 ? doc.lineAt(insertAt - 1).text : '';
      const next = insertAt < doc.length ? doc.lineAt(insertAt).text : '';
      // A heading/rule is a standalone Markdown block, NOT a paragraph.
      // Only two adjacent actual paragraphs need a structural `>` separator.
      // This uses the same heading/rule syntax as markdownBlockRange().
      const quotedParagraph = line => {
        if (!/^\s*>\s*\S/.test(line) || parseLmsCalloutMarker(line)) return false;
        const inner = line.replace(/^\s*> ?/, '').trim();
        return !/^#{1,6}\s+/.test(inner) &&
          !/^(?:---+|\*\*\*+|___+)$/.test(inner);
      };
      const prevIsParagraph = quotedParagraph(previous);
      const nextIsParagraph = quotedParagraph(next);
      // A paragraph sourced from the final, unterminated Markdown line
      // needs its own line ending when placed BEFORE another content block.
      if (singleInternalParagraph && !text.endsWith('\n') && insertAt < doc.length) {
        text += '\n';
      }
      if (!singleHeading && prevIsParagraph && !text.startsWith('>\n')) text = '>\n' + text;
      if (!singleHeading && nextIsParagraph && !text.endsWith('>\n')) {
        if (!text.endsWith('\n')) text += '\n';
        text += '>\n';
      }
    } else {
    const isQuotedBlankLine = (lineNumber) => {
      if (lineNumber < 1 || lineNumber > doc.lines) return false;
      return /^\s*>\s*$/.test(doc.line(lineNumber).text);
    };

    if (destinationAfter === false) {
      const targetLineNumber = destinationBlock?.first ?? destinationLine ?? null;
      const hasBlankBeforeTarget = targetLineNumber != null &&
        isQuotedBlankLine(targetLineNumber - 1);
      // 0.18.219: Two or more separately selected external paragraphs need
      // quoted separators BETWEEN themselves and before a FOLLOWING paragraph,
      // but not BEFORE the very first child of a populated Callout. Otherwise
      // a ghost `>` line appears directly below the Callout title. Keep the
      // established handling for internal, mixed and non-leading moves.
      const multipleExternalParagraphsAtFirstChild =
        sources.length > 1 &&
        sources.every(source => isMovedExternalParagraph({ source })) &&
        targetLineNumber === destinationCallout.contentFirst &&
        insertAt === doc.line(destinationCallout.contentFirst).from;
      if (!hasBlankBeforeTarget && !multipleExternalParagraphsAtFirstChild &&
          !text.startsWith('>\n')) {
        text = '>\n' + text;
      }
      if (!text.endsWith('>\n')) {
        text += '>\n';
      }
    } else if (destinationAfter === true) {
      const targetLast = destinationBlock?.last ?? destinationLine ?? null;
      if (!text.startsWith('>\n')) {
        text = '>\n' + text;
      }
      if (!text.endsWith('>\n')) {
        text += '>\n';
      }
    }
    }
  }

  // 0.18.211/0.18.234: A final paragraph, fenced codeblock, or standalone embed can end exactly at EOF
  // without a trailing newline. When moved UP before an existing normal line,
  // take its preceding newline with it. Merely appending a newline to the
  // insertion would leave an unintended newline behind at the old EOF.
  // Keep the block identity and all Callout/EOF drop rules unchanged.
  const finalSource = sources.length === 1 ? sources[0] : null;
  const moveEofSeparatorWithSource = Boolean(
    finalSource && !finalSource.callout && !destinationCallout &&
    (finalSource.kind === 'line' || finalSource.kind === 'codeblock' || isDashRule(finalSource) ||
     (finalSource.kind === 'image' && isStandaloneEmbedOrFileSource(finalSource))) &&
    (finalSource.moveTo ?? finalSource.to) === doc.length &&
    finalSource.from > 0 && insertAt < finalSource.from && insertAt < doc.length &&
    doc.lineAt(insertAt).from === insertAt &&
    doc.sliceString(finalSource.from - 1, finalSource.from) === '\n' &&
    !text.endsWith('\n')
  );
  if (moveEofSeparatorWithSource) text += '\n';

  // 0.18.212: The opposite EOF edge of 0.18.211. A complete external text
  // block or fenced codeblock moved DOWN behind the last, unterminated line
  // already carries a newline AFTER its text. At EOF that newline must be
  // BEFORE the moved block, or the two blocks merge (e.g. `C` + `B`). Rotate
  // exactly that one existing separator, without changing the number of
  // blank lines or manufacturing a final newline. Virtual document-end and
  // Callout targets keep their separate, established boundary handling.
  const downwardMoveBelowUnterminatedEof = sources.length === 1 &&
    !sources[0].callout && !destinationCallout &&
    (sources[0].kind === 'line' || sources[0].kind === 'heading' ||
     sources[0].kind === 'codeblock') &&
    (resolvedDestinationBlock?.kind !== 'document-end' || regularTextAtVirtualEof) &&
    (sources[0].moveTo ?? sources[0].to) < insertAt &&
    insertAt === doc.length && doc.lineAt(insertAt).from !== insertAt &&
    text.endsWith('\n');
  if (downwardMoveBelowUnterminatedEof) text = '\n' + text.slice(0, -1);

  // 0.18.221: Wird ein einzelner mittlerer Callout-Absatz hinter einen
  // späteren Absatz desselben Callouts verschoben, treffen an seiner alten
  // Position ZWEI bisher notwendige `>`-Separatoren aufeinander. Nach dem
  // Entfernen des mittleren Absatzes braucht das verbleibende Absatzpaar
  // nur noch einen strukturellen Separator. Entferne daher exakt EINEN
  // unmittelbar nachfolgenden `>`-Separator. Zusätzliche ausdrücklich
  // vorhandene Leerzeilen bleiben erhalten. Nur gewöhnliche Absätze,
  // keine Headings/Callout-Grenzen oder Mehrfachauswahlen.
  let redundantSourceSeparator = null;
  if (sources.length === 1 && sources[0].kind === 'line' &&
      sources[0].first === sources[0].last && sources[0].callout &&
      destinationCallout?.first === sources[0].callout.first &&
      destinationAfter === true &&
      resolvedDestinationBlock?.kind === 'line' &&
      resolvedDestinationBlock.callout?.first === destinationCallout.first &&
      resolvedDestinationBlock.first > sources[0].last + 1) {
    const moving = sources[0];
    const info = calloutLineInfo(view, moving.callout.first);
    const isQuotedBlank = n => n >= info.contentFirst && n <= info.contentLast &&
      /^\s*>\s*$/.test(doc.line(n).text);
    if (info && isQuotedBlank(moving.first - 1) && isQuotedBlank(moving.last + 1)) {
      let upperLine = moving.first - 1;
      while (isQuotedBlank(upperLine)) upperLine--;
      let lowerLine = moving.last + 1;
      while (isQuotedBlank(lowerLine)) lowerLine++;
      const upper = upperLine >= info.contentFirst ? markdownBlockRange(view, upperLine) : null;
      const lower = lowerLine <= info.contentLast ? markdownBlockRange(view, lowerLine) : null;
      if (upper?.kind === 'line' && lower?.kind === 'line' &&
          upper.callout?.first === info.first && lower.callout?.first === info.first &&
          upper.last === upperLine && lower.first === lowerLine &&
          insertAt > doc.line(moving.last + 1).to + 1) {
        const separator = doc.line(moving.last + 1);
        redundantSourceSeparator = { from: separator.from, to: separator.to + 1, insert: '' };
      }
    }
  }
  // 0.18.224: When a MIDDLE ordinary Callout paragraph is moved UP before
  // an earlier paragraph, the former A-B and B-C structural quoted blanks
  // become adjacent at B's old position. Only one is needed between the
  // remaining A and C. The 0.18.221 fix handled the downward move only;
  // it left a second `>` behind on the upward path. Remove exactly one
  // structural separator after the old source, retaining any additional
  // intentional quoted blanks on either side. No changes to titles,
  // headings, empty-line sources, foreign Callouts or drop geometry.
  if (!redundantSourceSeparator && sources.length === 1) {
    const moving = sources[0];
    const owner = moving.callout?.first;
    if (moving.kind === 'line' && moving.first === moving.last &&
        owner != null && destinationCallout?.first === owner &&
        destinationAfter === false &&
        resolvedDestinationBlock?.kind === 'line' &&
        resolvedDestinationBlock.callout?.first === owner &&
        insertAt < moving.from) {
      const info = calloutLineInfo(view, owner);
      if (info) {
        const quotedBlank = n => n >= info.contentFirst && n <= info.contentLast &&
          /^\s*>\s*$/.test(doc.line(n).text);
        if (quotedBlank(moving.first - 1) && quotedBlank(moving.last + 1)) {
          let previous = moving.first - 1;
          while (quotedBlank(previous)) previous--;
          let following = moving.last + 1;
          while (quotedBlank(following)) following++;
          const before = previous >= info.contentFirst
            ? markdownBlockRange(view, previous) : null;
          const after = following <= info.contentLast
            ? markdownBlockRange(view, following) : null;
          if (before?.kind === 'line' && after?.kind === 'line' &&
              before.callout?.first === owner && after.callout?.first === owner &&
              before.last === previous && after.first === following &&
              insertAt <= doc.line(previous).from) {
            const separator = doc.line(moving.last + 1);
            redundantSourceSeparator = {
              from: separator.from, to: separator.to + 1, insert: ''
            };
          }
        }
      }
    }
  }
  // 0.18.225: When the FIRST ordinary Callout paragraph is moved DOWN,
  // the structural quoted blank immediately AFTER its original location is
  // no longer needed. This applies whether the equivalent gap is resolved
  // as AFTER the following paragraph or BEFORE a still later paragraph.
  // The 0.18.224 guard only handled the AFTER resolver;
  // the BEFORE resolver left a stray `>` under the Callout title. Preserve
  // all additional user-owned blanks and exclude heading/Callout boundaries.
  if (!redundantSourceSeparator && sources.length === 1) {
    const moving = sources[0];
    const owner = moving.callout?.first;
    if (moving.kind === 'line' && moving.first === moving.last &&
        owner != null && destinationCallout?.first === owner &&
        (destinationAfter === true || destinationAfter === false) &&
        resolvedDestinationBlock?.kind === 'line' &&
        resolvedDestinationBlock.callout?.first === owner &&
        insertAt > (moving.moveTo ?? moving.to)) {
      const info = calloutLineInfo(view, owner);
      if (info && moving.first === info.contentFirst) {
        const quotedBlank = n => n >= info.contentFirst && n <= info.contentLast &&
          /^\s*>\s*$/.test(doc.line(n).text);
        if (quotedBlank(moving.last + 1)) {
          let following = moving.last + 1;
          while (quotedBlank(following)) following++;
          const next = following <= info.contentLast
            ? markdownBlockRange(view, following) : null;
          if (next?.kind === 'line' && next.callout?.first === owner &&
              next.first === following &&
              insertAt >= doc.line(following).to + 1) {
            const separator = doc.line(moving.last + 1);
            redundantSourceSeparator = {
              from: separator.from, to: separator.to + 1, insert: ''
            };
          }
        }
      }
    }
  }
  // 0.18.223: The reverse of a middle-paragraph move. When the final
  // ordinary Callout paragraph moves UP before an earlier paragraph, the
  // quoted blank immediately ABOVE its old location is no longer a required
  // separator. Without removing that ONE structural `>` line, a stray blank
  // is left at the bottom of the Callout. Keep any additional, explicitly
  // inserted quoted blanks and any blanks AFTER the original last paragraph.
  if (!redundantSourceSeparator && sources.length === 1) {
    const moving = sources[0];
    const owner = moving.callout?.first;
    if (moving.kind === 'line' && moving.first === moving.last && owner != null &&
        destinationCallout?.first === owner && insertAt < moving.from) {
      const info = calloutLineInfo(view, owner);
      const quotedBlank = n => info && n >= info.contentFirst &&
        n <= info.contentLast && /^\s*>\s*$/.test(doc.line(n).text);
      // Only the last NONEMPTY child: a genuine trailing `>` remains user-owned.
      let lastNonempty = true;
      if (info) for (let n = moving.last + 1; n <= info.contentLast; n++) {
        if (!quotedBlank(n)) { lastNonempty = false; break; }
      }
      if (lastNonempty && quotedBlank(moving.first - 1)) {
        let previous = moving.first - 1;
        while (quotedBlank(previous)) previous--;
        const preceding = previous >= info.contentFirst
          ? markdownBlockRange(view, previous) : null;
        // Earlier paragraph must remain. Do not touch heading boundaries,
        // a move onto the source's own separator, or a callout title.
        if (preceding?.kind === 'line' && preceding.callout?.first === owner &&
            preceding.last === previous && insertAt <= doc.line(previous).from) {
          const separator = doc.line(moving.first - 1);
          const sourceEndsAtUnterminatedEof =
            (moving.moveTo ?? moving.to) === doc.length &&
            doc.sliceString(doc.length - 1) !== '\n';
          // At bare EOF keep the original lack of a terminal newline. With
          // an existing newline or trailing Callout content, leave it alone.
          const from = sourceEndsAtUnterminatedEof ? separator.from - 1 : separator.from;
          redundantSourceSeparator = { from, to: separator.to + 1, insert: '' };
        }
      }
    }
  }
  if (firstIsDashRule) {
    // At the first insertion boundary, use the surviving Markdown on the
    // left. A rule after a nonempty line needs a structural blank even at EOF.
    const removals = sources.filter(source => (source.moveTo ?? source.to) <= insertAt)
      .map(source => ({
        from: moveEofSeparatorWithSource && source === finalSource ? source.from - 1 : source.from,
        to: source.moveTo ?? source.to
      }));
    if (redundantSourceSeparator?.to <= insertAt) removals.push(redundantSourceSeparator);
    removals.sort((left, right) => left.from - right.from);
    let before = '', offset = 0;
    for (const removal of removals) {
      before += doc.sliceString(offset, removal.from);
      offset = removal.to;
    }
    before += doc.sliceString(offset, insertAt);
    const leadingBreaks = text.match(/^\n*/)[0].length;
    text = lmsDashRuleMovePadding(before, leadingBreaks) + text;
  }

  const removedBeforeInsert = sources.filter(source => (source.moveTo ?? source.to) <= insertAt).reduce((sum, source) => sum + ((source.moveTo ?? source.to) - source.from), 0) +
    (redundantSourceSeparator && redundantSourceSeparator.to <= insertAt ?
      redundantSourceSeparator.to - redundantSourceSeparator.from : 0);
  let newFrom = insertAt - removedBeforeInsert;
  // A moved `>` which is the only boundary between two *remaining* quoted
  // paragraphs must leave one structural `>` at its old location. The moved
  // line itself still goes to the requested destination. Other `>` lines are
  // removed normally. This avoids fusing paragraphs without touching the
  // existing drag target, geometry or selection logic.
  const removedSourceLines = new Set();
  for (const source of sources) {
    for (let n = source.first; n <= source.last; n++) removedSourceLines.add(n);
  }
  const retainedSeparators = requiredCalloutParagraphSeparators(view, removedSourceLines);
  const changes = sources.map(source => ({
    from: moveEofSeparatorWithSource && source === finalSource ? source.from - 1 : source.from,
    to: source.moveTo ?? source.to,
    insert: source.kind === 'empty' && retainedSeparators.has(source.first) ? '>\n' : ''
  }));
  if (redundantSourceSeparator) changes.push(redundantSourceSeparator);
  const insertion = {
    from: insertAt,
    to: replaceEmptyCalloutPlaceholderTo ?? insertAt,
    insert: text
  };
  changes.push(insertion);
  // Preserve the cursor's effective inserted-text offset when a mandatory
  // separator is retained before the destination (same effect as its original
  // source removal being shorter by the retained `>\n`).
  for (const source of sources) {
    if ((source.moveTo ?? source.to) <= insertAt &&
        source.kind === 'empty' && retainedSeparators.has(source.first)) {
      newFrom += 2;
    }
  }

  // Eine verschobene horizontale Linie darf nicht mit dem Cursor auf ihrer
  // eigenen Markdown-Zeile landen. In Live Preview würde Obsidian dann `***`
  // als Quelltext anzeigen. Das ist besonders sichtbar, wenn die Linie
  // zwischen zwei vorhandene horizontale Linien oder unmittelbar vor ein
  // PDF verschoben wird. In beiden Fällen verwenden wir dieselbe neutrale
  // Leerzeilen-Strategie wie bei der Aktion „Horizontale Linie“: Nach der
  // verschobenen Linie wird eine Leerzeile eingefügt und der Cursor dort
  // geparkt.
  const movedHorizontalRule = sources.length === 1 && sources[0].kind === 'horizontal-rule';
  let parkCursorAfterMove = false;

  const movedStandaloneEmbed = sources.length === 1 && isStandaloneEmbedOrFileSource(sources[0]);

  // Bei einem Move IN einen Callout darf der Cursor nicht im Callout geparkt
  // werden. Ein Cursor innerhalb des Callout-Markdowns kann Obsidian dazu
  // veranlassen, die `>`-Markdownstruktur als Quelltext einzublenden.
  //
  // Wir parken den Cursor deshalb an der ehemaligen Position des ersten
  // verschobenen externen Blocks. Diese Position liegt nach dem Entfernen
  // des Blocks weiterhin außerhalb des Ziel-Callouts und erzeugt keinen
  // Markdown-Quelltext-Overlay im Callout.
  let parkCursorOutsideAt = null;

  // Beim Verschieben eines vollständigen Callouts liegt `newFrom` auf dessen
  // erster Markdown-Zeile. Das darf nicht die Cursorposition bleiben, weil
  // Obsidian dadurch den Callout als Markdown-Quelltext sichtbar machen kann.
  // Nach der bereits oben bestimmten Trennstruktur liegt die Position direkt
  // hinter dem verschobenen Callout sicher außerhalb seines Inhalts.
  if (movedCallout && !destinationCallout) {
    parkCursorOutsideAt = newFrom + text.length;
  }
  // Ein virtueller EOF-Drop parkt den Cursor HINTER dem neuen äußeren Block,
  // niemals auf einer Callout-Marker-/Inhaltszeile oder der geschützten Grenze.
  if (resolvedDestinationBlock?.kind === 'document-end') {
    parkCursorOutsideAt = newFrom + text.length;
  }

  // An external block moved into a Callout must likewise park the cursor
  // outside. Do not calculate the position from its OLD source offset: the
  // inserted quoted line can shift the following separator past that offset.
  // The final position is computed from the complete ChangeSet below.
  const movedExternalIntoCallout = Boolean(
    destinationCallout && sources.some(source => !source.callout)
  );

  if (movedHorizontalRule && text.endsWith('\n')) {
    const nextText = doc.lineAt(insertAt).text.trim();
    const nextIsHorizontalRule = /^(?:---+|\*\*\*+|___+)$/.test(nextText);
    const nextIsPdf = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]/i.test(nextText) ||
      /!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(nextText);
    parkCursorAfterMove = nextIsHorizontalRule || nextIsPdf;
  }

  // Dasselbe gezielt für ein einzelnes eigenständiges Embed/Datei-Element,
  // wenn es unmittelbar oberhalb eines Callouts eingefügt wird. Wir bauen
  // den tatsächlich verbleibenden Dokumenttext nach dem Entfernen der Quelle
  // nach, damit auch Moves aus einer früheren Position korrekt bewertet werden.
  let parkEmbedBeforeCallout = false;
  let embedAfterMoveText = null;
  if (movedStandaloneEmbed && !destinationCallout) {
    const remainingParts = [];
    let remainingCursor = 0;
    const orderedSources = [...sources].sort((a, b) => a.from - b.from);
    for (const source of orderedSources) {
      remainingParts.push(doc.sliceString(remainingCursor, source.from));
      remainingCursor = source.moveTo ?? source.to;
    }
    remainingParts.push(doc.sliceString(remainingCursor));
    const remainingDoc = remainingParts.join('');
    embedAfterMoveText = remainingDoc.slice(0, newFrom) + text + remainingDoc.slice(newFrom);
    const following = embedAfterMoveText.slice(newFrom + text.length);
    const nextLine = following.split('\n', 1)[0].trim();
    parkEmbedBeforeCallout = Boolean(parseLmsCalloutMarker(nextLine));
  }

  if (parkEmbedBeforeCallout) {
    // 0.18.216: Do not fabricate a blank line between an image/PDF and the
    // following Callout merely to park the editor cursor. The source move
    // already supplies the line boundary. Prefer the existing unquoted blank
    // AFTER the Callout (if present); it is outside both Markdown structures.
    // If none exists, blur the editor rather than exposing the Callout marker
    // or changing the document. Image Kit embed metadata stays untouched.
    const resultText = embedAfterMoveText;
    const calloutStart = newFrom + text.length;
    let scan = calloutStart;
    // Walk only the contiguous quoted lines of the following Callout.
    while (scan < resultText.length) {
      const end = resultText.indexOf('\n', scan);
      const lineEnd = end < 0 ? resultText.length : end;
      if (!/^\s*>/.test(resultText.slice(scan, lineEnd))) break;
      scan = end < 0 ? resultText.length : end + 1;
    }
    const externalLineEnd = resultText.indexOf('\n', scan);
    const candidateEnd = externalLineEnd < 0 ? resultText.length : externalLineEnd;
    const hasNeutralBlank = scan > calloutStart && resultText[scan - 1] === '\n' &&
      resultText.slice(scan, candidateEnd).trim() === '';
    changes.sort((a, b) => a.from - b.from || a.to - b.to);
    if (!lmsMoveChangesRespectFrontmatter(doc, changes)) return false;
    view.dispatch({
      changes,
      selection: EditorSelection.cursor(hasNeutralBlank ? scan : calloutStart),
      scrollIntoView: false,
      userEvent: 'move.block'
    });
    if (!hasNeutralBlank) {
      try { view.contentDOM?.blur(); } catch (_) {}
    }
    return true;
  }

  changes.sort((a, b) => a.from - b.from || a.to - b.to);
  if (firstIsDashRule) {
    // The first blank after the moved block is structural. Put the caret
    // on a separate editable line, reusing blank lines at the destination.
    const preview = ChangeSet.of(changes, doc.length).apply(doc);
    const last = preview.lineAt(newFrom + text.trimEnd().length).number;
    let following = last + 1;
    while (following <= preview.lines && !preview.line(following).text.trim()) following++;
    const nextIsDashRule = following <= preview.lines && LMS_DASH_RULE.test(preview.line(following).text);
    const blankCount = following - last - 1;
    const required = nextIsDashRule ? 3 : 2;
    insertion.insert += '\n'.repeat(Math.max(0, required - blankCount));
    const result = ChangeSet.of(changes, doc.length).apply(doc);
    parkCursorOutsideAt = result.line(last + 2).from;
  } else if (parkCursorAfterMove) {
    insertion.insert += '\n';
    newFrom += text.length;
  }

  // 0.18.143: A quoted empty line moved WITHIN its existing callout must
  // not leave the editor cursor on the moved `>` source line. That would
  // switch Obsidian's rendered callout into the editable Markdown widget.
  // Use the real, unquoted separator immediately AFTER the callout instead.
  // Map the ORIGINAL separator position through the same transaction so the
  // cursor stays correct when the inserted/deleted text changes offsets.
  // This deliberately does not alter source, target or line geometry.
  const sameCalloutMove = Boolean(
    destinationCallout && sources.length &&
    sources.every(source => source.callout?.first === destinationCallout.first)
  );
  if ((sameCalloutMove || movedExternalIntoCallout) && destinationCallout.last < doc.lines) {
    const separator = doc.line(destinationCallout.last + 1);
    if (separator.text.trim() === '') {
      try {
        // Both internal moves and external-to-Callout moves share the safe,
        // unquoted separator outside the Callout. Map it through ALL edits.
        parkCursorOutsideAt = ChangeSet.of(changes, doc.length).mapPos(separator.from, 1);
      } catch (_) {
        // Do not turn a mapping failure into a new Markdown edit.
      }
    }
  }

  // If there is no trailing separator (e.g. a Callout at document end),
  // map the original external source rather than using its stale offset.
  // In that case the external source necessarily lies before the Callout.
  if (movedExternalIntoCallout && parkCursorOutsideAt == null) {
    const firstExternal = sources.find(source => !source.callout);
    if (firstExternal) {
      try {
        parkCursorOutsideAt = ChangeSet.of(changes, doc.length).mapPos(firstExternal.from, -1);
      } catch (_) {
        // Existing newFrom fallback remains available if mapping fails.
      }
    }
  }

  // Nach einem erfolgreichen Move bleibt keine Textauswahl bestehen.
  if (!lmsMoveChangesRespectFrontmatter(doc, changes)) return false;
  const finalCursor = parkCursorOutsideAt != null ? parkCursorOutsideAt : newFrom;
  view.dispatch({ changes, selection: EditorSelection.cursor(finalCursor), scrollIntoView: false, userEvent: 'move.block' });
  return true;
}

function pdfVisualGeometry(pdfEl) {
  if (!(pdfEl instanceof Element)) return null;

  // Der LMS-Rahmen folgt dem tatsächlich per CSS gerenderten äußeren PDF-Embed.
  // Nicht .pdf-container oder das innere <embed> verwenden: deren interne/native
  // Die Viewer-Geometrie kann von der im Editor sichtbaren CSS-Box abweichen.
  // Das Auslesen des aktuellen DOM-Rechtecks berücksichtigt automatisch auch benutzerdefiniertes CSS.
  // Größenbestimmung ist nicht die tatsächliche sichtbare PDF-Geometrie und kann ohne PDF-CSS-Snippet abweichen.
  const rect = pdfEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function pdfSourceLineForElement(view, pdfEl) {
  if (!(pdfEl instanceof Element)) return null;
  const doc = view.state.doc;
  const content = view.contentDOM;
  if (!content) return null;

  // Nur die logische Zuordnung. Die visuelle PDF-Geometrie bleibt bewusst
  // completely separate from this lookup.
  const isPdfSource = (text) => {
    const t = String(text || '').trim();
    return /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]/i.test(t) ||
           /!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(t);
  };

  const candidates = [];
  for (let n = 1; n <= doc.lines; n++) {
    if (isPdfSource(doc.line(n).text)) candidates.push(n);
  }
  if (!candidates.length) return null;

  // Zuerst die tatsächliche DOM-Zuordnung verwenden. In Live Preview befindet sich das .pdf-embed
  // normalerweise von der .cm-line umschlossen, die seine Markdown-Quelle repräsentiert.
  // Das ist die zuverlässigste Zuordnung, insbesondere nachdem LMS diese
  // Quellzeile ausblendet. Sie hängt nicht davon ab, dass die Zeile eine sichtbare Höhe besitzt.
  const owningLineEl = pdfEl.closest('.cm-line');
  if (owningLineEl && content.contains(owningLineEl)) {
    try {
      const pos = view.posAtDOM(owningLineEl, 0);
      if (pos != null && pos >= 0 && pos <= doc.length) {
        const lineNumber = doc.lineAt(pos).number;
        if (candidates.includes(lineNumber)) return lineNumber;
      }
    } catch (_) {}
  }

  // Wenn es im Dokument nur eine PDF-Quellzeile gibt, besteht keine Mehrdeutigkeit.
  if (candidates.length === 1) return candidates[0];

  // Dokument-/DOM-Reihenfolge gegenüber Geometrie bevorzugen. Das ist wichtig, wenn ein PDF
  // Quellzeile wird von LMS absichtlich ausgeblendet: Ihre .cm-line kann dann
  // eine Höhe von null hat, während das PDF-Embed selbst vollständig sichtbar bleibt.
  const lineEls = Array.from(content.querySelectorAll('.cm-line'));
  const candidateLineEls = [];
  for (const lineNumber of candidates) {
    const line = doc.line(lineNumber);
    let lineEl = null;
    for (const el of lineEls) {
      if (!(el instanceof HTMLElement)) continue;
      try {
        const pos = view.posAtDOM(el, 0);
        if (pos == null || pos < line.from || pos > line.to) continue;
        lineEl = el;
        break;
      } catch (_) {}
    }
    if (lineEl) candidateLineEls.push({ lineNumber, lineEl });
  }

  const pdfElements = Array.from(content.querySelectorAll('.pdf-embed'));
  const pdfIndex = pdfElements.indexOf(pdfEl);
  if (pdfIndex >= 0 && candidateLineEls[pdfIndex]) {
    return candidateLineEls[pdfIndex].lineNumber;
  }

  // Fallback für ungewöhnliche DOM-Strukturen: die nächste sichtbare Quellzeile
  // oberhalb des PDFs verwenden. Ausgeblendete Quellzeilen werden hier bewusst ignoriert,
  // weil die oben beschriebene DOM-Reihenfolge den normalen Fall bereits abdeckt.
  const pdfRect = pdfEl.getBoundingClientRect();
  let best = null;
  let bestDistance = Infinity;
  for (const { lineNumber, lineEl } of candidateLineEls) {
    const r = lineEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    let distance;
    if (r.bottom <= pdfRect.top + 2) {
      distance = pdfRect.top - r.bottom;
    } else if (r.top <= pdfRect.top + 2 && r.bottom >= pdfRect.top) {
      distance = 0;
    } else {
      continue;
    }
    if (distance < bestDistance) {
      bestDistance = distance;
      best = lineNumber;
    }
  }
  return best;
}

function currentPdfElementForLine(view, lineNumber) {
  if (!view || !Number.isInteger(lineNumber) || lineNumber < 1) return null;

  // Zuerst das Element verwenden, das direkt mit der Quellzeile verbunden ist.
  // Obsidian hält das PDF-Embed normalerweise innerhalb seiner cm-line, aber während
  // Live Preview das DOM neu aufbaut, ist dies nicht garantiert.
  const direct = Array.from(view.contentDOM.querySelectorAll('.pdf-embed'));
  for (const el of direct) {
    if (!(el instanceof Element)) continue;
    const sourceLine = pdfSourceLineForElement(view, el);
    if (sourceLine === lineNumber) return el;
  }

  // Letzter Rückgriff über die Markdown-Quelle selbst. Dadurch hängt die Zuordnung
  // weder von der DOM-Reihenfolge noch von Sichtbarkeit oder Höhe der Quellzeile ab.
  const text = view.state.doc.line(lineNumber).text.trim();
  const match = text.match(/!\[\[[^\]\n]*?([^\]\n]*\.pdf(?:#[^\]\n]*)?)\]\]/i) ||
               text.match(/!\[[^\]\n]*\]\(([^\)\n]*\.pdf[^\)\n]*)\)/i);
  if (!match) return null;
  const source = match[1].split('#')[0].replace(/^<|>$/g, '').trim();
  if (!source) return null;

  const normalize = value => {
    try { return decodeURIComponent(String(value || '')).replace(/\\/g, '/'); }
    catch (_) { return String(value || '').replace(/\\/g, '/'); }
  };
  const wanted = normalize(source).toLowerCase();
  for (const el of direct) {
    if (!(el instanceof Element)) continue;
    const values = [el.getAttribute('src'), el.getAttribute('href'), el.getAttribute('data-path')];
    if (values.some(value => {
      const normalized = normalize(value).toLowerCase();
      return normalized === wanted || normalized.endsWith('/' + wanted) || wanted.endsWith('/' + normalized);
    })) return el;
  }

  return null;
}

function visualEmbedForLine(view, lineNumber) {
  const editorRoot = view.dom;
  const selectors = '.pdf-embed, .image-embed, .internal-embed.image-embed, .media-embed';
  const candidates = Array.from(document.querySelectorAll(selectors));

  for (const el of candidates) {
    if (!(el instanceof Element) || !editorRoot.contains(el)) continue;
    const lineEl = el.closest('.cm-line');
    if (!lineEl || !view.contentDOM.contains(lineEl)) {
      if (!el.classList.contains('pdf-embed')) continue;
      if (pdfSourceLineForElement(view, el) !== lineNumber) continue;
    } else {
      try {
        const pos = view.posAtDOM(lineEl, 0);
        if (pos == null) continue;
        const number = view.state.doc.lineAt(pos).number;
        if (number !== lineNumber) continue;
      } catch (_) {
        continue;
      }
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    return {
      element: el,
      rect: el.classList.contains('pdf-embed') ? (pdfVisualGeometry(el) || rect) : rect
    };
  }

  return null;
}

// 0.18.138: Obsidian's rendered callout can omit all visual height for
// trailing `>` lines. Represent ONLY actual trailing quoted empty lines as
// visual spacing. Their source stays in CodeMirror; the generated space is
// never written to Markdown. This intentionally does not alter the rendering
// of gaps between non-empty callout paragraphs.
function calloutOnlyQuotedEmptyLines(view, info) {
  // In a Callout with NO non-empty content, Obsidian may omit the content DOM
  // altogether. The source-backed quoted blanks still need visual rows.
  if (!info || info.contentFirst > info.contentLast) return [];
  const doc = view.state.doc;
  const result = [];
  for (let n = info.contentFirst; n <= info.contentLast; n++) {
    if (!/^\s*>\s*$/.test(doc.line(n).text)) return [];
    result.push(n);
  }
  return result;
}

function leadingQuotedEmptyLines(view, info) {
  const result = [];
  if (!info) return result;
  const doc = view.state.doc;
  for (let n = info.contentFirst; n <= info.contentLast; n++) {
    if (!/^\s*>\s*$/.test(doc.line(n).text)) break;
    result.push(n);
  }
  return result;
}

function trailingQuotedEmptyLines(view, info) {
  const result = [];
  if (!info) return result;
  const doc = view.state.doc;
  for (let n = info.contentLast; n >= info.contentFirst; n--) {
    if (!/^\s*>\s*$/.test(doc.line(n).text)) break;
    result.unshift(n);
  }
  return result;
}

// Pair the *rendered* callouts with their Markdown source ranges.
// CodeMirror virtualizes long notes: the first DOM callout is often NOT the
// first callout in the document. Using an unconditional ordinal match breaks
// child-hover, selection and the inside-empty drop target simultaneously.
// Never fabricate a source mapping when the visible widgets are ambiguous.
function lmsCalloutPairs(view) {
  const doc = view.state.doc;
  const root = view.dom;
  if (!root) return [];
  const callouts = Array.from(root.querySelectorAll('.callout'))
    .filter(el => !el.parentElement?.closest('.callout, .markdown-embed'));
  if (!callouts.length) return [];
  const infos = [];
  for (let n = 1; n <= doc.lines; n++) {
    if (!parseLmsCalloutMarker(doc.line(n).text)) continue;
    const info = calloutLineInfo(view, n);
    if (!info) continue;
    infos.push(info);
    n = Math.max(n, info.last);
  }
  if (!infos.length) return [];

  const sameType = (el, info) => String(el.getAttribute('data-callout') || '').toUpperCase() === info.type;
  const claimed = new Set();
  const pairs = new Map();
  // When every source callout has a corresponding mounted widget, the old
  // ordinal pairing is valid. Keep the established fast path unchanged.
  if (callouts.length === infos.length &&
      callouts.every((el, i) => sameType(el, infos[i]))) {
    return callouts.map((el, i) => ({el, info:infos[i]}));
  }

  // First attempt: actual CodeMirror widget -> document position. This is
  // more precise than viewport ordinals, but CM may map a widget to its next
  // editable line; accept only verified callout-owned positions and type.
  for (const el of callouts) {
    const nodes = [el.closest('.cm-embed-block'), el.closest('.cm-line'), el]
      .filter(Boolean);
    for (const node of nodes) {
      try {
        const pos = view.posAtDOM(node, 0);
        if (!Number.isInteger(pos) || pos < 0 || pos > doc.length) continue;
        const info = calloutLineInfo(view, doc.lineAt(pos).number);
        if (!info || !sameType(el, info) || claimed.has(info.first)) continue;
        pairs.set(el, {el, info});
        claimed.add(info.first);
        break;
      } catch (_) { /* Some Obsidian widgets have no DOM-to-doc position. */ }
    }
  }

  // Second attempt: order among the source callouts overlapping the mounted
  // CodeMirror viewport. Do this only for an exact, type-consistent bijection.
  // In particular, do NOT silently align an arbitrary subset to document top.
  const pending = callouts.filter(el => !pairs.has(el));
  if (pending.length && view.viewport) {
    const visibleInfos = infos.filter(info =>
      doc.line(info.first).from <= view.viewport.to &&
      doc.line(info.last).to >= view.viewport.from && !claimed.has(info.first));
    if (visibleInfos.length === pending.length &&
        pending.every((el, i) => sameType(el, visibleInfos[i]))) {
      pending.forEach((el, i) => pairs.set(el, {el, info:visibleInfos[i]}));
    }
  }
  return callouts.map(el => pairs.get(el)).filter(Boolean);
}

function lmsOrdinaryCalloutAtY(view, y) {
  const selector = '.callout[data-callout]:not([data-callout^="lms-"])';
  const hit = [...view.dom.querySelectorAll(selector)].some(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && y >= rect.top && y < rect.bottom;
  });
  if (hit) {
    return lmsCalloutPairs(view).find(({el,info}) => {
      const rect = el.getBoundingClientRect();
      return !info.type.startsWith('LMS-') && rect.width > 0 && y >= rect.top && y < rect.bottom;
    })?.info ?? null;
  }
  // Live Preview displays raw quote rows while this callout is being edited.
  for (const row of view.contentDOM.querySelectorAll('.cm-line.HyperMD-quote')) {
    const rect = row.getBoundingClientRect();
    if (y < rect.top || y >= rect.bottom) continue;
    const line = view.state.doc.lineAt(view.posAtDOM(row, 0)).number;
    const info = calloutLineInfo(view, line);
    if (info && !info.type.startsWith('LMS-')) return info;
  }
  return null;
}

function syncCalloutTrailingEmptyVisuals(view) {
  // Do not insert DOM children into Obsidian's callout widget: its rendered
  // paragraphs may be shared by several logical LMS blocks. A CSS pseudo-box
  // reserves space without changing child order or markdown->DOM pairing.
  for (const { el, info } of lmsCalloutPairs(view)) {
    if (info.type === 'LMS-WEB' || info.type === 'LMS-FILE') continue; // Private cards have fixed CSS layouts.
    // Marker-only ordinary callouts are not source-editable in Live Preview.
    // Show a visual invitation, but do not insert Markdown before a user click.
    // The marker->DOM match is validated by lmsCalloutPairs above.
    const showPrompt = (info.type === 'INFO' || info.type === 'WARNING' || info.type === 'NOTE') &&
      info.first === info.last;
    el.classList.toggle('lms-callout-empty-editor', showPrompt);
    if (showPrompt) el.setAttribute('data-pkm-empty-callout-prompt', uiText('editor.emptyCalloutPrompt'));
    else el.removeAttribute('data-pkm-empty-callout-prompt');
    const contentEl = el.querySelector('.callout-content');
    const onlyQuoted = calloutOnlyQuotedEmptyLines(view, info);
    if (onlyQuoted.length) {
      const computed = getComputedStyle(contentEl || el);
      let rowHeight = parseFloat(computed.lineHeight);
      if (!(rowHeight >= 8)) rowHeight = (parseFloat(computed.fontSize) || 16) * 1.5;
      el.style.setProperty('--lms-only-empty-row-height', `${rowHeight}px`);
      el.style.setProperty('--lms-only-empty-height', `${rowHeight * onlyQuoted.length}px`);
      el.classList.add('lms-callout-only-empties');
    } else {
      el.classList.remove('lms-callout-only-empties');
      el.style.removeProperty('--lms-only-empty-height');
      el.style.removeProperty('--lms-only-empty-row-height');
    }
    if (!contentEl) continue; // Preserve the empty-callout fallback from 0.18.94.
    const leadingLines = leadingQuotedEmptyLines(view, info);
    const hasAfterLeading = info.contentFirst + leadingLines.length <= info.contentLast;
    if (leadingLines.length && hasAfterLeading) {
      const computedLeading = getComputedStyle(contentEl);
      let leadingHeight = parseFloat(computedLeading.lineHeight);
      if (!(leadingHeight >= 8)) leadingHeight = (parseFloat(computedLeading.fontSize) || 16)*1.5;
      contentEl.style.setProperty('--lms-leading-empty-height', `${leadingHeight * leadingLines.length}px`);
      contentEl.style.setProperty('--lms-leading-empty-row-height', `${leadingHeight}px`);
      contentEl.classList.add('lms-callout-leading-empties');
    } else {
      contentEl.classList.remove('lms-callout-leading-empties');
      contentEl.style.removeProperty('--lms-leading-empty-height');
      contentEl.style.removeProperty('--lms-leading-empty-row-height');
    }
    const lines = trailingQuotedEmptyLines(view, info);
    // Only synthesize rows if there is actual rendered content before them.
    const hasContent = info.contentFirst <= info.contentLast - lines.length;
    if (!lines.length || !hasContent) {
      contentEl.classList.remove('lms-callout-trailing-empties');
      contentEl.style.removeProperty('--lms-trailing-empty-height');
      contentEl.style.removeProperty('--lms-trailing-empty-row-height');
      continue;
    }
    const computed = getComputedStyle(contentEl);
    let rowHeight = parseFloat(computed.lineHeight);
    if (!Number.isFinite(rowHeight) || rowHeight < 8) {
      rowHeight = (parseFloat(computed.fontSize) || 16) * 1.5;
    }
    contentEl.style.setProperty('--lms-trailing-empty-height', `${rowHeight * lines.length}px`);
    contentEl.style.setProperty('--lms-trailing-empty-row-height', `${rowHeight}px`);
    contentEl.classList.add('lms-callout-trailing-empties');
  }
}

function clearCalloutTrailingEmptyVisuals(view) {
  const root = view?.dom;
  if (!root) return;
  for (const el of root.querySelectorAll('.callout.lms-callout-empty-editor')) {
    el.classList.remove('lms-callout-empty-editor');
    el.removeAttribute('data-pkm-empty-callout-prompt');
  }
  for (const el of root.querySelectorAll('.callout.lms-callout-only-empties')) {
    el.classList.remove('lms-callout-only-empties');
    el.style.removeProperty('--lms-only-empty-height');
    el.style.removeProperty('--lms-only-empty-row-height');
  }
  for (const el of root.querySelectorAll('.callout-content.lms-callout-leading-empties')) {
    el.classList.remove('lms-callout-leading-empties');
    el.style.removeProperty('--lms-leading-empty-height');
    el.style.removeProperty('--lms-leading-empty-row-height');
  }
  for (const el of root.querySelectorAll('.callout-content.lms-callout-trailing-empties')) {
    el.classList.remove('lms-callout-trailing-empties');
    el.style.removeProperty('--lms-trailing-empty-height');
    el.style.removeProperty('--lms-trailing-empty-row-height');
  }
}

function calloutOnlyEmptyVisualForLine(view, lineNumber) {
  for (const { el, info } of lmsCalloutPairs(view)) {
    const lines = calloutOnlyQuotedEmptyLines(view, info);
    const index = lines.indexOf(lineNumber);
    if (index < 0 || !el.classList.contains('lms-callout-only-empties')) continue;
    const rowHeight = parseFloat(el.style.getPropertyValue('--lms-only-empty-row-height'));
    if (!(rowHeight > 0)) continue;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const inset = (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.borderBottomWidth) || 0);
    const top = rect.bottom - inset - lines.length * rowHeight + index * rowHeight;
    return { left: rect.left, right: rect.right, top, bottom: top + rowHeight,
      width: rect.width, height: rowHeight };
  }
  return null;
}

function calloutOnlyEmptyVisualAtY(view, y, calloutEl, info) {
  const lines = calloutOnlyQuotedEmptyLines(view, info);
  if (!lines.length || !calloutEl?.classList.contains('lms-callout-only-empties')) return null;
  const rowHeight = parseFloat(calloutEl.style.getPropertyValue('--lms-only-empty-row-height'));
  if (!(rowHeight > 0)) return null;
  const rect = calloutEl.getBoundingClientRect();
  const style = getComputedStyle(calloutEl);
  const inset = (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  const top = rect.bottom - inset - lines.length * rowHeight;
  if (y < top || y >= top + lines.length * rowHeight) return null;
  const index = Math.min(lines.length - 1, Math.floor((y - top) / rowHeight));
  const line = lines[index];
  const block = markdownBlockRange(view, line);
  if (!block || block.kind !== 'empty' || !block.callout) return null;
  return { kind: 'block', line, first: line, last: line, block,
    visualRect: {left: rect.left, right: rect.right, top: top + index * rowHeight,
      bottom: top + (index + 1) * rowHeight, width: rect.width, height: rowHeight},
    isCalloutEmpty: true, isCalloutVisualEmpty: true };
}

function calloutTrailingEmptyVisualAtY(view, y, calloutEl, info, contentEl) {
  if (!contentEl?.classList.contains('lms-callout-trailing-empties')) return null;
  const lines = trailingQuotedEmptyLines(view, info);
  if (!lines.length) return null;
  const rowHeight = parseFloat(contentEl.style.getPropertyValue('--lms-trailing-empty-row-height'));
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) return null;
  const rect = contentEl.getBoundingClientRect();
  const paddingBottom = parseFloat(getComputedStyle(contentEl).paddingBottom) || 0;
  const top = rect.bottom - paddingBottom - lines.length * rowHeight;
  if (y < top || y >= top + lines.length * rowHeight) return null;
  const index = Math.min(lines.length - 1, Math.floor((y - top) / rowHeight));
  const line = lines[index];
  const block = markdownBlockRange(view, line);
  if (!block || block.kind !== 'empty' || !block.callout) return null;
  const rowTop = top + index * rowHeight;
  const calloutRect = calloutEl.getBoundingClientRect();
  return {
    kind: 'block', line, first: line, last: line, block,
    visualRect: {
      left: calloutRect.left, right: calloutRect.right,
      top: rowTop, bottom: rowTop + rowHeight,
      width: calloutRect.width, height: rowHeight
    },
    isCalloutEmpty: true,
    isCalloutVisualEmpty: true
  };
}

function calloutLeadingEmptyVisualAtY(view, y, calloutEl, info, contentEl) {
  if (!contentEl?.classList.contains('lms-callout-leading-empties')) return null;
  const lines = leadingQuotedEmptyLines(view, info);
  if (!lines.length) return null;
  const rowHeight = parseFloat(contentEl.style.getPropertyValue('--lms-leading-empty-row-height'));
  if (!(rowHeight > 0)) return null;
  const contentRect = contentEl.getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(contentEl).paddingTop) || 0;
  const top = contentRect.top + pad;
  if (y < top || y >= top + lines.length * rowHeight) return null;
  const index = Math.min(lines.length-1, Math.floor((y - top)/rowHeight));
  const line = lines[index];
  const block = markdownBlockRange(view, line);
  if (!block || block.kind !== 'empty' || !block.callout) return null;
  const outer = calloutEl.getBoundingClientRect();
  const rowTop = top+index*rowHeight;
  return {kind:'block', line, first:line, last:line, block,
    visualRect:{left:outer.left, right:outer.right, top:rowTop,
      bottom:rowTop+rowHeight,width:outer.width,height:rowHeight},
    isCalloutEmpty:true,isCalloutVisualEmpty:true};
}

function calloutLeadingEmptyVisualForLine(view, lineNumber) {
  for (const {el,info} of lmsCalloutPairs(view)) {
    const lines=leadingQuotedEmptyLines(view,info);
    const index=lines.indexOf(lineNumber);
    if (index<0) continue;
    const contentEl=el.querySelector('.callout-content');
    if (!contentEl?.classList.contains('lms-callout-leading-empties')) continue;
    const rowHeight=parseFloat(contentEl.style.getPropertyValue('--lms-leading-empty-row-height'));
    if (!(rowHeight>0)) continue;
    const r=contentEl.getBoundingClientRect();
    const pad=parseFloat(getComputedStyle(contentEl).paddingTop)||0;
    const top=r.top+pad+index*rowHeight;
    const outer=el.getBoundingClientRect();
    return {left:outer.left,right:outer.right,top,bottom:top+rowHeight,width:outer.width,height:rowHeight};
  }
  return null;
}

function calloutTrailingEmptyVisualForLine(view, lineNumber) {
  for (const { el, info } of lmsCalloutPairs(view)) {
    const lines = trailingQuotedEmptyLines(view, info);
    const index = lines.indexOf(lineNumber);
    if (index < 0) continue;
    const contentEl = el.querySelector('.callout-content');
    if (!contentEl?.classList.contains('lms-callout-trailing-empties')) continue;
    const rowHeight = parseFloat(contentEl.style.getPropertyValue('--lms-trailing-empty-row-height'));
    if (!(rowHeight > 0)) continue;
    const rect = contentEl.getBoundingClientRect();
    const paddingBottom = parseFloat(getComputedStyle(contentEl).paddingBottom) || 0;
    const rowTop = rect.bottom - paddingBottom - lines.length * rowHeight + index * rowHeight;
    const outer = el.getBoundingClientRect();
    return {left: outer.left, right: outer.right, top: rowTop, bottom: rowTop + rowHeight,
      width: outer.width, height: rowHeight};
  }
  return null;
}

// 0.18.143: Interior quoted empty lines require an actual visible gap.
// Obsidian can render those lines with zero height. Only add layout space
// when each non-empty Markdown block has its OWN rendered DOM child; when
// multiple blocks share a single <p>, do not modify that child's DOM.
// The normal paragraph margin already renders the required separator.
// Additional quoted blank lines retain individually selectable visual rows.
const LMS_CALLOUT_INTERIOR_EMPTY_ROW_SCALE = 0.75;
const lmsInteriorEmptySpacers = new Map();

function clearCalloutInteriorEmptyVisuals(view) {
  for (const [element, state] of lmsInteriorEmptySpacers) {
    if (view && state.owner !== view.dom && element.isConnected) continue;
    if (state.inlineValue) {
      element.style.setProperty('margin-top', state.inlineValue, state.inlinePriority);
    } else {
      element.style.removeProperty('margin-top');
    }
    lmsInteriorEmptySpacers.delete(element);
  }
}

function syncCalloutInteriorEmptyVisuals(view) {
  clearCalloutInteriorEmptyVisuals(view);
  const doc = view.state.doc;
  for (const {el, info} of lmsCalloutPairs(view)) {
    if (info.type === 'LMS-WEB' || info.type === 'LMS-FILE') continue; // No synthetic geometry inside cards.
    const contentEl = el.querySelector('.callout-content');
    if (!contentEl) continue;
    const blocks = [];
    for (let n = info.contentFirst; n <= info.contentLast;) {
      const block = markdownBlockRange(view, n);
      if (block?.callout?.first !== info.first) {n++; continue;}
      if (block.kind !== 'empty') blocks.push(block);
      n = Math.max(n + 1, block.last + 1);
    }
    if (blocks.length < 2) continue;
    const children = Array.from(contentEl.children || [])
      .filter(child => child instanceof Element)
      .filter(child => String(child.textContent || '').trim() ||
        child.querySelector('img, video, canvas, svg, iframe'));
    // Do not guess about DOM/Markdown pairing (it is NOT always 1:1).
    if (children.length !== blocks.length) continue;
    const style = getComputedStyle(contentEl);
    let rowHeight = parseFloat(style.lineHeight);
    if (!(rowHeight >= 8)) rowHeight = (parseFloat(style.fontSize) || 16) * 1.5;
    for (let i = 1; i < blocks.length; i++) {
      const lines = [];
      for (let n = blocks[i - 1].last + 1; n < blocks[i].first; n++) {
        if (/^\s*>\s*$/.test(doc.line(n).text)) lines.push(n);
      }
      if (!lines.length) continue;
      const child = children[i];
      const computedMargin = parseFloat(getComputedStyle(child).marginTop) || 0;
      const original = child.style.getPropertyValue('margin-top');
      const priority = child.style.getPropertyPriority('margin-top');
      // Match the existing Markdown selection protection: only the first
      // quoted blank between two plain paragraph blocks is compulsory.
      // Heading boundaries and additional quoted blanks stay at the former
      // 0.75-scale height, so freely movable rows retain a larger target.
      const firstRequired = blocks[i - 1].kind === 'line' && blocks[i].kind === 'line' &&
        lines[0] === blocks[i - 1].last + 1 &&
        lines[lines.length - 1] === blocks[i].first - 1 &&
        lines.length === blocks[i].first - blocks[i - 1].last - 1;
      const requiredHeight = firstRequired ? Math.max(0, computedMargin) : 0;
      const emptyRowHeight = rowHeight * LMS_CALLOUT_INTERIOR_EMPTY_ROW_SCALE;
      let height = 0;
      const rows = lines.map((line, index) => {
        const rowHeight = index === 0 && firstRequired ? requiredHeight : emptyRowHeight;
        const row = {line, offset: height, height: rowHeight};
        height += rowHeight;
        return row;
      }).filter(row => row.height > 0);
      if (!rows.length) continue;
      const extra = height - requiredHeight;
      if (extra > 0) child.style.setProperty('margin-top', `${computedMargin + extra}px`, 'important');
      lmsInteriorEmptySpacers.set(child, {
        owner: view.dom, calloutFirst: info.first, rows, height,
        inlineValue: original, inlinePriority: priority
      });
    }
  }
}

function calloutInteriorEmptyVisualForLine(view, lineNumber) {
  for (const [child, state] of lmsInteriorEmptySpacers) {
    const row = state.rows.find(row => row.line === lineNumber);
    if (!row || !child.isConnected || state.owner !== view.dom) continue;
    const childRect = child.getBoundingClientRect();
    const y = childRect.top - state.height + row.offset;
    const calloutEl = child.closest('.callout');
    if (!calloutEl) continue;
    const outer = calloutEl.getBoundingClientRect();
    return {left:outer.left, right:outer.right, top:y,
      bottom:y+row.height, width:outer.width, height:row.height};
  }
  return null;
}

function calloutInteriorEmptyVisualAtY(view, y, info) {
  for (const [child, state] of lmsInteriorEmptySpacers) {
    if (state.calloutFirst !== info.first || !child.isConnected || state.owner !== view.dom) continue;
    const childRect = child.getBoundingClientRect();
    const top = childRect.top - state.height;
    if (y < top || y >= top + state.height) continue;
    const relativeY = y - top;
    const row = state.rows.find(row =>
      relativeY >= row.offset && relativeY < row.offset + row.height);
    if (!row) continue;
    const line = row.line;
    const block = markdownBlockRange(view, line);
    const rect = calloutInteriorEmptyVisualForLine(view, line);
    if (!block || !rect) return null;
    return {kind:'block', line, first:line, last:line, block,
      visualRect:rect, isCalloutEmpty:true, isCalloutVisualEmpty:true};
  }
  return null;
}

function calloutQuotedEmptyVisualForLine(view, lineNumber) {
  return calloutOnlyEmptyVisualForLine(view, lineNumber) ||
    calloutInteriorEmptyVisualForLine(view, lineNumber) ||
    calloutLeadingEmptyVisualForLine(view, lineNumber) ||
    calloutTrailingEmptyVisualForLine(view, lineNumber);
}

// A rendered Obsidian Callout is a CodeMirror widget, not a sequence of
// .cm-line nodes. Hover hit-testing and multi-selection MUST share this
// Markdown-block -> rendered-child geometry mapping. Some Obsidian themes
// render multiple logical paragraphs inside a single <p>; text ranges then
// provide the sub-block visual rectangles without changing Markdown.
function calloutRenderedBlockVisualPairs(view, info, contentEl) {
  const doc = view.state.doc;
    // Build the logical blocks once, retaining empty lines because their
    // vertical gaps can also be selected from the margin.
    const logicalBlocks = [];
    let n = info.contentFirst;
    while (n <= info.contentLast) {
      const block = markdownBlockRange(view, n);
      if (!block || !block.callout ||
          block.first < info.contentFirst || block.last > info.contentLast) {
        n++;
        continue;
      }
      logicalBlocks.push(block);
      n = Math.max(n + 1, block.last + 1);
    }

    // Only content-bearing rendered children are candidates for a logical
    // non-empty Markdown block. Obsidian can keep empty quoted lines as empty
    // DOM elements (for example <p><br></p>). Those elements have geometry,
    // but they are NOT a logical non-empty LMS block. Counting them shifts
    // the DOM->Markdown pairing and can make the last logical block point to
    // an earlier visual child after repeated moves.
    const visualChildren = Array.from(contentEl.children)
      .filter(el => el instanceof Element)
      .filter(el => {
        const hasText = String(el.textContent || '').trim().length > 0;
        const hasVisualContent = !!el.querySelector('img, video, canvas, svg, iframe');
        return hasText || hasVisualContent;
      })
      .map(el => ({
        element: el,
        rect: el.getBoundingClientRect()
      }))
      .filter(item => item.rect.width > 0 && item.rect.height > 0);

    if (!visualChildren.length) return { logicalBlocks, visualChildren, pairs: [] };

    const nonEmptyBlocks = logicalBlocks.filter(block => block.kind !== 'empty');

    // Obsidian may render multiple Markdown paragraphs inside ONE <p> element
    // in a callout. Therefore DOM child count is not a reliable block count.
    // When the DOM has fewer children than logical blocks, derive sub-ranges
    // from the actual text nodes inside .callout-content. This uses DOM only
    // for visual geometry; the Markdown source remains authoritative for block
    // boundaries.
    function blockVisibleText(block) {
      const parts = [];
      for (let n = block.first; n <= block.last; n++) {
        let t = doc.line(n).text.replace(/^\s*> ?/, '');
        if (n === block.first && block.kind === 'heading') {
          t = t.replace(/^#{1,6}\s+/, '');
        }
        parts.push(t);
      }
      return parts.join(' ').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
    }

    function normalizedTextMap(root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const entries = [];
      let node;
      let pendingSpace = null;
      while ((node = walker.nextNode())) {
        const value = node.nodeValue || '';
        for (let i = 0; i < value.length; i++) {
          const ch = value[i];
          if (/\s/.test(ch)) {
            if (!pendingSpace) pendingSpace = { node, offset: i };
            continue;
          }
          if (pendingSpace) {
            entries.push({
              char: ' ',
              startNode: pendingSpace.node,
              startOffset: pendingSpace.offset,
              endNode: node,
              endOffset: i
            });
            pendingSpace = null;
          }
          entries.push({
            char: ch,
            startNode: node,
            startOffset: i,
            endNode: node,
            endOffset: i + 1
          });
        }
      }
      return entries;
    }

    function textRangeFor(root, wanted, startIndex) {
      const wantedNorm = String(wanted || '').replace(/\s+/g, ' ').trim();
      if (!wantedNorm) return null;
      const entries = normalizedTextMap(root);
      const haystack = entries.map(e => e.char).join('');
      const at = haystack.indexOf(wantedNorm, startIndex || 0);
      if (at < 0) return null;
      const first = entries[at];
      const last = entries[at + wantedNorm.length - 1];
      const range = document.createRange();
      try {
        range.setStart(first.startNode, first.startOffset);
        range.setEnd(last.endNode, last.endOffset);
      } catch (_) {
        return null;
      }
      const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
      if (!rects.length) return null;
      const top = Math.min(...rects.map(r => r.top));
      const bottom = Math.max(...rects.map(r => r.bottom));
      const left = Math.min(...rects.map(r => r.left));
      const right = Math.max(...rects.map(r => r.right));
      return {
        range,
        rect: new DOMRect(left, top, Math.max(1, right - left), Math.max(1, bottom - top)),
        nextIndex: at + wantedNorm.length
      };
    }

    const pairs = [];
    if (visualChildren.length >= nonEmptyBlocks.length) {
      const pairCount = Math.min(visualChildren.length, nonEmptyBlocks.length);
      for (let i = 0; i < pairCount; i++) {
        pairs.push({ visual: visualChildren[i], block: nonEmptyBlocks[i] });
      }
    } else {
      let searchIndex = 0;
      for (const block of nonEmptyBlocks) {
        const wanted = blockVisibleText(block);
        const hit = textRangeFor(contentEl, wanted, searchIndex);
        if (!hit) break;
        searchIndex = hit.nextIndex;
        pairs.push({
          visual: { element: hit.range.commonAncestorContainer.parentElement || contentEl, rect: hit.rect },
          block
        });
      }
    }

    return { logicalBlocks, visualChildren, pairs };
}

function calloutChildLineAtY(view, y) {
  const doc = view.state.doc;
  const editorRoot = view.dom;
  if (!editorRoot) return null;

  // In Live Preview Obsidian renders a callout as a CM widget. The actual
  // children are NOT `.cm-line` elements; they are normal rendered Markdown
  // elements such as h1-h6, p, ul/ol, pre, blockquote, hr, etc. The previous
  // implementation therefore could not see the inner blocks at all.
  //
  // We deliberately keep the document model and the visual model separate:
  //   - Markdown -> logical LMS blocks (`markdownBlockRange`)
  //   - rendered callout DOM -> actual screen geometry
  // The two are paired in document/DOM order.
  // Use the same broad callout discovery as the previously working 0.18.10
  // implementation. The exact wrapper hierarchy is useful for understanding
  // the DOM, but must not be required for detection: Obsidian can place the
  // rendered widget outside the exact subtree we expect from the inspector.
  for (const {el:calloutEl, info} of lmsCalloutPairs(view)) {
    const calloutRect = calloutEl.getBoundingClientRect();
    if (calloutRect.width <= 0 || calloutRect.height <= 0) continue;
    if (y < calloutRect.top || y >= calloutRect.bottom) continue;

    // LMS 0.19.140: A file card is ONE compact logical block. Unlike a
    // paragraph-bearing callout, its full visible height is the hit area.
    // Keep the generic callout child hit testing completely unchanged.
    if (info.type === 'LMS-FILE') {
      const markerLine = doc.line(info.first);
      const wholeCard = {
        kind: 'callout', first: info.first, last: info.last,
        from: markerLine.from, to: doc.line(info.last).to,
        moveTo: info.last < doc.lines ? doc.line(info.last).to + 1 : doc.line(info.last).to,
        text: doc.sliceString(markerLine.from, doc.line(info.last).to), callout: info
      };
      return {kind:'block',line:info.first,first:info.first,last:info.last,
        block:wholeCard,visualElement:calloutEl,visualRect:calloutRect,isCalloutTarget:true};
    }

    const titleEl = calloutEl.querySelector('.callout-title');
    if (titleEl) {
      const titleRect = titleEl.getBoundingClientRect();
      if (titleRect.width > 0 && titleRect.height > 0) {
        // Der Callout-Titel ist KEIN eigener auswählbarer LMS-Block.
        // Seine vollständige Höhe dient als Aktivierungszone für den
        // übergeordneten Callout-Block.
        const hitHeight = titleRect.height;
        const hitBottom = Math.min(titleRect.bottom, calloutRect.top + hitHeight);
        if (y >= calloutRect.top && y < hitBottom) {
          // Der Titel ist KEIN eigener LMS-Block. Die kleine Zone ganz oben
          // dient ausschließlich dazu, den übergeordneten Callout als Ganzes
          // anzusprechen. Deshalb darf hier niemals die Titel-Geometrie als
          // Hover-/Auswahlrahmen verwendet werden.
          const markerLine = doc.line(info.first);
          const calloutBlock = {
            kind: 'callout',
            first: info.first,
            last: info.last,
            from: markerLine.from,
            to: doc.line(info.last).to,
            moveTo: info.last < doc.lines ? doc.line(info.last).to + 1 : doc.line(info.last).to,
            text: doc.sliceString(markerLine.from, doc.line(info.last).to),
            callout: info
          };
          return {
            kind: 'block',
            line: info.first,
            first: info.first,
            last: info.last,
            block: calloutBlock,
            visualElement: calloutEl,
            visualRect: calloutRect,
            isCalloutTarget: true
          };
        }
      }
    }

    const contentEl = calloutEl.querySelector('.callout-content');
    const onlyEmpty = calloutOnlyEmptyVisualAtY(view, y, calloutEl, info);
    if (onlyEmpty) return onlyEmpty;
    if (!contentEl) return info.first;

    // Trailing quoted blanks need their own real-height hit zones. Without
    // this check two or more `>` lines all collapse into the same bottom gap.
    const trailingEmpty = calloutTrailingEmptyVisualAtY(view, y, calloutEl, info, contentEl);
    if (trailingEmpty) return trailingEmpty;
    const leadingEmpty = calloutLeadingEmptyVisualAtY(view, y, calloutEl, info, contentEl);
    if (leadingEmpty) return leadingEmpty;
    const interiorEmpty = calloutInteriorEmptyVisualAtY(view, y, info);
    if (interiorEmpty) return interiorEmpty;

    const { logicalBlocks, visualChildren, pairs } =
      calloutRenderedBlockVisualPairs(view, info, contentEl);
    if (!visualChildren.length) return info.first;

    // First hit the actual rendered child or text range. This gives precise
    // geometry even when several logical paragraphs share one DOM <p>.
    for (const pair of pairs) {
      const r = pair.visual.rect;
      if (y >= r.top && y < r.bottom) {
        return {
          line: pair.block.first,
          visualElement: pair.visual.element,
          visualRect: r
        };
      }
    }

    // Empty quoted Markdown lines do not produce DOM elements. Their visual
    // representation is the vertical gap between two rendered children (or
    // between the callout title and the first child). If the logical model has
    // an empty block at that position, return it instead of assigning the gap
    // to a neighbouring paragraph.
    const emptyBlocks = logicalBlocks.filter(block => block.kind === 'empty');

    if (pairs.length) {
      // Gap before the first rendered child.
      const firstRect = pairs[0].visual.rect;
      if (y >= calloutRect.top && y < firstRect.top) {
        const firstBlock = pairs[0].block;
        const emptyBefore = emptyBlocks.find(block => block.last < firstBlock.first);
        if (emptyBefore) {
          const gapMiddle = calloutRect.top + Math.max(1, firstRect.top - calloutRect.top) / 2;
          return {
            kind: 'block',
            line: emptyBefore.first,
            first: emptyBefore.first,
            last: emptyBefore.last,
            block: emptyBefore,
            visualRect: {
              left: calloutRect.left,
              top: gapMiddle,
              right: calloutRect.right,
              bottom: gapMiddle + 1,
              width: calloutRect.width,
              height: 1
            },
            isCalloutEmpty: true
          };
        }
      }

      // Gaps between rendered children.
      for (let i = 0; i < pairs.length - 1; i++) {
        const upper = pairs[i];
        const lower = pairs[i + 1];
        const gapTop = upper.visual.rect.bottom;
        const gapBottom = lower.visual.rect.top;
        if (y < gapTop || y >= gapBottom) continue;

        // Die logische Leerzeile ist hier ein echter LMS-Block. Sie ist
        // für Klick/Selection weiterhin vorhanden, darf aber nicht dazu
        // führen, dass der obere Absatz seine Auswahlgeometrie in die Lücke
        // verlagert bekommt. Deshalb wird die Lücke beim normalen Hover/Klick
        // dem tatsächlichen leeren Block zugeordnet.
        const emptyBetween = emptyBlocks.find(block =>
          block.first > upper.block.last && block.last < lower.block.first
        );
        const gapMiddle = gapTop + Math.max(1, gapBottom - gapTop) / 2;
        if (emptyBetween) {
          return {
            kind: 'block',
            line: emptyBetween.first,
            first: emptyBetween.first,
            last: emptyBetween.last,
            block: emptyBetween,
            visualRect: {
              left: calloutRect.left,
              top: gapMiddle,
              right: calloutRect.right,
              bottom: gapMiddle + 1,
              width: calloutRect.width,
              height: 1
            },
            isCalloutEmpty: true
          };
        }

        // Kein expliziter leerer Markdown-Block: Die Lücke ist trotzdem kein
        // Teil des oberen/unteren Absatzes. Für Hover gibt es dann kein Ziel.
        continue;
      }

      // Gap after the last rendered child. Only assign it to an empty line if
      // the Markdown actually contains one after the last visible block.
      const lastPair = pairs[pairs.length - 1];
      if (y >= lastPair.visual.rect.bottom && y < calloutRect.bottom) {
        const emptyAfter = emptyBlocks.find(block => block.first > lastPair.block.last);
        if (emptyAfter) {
          const gapMiddle = lastPair.visual.rect.bottom + Math.max(1, calloutRect.bottom - lastPair.visual.rect.bottom) / 2;
          return {
            kind: 'block',
            line: emptyAfter.first,
            first: emptyAfter.first,
            last: emptyAfter.last,
            block: emptyAfter,
            visualRect: {
              left: calloutRect.left,
              top: gapMiddle,
              right: calloutRect.right,
              bottom: gapMiddle + 1,
              width: calloutRect.width,
              height: 1
            },
            isCalloutEmpty: true
          };
        }

        // Unterhalb des letzten sichtbaren Callout-Inhalts liegt die echte
        // Drop-Grenze des Callouts. Diese Zone darf NICHT wieder an die
        // unsichtbare CodeMirror-Markerzeile zurückfallen. Sie ist ein
        // explizites Ziel NACH dem gesamten Callout.
        const lastLine = doc.line(info.last);
        return {
          kind: 'callout-boundary',
          line: info.last,
          first: info.first,
          last: info.last,
          block: {
            kind: 'callout-boundary',
            first: info.first,
            last: info.last,
            from: doc.line(info.first).from,
            to: lastLine.to,
            moveTo: info.last < doc.lines ? lastLine.to + 1 : lastLine.to,
            text: doc.sliceString(doc.line(info.first).from, lastLine.to),
            callout: null
          },
          visualRect: {
            left: calloutRect.left,
            top: Math.max(lastPair.visual.rect.bottom, calloutRect.bottom - 1),
            right: calloutRect.right,
            bottom: calloutRect.bottom,
            width: calloutRect.width,
            height: 1
          },
          isCalloutBoundary: true,
          after: true
        };
      }

      // Kein logischer Block -> kein Hover-Ziel. Insbesondere die visuelle
      // Lücke zwischen zwei gerenderten Absätzen darf NICHT auf den jeweils
      // nächsten Absatz oder den gesamten Callout zurückfallen. In diesem
      // Bereich sieht Obsidian nur die quotierte Markdown-Struktur `>`, die
      // selbst kein auswählbarer LMS-Block ist.
      return {
        kind: 'none',
        callout: info
      };
    }

    return {
      kind: 'none',
      callout: info
    };
  }

  return null;
}


// Drag-only Callout-Zielauflösung.
// Hover/Selection dürfen weiterhin die detaillierte DOM-Geometrie verwenden.
// Für einen Move gibt es dagegen nur eine semantische Einfügeposition pro
// Grenze zwischen zwei logischen Callout-Blöcken. Die virtuelle `>`-Leerzeile
// ist dabei KEIN eigenes Drag-Ziel.
function calloutBoundaryTargetAboveAtY(view, y) {
  const doc = view.state.doc;
  const root = view.dom;
  if (!root) return null;

  for (const {el:calloutEl, info} of lmsCalloutPairs(view)) {
    const calloutRect = calloutEl.getBoundingClientRect();
    if (calloutRect.width <= 0 || calloutRect.height <= 0) continue;

    // Nur die Zone UNMITTELBAR oberhalb des Callouts betrachten. Die Zone
    // gehört logisch noch zum letzten Block außerhalb des Callouts.
    if (y >= calloutRect.top) continue;

    const previousLine = info.first - 1;
    if (previousLine < 1) continue;

    const previousBlock = markdownBlockRange(view, previousLine);
    if (!previousBlock) continue;
    if (previousBlock.last !== previousLine) continue;

    const isTrailingSeparator = isCalloutTrailingEmptyLine(view, previousBlock);

    let lineBlock = null;
    try { lineBlock = view.lineBlockAt(doc.line(previousBlock.last).from); } catch (_) {}
    if (!lineBlock) continue;

    const editorRect = root.getBoundingClientRect();
    const previousBottom = editorRect.top + lineBlock.bottom;

    // Die automatisch erzeugte Leerzeile direkt unter einem Callout liegt
    // logisch AUSSERHALB des Callouts. Bei dieser speziellen Zeile liefert
    // CodeMirror jedoch nicht zuverlässig eine nutzbare sichtbare Höhe.
    // Die untere Kante der Leerzeile entspricht deshalb geometrisch der
    // oberen Kante des nachfolgenden Callouts. Diese Kante verwenden wir
    // ausschließlich als VISUELLE Ziellinie; semantisches Ziel bleibt die
    // Separator-Zeile selbst.
    if (isTrailingSeparator) {
      const gapY = calloutRect.top;
      const zoneTop = Math.max(editorRect.top, Math.min(previousBottom, gapY) - 8);
      const zoneBottom = Math.max(zoneTop + 1, gapY + 4);
      if (y < zoneTop || y >= zoneBottom) continue;

      return {
        kind: 'block',
        line: previousBlock.first,
        first: previousBlock.first,
        last: previousBlock.last,
        block: previousBlock,
        visualElement: null,
        visualRect: {
          left: calloutRect.left,
          top: gapY,
          right: calloutRect.right,
          bottom: gapY + 1,
          width: calloutRect.width,
          height: 1
        },
        isCalloutInsertionGap: true
      };
    }

    // Normale externe Blöcke behalten die bisherige Boundary-Zone.
    if (previousBlock.callout) continue;
    const zoneBottom = calloutRect.top;
    const zoneTop = calloutRect.top - 8;
    if (y < zoneTop || y >= zoneBottom) continue;

    return {
      kind: 'block',
      line: previousBlock.first,
      first: previousBlock.first,
      last: previousBlock.last,
      block: previousBlock,
      visualElement: null,
      visualRect: {
        left: calloutRect.left,
        top: calloutRect.top,
        right: calloutRect.right,
        bottom: calloutRect.top + 1,
        width: calloutRect.width,
        height: 1
      },
      isCalloutAboveBoundary: true
    };
  }

  return null;
}

function calloutDragTargetAtY(view, y) {
  const doc = view.state.doc;
  const root = view.dom;
  if (!root) return null;

  for (const {el:calloutEl, info} of lmsCalloutPairs(view)) {
    if (info.type === 'LMS-GRID' || info.type === 'LMS-WEB' || info.type === 'LMS-FILE') continue;
    const calloutRect = calloutEl.getBoundingClientRect();
    if (calloutRect.width <= 0 || calloutRect.height <= 0) continue;
    if (y < calloutRect.top || y >= calloutRect.bottom) continue;

    // 0.18.161: Der Titelraum eines BEFÜLLTEN Callouts ist ausschließlich
    // die Mausfläche zum Verschieben des Containers, kein Drop-Bereich für
    // fremde Blöcke. Die gültige Position oberhalb des Callouts liegt
    // außerhalb seines Rahmens. Der historische inside-empty-Fallback
    // eines tatsächlich inhaltslosen Callouts bleibt erhalten.
    const title = calloutEl.querySelector('.callout-title');
    const titleRect = title?.getBoundingClientRect?.();
    if (info.contentFirst <= info.contentLast && titleRect?.height > 0 &&
        y < Math.min(calloutRect.bottom, titleRect.bottom)) return null;

    const contentEl = calloutEl.querySelector('.callout-content');

    // A visual row for a real trailing `>` line is an insertion target inside
    // this Callout. Resolve it before the normal paragraph-only geometry: it
    // has no non-empty rendered child and would otherwise never become a drop.
    const emptyDrop = calloutOnlyEmptyVisualAtY(view, y, calloutEl, info) ||
      calloutTrailingEmptyVisualAtY(view, y, calloutEl, info, contentEl) ||
      calloutLeadingEmptyVisualAtY(view, y, calloutEl, info, contentEl) ||
      calloutInteriorEmptyVisualAtY(view, y, info);
    if (emptyDrop) {
      const after = y >= (emptyDrop.visualRect.top + emptyDrop.visualRect.height / 2);
      const lineY = after ? emptyDrop.visualRect.bottom : emptyDrop.visualRect.top;
      return {
        kind: 'callout-drop', line: emptyDrop.line, callout: info,
        mode: 'trailing-empty', after,
        rowTop: emptyDrop.visualRect.top,
        targetBlock: emptyDrop.block, targetLine: emptyDrop.line,
        visualRect: {
          left: emptyDrop.visualRect.left, right: emptyDrop.visualRect.right,
          top: lineY, bottom: lineY + 1,
          width: emptyDrop.visualRect.width, height: 1
        }
      };
    }

    const logicalBlocks = [];
    let n = info.contentFirst;
    while (n <= info.contentLast) {
      const block = markdownBlockRange(view, n);
      if (block && block.callout && block.first >= info.contentFirst && block.last <= info.contentLast) {
        if (block.kind !== 'empty') logicalBlocks.push(block);
        n = Math.max(n + 1, block.last + 1);
      } else {
        n++;
      }
    }
    if (!logicalBlocks.length) {
      // A callout containing real quoted empty lines is NOT a completely
      // empty callout. Those lines already have their own source-backed
      // drop zones, resolved above. The empty-container fallback would
      // otherwise introduce a phantom target directly under the title.
      // Keep the fallback only for a genuinely empty callout with no content
      // lines (0.18.94), not for an empty-only callout (0.18.153).
      if (calloutOnlyQuotedEmptyLines(view, info).length) return null;

      // Ein leeres Callout kann in Obsidian überhaupt keinen `.callout-content`
      // Container besitzen. Das ist normal und darf deshalb kein Ausschluss-
      // Kriterium sein. Der Marker ist die logische Ankerposition; visuell
      // liegt die Einfügeposition direkt unterhalb des Callout-Titels.
      const markerBlock = markdownBlockRange(view, info.first);
      if (!markerBlock) continue;

      const titleEl = calloutEl.querySelector('.callout-title');
      const titleRect = titleEl?.getBoundingClientRect?.() || null;
      const lineY = titleRect && titleRect.height > 0
        ? titleRect.bottom
        : calloutRect.top + Math.min(1, calloutRect.height);

      return {
        kind: 'callout-drop',
        line: info.first,
        callout: info,
        mode: 'inside-empty',
        after: true,
        targetBlock: markerBlock,
        targetLine: info.first,
        visualRect: {
          left: calloutRect.left,
          top: lineY,
          right: calloutRect.right,
          bottom: lineY + 1,
          width: calloutRect.width,
          height: 1
        }
      };
    }

    // Ab hier benötigen wir den tatsächlich gerenderten Callout-Inhalt.
    if (!contentEl) continue;

    // Ignore empty rendered placeholders. They represent quoted blank lines,
    // not non-empty logical LMS blocks, and must not shift the DOM pairing.
    const children = Array.from(contentEl.children)
      .filter(el => el instanceof Element)
      .filter(el => {
        const hasText = String(el.textContent || '').trim().length > 0;
        const hasVisualContent = !!el.querySelector('img, video, canvas, svg, iframe');
        return hasText || hasVisualContent;
      })
      .map(el => ({ element: el, rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.width > 0 && item.rect.height > 0);

    // Most Callouts have one rendered child per logical block. If Obsidian
    // collapses several Markdown paragraphs into one <p>, use text-range
    // geometry as the existing hover resolver does.
    const pairs = [];
    if (children.length === logicalBlocks.length) {
      for (let i = 0; i < logicalBlocks.length; i++) {
        pairs.push({ block: logicalBlocks[i], rect: children[i].rect });
      }
    } else {
      const normalizedText = rootEl => {
        const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
        const entries = [];
        let node;
        let pending = null;
        while ((node = walker.nextNode())) {
          const value = node.nodeValue || '';
          for (let i = 0; i < value.length; i++) {
            const ch = value[i];
            if (/\s/.test(ch)) {
              if (!pending) pending = { node, offset: i };
              continue;
            }
            if (pending) {
              entries.push({ char: ' ', startNode: pending.node, startOffset: pending.offset, endNode: node, endOffset: i });
              pending = null;
            }
            entries.push({ char: ch, startNode: node, startOffset: i, endNode: node, endOffset: i + 1 });
          }
        }
        return entries;
      };
      const entries = normalizedText(contentEl);
      const haystack = entries.map(e => e.char).join('');
      let searchFrom = 0;
      for (const block of logicalBlocks) {
        const wanted = doc.sliceString(doc.line(block.first).from, doc.line(block.last).to)
          .split('\n').map(line => line.replace(/^\s*> ?/, '').replace(/^#{1,6}\s+/, '')).join(' ')
          .replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
        if (!wanted) continue;
        const at = haystack.indexOf(wanted, searchFrom);
        if (at < 0) break;
        const first = entries[at];
        const last = entries[at + wanted.length - 1];
        const range = document.createRange();
        try {
          range.setStart(first.startNode, first.startOffset);
          range.setEnd(last.endNode, last.endOffset);
        } catch (_) { break; }
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        if (!rects.length) break;
        pairs.push({
          block,
          rect: {
            left: Math.min(...rects.map(r => r.left)),
            right: Math.max(...rects.map(r => r.right)),
            top: Math.min(...rects.map(r => r.top)),
            bottom: Math.max(...rects.map(r => r.bottom)),
            height: Math.max(...rects.map(r => r.bottom)) - Math.min(...rects.map(r => r.top))
          }
        });
        searchFrom = at + wanted.length;
      }
    }

    if (!pairs.length) continue;

    // Vor dem ersten Block: die gesamte obere Hälfte bis zur ersten Blockmitte
    // ist EINE Position vor dem ersten Block.
    const first = pairs[0];
    const firstMid = first.rect.top + first.rect.height / 2;
    if (y < firstMid) {
      const lineY = first.rect.top;
      return {
        kind: 'callout-drop', line: first.block.first, callout: info, mode: 'before', after: false,
        targetBlock: first.block, targetLine: first.block.first,
        visualRect: { left: calloutRect.left, top: lineY, right: calloutRect.right, bottom: lineY + 1, width: calloutRect.width, height: 1 }
      };
    }

    // Zwischen zwei logischen Blöcken gibt es exakt EIN Ziel. Die komplette
    // Zone vom Mittelpunkt des oberen Blocks bis zum Mittelpunkt des unteren
    // Blocks wird auf dieselbe Grenze abgebildet. Dadurch verschwinden die
    // bisherigen drei Stopps (after upper / virtuelle Lücke / before lower).
    for (let i = 0; i < pairs.length - 1; i++) {
      const upper = pairs[i];
      const lower = pairs[i + 1];
      const upperMid = upper.rect.top + upper.rect.height / 2;
      const lowerMid = lower.rect.top + lower.rect.height / 2;
      if (y >= upperMid && y < lowerMid) {
        // The pointer is already over the next paragraph: its upper half is
        // a BEFORE-THIS-PARAGRAPH target, not an AFTER-PREVIOUS-PARAGRAPH
        // target. These differ when actual `>` empty lines separate them.
        // The former midpoint-of-gap indicator could jump many empty rows
        // away as the pointer crossed the next paragraph's top edge.
        if (y >= lower.rect.top) {
          const lineY = lower.rect.top;
          return {
            kind: 'callout-drop', line: lower.block.first, callout: info,
            mode: 'before', after: false,
            targetBlock: lower.block, targetLine: lower.block.first,
            visualRect: { left: calloutRect.left, top: lineY,
              right: calloutRect.right, bottom: lineY + 1,
              width: calloutRect.width, height: 1 }
          };
        }
        // When the pointer actually lies in a gap, the target after the
        // previous block is at that block's BOTTOM, not halfway across the
        // gap. Source-backed `>` rows in the gap are resolved above.
        const lineY = upper.rect.bottom;
        return {
          kind: 'callout-drop', line: upper.block.first, callout: info, mode: 'between', after: true,
          targetBlock: upper.block, targetLine: upper.block.first,
          visualRect: { left: calloutRect.left, top: lineY, right: calloutRect.right, bottom: lineY + 1, width: calloutRect.width, height: 1 }
        };
      }
    }

    // 0.18.221: Die gesamte Zone innerhalb des Callout-Rahmens nach dem
    // Mittelpunkt des letzten Absatzes gehört zu EINEM internen Drop-Ziel.
    // Vorher endete dieses Ziel 8px unter dem Absatz; die restliche untere
    // Innenfläche fiel auf die äussere Callout-Grenze zurück und erzeugte
    // eine zweite Ziellinie. Das *äussere* Ziel bleibt unterhalb des Rahmens.
    const last = pairs[pairs.length - 1];
    const lastMid = last.rect.top + last.rect.height / 2;
    const afterLastZoneBottom = calloutRect.bottom;
    // 0.18.164: When source-backed `>` blank rows follow this paragraph,
    // their own BEFORE and AFTER targets are the only valid positions. The
    // paragraph's generic after-last line is a redundant third position.
    if (y >= lastMid && y < afterLastZoneBottom &&
        !trailingQuotedEmptyLines(view, info).length) {
      const lineY = last.rect.bottom;
      return {
        kind: 'callout-drop', line: last.block.first, callout: info, mode: 'after-last', after: true,
        targetBlock: last.block, targetLine: last.block.first,
        visualRect: { left: calloutRect.left, top: lineY, right: calloutRect.right, bottom: lineY + 1, width: calloutRect.width, height: 1 }
      };
    }
  }
  return null;
}

// 0.18.220: A SINGLE required `>` between two ordinary Callout
// paragraphs is one semantic insertion boundary. The drag renderer used to
// expose four independently selectable edges here: after the upper paragraph,
// before/after the quoted blank, and before the lower paragraph. For an
// incoming paragraph they all mean the same move, yet the indicator jumps
// between those edges as the pointer crosses the gap.
// Canonicalize only this exact three-line boundary. Multiple intentional
// quoted blanks, headings and trailing/leading blanks retain their own
// source-backed targets and geometries.
function canonicalRequiredCalloutParagraphGapDrop(view, target) {
  const current = target?.targetBlock;
  const owner = current?.callout?.first;
  if (target?.kind !== 'callout-drop' || owner == null ||
      (current.kind !== 'line' && current.kind !== 'empty')) return target;

  const doc = view.state.doc;
  const blankLine = current.kind === 'empty' ? current.first :
    target.after ? current.last + 1 : current.first - 1;
  const info = calloutLineInfo(view, owner);
  if (!info || blankLine <= info.contentFirst || blankLine >= info.contentLast ||
      !/^\s*>\s*$/.test(doc.line(blankLine).text)) return target;

  // A second adjacent quoted blank is a separately manipulable LMS element.
  if (/^\s*>\s*$/.test(doc.line(blankLine - 1).text) ||
      /^\s*>\s*$/.test(doc.line(blankLine + 1).text)) return target;
  const upper = markdownBlockRange(view, blankLine - 1);
  const lower = markdownBlockRange(view, blankLine + 1);
  if (upper?.kind !== 'line' || lower?.kind !== 'line' ||
      upper.callout?.first !== owner || lower.callout?.first !== owner ||
      upper.last !== blankLine - 1 || lower.first !== blankLine + 1 ||
      current.callout?.first !== owner) return target;

  // All cursor heights within the required separator now resolve to BEFORE
  // the lower paragraph. The visual anchor is the BOTTOM of the real quoted
  // spacer, i.e. the top of that paragraph, rather than a different edge
  // for each half of the same gap.
  const spacer = calloutInteriorEmptyVisualForLine(view, blankLine);
  const visualRect = spacer ? {
    left: spacer.left, right: spacer.right, width: spacer.width,
    top: spacer.bottom, bottom: spacer.bottom + 1, height: 1
  } : target.visualRect;
  return {
    ...target, line: lower.first, targetLine: lower.first,
    targetBlock: lower, after: false, mode: 'required-paragraph-gap',
    visualRect, requiredGapUpperFirst: upper.first,
    requiredGapUpperLast: upper.last
  };
}

// 0.18.222: Moving a middle paragraph to the bottom of its own Callout
// must not offer two semantic stops at the halves of ONE final quoted blank.
// Those halves are useful when an EXTERNAL paragraph is inserted (0.18.164),
// but for this precise internal reorder they both mean "after the last
// paragraph, retaining the final blank at the bottom". Otherwise the
// BEFORE-empty target skips the redundant-source-separator cleanup and
// leaves a ghost `>` between the two remaining paragraphs.
// Do not collapse multiple explicit trailing blanks or any other drag source.
function canonicalInternalCalloutLastBlankDrop(view, sources, target) {
  if (target?.kind !== 'callout-drop' || target.mode !== 'trailing-empty' ||
      target.targetBlock?.kind !== 'empty' || sources.length !== 1) return target;
  const source = sources[0];
  const info = target.callout;
  if (!info || source?.kind !== 'line' || !source.callout ||
      source.callout.first !== info.first || source.first !== source.last) return target;
  const doc = view.state.doc;
  // This normalization is only for a MIDDLE paragraph whose removal merges
  // the two structural separators. A first/last paragraph has other rules.
  if (source.first <= info.contentFirst || source.last + 1 >= info.contentLast ||
      !/^\s*>\s*$/.test(doc.line(source.first - 1).text) ||
      !/^\s*>\s*$/.test(doc.line(source.last + 1).text)) return target;
  const trailing = trailingQuotedEmptyLines(view, info);
  if (trailing.length !== 1 || target.targetBlock.first !== trailing[0] ||
      trailing[0] !== info.contentLast) return target;
  const last = markdownBlockRange(view, trailing[0] - 1);
  if (!last || last.kind !== 'line' || last.callout?.first !== info.first ||
      source.last >= last.first || last.last !== trailing[0] - 1) return target;
  // Use the top edge of the existing trailing blank as the line just below
  // the last paragraph. No change to the DOM heights or the actual `>` row.
  const visual = target.visualRect;
  const y = target.rowTop;
  const visualRect = visual && Number.isFinite(y) ? {
    left: visual.left, right: visual.right, width: visual.width,
    top: y, bottom: y + 1, height: 1
  } : visual;
  return {
    ...target, line: last.first, targetLine: last.first,
    targetBlock: last, after: true, mode: 'after-last', visualRect
  };
}

// The upper paragraph already occupies this gap. Re-dropping it here
// changes no block order and must not create a new leading `>` line.
function isRedundantOwnRequiredCalloutGapTarget(moveSources, target) {
  return target?.mode === 'required-paragraph-gap' &&
    moveSources.length === 1 &&
    moveSources[0].first === target.requiredGapUpperFirst &&
    moveSources[0].last === target.requiredGapUpperLast &&
    moveSources[0].callout?.first === target.targetBlock.callout?.first;
}

// 0.18.160: Visuelles EOF-Ziel, unabhängig von echten Leerzeilen und
// insbesondere von der geschützten unquotierten Trennzeile eines Callouts.
// Keine Änderung am Editorlayout; wir verwenden nur die aktuelle Geometrie.
function documentEndDropTargetAtY(view, y) {
  const doc = view.state.doc;
  const root = view.dom;
  if (!doc.length || !root) return null;

  let lastContentLine = doc.lines;
  while (lastContentLine > 1 && !doc.line(lastContentLine).text.trim()) lastContentLine--;
  if (!doc.line(lastContentLine).text.trim()) return null;

  // 0.18.208: Ein virtuelles Dokumentende darf nicht bereits direkt hinter
  // dem letzten Textblock erscheinen, wenn danach echte Leerzeilen liegen.
  // Sonst zeigt die Ziellinie den Absatzrand an, aber insertAt === doc.length
  // verschiebt den Block hinter ALLE folgenden Leerzeilen. Deren eigene
  // Drop-Ziele bleiben stattdessen zuständig.
  // Ausnahme: die EINZIGE geschützte Abschlussleerzeile eines Callouts.
  // Für sie bleibt das virtuelle äußere Endziel aus 0.18.160 erforderlich.
  if (lastContentLine < doc.lines) {
    const finalCallout = calloutLineInfo(view, lastContentLine);
    const onlyProtectedCalloutSeparator =
      finalCallout?.last === lastContentLine &&
      doc.lines === lastContentLine + 1 &&
      doc.line(doc.lines).text === '' &&
      isCalloutTrailingEmptyLine(view, { kind: 'empty', first: doc.lines });
    if (!onlyProtectedCalloutSeparator) return null;
  }

  let visualBottom = null;
  let visualLeft = null;
  let visualRight = null;
  const callout = calloutLineInfo(view, lastContentLine);
  if (callout && callout.last === lastContentLine) {
    const calloutElements = Array.from(root.querySelectorAll('.callout'));
    const finalCallout = calloutElements[calloutElements.length - 1];
    if (finalCallout) {
      const rect = finalCallout.getBoundingClientRect();
      if (rect.height > 0) {
        visualBottom = rect.bottom;
        visualLeft = rect.left;
        visualRight = rect.right;
      }
    }
  }
  if (visualBottom == null) {
    try {
      const line = doc.line(lastContentLine);
      const embed = visualEmbedForLine(view, lastContentLine);
      const rect = embed?.rect || null;
      if (rect?.height > 0) {
        visualBottom = rect.bottom;
        visualLeft = rect.left;
        visualRight = rect.right;
      } else {
        const block = view.lineBlockAt(line.to);
        visualBottom = view.documentTop + block.bottom;
      }
    } catch (_) { return null; }
  }

  const editorRect = root.getBoundingClientRect();
  if (y < visualBottom || y >= visualBottom + 36 ||
      y < editorRect.top || y > editorRect.bottom) return null;
  const contentRect = view.contentDOM.getBoundingClientRect();
  const left = visualLeft ?? contentRect.left;
  const right = visualRight ?? contentRect.right;
  const block = {
    kind: 'document-end', first: lastContentLine, last: lastContentLine,
    from: doc.length, to: doc.length, moveTo: doc.length, callout: null
  };
  return {
    kind: 'document-end', line: doc.lines, block, lastContentLine,
    visualRect: {
      left, right, top: visualBottom - 1, bottom: visualBottom,
      width: right - left, height: 1
    }
  };
}

function trailingCalloutSecondEmptyLineTargetAtY(view, y) {
  const doc = view.state.doc;
  const root = view.dom;
  const content = view.contentDOM;
  if (!root || !content) return null;

  // Sonderfall direkt unter einem Callout:
  // Die erste leere Zeile ist die geschützte Callout-Trennzeile.
  // Existiert unmittelbar danach eine zweite echte Leerzeile, muss diese
  // als eigenständiges Drag-Ziel erreichbar sein.
  for (let n = 1; n <= doc.lines; n++) {
    if (!parseLmsCalloutMarker(doc.line(n).text)) continue;
    const info = calloutLineInfo(view, n);
    if (!info) continue;

    const firstEmptyLine = info.last + 1;
    if (firstEmptyLine > doc.lines) continue;
    const firstEmptyBlock = markdownBlockRange(view, firstEmptyLine);
    if (!isCalloutTrailingEmptyLine(view, firstEmptyBlock)) continue;

    const secondEmptyLine = firstEmptyLine + 1;
    if (secondEmptyLine > doc.lines) continue;
    if (doc.line(secondEmptyLine).text.trim() !== '') continue;

    let visualRect = null;
    for (const el of content.querySelectorAll('.cm-line')) {
      if (!(el instanceof Element)) continue;
      if (el.textContent !== '') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      try {
        const pos = view.posAtDOM(el, 0);
        if (pos == null) continue;
        if (doc.lineAt(Math.min(pos, doc.length)).number === secondEmptyLine) {
          visualRect = r;
          break;
        }
      } catch (_) {}
    }

    if (!visualRect) {
      try {
        const lb = view.lineBlockAt(doc.line(secondEmptyLine).from);
        const rootRect = root.getBoundingClientRect();
        visualRect = {
          left: rootRect.left,
          top: rootRect.top + lb.top,
          right: rootRect.right,
          bottom: rootRect.top + lb.bottom,
          width: rootRect.width,
          height: Math.max(1, lb.bottom - lb.top)
        };
      } catch (_) {}
    }

    if (!visualRect) continue;
    if (y < visualRect.top || y >= visualRect.bottom) continue;

    const block = markdownBlockRange(view, secondEmptyLine);
    if (!block || block.kind !== 'empty') continue;

    return {
      kind: 'block',
      line: secondEmptyLine,
      first: secondEmptyLine,
      last: secondEmptyLine,
      block,
      visualElement: null,
      visualRect,
      isCalloutSecondTrailingEmptyLine: true
    };
  }

  return null;
}

// Native Obsidian generic file embeds are CM6 *block widgets*: unlike
// ordinary Markdown lines they need not have a surrounding .cm-line.
// The 0.18.243 live capture establishes that posAtDOM(embed, 0) maps such a
// widget to its actual source line, while posAtCoords() maps the same Y to
// the following blank/text line. Never infer source identity from Y alone.
function genericFileSourceLineForElement(view, embed) {
  if (!(embed instanceof Element) || !view?.contentDOM?.contains(embed) ||
      !embed.matches('.internal-embed.file-embed.mod-generic')) return null;
  try {
    const pos = view.posAtDOM(embed, 0);
    const doc = view.state.doc;
    if (!Number.isInteger(pos) || pos < 0 || pos > doc.length) return null;
    const n = doc.lineAt(pos).number;
    if (!isGenericFileEmbedTarget(view, {line: n})) return null;
    const block = markdownBlockRange(view, n);
    if (!block || block.first !== n || block.last !== n || block.callout) return null;
    return n;
  } catch (_) { return null; }
}

function currentGenericFileElementForLine(view, lineNumber) {
  if (!Number.isInteger(lineNumber) || !view?.contentDOM) return null;
  for (const embed of view.contentDOM.querySelectorAll('.internal-embed.file-embed.mod-generic')) {
    if (genericFileSourceLineForElement(view, embed) !== lineNumber) continue;
    const rect = embed.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return embed;
  }
  return null;
}

function genericFileEmbedTargetAtY(view, y) {
  if (!view?.contentDOM) return null;
  for (const embed of view.contentDOM.querySelectorAll('.internal-embed.file-embed.mod-generic')) {
    const rect = embed.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || y < rect.top || y >= rect.bottom) continue;
    const line = genericFileSourceLineForElement(view, embed);
    if (line == null) continue;
    const block = markdownBlockRange(view, line);
    return {
      kind: 'block', line, first: line, last: line, block,
      logicalLine: line, visualElement: embed, visualRect: rect
    };
  }
  return null;
}

// An Obsidian Live Preview table may be one rendered table but its cells
// expose different CodeMirror DOM lines. Identify the source table from
// verified CM offsets, never from cell text or row-count/visual ordering.
function lmsRenderedTableSource(view, element) {
  if (!(element instanceof Element) || !view.contentDOM.contains(element)) return null;
  const doc=view.state.doc;
  const elements=[element.closest('.cm-line'),element,
    element.querySelector('tr'),element.querySelector('th'),element.querySelector('td')]
    .filter(Boolean);
  const positions=new Set();
  for(const el of elements) {
    for(const edge of [0,1]) {
      try {
        const pos=view.posAtDOM(el,edge);
        if(Number.isInteger(pos)&&pos>=0&&pos<=doc.length) positions.add(pos);
      } catch(_) {}
    }
  }
  for(const pos of positions) {
    const block=markdownBlockRange(view,doc.lineAt(pos).number);
    if(block?.kind==='table') return block;
  }
  // Some native CM widgets map all internal cells to a placeholder line.
  // In that case allow only a verified bidirectional source-DOM anchor.
  for(let n=1;n<=doc.lines;n++) {
    if(!doc.line(n).text.includes('|')) continue;
    const possible=lmsTableAtLine(doc,n);
    if(!possible || possible.first!==n) continue;
    const block=markdownBlockRange(view,n);
    if(block?.kind==='table') {
      for(const at of [block.from,block.from+Math.min(1,block.to-block.from),block.to]) {
        for(const side of [-1,1]) {
          try {
            const mapped=view.domAtPos(at,side)?.node;
            const parent=mapped?.nodeType===1?mapped:mapped?.parentElement;
            const tableLine=element.closest('.cm-line');
            if(parent && (element.contains(parent)||parent.closest?.('table')===element ||
                (tableLine && (parent===tableLine || parent.closest?.('.cm-line')===tableLine)))) return block;
          } catch(_) {}
        }
      }
    }
  }
  return null;
}
function lmsNativeTableTargetAtY(view,y) {
  // Only real native rendered tables. No broad .cm-line fallback can select a
  // single row and pretend it is the entire source-backed table.
  const candidates=view.contentDOM.querySelectorAll('table');
  for(const el of candidates) {
    if(el.closest('.callout, .HyperMD-codeblock, .HyperMD-frontmatter')) continue;
    const r=el.getBoundingClientRect();
    if(r.width<=0 || r.height<=0 || y<r.top || y>=r.bottom) continue;
    const block=lmsRenderedTableSource(view,el);
    if(!block || block.kind!=='table') continue;
    return {kind:'block',line:block.first,first:block.first,last:block.last,
      block,visualElement:el,visualRect:r};
  }
  return null;
}

function targetAtScreenY(view, y) {
  const content = view.contentDOM;
  const editorRoot = view.dom;
  if (!content || !editorRoot) return null;

  const rect = content.getBoundingClientRect();
  if (y < rect.top || y > rect.bottom) return null;

  // Wir treffen den tatsächlichen Editor-DOM an der aktuellen Bildschirm-Y-
  // Position. Die X-Position liegt bewusst innerhalb des Inhalts und nicht
  // im LMS-Margin. Mehrere X-Punkte decken schmale Textzeilen, Bilder und
  // breite Embeds ab.
  const xs = [
    rect.left + 8,
    rect.left + Math.min(120, Math.max(8, rect.width * 0.25)),
    rect.left + rect.width * 0.5,
    rect.right - 8
  ];

  const nativeTableTarget=lmsNativeTableTargetAtY(view,y);
  if(nativeTableTarget) return nativeTableTarget;

  // A gallery is always one LMS block. Do not send it through the
  // INFO/WARNING child hit-testing or any internal Callout drop logic.
  const galleryTarget = lmsGalleryTargetAtY(view, y);
  if (galleryTarget) return galleryTarget;
  const webTarget = lmsWebCardTargetAtY(view, y);
  if (webTarget) return webTarget;

  // Bei gerenderten Callouts kann CodeMirror die gesamte sichtbare Fläche
  // der Markerzeile zuordnen. Die Callout-spezifische Zielermittlung muss
  // deshalb vor der normalen lineAtY()-Logik greifen.
  const calloutTarget = calloutChildLineAtY(view, y);
  if (calloutTarget?.kind === 'none') return calloutTarget;
  if (calloutTarget?.kind === 'callout-boundary') {
    return {
      kind: 'block',
      line: calloutTarget.line,
      first: calloutTarget.first,
      last: calloutTarget.last,
      block: calloutTarget.block,
      visualElement: null,
      visualRect: calloutTarget.visualRect,
      isCalloutBoundary: true,
      isCalloutTarget: false
    };
  }
  if (calloutTarget != null) {
    const calloutLine = typeof calloutTarget === 'number'
      ? calloutTarget
      : calloutTarget.line;
    if (typeof calloutTarget === 'object' && calloutTarget.isCalloutTarget) {
      return calloutTarget;
    }
    const block = calloutTarget.block || markdownBlockRange(view, calloutLine);
    return {
      kind: 'block',
      line: calloutLine,
      first: calloutTarget.first ?? block?.first ?? calloutLine,
      last: calloutTarget.last ?? block?.last ?? calloutLine,
      block,
      visualElement: calloutTarget.visualElement,
      visualRect: calloutTarget.visualRect,
      isCalloutEmpty: Boolean(calloutTarget.isCalloutEmpty),
      isCalloutVisualEmpty: Boolean(calloutTarget.isCalloutVisualEmpty),
      isCalloutTarget: Boolean(calloutTarget.isCalloutTarget)
    };
  }

  // A generic file is a block widget without its own .cm-line. Resolve
  // its source directly from the visible widget before posAtCoords() and
  // lineAtY() can mistakenly select the following ordinary line.
  const genericFileTarget = genericFileEmbedTargetAtY(view, y);
  if (genericFileTarget) return genericFileTarget;

  // PDFs werden von Obsidian je nach View/Renderer nicht zuverlässig von
  // elementsFromPoint() als .pdf-embed zurückgeliefert. Deshalb prüfen wir
  // den tatsächlich gerenderten PDF-Container zusätzlich direkt. Entscheidend
  // ist seine Bildschirm-Y-Position; die Maus befindet sich weiterhin in der
  // LMS-Margin, daher liegt ihre X-Koordinate absichtlich außerhalb des PDFs.
  const pdfCandidates = Array.from(document.querySelectorAll('.pdf-embed'))
    .filter(el => el instanceof Element && editorRoot.contains(el));

  for (const pdfEl of pdfCandidates) {
    const pdfRect = pdfVisualGeometry(pdfEl);
    if (!pdfRect || pdfRect.width <= 0 || pdfRect.height <= 0) continue;
    if (y < pdfRect.top || y >= pdfRect.bottom) continue;

    // Das PDF ist unabhängig von seiner logischen
    // Markdown source line can currently be resolved. Keep the visual path
    // Zuordnung ein visuelles Hover-Ziel; eine Quellzeilensuche darf daher niemals dazu führen, dass das PDF wieder auf
    // to a normal .cm-line rectangle.
    let visualLine = null;
    try { visualLine = lineAtY(view, Math.max(pdfRect.top - 1, y)); } catch (_) {}
    if (visualLine == null) visualLine = 1;
    const block = markdownBlockRange(view, visualLine);
    return {
      kind: 'block',
      line: visualLine,
      first: block?.first ?? visualLine,
      last: block?.last ?? visualLine,
      block,
      visualElement: pdfEl,
      visualRect: pdfRect,
      logicalLine: pdfSourceLineForElement(view, pdfEl)
    };
  }

  // Inline-Bildzeilen sind ein Sonderfall: Text vor und nach einem Bild
  // kann visuell in getrennten Bereichen derselben .cm-line liegen. Die
  // Inline-Zielermittlung muss deshalb VOR der normalen .cm-line-Erkennung
  // stattfinden, sonst wird der gesamte Quellzeilenbereich als ein Block
  // zurückgegeben und der Text bleibt logisch mit dem Bild verbunden.
  const inlineTarget = findInlineObjectTarget(view, y);
  if (inlineTarget) {
    const imageBlock = markdownBlockRange(view, inlineTarget.line);
    // Ein alleinstehendes Bild bleibt ein echter Block. Nur ein Bild, das
    // zusammen mit Text in derselben Markdown-Zeile steht, wird als Inline-
    // Segment behandelt.
    if (imageBlock?.kind !== 'image') return inlineTarget;
  }

  // Wenn der Mauszeiger auf der Markdown-Zeile eines Embeds steht,
  // gehört diese Zeile trotzdem zur selben visuellen Einheit. Die
  // Embed-Geometrie hat deshalb Vorrang vor der normalen .cm-line.
  let lineAtPointer = null;
  try { lineAtPointer = lineAtY(view, y); } catch (_) {}
  if (lineAtPointer != null) {
    let embed = visualEmbedForLine(view, lineAtPointer);

    // Bei PDFs kann der gerenderte .pdf-embed außerhalb der eigentlichen
    // .cm-line liegen. In diesem Fall liefert visualEmbedForLine() über
    // closest('.cm-line') keine Zuordnung, obwohl die PDF eindeutig zur
    // aktuell ermittelten Markdown-Zeile gehört. Wir ermitteln deshalb
    // dieselbe Zuordnung zusätzlich über die Bildschirmposition des PDF-
    // Containers. Wichtig: Die PDF muss dabei NICHT unter dem Mauszeiger
    // liegen; die Maus kann sich noch auf der Markdown-Quellzeile befinden.
    if (!embed) {
      const pdfCandidatesForLine = Array.from(document.querySelectorAll('.pdf-embed'))
        .filter(el => el instanceof Element && editorRoot.contains(el));

      for (const pdfEl of pdfCandidatesForLine) {
        const pdfRect = pdfVisualGeometry(pdfEl);
        if (!pdfRect || pdfRect.width <= 0 || pdfRect.height <= 0) continue;
        if (pdfSourceLineForElement(view, pdfEl) === lineAtPointer) {
          embed = { element: pdfEl, rect: pdfRect };
          break;
        }
      }
    }

    if (embed) {
      const block = markdownBlockRange(view, lineAtPointer);
      return {
        kind: 'block',
        line: lineAtPointer,
        first: block?.first ?? lineAtPointer,
        last: block?.last ?? lineAtPointer,
        block,
        visualElement: embed.element,
        visualRect: embed.rect
      };
    }
  }

  for (const x of xs) {
    let elements;
    try {
      elements = document.elementsFromPoint(x, y);
    } catch (_) {
      continue;
    }

    for (const el of elements) {
      if (!(el instanceof Element)) continue;
      if (!editorRoot.contains(el)) continue;

      // Sichtbare Medien/Embeds haben Vorrang vor der umgebenden .cm-line.
      // Bei PDFs ist besonders wichtig, dass wir den tatsächlichen .pdf-embed-
      // Container weiterreichen: dessen CSS-Größe kann von der Breite der
      // umgebenden CodeMirror-Zeile abweichen.
      const mediaEl = el.closest(
        '.pdf-embed, .image-embed, .internal-embed.image-embed, .media-embed'
      );
      if (mediaEl && editorRoot.contains(mediaEl)) {
        const lineEl = mediaEl.closest('.cm-line');
        if (lineEl && content.contains(lineEl)) {
          try {
            const pos = view.posAtDOM(lineEl, 0);
            if (pos != null) {
              const line = view.state.doc.lineAt(pos);
              const block = markdownBlockRange(view, line.number);
              const mediaRect = mediaEl.getBoundingClientRect();
              if (mediaRect.width > 0 && mediaRect.height > 0) {
                return {
                  kind: 'block',
                  line: line.number,
                  first: block?.first ?? line.number,
                  last: block?.last ?? line.number,
                  block,
                  visualElement: mediaEl,
                  visualRect: mediaRect
                };
              }
            }
          } catch (_) {
            // Nächsten DOM-Treffer bzw. nächsten X-Punkt versuchen.
          }
        }
      }

      // Fallback für Bilder, wenn der tatsächliche Embed-Container nicht
      // direkt vom DOM-Treffer erfasst wurde.
      if (el.matches('img') || el.closest('img')) {
        const inline = findInlineObjectTarget(view, y);
        if (inline) {
          const imageBlock = markdownBlockRange(view, inline.line);
          if (imageBlock?.kind === 'image') {
            return {
              kind: 'block',
              line: inline.line,
              first: imageBlock.first,
              last: imageBlock.last,
              block: imageBlock,
              // Ein eigenständiges Bild ist ein visueller Block. Wenn die
              // DOM-Zuordnung über elementsFromPoint() erfolgt, muss deshalb
              // die tatsächliche Bildgeometrie weitergereicht werden.
              // Andernfalls fällt setHover() auf die .cm-line-Geometrie
              // zurück, deren Höhe/Position vom sichtbaren Bild abweichen kann.
              visualElement: inline.element,
              visualRect: inline.visualRect
            };
          }
          return inline;
        }
      }

      const lineEl = el.closest('.cm-line');
      if (!lineEl || !content.contains(lineEl)) continue;

      try {
        const pos = view.posAtDOM(lineEl, 0);
        if (pos == null) continue;
        const line = view.state.doc.lineAt(pos);
        const embed = visualEmbedForLine(view, line.number);
        const block = markdownBlockRange(view, line.number);
        if (embed) {
          return {
            kind: 'block',
            line: line.number,
            first: block?.first ?? line.number,
            last: block?.last ?? line.number,
            block,
            visualElement: embed.element,
            visualRect: embed.rect
          };
        }
        return {
          kind: 'block',
          line: line.number,
          first: block?.first ?? line.number,
          last: block?.last ?? line.number,
          block
        };
      } catch (_) {
        // Nächsten DOM-Treffer bzw. nächsten X-Punkt versuchen.
      }
    }
  }

  return null;
}

// Nur ein tatsaechlich sichtbares, leeres .cm-line-Element ist ein
// belastbares Cursor-Ziel. posAtCoords() kann nach gerenderten Widgets
// bereits die naechste Quellzeile liefern, obwohl die Maus noch innerhalb
// der leeren DOM-Zeile steht. Nicht auf Callout-Widgets oder Embeds anwenden.
function editableEmptyLineAtPoint(view, targetNode, x, y) {
  const content = view.contentDOM;
  if (!content || !(targetNode instanceof Node) || !content.contains(targetNode)) return null;
  const doc = view.state.doc;
  for (const el of content.querySelectorAll('.cm-line')) {
    if (el.textContent !== '') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 ||
        x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue;
    try {
      const pos = view.posAtDOM(el, 0);
      if (pos == null || pos < 0 || pos > doc.length) continue;
      const line = doc.lineAt(pos);
      if (line.text !== '') continue; // keine quotierte oder strukturelle Zeile
      return line;
    } catch (_) {}
  }
  return null;
}

// A regular source line can be visually above the line returned by
// posAtCoords() after large Live Preview widgets. Repair only an observed
// one-line mismatch, using the DOM line actually clicked. Do not change
// CodeMirror's native behavior for matching coordinates, Callouts, embeds,
// code blocks, headings, modified clicks or multi-click text selection.
function editableTextCaretAtPoint(view, targetNode, x, y, cmPos) {
  const content = view.contentDOM;
  if (!content || !(targetNode instanceof Node) || !content.contains(targetNode) || cmPos == null) return null;
  const parent = targetNode instanceof Element ? targetNode : targetNode.parentElement;
  const lineEl = parent?.closest('.cm-line');
  if (!lineEl || !content.contains(lineEl)) return null;
  const rect = lineEl.getBoundingClientRect();
  if (!rect.width || !rect.height || x < rect.left || x >= rect.right ||
      y < rect.top || y >= rect.bottom) return null;
  // Exclude embedded content and rendered interactive controls.
  if (parent.closest('.internal-embed, .media-embed, .callout, a, button, input, textarea') ||
      lineEl.querySelector('.internal-embed, .media-embed')) return null;
  try {
    const doc = view.state.doc;
    const line = doc.lineAt(view.posAtDOM(lineEl, 0));
    if (!line.text || markdownBlockRange(view, line.number)?.kind !== 'line' ||
        markdownBlockRange(view, line.number)?.callout) return null;
    if (doc.lineAt(cmPos).number !== line.number + 1) return null;

    // Hit the character at the clicked screen coordinate, not merely the
    // start of the paragraph. Browser DOM caret hit-testing is independent
    // of CodeMirror's document-height estimates.
    const domCaret = document.caretRangeFromPoint?.(x, y);
    if (!domCaret || !lineEl.contains(domCaret.startContainer)) return null;
    const anchor = view.posAtDOM(domCaret.startContainer, domCaret.startOffset);
    if (!Number.isInteger(anchor) || anchor < line.from || anchor > line.to) return null;
    return { line: line.number, anchor };
  } catch (_) {
    return null;
  }
}

function isCalloutTrailingEmptyLine(view, block) {
  if (!block || block.kind !== 'empty' || block.first == null || block.first <= 1) return false;
  const previousCallout = calloutLineInfo(view, block.first - 1);
  return Boolean(previousCallout && previousCallout.last === block.first - 1);
}

function targetAtY(view, y) {
  const screenTarget = targetAtScreenY(view, y);
  if (screenTarget?.kind === 'none') return null;
  if (screenTarget) return screenTarget;

  const inline = findInlineObjectTarget(view, y);
  if (inline) {
    // Ein alleinstehendes Bild wird nicht als Inline-Teil seiner Quellzeile,
    // sondern als eigener verschiebbarer Block behandelt.
    const imageBlock = markdownBlockRange(view, inline.line);
    if (imageBlock?.kind === 'image') {
      return {
        kind: 'block',
        line: inline.line,
        first: imageBlock.first,
        last: imageBlock.last,
        block: imageBlock,
        // Auch im Fallback muss das Bild selbst die visuelle Geometrie
        // bestimmen, niemals die umgebende .cm-line.
        visualElement: inline.element,
        visualRect: inline.visualRect
      };
    }
    return inline;
  }
  const line = lineAtY(view, y);
  const block = markdownBlockRange(view, line);
  return {
    kind: 'block',
    line,
    first: block?.first ?? line,
    last: block?.last ?? line,
    block
  };
}

// Called on a committed selection, not during mousemove. The complete
// ListItem (including nested children) is shown with one visible frame.
// Source positions are authoritative; DOM is consulted only for geometry.
function lmsListItemScreenRect(view, block) {
  if (block?.kind !== 'list-item' || !view?.contentDOM) return null;
  const lines=[];
  for (const lineEl of view.contentDOM.querySelectorAll('.cm-line')) {
    try {
      const n=view.state.doc.lineAt(view.posAtDOM(lineEl,0)).number;
      if (n < block.first || n > block.last) continue;
      const rect=lineEl.getBoundingClientRect();
      if (rect.width>0 && rect.height>0) lines.push(rect);
    } catch (_) {}
  }
  return lines.length ? rectUnion(lines) : null;
}


function lineSelection(view, a, b) {
  const doc = view.state.doc;
  const first = Math.min(a, b);
  const last = Math.max(a, b);
  const fromLine = doc.line(first);
  const lastLine = doc.line(last);
  let from = fromLine.from;
  let to = lastLine.to;

  // Eine leere Zeile hat from === to und würde deshalb als leere
  // CodeMirror-Selection behandelt. Für den Line Margin Selector soll sie
  // trotzdem eine echte, löschbare Auswahl sein. Bei einer leeren Zeile
  // innerhalb des Dokuments selektieren wir deshalb ihren Zeilenumbruch.
  if (first === last && lastLine.text === '') {
    if (last < doc.lines) {
      to = lastLine.from + 1;
    } else if (last > 1 && lastLine.from === doc.length) {
      // Letzte leere Dokumentzeile: Der einzige vorhandene Bestandteil
      // dieser Zeile ist der abschließende Zeilenumbruch davor.
      from = doc.line(last - 1).to;
      to = doc.length;
    }
  }

  // Bei einer einzelnen Leerzeile bleibt der Selection-Head bewusst am
  // Anfang der Leerzeile. Die Auswahl umfasst weiterhin den Zeilenumbruch,
  // aber Obsidian interpretiert den Cursor dadurch nicht als Cursor im
  // unmittelbar folgenden Block. So werden dessen Markdown-Quellen in
  // Live Preview nicht unnötig sichtbar.
  if (first === last && lastLine.text === '') {
    return a <= b ? { anchor: to, head: from } : { anchor: from, head: to };
  }

  return a <= b ? { anchor: from, head: to } : { anchor: to, head: from };
}

function select(view, a, b, dispatchOptions = {}) {
  view.dispatch({
    selection: lineSelection(view, a, b),
    scrollIntoView: false,
    userEvent: "select.pointer",
    ...dispatchOptions
  });
}

function lineRangeToDocRange(view, first, last) {
  const doc = view.state.doc;
  const a = Math.min(first, last);
  const b = Math.max(first, last);
  const fromLine = doc.line(a);
  const toLine = doc.line(b);
  let from = fromLine.from;
  let to = toLine.to;

  // Wenn der letzte ausgewählte Block eine leere Zeile ist, liegt ihr
  // tatsächlicher Inhalt ausschließlich im nachfolgenden Zeilenumbruch.
  // Das gilt nicht nur für eine einzelne leere Zeile, sondern auch für
  // zusammenhängende Bereiche wie 5 ausgewählte Leerzeilen. Ohne diese
  // Behandlung endet die Range eine Zeile zu früh und Cmd-/Shift-Auswahl
  // sowie anschließendes Löschen verlieren die letzte Leerzeile.
  if (toLine.text === '') {
    if (b < doc.lines) {
      to = toLine.from + 1;
    } else if (b > 1 && toLine.from === doc.length) {
      // Only a SINGLE selected last empty line owns the preceding newline.
      // A multi-block selection must retain its original first line.
      if (a === b) from = doc.line(b - 1).to;
      to = doc.length;
    }
  }
  return { from, to };
}

// Liefert die aktuell ausgewählten Editorzeilen als zusammenhängende Bereiche.
// Beispiel: drei einzelne Auswahlen auf den Zeilen 2, 5 und 6 werden zu
// [[2, 2], [5, 6]]. Das ist für Command-Klicks wichtig, weil wir dadurch
// einzelne Zeilen hinzufügen/entfernen können, ohne die übrigen Auswahlen
// zu verlieren.
function selectedLmsBlocksInRanges(view, ranges) {
  const doc = view.state.doc;
  const blocks = [];
  const seen = new Set();
  for (const [rangeFirstRaw, rangeLastRaw] of (ranges || [])) {
    const rangeFirst = Math.min(rangeFirstRaw, rangeLastRaw);
    const rangeLast = Math.max(rangeFirstRaw, rangeLastRaw);
    let n = rangeFirst;
    while (n <= rangeLast) {
      const block = markdownBlockRange(view, n);
      if (!block) {
        n++;
        continue;
      }
      // A block is selected only when its complete logical range lies inside
      // the LMS range. This is deliberately stricter than simply taking every
      // line touched by the CodeMirror range.
      if (block.first >= rangeFirst && block.last <= rangeLast) {
        const key = `${block.first}:${block.last}:${block.kind}`;
        if (!seen.has(key)) {
          seen.add(key);
          blocks.push(block);
        }
      }
      n = Math.max(n + 1, block.last + 1);
    }
  }
  return blocks.sort((a, b) => a.first - b.first || a.last - b.last);
}

// Blank rows are separators, not text-formatting targets. Only COMPLETE
// plain text, headings and safe single-line list items can be reformatted.
// Nested/multiline list items, embeds, tables and special blocks are protected.
// Returning null (rather than []) also rejects a selection of blanks only.
function lmsBlockTypeFormattingLines(view, lineRanges) {
  if (!lineRanges?.length) return null;
  const doc = view.state.doc;
  const blocks = selectedLmsBlocksInRanges(view, lineRanges);
  if (!blocks.length || blocks.some(b =>
      !['line', 'heading', 'empty', 'list-item'].includes(b.kind) || b.gallery || b.webCard ||
      (b.kind === 'list-item' && b.first !== b.last))) return null;

  const targets = new Set();
  let blockIndex = 0;
  for (const [first, last] of [...lineRanges].sort((a, b) => a[0] - b[0])) {
    if (first < 1 || last > doc.lines || first > last) return null;
    for (let n = first; n <= last; n++) {
      // selectedLmsBlocksInRanges includes only COMPLETE logical blocks.
      // Move monotonically through that sorted list instead of searching all
      // blocks again for each line in a large Shift selection.
      while (blockIndex < blocks.length && blocks[blockIndex].last < n) blockIndex++;
      const block = blocks[blockIndex];
      // A clipped Callout child or unsupported content has no full block.
      if (!block) return null;
      const text = doc.line(n).text;
      if (block.kind === 'empty') {
        if (text.trim() && !/^\s*>\s*$/.test(text)) return null;
        continue; // Preserve ordinary AND quoted paragraph separators verbatim.
      }
      if (!text.trim() || LMS_TABLE_FORMAT_RE.test(text.trim())) return null;
      targets.add(n);
    }
  }
  return targets.size ? [...targets].sort((a, b) => a - b) : null;
}

// Place an empty native quote at an ordinary blank source line. Never use a
// required separator (PDF/Callout/quote/table) or a YAML property as a target.
function lmsNativeEmptyQuoteInsertion(view, lineNumber) {
  const doc=view?.state?.doc;
  if (!doc || lineNumber<1 || lineNumber>doc.lines) return null;
  const fm=lmsProtectedFrontmatter(doc);
  if (fm && lineNumber<=fm.lastLine) return null;
  const line=doc.line(lineNumber);
  if (line.text!=='' || isRequiredStructuralSeparatorLine(view,lineNumber)) return null;
  const block=markdownBlockRange(view,lineNumber);
  if (block?.callout || (block && block.kind!=='empty')) return null;
  const following=lineNumber<doc.lines ? doc.line(lineNumber+1).text : '';
  const needsSeparator=following.trim() && !/^ {0,3}>/.test(following);
  return {from:line.from,to:line.to,insert:'> '+(needsSeparator?'\n':''),cursor:line.from+2};
}

// Plan a native Markdown blockquote without introducing a custom Callout.
// No operation is offered for clipped quotes, Callouts, lists, embeds,
// fences, tables or protected frontmatter. The return is atomic; `>` and
// outside separators are committed in the SAME CodeMirror transaction.
function lmsNativeQuoteConversion(view, ranges, unwrap = false) {
  const doc = view?.state?.doc;
  if (!doc || !Array.isArray(ranges) || !ranges.length) return null;
  const sorted = ranges.map(([a,b]) => [Math.min(a,b),Math.max(a,b)])
    .sort((a,b)=>a[0]-b[0]);
  if (sorted.some(([a,b],i)=>a<1 || b>doc.lines || a>b ||
      (i>0 && a<=sorted[i-1][1]))) return null;
  const changes=[];
  const expectedKind=unwrap ? 'quote' : null;
  const frontmatter=lmsProtectedFrontmatter(doc);
  for (const [first,last] of sorted) {
    if (frontmatter && first<=frontmatter.lastLine) return null;
    const blocks=selectedLmsBlocksInRanges(view,[[first,last]]);
    if (!blocks.length) return null;
    let hasContent=false;
    for (let n=first;n<=last;n++) {
      const block=markdownBlockRange(view,n);
      if (!block || block.first<first || block.last>last || block.callout ||
          (unwrap ? block.kind!==expectedKind :
            !['line','heading','empty'].includes(block.kind))) return null;
      const source=doc.line(n).text;
      if (block.kind==='empty' && isRequiredStructuralSeparatorLine(view,n))
        return null;
      if (!unwrap && source.trim()) {
        hasContent=true;
        // Embedded media and fenced/special Markdown are native-only.
        if (/!\[\[|!\[[^\]\n]*\]\(/.test(source) ||
            /^(?: {4}|\t|\s*\|)/.test(source)) return null;
      }
      if (unwrap && source.replace(/^ {0,3}> ?/,'').trim()) hasContent=true;
    }
    if (!hasContent) return null;
    const raw=[];
    for (let n=first;n<=last;n++) {
      const line=doc.line(n).text;
      raw.push(unwrap ? line.replace(/^ {0,3}> ?/,'') :
        (line.trim() ? '> '+line : '>'));
    }
    let replacement=raw.join('\n');
    // Unquoted prose immediately after a quote is a lazy continuation in
    // Markdown; introduce one ordinary blank, but preserve existing blanks.
    if (!unwrap && last<doc.lines && doc.line(last+1).text.trim()) replacement+='\n';
    // When unquoting a block followed by plain text, preserve the former
    // paragraph boundary instead of silently joining two paragraphs.
    if (unwrap && last<doc.lines && doc.line(last+1).text.trim()) replacement+='\n';
    changes.push({from:doc.line(first).from,to:doc.line(last).to,insert:replacement});
  }
  return changes.length?changes:null;
}

// Pure conversion plan for native list and heading formats. The caller commits
// all changes in a single transaction; no mutations occur during planning.
function lmsBlockStyleChanges(view, lineRanges, style) {
  if (!(style === 0 || (Number.isInteger(style) && style >= 1 && style <= 6) ||
      ['bullet', 'numbered', 'task'].includes(style))) return null;
  const lines = lmsBlockTypeFormattingLines(view, lineRanges);
  if (!lines?.length) return;
  const listStyle = style === 'bullet' || style === 'numbered' || style === 'task';
  if (listStyle && lines.some(n => markdownBlockRange(view,n)?.callout)) return;
  const doc = view.state.doc;
  const changes = [];
  const selected = new Set(lines);
  let number = 0;
  let previousNumberedLine = null;

  for (const lineNo of lines) {
    const line = doc.line(lineNo);
    const block = markdownBlockRange(view, lineNo);
    const text = line.text;
    if (!text.trim()) continue;
    const calloutPrefix = block?.callout && lineNo > block.callout.first
      ? (text.match(/^(\s*> ?)/)?.[1] || '') : '';
    const body = text.slice(calloutPrefix.length);
    const list = lmsListItemParts(body);
    const heading = body.match(/^(\s*)(#{1,6})(\s+)(.*)$/);
    const indent = list?.indent ?? heading?.[1] ?? (body.match(/^\s*/)?.[0] || '');
    const content = list ? list.content : heading ? heading[4] : body.slice(indent.length);

    let replacement;
    if (listStyle) {
      if (style === 'numbered') {
        number = previousNumberedLine === lineNo - 1 ? number + 1 : 1;
        previousNumberedLine = lineNo;
      }
      const prefix = style === 'bullet' ? '- '
        : style === 'task' ? `- [${list?.checked ? 'x' : ' '}] ` : `${number}. `;
      replacement = indent + prefix + content;
      // A native list followed by an unselected paragraph requires a
      // Markdown separator, otherwise that paragraph can become a lazy
      // continuation of the final list item. Preserve existing blanks.
      if (lineNo < doc.lines && !selected.has(lineNo + 1) &&
          doc.line(lineNo + 1).text.trim() &&
          !lmsListItemParts(doc.line(lineNo + 1).text)) replacement += '\n';
    } else if (style === 0) {
      replacement = indent + content;
      // Converting adjacent list items to paragraphs must retain their
      // independent paragraph boundaries in Reading/Live Preview.
      if (list && lineNo < doc.lines && selected.has(lineNo + 1)) replacement += '\n';
    } else {
      replacement = indent + '#'.repeat(style) + ' ' + content;
    }
    replacement = calloutPrefix + replacement;
    if (replacement !== text)
      changes.push({from: line.from, to: line.to, insert: replacement});
  }
  return changes.length ? changes : null;
}

const LMS_LIST_FORMATS = [
  ['bullet', 'ui.bullet-list', 'list', 'editor.formatAsBulletList'],
  ['numbered', 'ui.numbered-list', 'list-ordered', 'editor.formatAsNumberedList'],
  ['task', 'ui.task-list', 'list-checks', 'editor.formatAsTaskList']
];

function lmsAddEditorListMenu(menu, editor) {
  const view = editor?.cm;
  if (!view?.state || view.state.readOnly) return;
  const doc = view.state.doc;
  const ranges = selectionLineRanges(view);
  const lines = lmsBlockTypeFormattingLines(view, ranges);
  if (!lines || lines.some(n => markdownBlockRange(view, n)?.callout)) return;
  for (const [style, , icon, label] of LMS_LIST_FORMATS) {
    menu.addItem(item => item.setTitle(uiText(label))
      .setIcon(icon).setSection('pkm-list-format').onClick(() => {
        if (view.state.doc !== doc || view.state.readOnly) return;
        const changes = lmsBlockStyleChanges(view, ranges, style);
        if (changes?.length) view.dispatch({ changes, userEvent: 'input.format-list' });
        view.focus();
      }));
  }
}

// Insert a new, editable native Markdown list row at an empty block or below
// the hovered COMPLETE LMS block. Callout descendants and unrecognized list
// structures remain untouched. A separator protects following prose.
function lmsListInsertChange(view, lineNumber, block, style) {
  if (!['bullet', 'numbered', 'task'].includes(style)) return null;
  const doc = view?.state?.doc;
  if (!doc || lineNumber < 1 || lineNumber > doc.lines) return null;
  const prefix = style === 'bullet' ? '- ' : style === 'numbered' ? '1. ' : '- [ ] ';
  if (doc.length === 0) return {from: 0, to: 0, insert: prefix, cursor: prefix.length};
  const target = block || markdownBlockRange(view, lineNumber);
  if (!target || target.kind === 'inline' || target.callout ||
      isHorizontalRuleInsertionInsideCallout(view, lineNumber, target)) return null;
  if (target.kind === 'empty') {
    const line = doc.line(lineNumber);
    const next = lineNumber < doc.lines ? doc.line(lineNumber + 1).text : '';
    const separator = next.trim() && !lmsListItemParts(next) ? '\n' : '';
    return {from: line.from, to: line.to, insert: prefix + separator,
      cursor: line.from + prefix.length};
  }
  const afterLast = target.last >= doc.lines;
  const at = target.moveTo ?? target.to;
  if (!Number.isInteger(at) || at < 0 || at > doc.length) return null;
  const next = !afterLast && target.last + 1 <= doc.lines
    ? doc.line(target.last + 1).text : '';
  const needsSeparator = Boolean(next.trim() && !lmsListItemParts(next));
  const insert = (afterLast ? '\n' : '') + prefix + '\n' + (needsSeparator ? '\n' : '');
  return {from:at, to:at, insert, cursor:at + (afterLast ? 1 : 0) + prefix.length};
}

// Read the already validated Blocktyp formatting lines directly from Markdown.
// No DOM reads, geometry measurement or extra block traversal: this label is
// computed once while the context menu is being built. An intentionally mixed
// selection is shown as "Gemischt" instead of implying one common format.
function lmsCurrentBlockTypeLabel(doc, formattingLines) {
  if (!formattingLines?.length) return null;
  let current = null;
  for (const n of formattingLines) {
    const source = doc.line(n).text.replace(/^\s*> ?/, '');
    const list = lmsListItemParts(source);
    const heading = source.match(/^\s*(#{1,6})\s+/);
    const label = list
      ? uiText(list.kind === 'task' ? 'ui.task-list' : list.kind === 'numbered' ? 'ui.numbered-list' : 'ui.bullet-list')
      : heading ? `H${heading[1].length}` : uiText('ui.paragraph');
    if (current !== null && current !== label) return uiText('blockType.mixed');
    current = label;
  }
  return current;
}

function selectionLineRanges(view, snapshotRanges = null) {
  const doc = view.state.doc;
  // An obsolete snapshot must never select unrelated text or reach lineAt().
  if (snapshotRanges?.some(([from, to]) =>
    !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > doc.length)) return [];
  const ranges = [];
  const sourceRanges = snapshotRanges?.length ? snapshotRanges.map(r => ({ from: r[0], to: r[1] })) : view.state.selection.ranges;

  for (const range of sourceRanges) {
    if (range.empty) continue;

    // Sonderfall: Die letzte Dokumentzeile ist leer. Ihre Auswahl umfasst
    // den letzten Zeilenumbruch, dessen Anfang noch zur vorletzten Zeile
    // gehört. Er soll hier trotzdem als Auswahl der letzten leeren Zeile
    // interpretiert werden.
    if (doc.lines > 1 &&
        range.from === doc.line(doc.lines - 1).to &&
        range.to === doc.length &&
        doc.line(doc.lines).text === '') {
      ranges.push([doc.lines, doc.lines]);
      continue;
    }

    const first = doc.lineAt(range.from).number;
    // Wenn `to` exakt am Anfang einer Zeile liegt, gehört diese Zeile noch
    // nicht zur Auswahl. Deshalb betrachten wir für das Ende `to - 1`.
    const includesFinalEmpty = doc.lines > 1 &&
      range.to === doc.length &&
      doc.line(doc.lines).text === '' &&
      range.from < doc.length;
    const last = includesFinalEmpty
      ? doc.lines
      : doc.lineAt(Math.max(range.from, range.to - 1)).number;
    ranges.push([Math.min(first, last), Math.max(first, last)]);
  }

  ranges.sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], range[1]);
    } else {
      merged.push(range.slice());
    }
  }

  return merged;
}

// Keep virtual LMS selections tied to their original Markdown blocks when
// CodeMirror changes text elsewhere. Reject touching/ambiguous edits before
// the old offsets can reach any selection/DOM rendering method.
function reconcileLmsSnapshotAfterDocChange(update, snapshotRanges) {
  const oldDoc = update?.startState?.doc;
  const newDoc = update?.state?.doc;
  const changes = update?.changes;
  if (!oldDoc || !newDoc || !changes?.iterChangedRanges ||
      !Array.isArray(snapshotRanges) || !snapshotRanges.length) return null;

  const oldView = { state: { doc: oldDoc } };
  const newView = { state: { doc: newDoc } };
  const mapped = [];
  let touched = false;
  for (const item of snapshotRanges) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [from, to] = item;
    if (!Number.isInteger(from) || !Number.isInteger(to) ||
        from < 0 || to > oldDoc.length || from >= to) return null;

    // Even a change exactly on a boundary can join/split Markdown blocks.
    // Do not attempt to preserve a selection across such an edit.
    touched = false;
    changes.iterChangedRanges((a, b) => {
      if (a <= to && b >= from) touched = true;
    });
    if (touched) return null;

    const mappedFrom = changes.mapPos(from, 1);
    const mappedTo = changes.mapPos(to, -1);
    if (mappedFrom < 0 || mappedTo > newDoc.length || mappedFrom >= mappedTo ||
        oldDoc.sliceString(from, to) !== newDoc.sliceString(mappedFrom, mappedTo)) return null;

    // Matching text alone does not prove block identity (a preceding fence or
    // callout marker might have changed). Compare the logical edge blocks.
    const before = selectionLineRanges(oldView, [[from, to]]);
    const after = selectionLineRanges(newView, [[mappedFrom, mappedTo]]);
    if (before.length !== 1 || after.length !== 1 ||
        before[0][1] - before[0][0] !== after[0][1] - after[0][0]) return null;
    const oldFirst = markdownBlockRange(oldView, before[0][0]);
    const oldLast = markdownBlockRange(oldView, before[0][1]);
    const newFirst = markdownBlockRange(newView, after[0][0]);
    const newLast = markdownBlockRange(newView, after[0][1]);
    const equivalent = (a, b, first) => Boolean(a && b &&
      a.kind === b.kind && Boolean(a.callout) === Boolean(b.callout) &&
      (first ? a.first === before[0][0] : a.last === before[0][1]) ===
      (first ? b.first === after[0][0] : b.last === after[0][1]));
    if (!equivalent(oldFirst, newFirst, true) ||
        !equivalent(oldLast, newLast, false)) return null;
    mapped.push([mappedFrom, mappedTo]);
  }
  return mapped;
}

// Fügt einen Zeilenbereich zu einer Liste von Auswahlbereichen hinzu.
function addLineRange(ranges, a, b) {
  const first = Math.min(a, b);
  const last = Math.max(a, b);
  const result = [...ranges, [first, last]];
  result.sort((x, y) => x[0] - y[0]);

  const merged = [];
  for (const range of result) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], range[1]);
    } else {
      merged.push(range.slice());
    }
  }
  return merged;
}


// Command-Klick arbeitet mit LMS-Blöcken, nicht mit einzelnen Markdown-Zeilen.
// Ein mehrzeiliger Block (z. B. Codeblock) wird deshalb immer als Ganzes
// hinzugefügt bzw. entfernt. Liegt der Block innerhalb eines bestehenden
// Auswahlbereichs, wird genau dieser Block aus dem Bereich herausgeschnitten.
function toggleBlockLineRange(ranges, first, last) {
  const blockFirst = Math.min(first, last);
  const blockLast = Math.max(first, last);
  const result = [];
  let covered = false;

  for (const [rangeFirst, rangeLast] of ranges) {
    if (blockFirst >= rangeFirst && blockLast <= rangeLast) {
      covered = true;
      if (rangeFirst < blockFirst) result.push([rangeFirst, blockFirst - 1]);
      if (blockLast < rangeLast) result.push([blockLast + 1, rangeLast]);
    } else {
      result.push([rangeFirst, rangeLast]);
    }
  }

  if (!covered) result.push([blockFirst, blockLast]);

  result.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of result) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], range[1]);
    } else {
      merged.push(range.slice());
    }
  }
  return merged;
}

function blockLineRange(view, line) {
  const block = markdownBlockRange(view, line);
  return block ? [block.first, block.last] : [line, line];
}

// Ein eigenständiger generischer Datei-Embed (z. B. ZIP) ist logisch ein
// normaler LMS-Block, besitzt aber nicht dieselbe stabile visuelle Darstellung
// wie Bild/PDF. Für die Cmd-Mehrfachauswahl ist deshalb entscheidend, welcher
// Block gerade als ZWEITER hinzugefügt wird. Diese Prüfung erkennt genau solche
// Datei-Embeds, ohne Bilder oder PDFs in diesen Sonderpfad einzubeziehen.
function isGenericFileEmbedTarget(view, target) {
  const lineNumber = Number.isInteger(target?.logicalLine)
    ? target.logicalLine
    : (Number.isInteger(target?.first) ? target.first : target?.line);
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > view.state.doc.lines) return false;

  const text = view.state.doc.line(lineNumber).text.trim();
  if (lmsGridImageSource(text)) return false;
  const wiki = text.match(/^!\[\[([^\]\n]+)\]\]$/);
  const md = text.match(/^!\[[^\]\n]*\]\(([^)\n]+)\)$/);
  const rawTarget = wiki ? wiki[1].split('|')[0].split('#')[0].trim()
    : md ? md[1].split(/[?#]/, 1)[0].trim() : '';
  if (!rawTarget) return false;

  if (/\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|ico|heic|heif)$/i.test(rawTarget)) return false;
  if (/\.pdf$/i.test(rawTarget)) return false;
  return true;
}



function exactRangeSelected(view, from, to) {
  return view.state.selection.ranges.some(range => range.from === from && range.to === to);
}

function toggleExactSelection(view, from, to, dispatch = spec => view.dispatch(spec)) {
  const ranges = view.state.selection.ranges.filter(range => !range.empty);
  const existingIndex = ranges.findIndex(range => range.from === from && range.to === to);

  let next;
  if (existingIndex >= 0) {
    next = ranges.filter((_, index) => index !== existingIndex);
  } else {
    next = [...ranges, EditorSelection.range(from, to)];
  }

  if (!next.length) {
    dispatch({
      selection: EditorSelection.cursor(from),
      scrollIntoView: false,
      userEvent: 'select.pointer'
    });
    return;
  }

  next.sort((a, b) => a.from - b.from || a.to - b.to);
  dispatch({
    selection: EditorSelection.create(next, next.length - 1),
    scrollIntoView: false,
    userEvent: 'select.pointer'
  });
}


// Keep a separately editable EOF line after a final Callout.  A single
// trailing newline produces only the *required structural separator* there;
// without a second one the user has no independent final blank to select.
// Inspect only the trailing quoted lines rather than scanning the whole note
// on every keystroke. Ordinary documents retain the previous one-newline rule.
function lmsEndsWithCallout(doc) {
  let n = doc.lines;
  while (n > 1 && doc.line(n).text === '') n--;
  for (; n >= 1 && /^\s*>/.test(doc.line(n).text); n--) {
    if (parseLmsCalloutMarker(doc.line(n).text)) return true;
  }
  return false;
}

function finalNewlineChanges(view) {
  if (!lmsPluginSettings.finalNewline) return [];
  const doc = view.state.doc;
  // A new, empty note must stay empty so Default Template and other plugins
  // can initialize it. Even during local editing, never create content solely
  // for an empty note. Opening or receiving a document does not invoke this.
  if (doc.length === 0) return [];
  const tail = doc.sliceString(Math.max(0, doc.length - 2), doc.length);
  const trailingBreaks = (tail.match(/\n+$/)?.[0] || '').length;
  const requiredBreaks = lmsEndsWithCallout(doc) ? 2 : 1;
  if (trailingBreaks >= requiredBreaks) return [];
  // Whitespace alone is not note content either (e.g. an initial blank line
  // supplied by Obsidian or a second plugin). Scan backwards only when an EOF
  // edit would otherwise be necessary, avoiding a full-document string copy.
  let hasContent = false;
  for (let lineNumber = doc.lines; lineNumber >= 1; lineNumber--) {
    if (doc.line(lineNumber).text.trim()) { hasContent = true; break; }
  }
  return hasContent
    ? [{ from: doc.length, insert: "\n".repeat(requiredBreaks - trailingBreaks) }]
    : [];
}


function findOverlayHost(view) {
  if (document.body.classList.contains("is-mobile")) return view.dom;
  // Bei Editoren innerhalb eines Obsidian-Modals muss das Overlay innerhalb
  // desselben Modal-Containers liegen. Sonst befindet es sich außerhalb des
  // Modal-Stacking-Contexts und kann dort entweder nicht bedient werden oder
  // nur hinter dem Modal liegen.
  //
  // Wir prüfen bewusst keine plugin-spezifischen Klassen. Ein normales
  // Obsidian-Modal wird über .modal-container bzw. .modal repräsentiert.
  return view.dom.closest(".modal-container, .modal") || document.body;
}

// Nur die Geometrie der linken Mausfläche ist an dieses Notizfenster gebunden.
// Der Overlay-Host (Body bzw. Modal) und die übrigen LMS-Marker bleiben gleich.
function findOverlayBoundary(view) {
  return view.dom.closest(".view-content, .modal, .modal-container, .workspace-leaf") || view.dom;
}

let lmsPluginApp = null;
let lmsPluginInstance = null;

let lmsPluginSettings = {
  autoScroll: DEFAULT_AUTO_SCROLL,
  scrollZone: DEFAULT_SCROLL_ZONE,
  scrollSpeed: DEFAULT_SCROLL_SPEED
};

// 0.18.280: Reine CodeMirror-Zeilendekoration für erforderliche ÄUSSERE
// Markdown-Trennzeilen. Vorhandene Semantik aus lmsStructuralBlockIndex()
// verwenden; weder Text noch Auswahl-/Drag-Logik oder DOM-Reihenfolge ändern.
// Zusätzliche, vom Benutzer angelegte Leerzeilen bleiben normal hoch.
// Quoted `>`-Zeilen in gerenderten Callouts sind absichtlich ausgenommen:
// Obsidian bildet sie nicht zuverlässig auf eigenständige .cm-line-Knoten ab.
// Visual-only image boundary index. Images deliberately stay OUT of
// lmsStructuralBlockIndex(): that index also controls Markdown rewriting,
// block insertions and guarded deletion. Only existing blank source lines
// next to real standalone images receive the compact line decoration.
function lmsStandaloneImageSeparatorLines(doc) {
  const images = new Set();
  let fence = null;
  let frontmatter = doc.line(1).text.trim() === '---';
  let htmlComment = false;
  let rawTag = null;
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const trimmed = text.trim();
    if (frontmatter) {
      if (n > 1 && (trimmed === '---' || trimmed === '...')) frontmatter = false;
      continue;
    }
    if (fence) {
      if (lmsImageFenceEnd(text, fence)) fence = null;
      continue;
    }
    if (htmlComment) {
      if (text.includes('-->')) htmlComment = false;
      continue;
    }
    if (rawTag) {
      if (new RegExp('</' + rawTag + '\\s*>', 'i').test(text)) rawTag = null;
      continue;
    }
    const opening = lmsImageFenceStart(text);
    if (opening) { fence = opening; continue; }
    if (text.includes('<!--') && !text.slice(text.indexOf('<!--') + 4).includes('-->')) {
      htmlComment = true;
      continue;
    }
    const rawStart = /^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(text);
    if (rawStart && !new RegExp('</' + rawStart[1] + '\\s*>', 'i').test(text)) {
      rawTag = rawStart[1];
      continue;
    }
    // A callout/gallery image has a `>` source prefix. Its outside blank
    // is already covered by the existing structural callout handling.
    // Never decorate indented literal code or a line with mixed text.
    if (/^(?: {4}|\t| {0,3}>)/.test(text)) continue;
    if (isStandaloneImageEmbed(text)) images.add(n);
  }
  return images;
}

// 0.19.62 – Visual-only boundaries of complete native Markdown tables.
// Reuse the same conservative parser as the LMS table editor. Do NOT add
// tables to lmsStructuralBlockIndex(): that index also controls mutations.
// Only already-existing blank lines next to a validated table get decorated.
const lmsTableBoundaryCache = new WeakMap();
function lmsStandaloneTableSeparatorBoundaries(doc) {
  const empty = { starts: new Set(), ends: new Set() };
  if (!doc?.lines || doc.lines < 2) return empty;
  const cached = lmsTableBoundaryCache.get(doc);
  if (cached) return cached;
  const starts = new Set(), ends = new Set();
  let fence = null;
  let frontmatter = doc.line(1).text.trim() === '---';
  let htmlComment = false;
  let rawTag = null;
  for (let n = 1; n < doc.lines; n++) {
    const text = doc.line(n).text;
    const trimmed = text.trim();
    if (frontmatter) {
      if (n > 1 && (trimmed === '---' || trimmed === '...')) frontmatter = false;
      continue;
    }
    if (fence) {
      if (lmsImageFenceEnd(text, fence)) fence = null;
      continue;
    }
    if (htmlComment) {
      if (text.includes('-->')) htmlComment = false;
      continue;
    }
    if (rawTag) {
      if (new RegExp('</' + rawTag + '\\s*>', 'i').test(text)) rawTag = null;
      continue;
    }
    const opening = lmsImageFenceStart(text);
    if (opening) { fence = opening; continue; }
    if (text.includes('<!--') && !text.slice(text.indexOf('<!--') + 4).includes('-->')) {
      htmlComment = true;
      continue;
    }
    const rawStart = /^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(text);
    if (rawStart && !new RegExp('</' + rawStart[1] + '\\s*>', 'i').test(text)) {
      rawTag = rawStart[1];
      continue;
    }
    // No indented code, quoted callouts, non-tabular prose, or single pipe row.
    if (/^(?: {4}|\t| {0,3}>)/.test(text)) continue;
    if (!text.includes('|') || !doc.line(n + 1).text.includes('-')) continue;
    const header = lmsTableSplitRow(text);
    const delimiter = lmsTableSplitRow(doc.line(n + 1).text);
    if (!header || !delimiter || delimiter.length !== header.length ||
        !lmsTableDelimiter(delimiter)) continue;
    // If a malformed continuation follows, the native table editor also
    // rejects the candidate. The visual treatment must be equally conservative.
    const table = lmsTableAtLine(doc, n);
    if (!table || table.first !== n) continue;
    starts.add(table.first);
    ends.add(table.last);
    n = table.last;
  }
  const bounds = { starts, ends };
  lmsTableBoundaryCache.set(doc, bounds);
  return bounds;
}

const lmsOuterSeparatorCache = new WeakMap();
function lmsRequiredOuterSeparatorPositions(doc) {
  if (doc.lines < 2) return [];
  const cached = lmsOuterSeparatorCache.get(doc);
  if (cached) return cached;
  const { starts, ends, blocks } = lmsStructuralBlockIndex({ state: { doc } });
  const calloutEnds = new Set(blocks.filter(block => block.kind === 'callout').map(block => block.last));
  const imageLines = lmsStandaloneImageSeparatorLines(doc);
  const tableBounds = lmsStandaloneTableSeparatorBoundaries(doc);
  const positions = [];
  for (let n = 1; n <= doc.lines;) {
    if (doc.line(n).text.trim()) { n++; continue; }
    const first = n;
    while (n < doc.lines && !doc.line(n + 1).text.trim()) n++;
    const last = n;
    const leftStructural = first > 1 && ends.has(first - 1);
    const rightStructural = last < doc.lines && starts.has(last + 1);
    const leftImage = first > 1 && imageLines.has(first - 1);
    const rightImage = last < doc.lines && imageLines.has(last + 1);
    const leftTable = first > 1 && tableBounds.ends.has(first - 1);
    const rightTable = last < doc.lines && tableBounds.starts.has(last + 1);
    // Existing priority for structural separators remains unchanged; image
    // adjacency only marks a real, already existing blank line as compact.
    // Dieselbe Priorität wie isRequiredLmsSelectionSeparatorLine():
    // die erste Leerzeile NACH einem Strukturblock, andernfalls die letzte
    // Leerzeile VOR dem nächsten Strukturblock.
    const required = leftStructural || leftImage || leftTable ? first :
      (rightStructural || rightImage || rightTable ? last : null);
    // 0.19.3: Auch eine EINZIGE abschließende Leerzeile direkt hinter
    // einem Callout kompakt anzeigen. Andere Sonderblöcke am Dokumentende
    // bleiben unverändert; zusätzliche EOF-Leerzeilen behalten ihre Höhe.
    const finalLineOnly = first === doc.lines;
    if (required != null && (!finalLineOnly ||
        (leftStructural && calloutEnds.has(first - 1)))) {
      positions.push(doc.line(required).from);
    }
    n++;
  }
  lmsOuterSeparatorCache.set(doc, positions);
  return positions;
}

// HTML table-format comments are useful, portable Markdown metadata, but
// their literal source must not remain visible as an extra block in Live
// Preview. Mark ONLY a strictly recognized marker belonging to a validated
// table. This remains a visual CodeMirror decoration: no source is rewritten
// and Reading View / Source Mode retain their native behavior.
function lmsRequiredOuterSeparatorDecorations(doc) {
  const positions = lmsRequiredOuterSeparatorPositions(doc);
  const compact = Decoration.line({ attributes: { class: "lms-required-separator-compact" } });
  const metadata = Decoration.line({ attributes: { class: "lms-table-format-metadata-line" } });
  const listSeparator = Decoration.line({ attributes: { class: 'lms-list-separator' } });
  const ranges = positions.map(pos => compact.range(pos));
  for (const pos of lmsListTree(doc).separators) ranges.push(listSeparator.range(pos));
  for (const first of lmsStandaloneTableSeparatorBoundaries(doc).starts) {
    const fmt = lmsTableFormat(doc, {first});
    if (fmt.metaLine != null) ranges.push(metadata.range(doc.line(fmt.metaLine).from));
  }
  return ranges.length ? Decoration.set(ranges, true) : Decoration.none;
}

// StateField statt nachträglicher DOM-Manipulation: CodeMirror erhält die
// Dekoration vor dem Layout und kann die veränderte Zeilenhöhe selbst messen.
const lmsRequiredOuterSeparatorField = StateField.define({
  create(state) { return lmsRequiredOuterSeparatorDecorations(state.doc); },
  update(value, transaction) {
    return transaction.docChanged
      ? lmsRequiredOuterSeparatorDecorations(transaction.state.doc)
      : value;
  },
  provide(field) { return EditorView.decorations.from(field); }
});

// Only local editing may normalize Markdown. Opening, reloading a file,
// remote changes and history playback must preserve the exact received bytes.
function lmsMayNormalizeTransaction(tr) {
  return tr.docChanged && tr.annotation(Transaction.remote)!==true &&
    !tr.isUserEvent('input.lms-pdf-width') &&
    ['input','delete','move'].some(event=>tr.isUserEvent(event));
}

const lmsListSeparatorAtom = Decoration.mark({});
const lmsListSeparatorAtomicRanges = EditorView.atomicRanges.of(view => {
  if (!lmsLivePreviewState(view.state)) return Decoration.none;
  const { doc } = view.state;
  const ranges = lmsListTree(doc).separators.map(pos =>
    lmsListSeparatorAtom.range(pos - 1, Math.min(doc.length, doc.lineAt(pos).to + 1)));
  return ranges.length ? Decoration.set(ranges) : Decoration.none;
});

function lmsProtectListSeparators(tr) {
  if (!lmsMayNormalizeTransaction(tr) || !lmsLivePreviewState(tr.startState)) return tr;
  const { doc } = tr.startState;
  const separators = lmsListTree(doc).separators;
  if (!separators.length) return tr;
  const blanks = [];

  for (const pos of separators) {
    const mapped = tr.changes.mapPos(pos, 1);
    const line = tr.newDoc.lineAt(mapped);
    if (line.from !== mapped || line.text !== LMS_LIST_SEPARATOR) {
      // Replacing surrounding note content can remove the boundary along
      // with it. Editing the hidden comment by itself is never permitted.
      const end = pos + LMS_LIST_SEPARATOR.length;
      const selectedWithText = tr.startState.selection.ranges.some(({ from, to }) =>
        from <= pos && to >= end && (doc.sliceString(from, pos).trim() || doc.sliceString(end, to).trim()));
      if (!selectedWithText) return [];
      continue;
    }
    if (line.number > 1 && !tr.newDoc.line(line.number - 1).text.trim()) continue;
    // The blank above the comment is part of the Markdown list boundary.
    // Preserve text typed there by restoring a blank after the new text.
    if (!tr.isUserEvent('input')) return [];
    blanks.push({ from: mapped, insert: '\n' });
  }
  if (!blanks.length) return tr;
  const changes = ChangeSet.of(blanks, tr.newDoc.length);
  return [tr, { changes, selection: tr.newSelection.map(changes, -1), sequential: true }];
}

// Limit cleanup to edited headings and use Obsidian's parser so examples,
// comments and frontmatter retain literal Markdown markers.
function lmsNormalizeHeadingBold(tr) {
  if (!lmsMayNormalizeTransaction(tr)) return tr;
  const { newDoc: doc } = tr;
  const candidates = new Map();
  tr.changes.iterChangedRanges((_fromA, _toA, from, to) => {
    const first = doc.lineAt(from).number;
    const endLine = doc.lineAt(to);
    const last = endLine.number - Number(to > from && endLine.from === to);
    const underline = /^ {0,3}(?:=+|-+)[ \t]*$/.test(doc.line(first).text);
    for (let n = Math.max(1, first - Number(underline)); n <= last; n++) {
      const line = doc.line(n);
      const delimiters = /(?<![\\*])\*{2,3}(?!\*)/.test(line.text) &&
        /\S(\*{2,3})(?:[ \t]+#+)?[ \t]*$/.exec(line.text);
      if (delimiters) candidates.set(n, { line, end: line.from + delimiters.index + 1 });
    }
  });
  if (!candidates.size) return tr;

  let upto = 0;
  for (const { line } of candidates.values()) {
    // Setext headings are identified by the following line.
    upto = Math.max(upto, doc.line(Math.min(doc.lines, line.number + 1)).to);
  }
  const tree = ensureSyntaxTree(tr.state, upto, 50);
  if (!tree) return tr;
  const changes = [];
  for (const { line, end } of candidates.values()) {
    let headerEnd = line.from;
    let opening = null;
    let closing = null;
    tree.iterate({
      from: line.from,
      to: line.to,
      enter(node) {
        const tags = node.name.split('_');
        if (tags.includes('formatting-header') && !opening) headerEnd = node.to;
        if (!tags.includes('header') || !tags.includes('formatting-strong')) return;
        if (tags.includes('formatting-strong-end')) {
          if (opening && !closing) closing = { from: node.from, to: node.to };
        } else if (!opening) {
          opening = { from: node.from, to: node.to };
        }
      }
    });
    if (!opening || closing?.from !== end ||
        doc.sliceString(headerEnd, opening.from).trim()) continue;
    const marker = doc.sliceString(opening.from, opening.to);
    if (!/^\*{2,3}$/.test(marker) || doc.sliceString(closing.from, closing.to) !== marker) continue;
    // Unwrapping should never make literal trailing hashes into an ATX closing marker.
    if (marker.length === 2 && headerEnd > line.from &&
        /(?:^|[ \t])#+$/.test(doc.sliceString(opening.to, closing.from))) continue;
    changes.push({ from: opening.from, to: opening.from + 2 }, { from: closing.to - 2, to: closing.to });
  }
  if (!changes.length) return tr;
  changes.sort((a, b) => a.from - b.from);
  return [tr, { changes, sequential: true }];
}

// Native table cells inherit editor extensions while their host is still
// detached from the table. Recognize that host before creating note gutters;
// screen coordinates and the active editor cannot identify an inline surface.
function lmsInlineEditor(view) {
  const host=view?.dom?.parentElement;
  return Boolean(host && (host.matches('.cm-s-obsidian.mod-cm6:not(.markdown-source-view)') ||
    host.closest('.cm-editor')));
}

const editorExtension = [
  // CodeMirror rewrites editor classes on focus/mode changes. Publish the
  // mobile containing-block class through its supported attribute facet.
  EditorView.editorAttributes.of(view=>view.dom.ownerDocument.body.classList.contains('is-mobile')
    ? {class:'lms-mobile-surface-owner'} : {}),
  // Highest priority runs after the existing normalization filters. Avoid
  // putting the caret into a rendered media source even for native arrows.
  Prec.highest(EditorState.transactionFilter.of(lmsRenderedMediaTransaction)),
  Prec.highest(EditorState.transactionFilter.of(lmsHeadingBackspaceTransaction)),
  Prec.highest(EditorState.transactionFilter.of(lmsRetainDashRuleSeparator)),
  Prec.highest(EditorState.transactionFilter.of(lmsProtectListSeparators)),
  lmsListSeparatorAtomicRanges,
  lmsInlineWeblinkMetadata,
  lmsCalloutEditingField,
  EditorState.transactionFilter.of(lmsNormalizeHeadingBold),
  lmsRequiredOuterSeparatorField,
  // Erlaubt mehrere voneinander getrennte Auswahlbereiche. Das ist die
  // technische Voraussetzung für Command-Klick auf mehrere einzelne Zeilen.
  // CodeMirror dokumentiert diese Facet ausdrücklich als Voraussetzung für
  // Mehrfachauswahlen.
  EditorState.allowMultipleSelections.of(true),

  // Inline-Bilder werden auf Transaktionsebene in eigene Markdown-Zeilen
  // normalisiert. Dadurch entsteht kein nachträglicher DOM-/Cursor-Sprung: 
  // der vom Benutzer eingegebene Text und die daraus entstehende Trennung
  // werden als EINE CodeMirror-Transaktion angewendet.
  EditorState.transactionFilter.of(tr => {
    if (!lmsMayNormalizeTransaction(tr)) return tr;
    const changes = inlineImageNormalizationChanges({ state: { doc: tr.newDoc } });
    if (!changes.length) return tr;

    try {
      const normalization = ChangeSet.of(changes, tr.newDoc.length);
      const composed = tr.changes.compose(normalization);
      return {
        changes: composed,
        selection: tr.newSelection.map(normalization),
        effects: tr.effects,
        scrollIntoView: tr.scrollIntoView,
        userEvent: tr.annotation(Transaction.userEvent)
      };
    } catch (_) {
      return tr;
    }
  }),

  // Insert actual empty Markdown lines around the four structural block types. This is a
  // textual invariant, never a visual margin or an overlay offset. Map the
  // current selection through the same atomic transaction (including moves).
  EditorState.transactionFilter.of(tr => {
    if (!lmsMayNormalizeTransaction(tr)) return tr;
    if(editorLivePreviewField && tr.state.field(editorLivePreviewField,false)===false)return tr;
    const changes = pdfBlankLineNormalizationChanges({ state: { doc: tr.newDoc } });
    if (!changes.length) return tr;
    try {
      const normalization = ChangeSet.of(changes, tr.newDoc.length);
      return {
        changes: tr.changes.compose(normalization),
        selection: tr.newSelection.map(normalization),
        effects: tr.effects,
        scrollIntoView: tr.scrollIntoView,
        userEvent: tr.annotation(Transaction.userEvent)
      };
    } catch (_) {
      return tr;
    }
  }),

  EditorState.transactionFilter.of(tr => {
    if (!lmsMayNormalizeTransaction(tr) || !lmsPluginSettings.finalNewline) return tr;
    const changes = finalNewlineChanges({ state: { doc: tr.newDoc } });
    if (!changes.length) return tr;

    try {
      const normalization = ChangeSet.of(changes, tr.newDoc.length);
      const composed = tr.changes.compose(normalization);
      return {
        changes: composed,
        selection: tr.newSelection.map(normalization),
        effects: tr.effects,
        scrollIntoView: tr.scrollIntoView,
        userEvent: tr.annotation(Transaction.userEvent)
      };
    } catch (_) {
      return tr;
    }
  }),

  ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.inlineEditor = lmsInlineEditor(view);
    if (this.inlineEditor) return;

    // Opening a view is read-only. Normalize only in explicitly local edit
    // transactions above, never as an editor-startup migration.

    this.drag = null;
    this.pendingMove = null;
    this.moveDrag = null;
    // Shift + Ziehen ist eine reine Bereichsauswahl und bleibt bewusst vom
    // Verschiebezustand getrennt. Dadurch kann diese Geste niemals einen Move starten.
    this.shiftDrag = null;
    this.shiftPending = null;
    this.dropIndicator = document.createElement("div");
    this.dropIndicator.className = "lms-drop-indicator";
    this.dropIndicator.style.display = "none";
    this.dropIndicator.setAttribute("aria-hidden", "true");
    this.view.dom.appendChild(this.dropIndicator);
    // Distinct from the LMS block-move dropIndicator: no pointer handling,
    // no document edits, and no interference with Obsidian's file importer.
    this.externalImageDropMarker = document.createElement('div');
    this.externalImageDropMarker.className = 'lms-external-image-drop-marker';
    this.externalImageDropMarker.setAttribute('aria-hidden', 'true');
    this.gridDrag = null;
    this.gridDragDrop = null;
    this.gridExternalDrop = null;
    this.gridExternalImportPending = false;
    this.gridDragLine = document.createElement('div');
    this.gridDragLine.className = 'lms-grid-drag-insert-line';
    this.gridDragLine.style.display = 'none';
    this.gridDragLine.setAttribute('aria-hidden', 'true');
    this.imageGridPointer=lmsInstallImageGridPointer(this.view.dom,event=>this.lmsPointerImageGridContext(event));
    this.externalImageDropMarker.style.display = 'none';
    this.externalImageDropMarker.style.pointerEvents = 'none';
    // Attach only on the first valid external image drag. Keeping this fixed
    // marker detached during normal navigation avoids a body-level DOM
    // insertion/removal for every CodeMirror view lifecycle.

    // Merkt sich die Zeile, die als Startpunkt für eine Shift-Bereichsauswahl dient.
    // Beispiel: Klick auf Zeile 5, danach Shift-Klick auf Zeile 10 -> Zeilen 5-10.
    this.selectionModeLivePreview = this.isLivePreview();
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.internalSelectionUpdate = false;
    this.inlineImageNormalizationPending = false;
    this.lmsSelectionSnapshot = null;
    this.lmsVirtualSelectionActive = false;
    // JS-only bridge for VN. A getter reflects the actual LMS selection even
    // if CodeMirror replaces its selection layer or Obsidian moves focus.
    // No DOM attribute/class is changed, so this cannot trigger a reflow.
    Object.defineProperty(this.view.dom, '__lmsVirtualBlockSelection', {
      configurable: true,
      get: () => Boolean(!this.lmsViewDestroyed && this.marginSelectionActive &&
        this.lmsSelectionSnapshot?.length)
    });
    // Rein virtuelle LMS-Auswahl einer Leerzeile. Dabei bleibt CodeMirror
    // bewusst bei einem Cursor, damit Live Preview keinen benachbarten Block
    // wegen eines ausgewählten Zeilenumbruchs in den Markdown-Modus setzt.
    this.virtualEmptySelectionLine = null;
    this.hoverLine = null;
    this.hoverEl = null;
    this.hoverMediaEl = null;
    this.hoverMarker = document.createElement("div");
    this.headingMarkupHiddenWrappers = [];
    this.selectedHoverTarget = null;
    this.selectionMarkers = [];
    this.selectedPdfElements = new Map();
    // Eigener Host für Auswahlrahmen innerhalb des scrollenden CodeMirror-Bereichs.
    // Dadurch scrollen die Auswahlrahmen nativ mit dem Editor und müssen beim
    // normalen Scrollen nicht per JavaScript nachgeführt werden.
    this.selectionMarkerHost = document.createElement("div");
    this.selectionMarkerHost.className = "lms-selection-marker-host";
    this.selectionMarkerHost.setAttribute("aria-hidden", "true");
    // The multi-selection marker host is attached on first use, not for every
    // editor view. An unused host remains detached and is discarded on destroy.

    // Beobachtet gezielt je einen repräsentativen Editor-Abschnitt pro ausgewähltem
    // Block. Dadurch kann eine echte Größenänderung (z. B. H4 → H1) den
    // Auswahlrahmen aktualisieren, ohne beim normalen Scrollen Arbeit zu erzeugen.
    // Wichtig: Die beobachteten Elemente werden nur bei einer tatsächlichen
    // Änderung der Auswahl synchronisiert. Ein Resize-Callback baut den Observer
    // nicht erneut auf; dadurch entsteht keine ResizeObserver-Rückkopplung.
    this.selectionResizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (!this.marginSelectionActive || this.selectionResizeFrame != null) return;
          this.selectionResizeFrame = requestAnimationFrame(() => {
            this.selectionResizeFrame = null;
            if (this.marginSelectionActive) this.refreshSelectedMarker();
          });
        })
      : null;
    this.selectionResizeElements = new Set();
    this.selectionResizeFrame = null;
    this.selectionVisualRefreshFrame = null;
    this.hoverMarker.className = "lms-hover-marker";
    this.hoverMarker.setAttribute("aria-hidden", "true");
    this.hoverMarker.style.display = "none";
    this.overlay = document.createElement("div");
    this.overlay.className = CLASS;
    this.overlay.setAttribute("aria-hidden", "true");
    // Read-only, editor-local DOM bridge for optional consumers such as VN.
    // Unlike a dataset ID or screen coordinates this identifies the exact
    // CodeMirror EditorView, even when Obsidian moves the editor into a modal.
    // No exposed API, dependency, CSS attribute or geometry read is required.
    Object.defineProperty(this.overlay, '__lmsOwnerEditorDom', {
      configurable: true, value: view.dom
    });
    Object.defineProperty(this.hoverMarker, '__lmsOwnerEditorDom', {
      configurable: true, value: view.dom
    });

    // Zwei rein visuelle Scroll-Indikatoren. Sie sitzen ausschließlich am
    // oberen bzw. unteren Ende der Mausfläche. Ihre Sichtbarkeit wird anhand
    // des tatsächlichen Scrollzustands des Editors laufend aktualisiert.
    // pointer-events: none im CSS stellt sicher, dass sie niemals die
    // Auswahl- oder Drag-Interaktion der Mausfläche beeinflussen.
    this.scrollUpIndicator = document.createElement("div");
    this.scrollUpIndicator.className = "lms-scroll-indicator lms-scroll-indicator-up";
    this.scrollUpIndicator.textContent = "↑";
    this.scrollUpIndicator.setAttribute("aria-hidden", "true");

    this.scrollDownIndicator = document.createElement("div");
    this.scrollDownIndicator.className = "lms-scroll-indicator lms-scroll-indicator-down";
    this.scrollDownIndicator.textContent = "↓";
    this.scrollDownIndicator.setAttribute("aria-hidden", "true");

    this.overlay.appendChild(this.scrollUpIndicator);
    this.overlay.appendChild(this.scrollDownIndicator);

    this.mobileSurface = document.body.classList.contains("is-mobile");
    this.overlayHost = findOverlayHost(view);
    this.overlayHost.appendChild(this.overlay);
    this.overlayBoundary = findOverlayBoundary(view);
    // Nur falls die linke Editor-Randzone bei schmalen Fenstern zu klein ist:
    // temporären, auf DIESEN Editor beschränkten Innenabstand verwalten.
    // Vorhandene Inline-Styles werden beim Zurücksetzen exakt wiederhergestellt.
    this.overlayGutterApplied = 0;
    this.overlayGutterOriginalValue = "";
    this.overlayGutterOriginalPriority = "";
    // Cache only the geometry which determines the fixed margin overlay.
    // The former unconditional padding reset forced a layout on every CM update.
    this.overlayPositionGeometry = null;
    this.overlayPositionFrame = null;
    this.scheduleOverlayPositionUpdate = this.scheduleOverlayPositionUpdate.bind(this);

    // Der Hover-Rahmen muss nach der Mausfläche im DOM liegen. Beide haben
    // bewusst dieselbe Layer-Höhe (49); dadurch bleibt der Hover-Rahmen auch
    // bei aktiver LMS-Auswahl sichtbar, ohne über Obsidian-Modals zu liegen.
    document.body.appendChild(this.hoverMarker);

    this.updatePosition = this.updatePosition.bind(this);
    this.onMouseDown = this.onMouseDown.bind(this);
    this.onMouseMove = this.onMouseMove.bind(this);
    this.onExternalImageDragOver = this.onExternalImageDragOver.bind(this);
    this.onExternalImageDragLeave = this.onExternalImageDragLeave.bind(this);
    this.hideExternalImageDropMarker = this.hideExternalImageDropMarker.bind(this);
    this.onMouseUp = this.onMouseUp.bind(this);
    this.clearHover = this.clearHover.bind(this);
    this.onMouseLeave = this.onMouseLeave.bind(this);
    this.onContextMenu = this.onContextMenu.bind(this);
    this.onExternalImageDrop = this.onExternalImageDrop.bind(this);
    this.onStandaloneImageDragStart = this.onStandaloneImageDragStart.bind(this);
    this.onGridDragOver = this.onGridDragOver.bind(this);
    this.onGridDrop = this.onGridDrop.bind(this);
    this.onGridDragEnd = this.onGridDragEnd.bind(this);
    this.onGridExternalDragOver = this.onGridExternalDragOver.bind(this);
    this.onGridExternalDrop = this.onGridExternalDrop.bind(this);
    this.onGridExternalDragLeave = this.onGridExternalDragLeave.bind(this);
    this.hideGridExternalDropMarker = this.hideGridExternalDropMarker.bind(this);
    this.onWheel = this.onWheel.bind(this);
    this.onSettingsChanged = this.onSettingsChanged.bind(this);
    this.onScroll = this.onScroll.bind(this);
    this.refreshHoverLoop = this.refreshHoverLoop.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onPaste = this.onPaste.bind(this);
    this.onBeforeInput = this.onBeforeInput.bind(this);
    this.onDocumentMouseDown = this.onDocumentMouseDown.bind(this);
    this.onOrdinaryCalloutMouseDown = this.onOrdinaryCalloutMouseDown.bind(this);
    this.onOrdinaryCalloutClick = this.onOrdinaryCalloutClick.bind(this);
    this.onGalleryContextMenu = this.onGalleryContextMenu.bind(this);
    this.onGalleryImageClick = this.onGalleryImageClick.bind(this);
    this.onGalleryImageMouseDown = this.onGalleryImageMouseDown.bind(this);
    this.onStandaloneImageModifierMouseDown = this.onStandaloneImageModifierMouseDown.bind(this);
    this.onStandaloneImageModifierClick = this.onStandaloneImageModifierClick.bind(this);
    this.onStandaloneImageContextMenu = this.onStandaloneImageContextMenu.bind(this);
    // A one-line CodeMirror/DOM mismatch may need a caret correction, but
    // never cancel mousedown: it is required to start native text dragging.
    this.pendingNativeCaretCorrection = null;
    this.pendingCalloutContinue = null;
    this.lmsViewDestroyed = false;
    this.pdfWidths=new lmsPdfWidth.LiveWidths(this.view,lmsLivePreviewState);
    requestAnimationFrame(()=>{ if (this.view?.dom?.isConnected) {
      lmsTableFormatLive(this.view); lmsStyleRenderedGrids(this.view.dom);
    } });
    this.contextMenuOpen = false;

    // Eigenständiger Auto-Scroll-Timer. Wir verwenden bewusst keinen
    // komplizierten Scroll-Container-Fallback, sondern exakt denselben
    // CodeMirror-Scrollcontainer wie beim funktionierenden Mausrad.
    this.autoScrollTimer = null;
    this.autoScrollPointerY = null;
    this.autoScrollDirection = 0;
    this.autoScrollSpeed = 0;
    this.lastMouseX = null;
    this.lastMouseY = null;
    this.hoverRefreshFrame = null;
    this.hoverRefreshActive = false;

    if (this.mobileSurface) {
      // The gutter is a block-move handle, never a second page scroller.
      this.mobilePointer = event => {
        if (event.pointerType !== 'touch' || this.view.state.readOnly) return;
        const mouse=(type,buttons)=>new MouseEvent(type,{bubbles:true,cancelable:true,button:0,buttons,clientX:event.clientX,clientY:event.clientY});
        if (event.type === 'pointerdown') {
          if(this.mobileTouch)return;
          event.preventDefault();event.stopPropagation();
          this.mobileTouch={id:event.pointerId,time:event.timeStamp,x:event.clientX,y:event.clientY,moved:false};
          this.onMouseDown(mouse('mousedown',1));
          this.mobileTouch.doc=this.view.state.doc;
          try{this.overlay.setPointerCapture(event.pointerId);}catch(_){}
          return;
        }
        const start=this.mobileTouch;if(!start||start.id!==event.pointerId)return;
        event.preventDefault();event.stopPropagation();
        if(event.type==='pointercancel'||event.type==='lostpointercapture'||this.view.state.doc!==start.doc){
          this.mobileTouch=null;this.pendingMove=null;this.drag=null;this.cancelMoveDrag();this.stopAutoScroll();return;
        }
        const dx=event.clientX-start.x,dy=event.clientY-start.y;
        if(dx*dx+dy*dy>=25)start.moved=true;
        if(event.type==='pointermove')this.onMouseMove(mouse('mousemove',1));
        if(event.type==='pointerup'){
          this.mobileTouch=null;
          if(!start.moved && !this.moveDrag && event.timeStamp-start.time>=MOBILE_BLOCK_MENU_DELAY){
            // Wait for release: even a long hold may turn into a block drag.
            this.pendingMove=null;
            this.drag=null;
            this.onContextMenu(mouse('contextmenu',0));
          } else this.onMouseUp(mouse('mouseup',0));
          this.stopAutoScroll();
          try{this.overlay.releasePointerCapture(event.pointerId);}catch(_){}
        }
      };
      for (const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']) this.overlay.addEventListener(type,this.mobilePointer);
    }
    this.overlay.addEventListener("mousedown", this.onMouseDown, true);
    this.overlay.addEventListener("contextmenu", this.onContextMenu, true);
    this.overlay.addEventListener("wheel", this.onWheel, { capture: true, passive: false });
    this.overlay.addEventListener("mouseleave", this.onMouseLeave, true);
    document.addEventListener("mousemove", this.onMouseMove, true);
    // Recognize our opaque internal moves before any file-import preview.
    // Real Finder/Yoink transfers immediately continue through their old path.
    this.view.dom.addEventListener('dragover', this.onGridDragOver, true);
    this.view.dom.addEventListener('drop', this.onGridDrop, true);
    this.view.dom.addEventListener('dragover', this.onExternalImageDragOver, true);
    // Runs before the native Obsidian drop handler, only to align its caret
    // with the displayed inter-image gap; it never imports or cancels files.
    this.view.dom.addEventListener('drop', this.onExternalImageDrop, true);
    this.view.dom.addEventListener('dragleave', this.onExternalImageDragLeave, true);
    this.view.dom.addEventListener('dragstart', this.onStandaloneImageDragStart, true);
    document.addEventListener('dragend', this.onGridDragEnd, true);
    window.addEventListener('blur', this.onGridDragEnd);
    // External Finder/Yoink files use a separate target path. Only an actual
    // grid hit is consumed; normal file drops elsewhere remain Obsidian-native.
    this.view.dom.addEventListener('dragover', this.onGridExternalDragOver, true);
    this.view.dom.addEventListener('drop', this.onGridExternalDrop, true);
    this.view.dom.addEventListener('dragleave', this.onGridExternalDragLeave, true);
    document.addEventListener('drop', this.hideGridExternalDropMarker, true);
    document.addEventListener('dragend', this.hideGridExternalDropMarker, true);
    window.addEventListener('blur', this.hideGridExternalDropMarker, true);
    document.addEventListener('drop', this.hideExternalImageDropMarker, true);
    document.addEventListener('dragend', this.hideExternalImageDropMarker, true);
    window.addEventListener('blur', this.hideExternalImageDropMarker, true);
    this.bindKeyDocument();
    this.view.contentDOM.addEventListener("beforeinput", this.onBeforeInput, true);
    this.view.contentDOM.addEventListener("paste", this.onPaste, true);
    // Protect the native rendered thumbnail before CodeMirror receives its
    // mousedown. A later click listener is too late: the source is already shown.
    document.addEventListener('mousedown', this.onStandaloneImageModifierMouseDown, true);
    document.addEventListener('mousedown', this.onGalleryImageMouseDown, true);
    document.addEventListener("mousedown", this.onDocumentMouseDown, true);
    this.view.dom.addEventListener("mousedown", this.onOrdinaryCalloutMouseDown, true);
    this.view.dom.addEventListener("click", this.onOrdinaryCalloutClick, true);
    this.view.contentDOM.addEventListener('contextmenu', this.onGalleryContextMenu, true);
    this.view.contentDOM.addEventListener('contextmenu', this.onStandaloneImageContextMenu, true);
    this.view.contentDOM.addEventListener('click', this.onGalleryImageClick, true);
    document.addEventListener('click', this.onStandaloneImageModifierClick, true);
    document.addEventListener("mouseup", this.onMouseUp, true);
    document.addEventListener("lms-settings-changed", this.onSettingsChanged);
    window.addEventListener("resize", this.scheduleOverlayPositionUpdate, true);
    // Capture scroll events only inside this editor, including nested PDF
    // embeds. The former document-wide listener processed VN's scrolling too;
    // combined with a second listener on scrollDOM it duplicated editor scrolls.
    if (this.view.scrollDOM) {
      this.view.scrollDOM.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
    }
    // Obsidian may be rebuilding thousands of DOM nodes during editor creation.
    // Do not force a synchronous layout from the CM ViewPlugin constructor.
    this.scheduleOverlayPositionUpdate();
    // Pane-Splits und Seitenleisten können sich ändern, ohne dass das
    // Browserfenster ein resize-Event auslöst. Nur die betreffenden
    // Layout-Elemente beobachten; das fixed Overlay liegt außerhalb davon.
    this.overlayResizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(this.scheduleOverlayPositionUpdate) : null;
    if (this.overlayResizeObserver) {
      this.overlayResizeObserver.observe(this.overlayBoundary);
      if (this.view.contentDOM !== this.overlayBoundary) {
        this.overlayResizeObserver.observe(this.view.contentDOM);
      }
      if(this.mobileSurface){
        if(this.view.dom!==this.overlayBoundary)this.overlayResizeObserver.observe(this.view.dom);
        if(this.view.scrollDOM && this.view.scrollDOM!==this.overlayBoundary)
          this.overlayResizeObserver.observe(this.view.scrollDOM);
      }
    }
    // The scheduled initial position update also initializes scroll indicators,
    // after CM has finished its synchronous editor rebuild.
    this.calloutEmptyVisualFrame = null;
    this.calloutEmptyFollowupFrame = null;
    this.scheduleCalloutEmptyVisualRefresh();
  }

  scheduleCalloutEmptyVisualRefresh() {
    if (this.calloutEmptyVisualFrame != null) return;
    this.calloutEmptyVisualFrame = requestAnimationFrame(() => {
      this.calloutEmptyVisualFrame = null;
      if (!this.view.dom.isConnected) return;
      syncCalloutTrailingEmptyVisuals(this.view);
      syncCalloutInteriorEmptyVisuals(this.view);
      // The callout renderer may replace its DOM a frame after CodeMirror's
      // update. One bounded follow-up (no MutationObserver/polling) handles it.
      if (this.calloutEmptyFollowupFrame != null) cancelAnimationFrame(this.calloutEmptyFollowupFrame);
      this.calloutEmptyFollowupFrame = requestAnimationFrame(() => {
        this.calloutEmptyFollowupFrame = null;
        if (this.view.dom.isConnected) {
          syncCalloutTrailingEmptyVisuals(this.view);
          syncCalloutInteriorEmptyVisuals(this.view);
        }
      });
    });
  }

  isLivePreview() {
    // Source Mode must remain the native editable CodeMirror document.
    // LMS-specific rendered-embed hit testing belongs exclusively to Live Preview.
    const root = this.view?.dom?.closest('.markdown-source-view');
    return !!root?.classList.contains('is-live-preview');
  }

  releaseBlockSelectionForNativeEditor() {
    // Clear the gutter selection without changing the native cursor or text.
    if (!this.marginSelectionActive && !this.lmsVirtualSelectionActive) return;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.lmsSelectionSnapshot = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.shiftPending = null;
    if (this.shiftDrag) this.stopAutoScroll();
    this.shiftDrag = null;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.drag = null;
    this.pendingMove = null;
    this.moveDrag = null;
    this.setImageCaretSuppressed(false);
    this.setSelectionVisualActive(false);
    this.syncSelectedEmbedSourceVisibility();
    this.syncSelectedEmbedSelectionLayer();
    this.clearHover();
  }

  onProtectedCalloutSeparator() {
    if (!this.isLivePreview()) return false;
    const editorFocused = !!this.view.hasFocus ||
      (this.view.contentDOM instanceof Element &&
        this.view.contentDOM.contains(document.activeElement));
    if (!editorFocused || this.marginSelectionActive) return false;
    const selection = this.view.state.selection.main;
    if (!selection.empty) return false;
    const doc = this.view.state.doc;
    const line = doc.lineAt(selection.head);
    if (line.text !== '' || line.number <= 1 ||
        !/^\s*>/.test(doc.line(line.number - 1).text)) return false;
    return isCalloutTrailingEmptyLine(this.view, markdownBlockRange(this.view, line.number));
  }

  continueAfterImageGrid(text) {
    const { doc, selection } = this.view.state;
    const separator = doc.lineAt(selection.main.head);
    const grid = calloutLineInfo(this.view, separator.number - 1);
    if (grid?.type !== "LMS-GRID" || grid.last !== separator.number - 1 || this.view.state.readOnly || selection.ranges.length !== 1) return false;
    const next = separator.number < doc.lines ? doc.line(separator.number + 1) : null;
    const from = next?.from ?? doc.length;
    const prefix = next ? "" : "\n";
    const suffix = next?.text.trim() ? "\n\n" : "";
    const insert = prefix + text + suffix;
    this.dispatchSelection({
      changes: insert ? { from, insert } : undefined,
      selection: { anchor: from + prefix.length + text.length },
      scrollIntoView: true,
      userEvent: text ? "input.type" : "select.lms-grid-end"
    });
    return true;
  }
  handleHeadingBackspace(event) {
    if (this.marginSelectionActive || event.isComposing) return false;
    const plan = lmsHeadingBackspacePlan(this.view.state);
    if (!plan) return false;
    event.preventDefault();
    event.stopPropagation();
    this.dispatchSelection({ changes: plan.change, selection: { anchor: plan.cursor },
      scrollIntoView: false, userEvent: 'delete.backward' });
    return true;
  }

  onBeforeInput(event) {
    if (!this.isLivePreview()) return;
    if (event.inputType === 'deleteContentBackward' && this.handleHeadingBackspace(event)) return;
    if(!this.marginSelectionActive && /^delete.*Backward$/.test(String(event.inputType || '')) &&
        lmsBackspaceOnRequiredSeparator(this.view)) {
      event.preventDefault();event.stopPropagation();return;
    }
    // Also cover native deletion paths that may generate beforeinput without
    // a regular Backspace keydown (IME/accessibility). This never intercepts
    // text fields belonging to VN or another editor.
    if (!this.marginSelectionActive &&
        /^delete.*Backward$/.test(String(event.inputType || '')) &&
        lmsBackspaceTouchesAttachedTableFormat(this.view.state.doc, this.view.state.selection.ranges)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!this.onProtectedCalloutSeparator()) return;
    if (event.cancelable && !event.isComposing && (event.inputType === "insertText" && typeof event.data === "string" || event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") && this.continueAfterImageGrid(event.data ?? "")) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // Block keyboard entry, paste and composition at the structural separator.
    // Explicitly inserted normal paragraphs must live AFTER this line.
    if (/^(?:insert|delete)/.test(String(event.inputType || ''))) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  onPaste(event) {
    if (!this.isLivePreview()) return;
    // Preserve the same block boundaries for Cmd+V as for the LMS Paste menu,
    // but only for plain blocks just copied/cut through LMS. All other native
    // paste operations, including images and code editing, remain untouched.
    const text = event.clipboardData?.getData('text/plain');
    if (!text || text !== lmsPlainBlockClipboardText) return;
    if (this.onProtectedCalloutSeparator()) return;
    const ranges = this.view.state.selection.ranges;
    const changes = lmsPlainBlockPasteChanges(this.view, ranges, text);
    if (changes.every(change => change.insert === text)) return;
    event.preventDefault();
    event.stopPropagation();
    const first = changes[0];
    const suffix = !text.endsWith('\n') && first.insert.endsWith('\n') ? 1 : 0;
    const cursor = first.from + first.insert.length - suffix;
    this.dispatchSelection({
      changes,
      selection: EditorSelection.cursor(cursor),
      scrollIntoView: false,
      userEvent: 'input.paste'
    });
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.selectedPdfElements?.clear();
    this.view.focus();
  }

  bindKeyDocument() {
    const doc = this.view.dom.ownerDocument;
    if (doc === this.keyDocument) return;
    this.keyDocument?.removeEventListener('keydown', this.onKeyDown, true);
    this.keyDocument = doc;
    doc.addEventListener('keydown', this.onKeyDown, true);
  }

  onKeyDown(event) {
    // Source keyboard editing remains native. Modifier keys must not clear
    // the anchor for the next gutter click.
    if (!this.isLivePreview()) return;
    // Backspace on a selected LMS block is a virtual selection action. The
    // native CodeMirror editor may deliberately have been blurred (images,
    // PDFs, callouts), so restricting keys to .cm-content or <body> alone
    // breaks the longstanding LMS Delete shortcut. However a title, native
    // Properties field, modal or another editor must NEVER be intercepted.
    const doc = this.view.dom.ownerDocument;
    const keyTarget = event.target;
    const keyElement = keyTarget?.nodeType === 1 ? keyTarget
      : (keyTarget?.nodeType ? keyTarget.parentElement : null);
    const editableSelector = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"], [role="searchbox"]';
    const isForeignEditable = element => {
      const editor = element?.nodeType === 1 ? element.closest(editableSelector) : null;
      return !!editor && editor !== this.view.contentDOM;
    };
    const activeElement = doc.activeElement;
    if (isForeignEditable(keyElement) || isForeignEditable(activeElement)) return;
    // The VN modal hosts THIS registered Markdown CodeMirror editor. A
    // blanket `.modal` rejection used to suppress Backspace on every LMS
    // block selected there. Allow only this editor's own modal; unrelated
    // dialogs, menus, search fields and other modal editors remain protected.
    const ownModal = this.view.dom.closest('.lms-modal-editor-window');
    const keyModal = keyElement?.closest('.modal');
    const activeModal = activeElement?.nodeType === 1 ? activeElement.closest('.modal') : null;
    if ((keyModal && keyModal !== ownModal) ||
        (activeModal && activeModal !== ownModal) ||
        keyElement?.closest('.menu, .suggestion-container') ||
        (activeElement?.nodeType === 1 && activeElement.closest('.menu, .suggestion-container'))) return;
    // With multiple CodeMirror panes, an LMS selection from a different pane
    // must not capture that pane's keystrokes.
    const keyEditor = keyElement?.closest('.cm-editor');
    if (keyEditor && keyEditor !== this.view.dom) return;
    const focusedEditor = activeElement?.nodeType === 1 ? activeElement.closest('.cm-editor') : null;
    if (focusedEditor && focusedEditor !== this.view.dom) return;

    const inThisEditor = keyTarget?.nodeType && this.view.dom.contains(keyTarget);
    const ownLeaf = this.view.dom.closest('.workspace-leaf');
    const modalNavigationTarget = Boolean(ownModal && keyElement?.closest?.('.vn-modal-note-navigation') &&
      ownModal.contains(keyElement) && this.view.dom.closest('.lms-modal-editor-window') === ownModal);
    const selectionKeyboardTarget = this.marginSelectionActive && (
      keyTarget === doc || keyTarget === doc.body ||
      keyTarget === doc.documentElement ||
      modalNavigationTarget ||
      // The modal's focus trap can restore focus to its container after the
      // native editor was blurred by an image/PDF block selection.
      (ownModal && keyTarget === ownModal) ||
      (keyTarget?.nodeType && (this.overlay.contains(keyTarget) ||
        (ownLeaf && ownLeaf.contains(keyTarget))))
    );
    if (!inThisEditor && !selectionKeyboardTarget) return;
    if (event.key === 'Backspace' && !event.metaKey && !event.ctrlKey && !event.altKey &&
        this.handleHeadingBackspace(event)) return;
    if(event.key==='Backspace' && !this.marginSelectionActive &&
        lmsBackspaceOnRequiredSeparator(this.view)) {
      event.preventDefault();event.stopPropagation();return;
    }

    // Prevent a native Backspace from corrupting a recognized table-format
    // comment or removing the one blank line binding it to its table.
    // Only the protected source range is affected; normal table cells and
    // ordinary paragraphs retain Obsidian's native Backspace behavior.
    if (event.key === 'Backspace' && !this.marginSelectionActive &&
        lmsBackspaceTouchesAttachedTableFormat(this.view.state.doc, this.view.state.selection.ranges)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Keep the mandatory unquoted separator out of ordinary text editing.
    // This is a fallback for keyboard input paths without beforeinput.
    if (this.onProtectedCalloutSeparator()) {
      const isPrintable = event.key.length === 1 &&
        !event.metaKey && !event.ctrlKey && !event.altKey;
      if (!event.isComposing && event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && this.continueAfterImageGrid("")) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (isPrintable) {
        const { doc, selection } = this.view.state;
        const previous = doc.lineAt(selection.main.head).number - 1;
        if (calloutLineInfo(this.view, previous)?.type === "LMS-GRID") return;
      }
      const isPasteShortcut = (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'v';
      if (isPrintable || isPasteShortcut || event.key === 'Enter' ||
          event.key === 'Delete' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    // Eine leere Zeile kann bewusst als Abstand verwendet werden. Erst ein
    // ausdrücklicher Backspace entfernt sie. Das ist besonders wichtig nach
    // dem Einfügen einer horizontalen Linie: Die zusätzliche Leerzeile dient
    // dort zugleich dazu, die `***` nicht in den aktiven Markdown-Quellmodus
    // zu ziehen.
    //
    // Wenn keine LMS-Auswahl aktiv ist, behandeln wir deshalb Backspace auf
    // einer wirklich leeren Zeile als "Leerzeile entfernen". Der Cursor wird
    // anschließend möglichst auf einen normalen Textblock gesetzt. Wenn nur
    // Markdown-Spezialblöcke (HR/Heading) angrenzen, wird der Editor nach der
    // Änderung kurz verlassen, damit keiner dieser Blöcke unnötig in den
    // Quellmodus wechselt.
    if (event.key === "Backspace" && !this.marginSelectionActive) {
      const sel = this.view.state.selection.main;
      if (sel.empty) {
        const doc = this.view.state.doc;
        const line = doc.lineAt(sel.head);

        if (line.text === "") {
          // Die automatisch erzeugte äußere Trennzeile eines Callouts ist
          // strukturell notwendig und darf nicht per Backspace entfernt
          // werden. Andernfalls kann der folgende unquotierte Text wieder als
          // Lazy Continuation des Callouts interpretiert werden.
          const trailingCalloutBlock = markdownBlockRange(this.view, line.number);
          if (isCalloutTrailingEmptyLine(this.view, trailingCalloutBlock)) {
            event.preventDefault();
            event.stopPropagation();
            if (line.number < doc.lines) {
              this.dispatchSelection({
                selection: { anchor: doc.line(line.number + 1).from },
                scrollIntoView: false,
                userEvent: "cursor.park-callout-separator"
              });
            } else {
              try { this.view.contentDOM.blur(); } catch (_) {}
            }
            return;
          }

          const isMarkdownSpecial = (lineNumber) => {
            if (lineNumber < 1 || lineNumber > doc.lines) return false;
            const text = doc.line(lineNumber).text.trim();
            const isHeadingOrHorizontalRule = /^(?:#{1,6}\s+|(?:---+|\*\*\*+|___+)$)/.test(text);
            const isPdf = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]/i.test(text) ||
              /!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(text);
            return isHeadingOrHorizontalRule || isPdf;
          };

          // Erste Dokumentzeile: Es gibt keine vorherige Zeile, deren
          // Ende als Cursorposition verwendet werden könnte. Die führende
          // Leerzeile wird deshalb direkt zusammen mit ihrem Zeilenumbruch
          // entfernt und der Cursor auf Dokumentposition 0 gesetzt.
          // Dieser Sonderfall liegt bewusst VOR der normalen mittleren
          // Leerzeilenlogik und berührt keine Callout-Sonderfälle.
          if (line.number === 1 && doc.lines > 1) {
            const from = line.from;
            const to = line.to + 1;

            event.preventDefault();
            event.stopPropagation();
            this.dispatchSelection({
              changes: { from, to, insert: "" },
              selection: { anchor: from },
              scrollIntoView: false,
              userEvent: "delete.leading-empty-line"
            });
            return;
          }

          const prevLineNumber = line.number - 1;
          const nextLineNumber = line.number + 1;
          const prevIsSpecial = isMarkdownSpecial(prevLineNumber);
          const nextIsSpecial = isMarkdownSpecial(nextLineNumber);

          let cursor = null;
          let blurAfter = false;

          // Eine mittlere Leerzeile wird zusammen mit ihrem Zeilenumbruch
          // entfernt. Dadurch werden die beiden Nachbarblöcke direkt
          // miteinander verbunden, ohne Text zu löschen.
          if (line.number < doc.lines) {
            const from = line.from;
            const to = line.to + 1;
            if (!prevIsSpecial) {
              // Vorheriger normaler Block: auf dessen Ende setzen, nicht auf
              // den Beginn des folgenden Blocks.
              cursor = from - 1;
            } else if (!nextIsSpecial) {
              // Vorheriger Spezialblock: auf den folgenden normalen Block.
              cursor = from;
            } else {
              cursor = from;
              blurAfter = true;
            }

            event.preventDefault();
            event.stopPropagation();

            // Wenn beide angrenzenden Blöcke Spezialblöcke sind, darf
            // Obsidian während des Löschens keinen aktiven Cursor in einen
            // ihrer Markdown-Quelltexte rendern. Das ist insbesondere beim
            // PDF wichtig: Andernfalls kann dessen Markdown für einen Frame
            // sichtbar werden. Deshalb blur VOR dem Dokument-Dispatch.
            if (blurAfter) {
              try { this.view.contentDOM.blur(); } catch (_) {}
            }

            this.dispatchSelection({
              changes: { from, to, insert: "" },
              selection: { anchor: cursor },
              scrollIntoView: false,
              userEvent: "delete.empty-line"
            });
            return;
          }

          // Leere letzte Zeile: den vorhergehenden Zeilenumbruch entfernen.
          // Bei einer normalen vorherigen Zeile bleibt der Cursor dort; bei
          // einer HR/Heading-Zeile verlassen wir den Editor, damit deren
          // Markdown nicht sichtbar wird.
          if (line.number > 1) {
            const from = line.from - 1;
            const to = line.to;
            cursor = from;
            blurAfter = prevIsSpecial;

            event.preventDefault();
            event.stopPropagation();
            this.dispatchSelection({
              changes: { from, to, insert: "" },
              selection: { anchor: cursor },
              scrollIntoView: false,
              userEvent: "delete.empty-line"
            });

            if (blurAfter) {
              requestAnimationFrame(() => {
                try { this.view.contentDOM.blur(); } catch (_) {}
              });
            }
            return;
          }
        }
      }
    }

    // Escape ohne aktive LMS-Auswahl: Wenn der Editor gerade den Fokus hat,
    // verlässt Escape den Markdown-/CodeMirror-Bearbeitungsmodus. Das entspricht
    // dem vorhandenen Verhalten beim Klick auf eine freie Fläche neben dem
    // Textkörper. Bei nicht fokussiertem Editor bleibt das normale Obsidian-
    // Verhalten unangetastet.
    if (event.key === "Escape" && !this.marginSelectionActive) {
      const editorFocused = !!this.view.hasFocus ||
        (this.view.contentDOM instanceof Element &&
          this.view.contentDOM.contains(activeElement));
      if (!editorFocused) return;

      event.preventDefault();
      event.stopPropagation();
      try { this.view.contentDOM.blur(); } catch (_) {}
      return;
    }

    if (!this.marginSelectionActive) return;

    // 0.19.151: The visible LMS gutter selection is virtual, not CodeMirror's
    // native text selection. Route standard clipboard shortcuts to exactly the
    // same block selection and boundary logic as the LMS context menu. Never
    // intercept them without an explicit LMS selection (native text editing).
    if (!event.defaultPrevented && !event.isComposing && !event.repeat &&
        (event.metaKey !== event.ctrlKey) && !event.altKey && !event.shiftKey &&
        ['c', 'x', 'v'].includes(String(event.key || '').toLowerCase())) {
      const action = event.key.toLowerCase();
      const lines = this.selectionLineRangesForLms();
      const doc = this.view.state.doc;
      const snapshot = (this.lmsSelectionSnapshot || []).map(r => [...r]);
      const selections = lines.map(([a,b]) => {
        const r = lineSelection(this.view,a,b);
        return EditorSelection.range(Math.min(r.anchor,r.head),Math.max(r.anchor,r.head));
      });
      const isCurrent = () => this.view.state.doc === doc &&
        this.marginSelectionActive &&
        snapshot.length === (this.lmsSelectionSnapshot || []).length &&
        snapshot.every((r,i) => r[0] === this.lmsSelectionSnapshot[i][0] &&
          r[1] === this.lmsSelectionSnapshot[i][1]);
      const protectedSingle = lines.length === 1 && lines[0][0] === lines[0][1] &&
        (isRequiredStructuralSeparatorLine(this.view, lines[0][0]) ||
         isCalloutTrailingEmptyLine(this.view,
           markdownBlockRange(this.view, lines[0][0])));
      if (lines.length && selections.every(r => !r.empty)) {
        // This shortcut belongs to the selected LMS blocks, including blank
        // lines. A prohibited cut must leave both clipboard and source intact.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (protectedSingle || (action === 'x' &&
            lmsCutWouldRemoveProtectedSeparator(this.view, lines))) return;
        if (action === 'c' || action === 'x') {
          const text = selections.map(r => doc.sliceString(r.from,r.to)).join('\n');
          if (!text) return;
          void (async () => {
            try {
              await lmsShortcutClipboardWrite(text);
              if (action === 'x' && !isCurrent()) return;
              lmsRememberBlockClipboard(this.view,lines,selections,text);
              if (action === 'x') this.deleteSelectedLmsBlocks(lines);
            } catch (error) {
              new Notice(uiText("ui.pkm-suite-could-not-copy-or-cut"));
              console.warn('[LMS] Clipboard shortcut failed:', error);
            }
          })();
          return;
        }
        if (action === 'v') {
          void (async () => {
            try {
              const text = await lmsShortcutClipboardRead();
              if (!text || !isCurrent()) return;
              const plain = lmsPlainBlockClipboardText === text;
              const baseChanges = plain
                ? lmsPlainBlockPasteChanges(this.view,selections,text)
                : selections.map(r => ({from:r.from,to:r.to,insert:text}));
              if (!baseChanges.length) return;
              const structural = lmsStructuredBlockClipboardText === text ||
                lmsClipboardContainsRenderableBlock(text);
              const plan = structural
                ? lmsStructuredClipboardPastePlan(this.view,baseChanges) : null;
              const changes = plan?.changes || baseChanges;
              const first = changes[0];
              const suffix = plain && !text.endsWith('\n') &&
                first.insert.endsWith('\n') ? 1 : 0;
              const cursor = plan?.cursor ??
                (first.from + first.insert.length - suffix);
              this.marginSelectionActive = false;
              this.lmsVirtualSelectionActive = false;
              this.virtualEmptySelectionLine = null;
              this.lmsSelectionSnapshot = null;
              this.selectedHoverTarget = null;
              this.setSelectionVisualActive(false);
              this.clearSelectionMarkers(true);
              this.selectedPdfElements?.clear();
              this.dispatchSelection({changes,
                selection:EditorSelection.cursor(cursor),
                scrollIntoView:false,userEvent:'input.paste'});
              // No forced editor focus on a rendered block: Live Preview must
              // remain in rendered mode after an LMS block paste. The caret
              // is safely positioned on a neutral line for later editing.
              if (plan) this.view.contentDOM?.blur();
              else this.view.focus();
            } catch (error) {
              new Notice(uiText("ui.pkm-suite-could-not-paste-clipboard-unavailable"));
              console.warn('[LMS] Clipboard shortcut paste failed:', error);
            }
          })();
          return;
        }
      }
    }

    // Eine aktive LMS-Auswahl ist keine native CodeMirror-Textauswahl.
    // Deshalb würde Backspace sonst nur den internen Cursor bearbeiten und
    // das ausgewählte LMS-Element unverändert lassen. Wir wandeln die
    // aktuelle LMS-Auswahl hier in dieselben Dokumentbereiche um, die auch
    // das Kontextmenü zum Löschen verwendet.
    if (event.key === "Backspace") {
      const ranges = this.selectionLineRangesForLms();
      if (!ranges.length) return;

      event.preventDefault();
      event.stopPropagation();
      this.deleteSelectedLmsBlocks(ranges);
      return;
    }

    // Enter auf einer aktiven LMS-Auswahl erzeugt genau eine Leerzeile nach
    // dem letzten ausgewählten Block. Bei einer Mehrfachauswahl ist damit
    // bewusst nur eine gemeinsame Leerzeile gemeint. Wenn dort bereits eine
    // Leerzeile vorhanden ist, verwenden wir diese, statt eine zweite zu
    // erzeugen.
    //
    // Die Leerzeile ist eine echte Dokumentzeile und zugleich eine neutrale
    // Cursorposition. Dadurch kann Enter auch direkt nach Spezialblöcken wie
    // HR oder PDF verwendet werden, ohne deren Markdown-Quellzeile zu
    // aktivieren.
    if (event.key === "Enter") {
      const ranges = this.selectionLineRangesForLms();
      if (!ranges.length) return;

      const doc = this.view.state.doc;
      const lastSelectedLine = ranges[ranges.length - 1][1];
      if (lastSelectedLine < 1 || lastSelectedLine > doc.lines) return;

      const selectedLine = doc.line(lastSelectedLine);
      const nextLineNumber = lastSelectedLine + 1;

      event.preventDefault();
      event.stopPropagation();

      // Ist direkt hinter dem ausgewählten Block bereits eine Leerzeile
      // vorhanden, muss nichts am Dokument geändert werden. Der Cursor
      // wird lediglich in diese vorhandene neutrale Zeile gesetzt.
      if (nextLineNumber <= doc.lines && doc.line(nextLineNumber).text === "") {
        this.dispatchSelection({
          selection: { anchor: doc.line(nextLineNumber).from },
          scrollIntoView: false,
          userEvent: "input.insert-empty-line"
        });
      } else {
        // Die Einfügung erfolgt am Ende der letzten ausgewählten Zeile. Ein
        // zusätzliches "\n" erzeugt genau eine neue Leerzeile zwischen
        // dem ausgewählten Block und dem folgenden Block.
        const insertAt = selectedLine.to;
        this.dispatchSelection({
          changes: { from: insertAt, insert: "\n" },
          selection: { anchor: insertAt + 1 },
          scrollIntoView: false,
          userEvent: "input.insert-empty-line"
        });
      }

      this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
      this.marginSelectionActive = false;
      this.lmsVirtualSelectionActive = false;
      this.virtualEmptySelectionLine = null;
      this.selectedHoverTarget = null;
      this.clearSelectionMarkers(true);
      this.setSelectionVisualActive(false);
      this.view.focus();
      return;
    }

    // Escape hebt ausschließlich eine aktive LMS-Auswahl auf. Wenn keine
    // LMS-Auswahl aktiv ist, bleibt das normale Obsidian-/CodeMirror-Verhalten
    // von Escape vollständig unangetastet.
    if (event.key !== "Escape") return;

    event.preventDefault();
    event.stopPropagation();
    this.clearMarginSelection();
  }

  editOrdinaryCallout(info, targetLine = info.contentFirst) {
    if (!this.isLivePreview() || this.view.state.readOnly) return;
    const doc = this.view.state.doc;
    const line = doc.line(Math.min(info.last, Math.max(info.contentFirst, targetLine)));
    const empty = info.first === info.last;
    const insert = empty && info.last < doc.lines && doc.line(info.last + 1).text.trim()
      ? '\n> \n' : '\n> ';
    this.clearMarginSelection();
    this.dispatchSelection({
      ...(empty ? {changes:{from:line.to,insert}} : {}),
      selection:{anchor:empty ? line.to + 3 : line.from + (/^[ \t]*>[ \t]?/.exec(line.text)?.[0].length ?? 0)},
      scrollIntoView:true,
      userEvent:empty ? 'input.lms-empty-callout-edit' : 'select'
    });
    this.view.focus();
  }

  onOrdinaryCalloutMouseDown(event) {
    this.calloutClick = null;
    if (this.isLivePreview() && event.button === 0 && event.detail === 1 && !event.metaKey &&
        !event.ctrlKey && !event.altKey && !event.shiftKey &&
        !this.view.state.readOnly && !this.contextMenuOpen &&
        !this.insideOverlay(event.clientX,event.clientY) &&
        !lmsCalloutClickIsInteractiveTarget(event.target,this.view.contentDOM)) {
      const el = event.target.closest('.callout');
      if (el && this.view.dom.contains(el) &&
          !el.dataset.callout?.startsWith('lms-') &&
          !event.target.closest('.callout-fold,.edit-block-button,.internal-embed') &&
          !(el.classList.contains('is-collapsible') && event.target.closest('.callout-title'))) {
        const pair = lmsCalloutPairs(this.view).find(pair=>pair.el===el);
        if (pair) {
          const hit = calloutChildLineAtY(this.view,event.clientY);
          const targetLine = typeof hit === 'number' ? hit : hit?.line;
          event.preventDefault();
          event.stopImmediatePropagation();
          this.calloutClick = {el,info:pair.info,targetLine,doc:this.view.state.doc};
          return;
        }
      }
    }
  }

  onOrdinaryCalloutClick(event) {
    const pending = this.calloutClick;
    this.calloutClick = null;
    if (!pending || event.button !== 0 || !pending.el.contains(event.target) ||
        pending.doc !== this.view.state.doc) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.editOrdinaryCallout(pending.info,pending.targetLine);
  }

  onDocumentMouseDown(event) {
    // Only the gutter owns block selection in Source Mode. A normal click
    // elsewhere hands the interaction back to the native editor.
    if (!this.isLivePreview()) {
      if (event.button === 0 && !this.overlay.contains(event.target)) {
        this.releaseBlockSelectionForNativeEditor();
      }
      return;
    }
    // Previous pending data is valid only for its matching mouseup.
    this.pendingCalloutContinue = null;
    this.pendingNativeCaretCorrection = null;
    if (!this.view.dom.ownerDocument.body.classList.contains('is-mobile') && !this.view.state.readOnly &&
        !this.contextMenuOpen && !event.defaultPrevented && event.button === 0 &&
        event.detail === 1 && !event.altKey && !event.ctrlKey && !event.metaKey &&
        !event.shiftKey && event.target instanceof Element) {
      const plan = lmsGridEndCaretPlan(this.view, event.target, event.clientY);
      if (plan) {
        this.pendingNativeCaretCorrection = {
          ...plan, type: 'grid-end', doc: this.view.state.doc,
          x: event.clientX, y: event.clientY, moved: false
        };
        if (plan.protect) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
    }
    // Der Klick auf einen Menüeintrag unseres LMS-Kontextmenüs läuft ebenfalls
    // durch den globalen mousedown-Handler. Für diesen Klick darf eine aktive
    // LMS-Auswahl NICHT als "Klick außerhalb" interpretiert und aufgehoben werden.
    // Das passiert bereits bei mousedown, also noch vor onClick/onHide.
    if (this.contextMenuOpen && event.target instanceof Element && event.target.closest(".menu")) {
      return;
    }
    // Eine standalone Bild-Quellzeile ist kein editierbarer Textbereich.
    // Obsidian/CodeMirror kann den Cursor dort trotzdem platzieren, obwohl
    // die eigentliche Bilddarstellung die gesamte Zeile visuell übernimmt.
    // Genau dadurch entsteht der scheinbar am oberen Bildrand klebende
    // Cursor. Wir blockieren deshalb nur Klicks auf den unsichtbaren
    // Quellbereich der Bildzeile; ein Klick auf das tatsächliche Bild bleibt
    // unangetastet.
    if (event.button === 0) {
      const targetNode = event.target;
      const actualMedia = targetNode instanceof Element
        ? targetNode.closest('.image-embed, .internal-embed.image-embed, .media-embed')
        : null;
      const content = this.view.contentDOM;
      if (!actualMedia && content instanceof Element && content.contains(targetNode)) {
        try {
          // Bei echten DOM-Leerzeilen hat deren exaktes Rechteck Vorrang
          // vor CodeMirrors bisweilen versetztem posAtCoords-Hit.
          const exactEmpty = editableEmptyLineAtPoint(
            this.view, targetNode, event.clientX, event.clientY);
          const visualLine = exactEmpty?.number ?? lineAtY(this.view, event.clientY);
          const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos != null || visualLine != null) {
            const doc = this.view.state.doc;
            const visualCandidate = visualLine != null ? doc.line(visualLine) : null;
            const line = exactEmpty || (visualCandidate?.text === ''
              ? visualCandidate
              : (pos != null ? doc.lineAt(pos) : null));
            if (line && line.text === '' &&
                isCalloutTrailingEmptyLine(this.view, markdownBlockRange(this.view, line.number))) {
              // Prevent focus/caret placement in the mandatory neutral separator.
              // Even an empty caret here can trigger Obsidian's callout source view.
              event.preventDefault();
              event.stopPropagation();
              try { this.view.contentDOM.blur(); } catch (_) {}
              return;
            }
            // isStandaloneImageEmbed() also accepts a generic ![[...]]
            // (including PDF/file embeds). Only actual image extensions may
            // suppress the rendered image's native source caret.
            if (line && lmsGridImageSource(line.text)) {
              event.preventDefault();
              event.stopPropagation();
              this.setImageCaretSuppressed(true);
              try { this.view.contentDOM.blur(); } catch (_) {}
              return;
            }
            // Nur wenn CodeMirror die nachweislich angeklickte normale
            // DOM-Leerzeile falsch zuordnet, korrigieren wir den Cursor.
            // Die geschuetzte aeussere Callout-Trennzeile wurde oben bereits
            // behandelt. Alle anderen Klicks bleiben vollstaendig nativ.
            if (exactEmpty && !event.shiftKey && !event.metaKey &&
                !event.ctrlKey && !event.altKey &&
                (pos == null || doc.lineAt(pos).number !== exactEmpty.number)) {
              if (this.marginSelectionActive) this.clearMarginSelection();
              this.pendingNativeCaretCorrection = {
                x: event.clientX, y: event.clientY,
                anchor: exactEmpty.from, doc: this.view.state.doc,
                type: 'empty', moved: false
              };
              // No preventDefault: allow CodeMirror's native text selection
              // to start even when dragging from this empty line.
              return;
            }
            // Normaler Text: nur den nachgewiesenen Ein-Zeilen-Versatz
            // korrigieren. Bei korrektem CM-Treffer bleibt der Klick nativ.
            if (!exactEmpty && event.detail === 1 && !event.shiftKey &&
                !event.metaKey && !event.ctrlKey && !event.altKey) {
              const clickedText = editableTextCaretAtPoint(
                this.view, targetNode, event.clientX, event.clientY, pos);
              if (clickedText) {
                if (this.marginSelectionActive) this.clearMarginSelection();
                this.pendingNativeCaretCorrection = {
                  x: event.clientX, y: event.clientY,
                  anchor: clickedText.anchor, doc: this.view.state.doc,
                  type: 'text', moved: false
                };
                // No preventDefault: the browser and CM6 own selection drags.
                return;
              }
            }
          }
        } catch (_) {}
      }
    }

    // Eine aktive LMS-Auswahl wird durch einen normalen Linksklick außerhalb
    // des zugehörigen Editors aufgehoben. Der LMS-Mausfläche selbst ist davon
    // ausgenommen, weil er weiterhin für die Auswahl-/Drag-Interaktion benötigt
    // wird. Rechts-/Mittelklicks lassen die Auswahl ebenfalls unangetastet,
    // damit Kontextmenüs und andere bestehende Interaktionen funktionieren.
    if (!this.marginSelectionActive || event.button !== 0) return;

    // Die Mausfläche ist die eigentliche LMS-Auswahlzone. Der Treffer kann
    // trotzdem auf einem Auswahlrahmen/Marker liegen, der DOM-seitig nicht
    // unterhalb des Overlay-Elements hängt. Deshalb darf ein Klick innerhalb
    // der geometrischen Mausfläche niemals als "Klick außerhalb" die aktive
    // Auswahl löschen. Das war insbesondere bei Shift-Klicks intermittierend:
    // Die alten Auswahlrahmen blitzten kurz auf, bevor nur das zuletzt
    // angeklickte Element übrig blieb.
    if (this.insideOverlay(event.clientX, event.clientY)) return;

    const target = event.target;
    if (!(target instanceof Node)) return;

    // Klicks im Editor selbst bleiben nur dann innerhalb der Auswahlzone,
    // wenn sie tatsächlich über dem Inhaltskörper liegen. Bei Obsidian mit
    // begrenzter Lesebreite ist .cm-editor/.cm-scroller wesentlich breiter
    // als der eigentliche Textkörper. Ein Klick in den freien Bereich neben
    // der Notiz soll daher ebenfalls als "außerhalb" gelten.
    if (this.overlay?.contains(target)) return;
    if (this.hoverMarker?.contains(target)) return;

    const content = this.view.contentDOM;
    if (content instanceof Element) {
      const r = content.getBoundingClientRect();
      const insideContent =
        event.clientX >= r.left && event.clientX <= r.right &&
        event.clientY >= r.top && event.clientY <= r.bottom;
      if (insideContent) {
        // Ein Klick zurück in den Editor bedeutet: Der Benutzer will wieder
        // editieren. Falls die vorherige LMS-Auswahl beim Deselect die
        // Heading-Markierung bewusst im Live-Preview-Zustand verborgen hielt,
        // muss sie jetzt vor dem normalen Obsidian-Fokus wieder freigegeben
        // werden. Dadurch erscheinen #/## genau beim direkten Editierklick,
        // nicht beim vorherigen Deselect auf dem Mausfläche.
        if (this.marginSelectionActive) this.clearMarginSelection();
        this.clearHeadingMarkupOverlays();
        return;
      }
    }

    this.clearMarginSelection();
  }

  dispatchSelection(spec) {
    // Merkt interne Plugin-Auswahländerungen, damit update() sie nicht als
    // externe Cursorbewegung interpretiert und den Shift-Anker verwirft.
    this.internalSelectionUpdate = true;
    try {
      this.view.dispatch(spec);
      this.lmsSelectionSnapshot = this.view.state.selection.ranges.map(r => [r.from, r.to]);
      this.lmsVirtualSelectionActive = false;
    } finally {
      this.internalSelectionUpdate = false;
    }
  }

  dispatchVirtualLmsSelection(ranges, cursor) {
    // Die LMS-Auswahl ist vollständig virtuell. Wichtig: Hier darf kein
    // CodeMirror-Selection-Dispatch mehr stattfinden. Ein solcher Dispatch
    // kann Obsidian/Live Preview veranlassen, die .cm-line-DOM-Struktur neu
    // aufzubauen. Genau dabei entsteht beim ersten LMS-Klick der kurze
    // Zustand "Heading mit #" und anschließend der sichtbare Sprung der
    // Überschrift.
    //
    // Der direkte Klick des Benutzers in die Überschrift zeigt, dass die
    // gewünschte DOM-Struktur bereits vorhanden ist und ohne diesen Dispatch
    // stabil bleibt. Deshalb hält LMS die Auswahl ausschließlich im eigenen
    // Snapshot. Die tatsächliche CodeMirror-Auswahl wird erst dann verändert,
    // wenn eine Operation (Löschen, Formatieren, Verschieben usw.) dies
    // tatsächlich benötigt.
    const normalized = (ranges || [])
      .map(r => [Math.min(r[0], r[1]), Math.max(r[0], r[1])])
      .filter(r => r[1] > r[0]);

    this.lmsSelectionSnapshot = normalized;
    this.lmsVirtualSelectionActive = true;

    // Jetzt arbeitet die visuelle Auswahl direkt auf dem bereits vorhandenen
    // Live-Preview-DOM. Dadurch gibt es keinen Cursor-Dispatch, der zuvor
    // einen Re-Render der Heading-Markierung auslösen könnte.
    this.syncSelectedHeadingMarkupVisibility();
    this.syncSelectedEmbedSourceVisibility();
  }

  selectionLineRangesForLms() {
    if (this.marginSelectionActive && this.lmsSelectionSnapshot?.length) {
      return selectionLineRanges(this.view, this.lmsSelectionSnapshot);
    }
    return selectionLineRanges(this.view);
  }

  onSettingsChanged() {
    this.scheduleOverlayPositionUpdate();
  }

  scheduleOverlayPositionUpdate() {
    // Avoid synchronous geometry reads during CodeMirror / ResizeObserver updates.
    // Repeated notifications in the same frame resolve to one measurement.
    if (this.lmsViewDestroyed || this.overlayPositionFrame != null) return;
    this.overlayPositionFrame = requestAnimationFrame(() => {
      this.overlayPositionFrame = null;
      if (!this.lmsViewDestroyed && this.view?.dom?.isConnected) {
        this.updatePosition();
        this.updateScrollIndicators();
      }
    });
  }

  clearOverlayGutter() {
    if (!this.overlayGutterApplied) return;
    const style = this.view.scrollDOM?.style;
    if (style) {
      if (this.overlayGutterOriginalValue) {
        style.setProperty("padding-left", this.overlayGutterOriginalValue, this.overlayGutterOriginalPriority);
      } else {
        style.removeProperty("padding-left");
      }
    }
    this.overlayGutterApplied = 0;
    this.overlayPositionGeometry = null;
  }

  updatePosition() {
    const h = this.view.dom.getBoundingClientRect();
    const pane = this.overlayBoundary.getBoundingClientRect();
    const scrollDOM = this.view.scrollDOM;
    const desiredWidth = this.mobileSurface ? 44 : Math.max(0, getWidth());
    const desiredGap = this.mobileSurface ? 12 : Math.max(0, getGap());
    const minWidthVw = getMinWidthVw();
    const leftLimit = Math.ceil(Math.max(0, pane.left));
    const rightLimit = Math.floor(Math.min(window.innerWidth, pane.right));
    const minWidth = this.mobileSurface ? 44 : Math.min(desiredWidth,
      Math.ceil(Math.max(0, pane.width) * minWidthVw / 100));
    const requiredSpace = minWidth + desiredGap;
    const currentTextLeft = this.view.contentDOM.getBoundingClientRect().left;

    // All stable editor updates have the same relevant geometry. In particular,
    // never undo an existing gutter reservation just to set it again: changing
    // scrollDOM.padding-left invalidates CodeMirror's layout and forces reflow.
    const geometry = [h.left, h.top, h.right, h.bottom,
      pane.left, pane.top, pane.right, pane.bottom, pane.width,
      window.innerWidth, window.innerHeight,
      desiredWidth, desiredGap, minWidthVw, currentTextLeft];
    const previous = this.overlayPositionGeometry;
    if (previous && geometry.every((n, i) => Math.abs(n - previous[i]) < 0.5)) return;

    // Only a real geometry/settings change may require releasing the old
    // reservation. A stable layout never writes padding-left at all.
    if (this.overlayGutterApplied) this.clearOverlayGutter();
    let textLeft = Math.min(Math.floor(
      this.view.contentDOM.getBoundingClientRect().left), rightLimit);
    let available = Math.max(0, textLeft - leftLimit);

    if (available < requiredSpace && scrollDOM?.style) {
      // Restrict all padding writes to a genuine width/position change.
      const style = scrollDOM.style;
      this.overlayGutterOriginalValue = style.getPropertyValue("padding-left");
      this.overlayGutterOriginalPriority = style.getPropertyPriority("padding-left");
      const basePadding = parseFloat(getComputedStyle(scrollDOM).paddingLeft) || 0;
      let extra = 0;
      // Preserve the existing responsive/corrective behavior for narrow panes.
      for (let attempt = 0; attempt < 3 && available < requiredSpace; attempt++) {
        extra += Math.ceil(requiredSpace - available) * (attempt === 0 ? 1 : 2);
        style.setProperty("padding-left", `${basePadding + extra}px`, this.mobileSurface ? "important" : "");
        const nextTextLeft = Math.min(Math.floor(this.view.contentDOM.getBoundingClientRect().left), rightLimit);
        if (nextTextLeft <= textLeft) break;
        textLeft = nextTextLeft;
        available = Math.max(0, textLeft - leftLimit);
      }
      this.overlayGutterApplied = extra;
    }

    const fallbackGap = desiredGap > 0 && available >= 2
      ? Math.min(desiredGap, 12, available - 1) : 0;
    const effectiveMin = Math.min(minWidth, Math.max(0, available - fallbackGap));
    const gap = Math.min(desiredGap, Math.max(fallbackGap, available - effectiveMin));
    const width = Math.min(desiredWidth, Math.max(0, available - gap));
    // A mobile surface moves with its editor and is clipped by that parent.
    // Viewport clipping here would freeze a short height measured halfway
    // through the modal's entrance translation (which does not resize it).
    const top = Math.ceil(Math.max(this.mobileSurface ? h.top : 0, pane.top, h.top));
    const bottom = Math.floor(Math.min(this.mobileSurface ? h.bottom : window.innerHeight, pane.bottom, h.bottom));

    if (width <= 0 || bottom <= top) {
      this.overlay.style.display = "none";
    } else {
      this.overlay.style.display = "";
      this.overlay.style.left = `${textLeft - gap - width - (this.mobileSurface ? h.left : 0)}px`;
      this.overlay.style.top = `${top - (this.mobileSurface ? h.top : 0)}px`;
      this.overlay.style.width = `${width}px`;
      this.overlay.style.height = `${bottom - top}px`;
    }
    // Use post-padding geometry as the cached reference: the first subsequent
    // CodeMirror update must NOT interpret our own padding as a new layout.
    this.overlayPositionGeometry = [h.left, h.top, h.right, h.bottom,
      pane.left, pane.top, pane.right, pane.bottom, pane.width,
      window.innerWidth, window.innerHeight,
      desiredWidth, desiredGap, minWidthVw,
      this.view.contentDOM.getBoundingClientRect().left];
  }

  startHoverRefresh() {
    if (this.hoverRefreshActive) return;
    this.hoverRefreshActive = true;
    if (this.hoverRefreshFrame == null) {
      this.hoverRefreshFrame = requestAnimationFrame(this.refreshHoverLoop);
    }
  }

  stopHoverRefresh() {
    this.hoverRefreshActive = false;
    if (this.hoverRefreshFrame != null) {
      cancelAnimationFrame(this.hoverRefreshFrame);
      this.hoverRefreshFrame = null;
    }
  }

  refreshHoverLoop() {
    this.hoverRefreshFrame = null;
    if (!this.hoverRefreshActive) return;

    if (this.lastMouseX != null && this.lastMouseY != null &&
        this.insideOverlay(this.lastMouseX, this.lastMouseY) &&
        !this.moveDrag && !this.shiftDrag) {
      this.setHover(targetAtY(this.view, this.lastMouseY), true);
    }
    this.hoverRefreshFrame = requestAnimationFrame(this.refreshHoverLoop);
  }

  clearGridDrag() {
    this.gridDrag = null;
    this.gridDragDrop = null;
    this.gridDragLine.style.display = 'none';
  }

  lmsPointerImageGridContext(event) {
    if(!this.isLivePreview()||this.view.state.readOnly||this.moveDrag||this.shiftDrag)return null;
    const image=event.target.closest('.image-embed');if(!image||!this.view.dom.contains(image)||image.closest('.markdown-embed'))return null;
    const gallery=image.closest('.callout[data-callout="lms-grid"]');let source;
    if(gallery){const marker=lmsGridMarkerAtElement(this.view,gallery),index=lmsGridDomImageIndex(gallery,image),data=marker!=null?lmsGridItems(this.view,marker):null;if(!data||index<0||index>=data.images.length)return null;source={kind:'grid',marker,index};}
    else{const line=this.lmsStandaloneImageLine(event);if(line==null)return null;source={kind:'standalone',line};}
    const doc=this.view.state.doc,note=lmsPluginApp&&lmsFileForEditor(lmsPluginApp,this.view),path=note?.path;if(!note)return null;
    const current=()=>!this.lmsViewDestroyed&&this.isLivePreview()&&!this.view.state.readOnly&&this.view.state.doc===doc&&note.path===path&&lmsFileForEditor(lmsPluginApp,this.view)===note&&lmsPluginApp.vault.getAbstractFileByPath(path)===note;
    return{view:this.view,source,current,destination:(target,x,y)=>lmsGridDragInternalDestination(this.view,source,target,x,y),apply:change=>{if(!current())throw Error(uiText("ui.the-note-has-since-been-changed"));this.lmsGalleryApply(change,'input.lms-image-grid-drag');}};
  }

  onStandaloneImageDragStart(event) {
    // Native images already support dragging. Connect only an exact rendered
    // standalone source in this Live editor to the existing atomic grid move.
    if (event.defaultPrevented || !event.dataTransfer || this.view.state.readOnly ||
        !this.isLivePreview() || this.moveDrag || this.shiftDrag ||
        !(event.target instanceof Element) || !event.target.closest('.image-embed') ||
        event.target.closest('.image-resize-corner,.edit-block-button,button,a,.lms-grid-caption')) return;
    const context=this.lmsPointerImageGridContext(event);if(!context)return;
    const note=lmsFileForEditor(lmsPluginApp,this.view);
    this.gridDrag={source:{...context.source,all:event.shiftKey},doc:this.view.state.doc,note,notePath:note.path};
    this.gridDragDrop=null;
    // No file/URL payload: this is a move of one existing Markdown reference,
    // never a second import of the same physical attachment.
    event.dataTransfer.clearData();
    event.dataTransfer.effectAllowed='move';
    event.dataTransfer.setData('application/x-lms-grid-image','lms-grid-image');
    event.stopImmediatePropagation();
  }

  onGridDragOver(event) {
    const internal=Array.from(event.dataTransfer?.types||[]).includes('application/x-lms-grid-image');
    if(!this.gridDrag&&!internal)return;
    const dest=this.gridDrag&&this.view.state.doc===this.gridDrag.doc&&!this.view.state.readOnly&&this.isLivePreview()
      ?lmsGridDragInternalDestination(this.view,this.gridDrag.source,event.target,event.clientX,event.clientY):null;
    // An internal image drag is never normal editor text/file input. Consume it even
    // over an invalid region so CM cannot insert a stray drag payload.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!dest) {
      this.gridDragDrop = null;
      this.gridDragLine.style.display = 'none';
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    this.gridDragDrop = dest;
    if (this.gridDragLine.parentNode !== document.body) document.body.appendChild(this.gridDragLine);
    lmsDrawGridDragLine(this.gridDragLine,dest);
  }

  onGridDrop(event) {
    if (!this.gridDrag) {
      if(Array.from(event.dataTransfer?.types||[]).includes('application/x-lms-grid-image')){
        event.preventDefault();event.stopImmediatePropagation();
      }
      return;
    }
    // Consume this internal payload even at an invalid destination; only a
    // verified destination in the unchanged originating editor may move it.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.view.state.doc !== this.gridDrag.doc || this.view.state.readOnly ||
        !this.isLivePreview() || (this.gridDrag.note &&
          (lmsFileForEditor(lmsPluginApp,this.view)!==this.gridDrag.note ||
           this.gridDrag.note.path!==this.gridDrag.notePath))) {
      this.clearGridDrag(); return;
    }
    const source={...this.gridDrag.source,all:this.gridDrag.source.all||event.shiftKey};
    const dest=lmsGridDragInternalDestination(this.view,source,event.target,event.clientX,event.clientY);
    const change=dest&&lmsGridDragChange(this.view,source,dest);
    this.clearGridDrag();
    if (change) this.lmsGalleryApply(change, 'input.lms-image-grid-drag');
  }

  onGridDragEnd() { this.clearGridDrag(); }

  hideGridExternalDropMarker() {
    this.gridExternalDrop = null;
    if (!this.gridDrag) this.gridDragLine.style.display = 'none';
  }

  onGridExternalDragOver(event) {
    if (this.gridDrag || this.moveDrag || this.shiftDrag ||
        this.gridExternalImportPending || this.view.state.readOnly ||
        !Array.from(event.dataTransfer?.types || []).includes('Files')) {
      this.hideGridExternalDropMarker(); return;
    }
    const dest = lmsGridDragDestination(this.view, event.target,
      event.clientX, event.clientY);
    if (!dest) { this.hideGridExternalDropMarker(); return; }
    // Image-type checks during dragover are advisory; macOS often withholds
    // MIME/filenames until drop. Strict validation takes place at drop time.
    this.gridExternalDrop = { ...dest, doc:this.view.state.doc };
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.hideExternalImageDropMarker();
    if (this.gridDragLine.parentNode !== document.body)
      document.body.appendChild(this.gridDragLine);
    lmsDrawGridDragLine(this.gridDragLine,dest);
  }

  onGridExternalDrop(event) {
    if (this.gridDrag || !Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    const dest = lmsGridDragDestination(this.view, event.target,
      event.clientX, event.clientY);
    if (!dest || this.view.state.readOnly) {
      // A file dropped on a grid's frame/header is not a valid tile slot.
      // Do not let the native handler corrupt the grid callout source.
      if (event.target instanceof Element &&
          event.target.closest('.callout[data-callout="lms-grid"]')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.hideGridExternalDropMarker();
        new Notice(uiText("ui.drop-the-image-directly-on-an-image"));
      }
      return;
    }
    // Never let CodeMirror or Obsidian insert unquoted file links into the
    // callout: that would invalidate the grid Markdown structure.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.hideGridExternalDropMarker();
    this.hideExternalImageDropMarker();
    if (this.gridExternalImportPending) {
      new Notice(uiText("ui.an-image-import-is-already-running-wait")); return;
    }
    const files = lmsGridExternalImageFiles(event.dataTransfer);
    if (!files) {
      new Notice(uiText("ui.drag-only-image-files-from-finder-or"), 6500);
      return;
    }
    if (!lmsPluginApp) { new Notice(uiText("ui.pkm-suite-obsidian-attachment-management-is-unavailable")); return; }
    this.gridExternalImportPending = true;
    void lmsImportExternalImagesForGrid(lmsPluginApp, this.view, files, dest,
      change => this.lmsGalleryApply(change, 'input.lms-image-grid-file-drop'))
      .then(number => new Notice(uiText("ui.images-added-to-the-grid", {0: (number), 1: (number === 1 ? '' : 'er')})))
      .catch(error => {
        console.warn('[LMS] Grid external image import failed:', error);
        new Notice(uiText("ui.image-import-cancelled") + (error?.message || String(error)), 9000);
      })
      .finally(() => { this.gridExternalImportPending = false; });
  }

  onGridExternalDragLeave(event) {
    const other = event.relatedTarget;
    if (other instanceof Element && other.closest('.callout[data-callout="lms-grid"]'))
      return;
    this.hideGridExternalDropMarker();
  }

  hideExternalImageDropMarker() {
    if (this.externalImageDropMarker) this.externalImageDropMarker.style.display = 'none';
  }

  onExternalImageDragOver(event) {
    // All external attachments (ZIP, PDF, image, etc.) use one mouse-based
    // target, except the separate image-grid importer. No source mutation or
    // editor selection change occurs during hovering.
    if (this.moveDrag || this.shiftDrag || this.gridDrag || this.view.state.readOnly ||
        !Array.from(event.dataTransfer?.types || []).includes('Files') ||
        (event.target instanceof Element && event.target.closest('.callout[data-callout="lms-grid"]'))) {
      this.externalFileDrop = null; this.hideExternalImageDropMarker(); return;
    }
    const preview=lmsExternalFileTarget(this.view,event.clientX,event.clientY,event.target);
    this.externalFileDrop=preview;
    if (!preview) { this.hideExternalImageDropMarker(); return; }
    // A visual marker alone does NOT make a narrow gap an HTML drop target.
    // Cancel dragover only for a proven editor block boundary so Chromium
    // delivers the matching drop event rather than rejecting the file.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect='copy';
    this.externalFileDrop={...preview, pointerY:event.clientY};
    const marker=this.externalImageDropMarker;
    // LMS 0.19.145: VN mounts a real native editor inside a modal. A fixed
    // marker appended to body is BEHIND Obsidian's modal stacking context,
    // despite correct screen coordinates. Portal ONLY this editor's marker
    // into its own modal-container; never move markers from other editors.
    // The non-modal editor continues to use document.body without changes.
    const ownModal=this.view.dom.closest('.modal.lms-modal-editor-window');
    const modalPortal=ownModal?.closest('.modal-container');
    const markerHost=modalPortal || document.body;
    if (marker.parentNode!==markerHost) markerHost.appendChild(marker);
    marker.classList.add('is-line');
    marker.classList.remove('is-caret');
    marker.style.left=`${Math.round(preview.x)}px`;
    marker.style.top=`${Math.round(preview.y-1)}px`;
    marker.style.width=`${Math.round(preview.width)}px`;
    marker.style.height='2px';
    marker.style.display='block';
    // Native dragover remains untouched. The drop itself is handled below
    // only when a valid, source-backed destination and actual files exist.
  }

  onExternalImageDrop(event) {
    if (!(event.target instanceof Element) ||
        event.target.closest('.callout[data-callout="lms-grid"]') ||
        event.defaultPrevented || this.moveDrag || this.shiftDrag || this.gridDrag ||
        this.view.state.readOnly || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const files=lmsExternalDropBatch(event.dataTransfer,true);
    if (!files) return; // Markdown/canvas/base drops remain Obsidian-native.
    const hit=lmsExternalFileTarget(this.view,event.clientX,event.clientY,event.target);
    // Keep the *visible* destination authoritative when the browser changes
    // the target DOM node between dragover and drop in a collapsed gap.
    const prior=this.externalFileDrop;
    const recent=prior?.doc===this.view.state.doc &&
      Math.abs(event.clientY-prior.pointerY)<=24 &&
      event.clientX>=prior.x && event.clientX<prior.x+prior.width;
    const preview=recent ? prior : hit;
    if (!preview || !lmsPluginApp) return;
    const note=lmsFileForEditor(lmsPluginApp,this.view);
    if (!(note instanceof TFile) || note.extension!=='md') return;
    // The marker's beforeLine is also the insertion authority. This avoids
    // an apparently correct indicator followed by a drop at an old caret.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.externalFileDrop=null;
    this.hideExternalImageDropMarker();
    if(lmsUnsupportedFileDropLocks.has(note.path)) {
      new Notice(uiText("ui.a-file-import-is-already-running-for")); return;
    }
    void lmsImportLocalFiles(lmsPluginApp,this.view,note,files,
      {beforeLine:preview.beforeLine}).catch(error=>{
        console.warn('[LMS] Externer Dateidrop fehlgeschlagen:',error);
        new Notice(uiText("ui.could-not-insert-file", {0: (error.message)}),8000);
      });
  }

  onExternalImageDragLeave(event) {
    const rect = this.view.scrollDOM?.getBoundingClientRect?.();
    if (!rect || event.clientX < rect.left || event.clientX >= rect.right ||
        event.clientY < rect.top || event.clientY >= rect.bottom) {
      this.externalFileDrop=null;
      this.hideExternalImageDropMarker();
    }
  }

  onScroll() {
    // Auswahlrahmen scrollen nativ gemeinsam mit dem Editor; deshalb ist
    // während des normalen Scrollens keine geometrische Neuberechnung nötig.
    // Der Hover wird unabhängig vom Scroll-Event über refreshHoverLoop()
    // aktuell gehalten. Das Scroll-Event dient hier nur noch dazu, die
    // Scroll-Indikatoren sofort zu aktualisieren.
    this.updateScrollIndicators();
    // After a scroll, the previously previewed screen coordinate is stale.
    // The next native dragover will compute a fresh insertion position.
    this.hideExternalImageDropMarker();
    this.hideGridExternalDropMarker();
    this.externalFileDrop=null;
  }

  // Zeichnet den Hover-Rahmen in Bildschirmkoordinaten, beschränkt ihn aber
  // auf den tatsächlich sichtbaren Editor-Viewport. Der Hover-Rahmen liegt
  // bewusst als position:fixed-Element im Body, damit er nicht mit dem
  // scrollenden Editor mitverschoben wird. Dadurch kann er allerdings sonst
  // über feststehende UI-Elemente wie eine Editing-Toolbar laufen, wenn ein
  // Bild/PDF beim Scrollen hinter diese UI gerät. Die sichtbare Editorfläche
  // ist deshalb die harte Clipping-Grenze.
  setHoverMarkerRect(rect, padX = 0, padY = 0) {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      this.hoverMarker.style.display = 'none';
      this.hoverMarker.style.clipPath = 'none';
      return false;
    }

    const scrollDOM = this.view.scrollDOM || this.view.dom;
    const viewport = scrollDOM?.getBoundingClientRect?.();
    if (!viewport || viewport.width <= 0 || viewport.height <= 0) {
      this.hoverMarker.style.display = 'none';
      this.hoverMarker.style.clipPath = 'none';
      return false;
    }

    const marker = {
      left: rect.left - padX,
      top: rect.top - padY,
      right: rect.right + padX,
      bottom: rect.bottom + padY
    };
    marker.width = Math.max(1, marker.right - marker.left);
    marker.height = Math.max(1, marker.bottom - marker.top);

    // Liegt das Objekt vollständig außerhalb des sichtbaren Editor-
    // Viewports, gibt es keinen Hover-Rahmen zu zeichnen.
    if (marker.right <= viewport.left ||
        marker.left >= viewport.right ||
        marker.bottom <= viewport.top ||
        marker.top >= viewport.bottom) {
      this.hoverMarker.style.display = 'none';
      this.hoverMarker.style.clipPath = 'none';
      return false;
    }

    const clipTop = Math.max(0, viewport.top - marker.top);
    const clipRight = Math.max(0, marker.right - viewport.right);
    const clipBottom = Math.max(0, marker.bottom - viewport.bottom);
    const clipLeft = Math.max(0, viewport.left - marker.left);

    // 0.19.101: The hover refresh may run every animation frame while the mouse
    // remains over the LMS margin. Rewriting identical inline styles would
    // invalidate the editor/PDF viewer again without changing the marker.
    // Keep the live-geometry reads so scrolling and PDF resizing still work.
    const style = this.hoverMarker.style;
    const setIfChanged = (prop, value) => {
      if (style[prop] !== value) style[prop] = value;
    };
    setIfChanged('display', 'block');
    setIfChanged('top', `${Math.round(marker.top)}px`);
    setIfChanged('left', `${Math.round(marker.left)}px`);
    setIfChanged('width', `${Math.round(marker.width)}px`);
    setIfChanged('height', `${Math.round(marker.height)}px`);
    const clip = (clipTop || clipRight || clipBottom || clipLeft)
      ? `inset(${Math.round(clipTop)}px ${Math.round(clipRight)}px ${Math.round(clipBottom)}px ${Math.round(clipLeft)}px)`
      : 'none';
    setIfChanged('clipPath', clip);

    return true;
  }

  updateMediaHoverMarker() {
    if (!this.hoverMediaEl || !this.hoverMediaEl.isConnected || !this.hoverMarker) return;

    const rect = this.hoverMediaEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      this.hoverMarker.style.display = 'none';
      return;
    }

    const scrollDOM = this.view.scrollDOM || this.view.dom;
    const scrollRect = scrollDOM.getBoundingClientRect();
    const pad = 4;
    this.hoverMarker.style.display = 'block';
    this.hoverMarker.style.top = `${Math.round(rect.top - scrollRect.top + scrollDOM.scrollTop - pad)}px`;
    this.hoverMarker.style.left = `${Math.round(rect.left - scrollRect.left + scrollDOM.scrollLeft - pad)}px`;
    this.hoverMarker.style.width = `${Math.max(1, Math.round(rect.width + pad * 2))}px`;
    this.hoverMarker.style.height = `${Math.max(1, Math.round(rect.height + pad * 2))}px`;
  }

  updateScrollIndicators() {
    if (!this.scrollUpIndicator || !this.scrollDownIndicator) return;

    const scrollDOM = this.view.scrollDOM;
    if (!scrollDOM || this.mobileSurface) {
      this.scrollUpIndicator.style.display = "none";
      this.scrollDownIndicator.style.display = "none";
      return;
    }

    const epsilon = 1;
    const canScrollUp = scrollDOM.scrollTop > epsilon;
    const canScrollDown = scrollDOM.scrollTop + scrollDOM.clientHeight < scrollDOM.scrollHeight - epsilon;

    const zone = Math.max(1, Number(lmsPluginSettings.scrollZone) || DEFAULT_SCROLL_ZONE);

    // Die sichtbare Fläche der beiden Indikatoren entspricht exakt der
    // konfigurierten Auto-Scroll-Zone. Dadurch markiert die Abdunklung
    // tatsächlich den gesamten sensitiven Bereich und nicht nur die kleine
    // Fläche direkt hinter dem Pfeil.
    this.scrollUpIndicator.style.height = `${zone}px`;
    this.scrollDownIndicator.style.height = `${zone}px`;

    this.scrollUpIndicator.style.display = "flex";
    this.scrollDownIndicator.style.display = "flex";

    this.scrollUpIndicator.classList.toggle("is-visible", canScrollUp);
    this.scrollDownIndicator.classList.toggle("is-visible", canScrollDown);
  }

  insideOverlay(x, y) {
    const r = this.overlay.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  setHover(target, force = false) {
    // Die 1-px-Grenze unter einem Callout ist ein virtuelles Drag-Ziel,
    // kein auswählbarer visueller Block. Beim bloßen Hover darf der
    // allgemeine Marker daraus keine blaue Linie zeichnen. Die
    // Drag-Zielauflösung selbst bleibt vollständig erhalten.
    if (!target || target.isCalloutBoundary) {
      this.clearHover();
      return;
    }
    const targetKey = target.kind === 'inline'
      ? `inline:${target.subtype}:${target.from}:${target.to}`
      : `block:${target.first ?? target.line}:${target.last ?? target.line}`;

    // CodeMirror kann beim Ändern der Auswahl das aktuelle .cm-line-DOM-Element
    // neu erzeugen. Dann zeigt this.hoverEl noch auf das alte, nicht mehr im DOM
    // befindliche Element. In diesem Fall darf der vorhandene Hover-Zustand nicht
    // als gültig betrachtet werden, sonst wird der Rahmen erst nach einem
    // tatsächlichen Verlassen und erneuten Betreten der Zeile wieder aufgebaut.
    const hoverElementStillValid = this.hoverEl
      ? this.hoverEl.isConnected && this.hoverEl.classList.contains('lms-hover-line')
      : this.hoverMarker.style.display !== 'none';

    const visualConnected = !(target.visualElement instanceof Element) || target.visualElement.isConnected;
    const unchangedTarget = this.hoverLine === targetKey && hoverElementStillValid && visualConnected;
    if (!force && unchangedTarget) return;
    // 0.19.101: A forced refresh must still measure the current block geometry,
    // but need not erase and recreate an already valid marker first.
    if (!unchangedTarget) this.clearHover();

    if (target.kind === 'inline') {
      this.hoverLine = targetKey;
      this.hoverMediaEl = target.element || null;
      const rect = target.visualRect;
      const pad = target.subtype === 'media' ? 4 : 2;
      this.setHoverMarkerRect(rect, pad, pad);
      return;
    }

    const line = target.line;
    const doc = this.view.state.doc;
    const first = target.first ?? line;
    const last = target.last ?? line;

    // Ein Callout wird nur über die schmale Aktivierungszone ganz oben
    // getroffen. Sein Hover-/Auswahlrahmen muss trotzdem den gesamten
    // gerenderten Callout umfassen. Die Titelzeile darf niemals als eigener
    // visueller Block verwendet werden.
    if (target.isCalloutTarget && target.visualElement instanceof Element) {
      const liveRect = target.visualElement.getBoundingClientRect();
      if (liveRect.width > 0 && liveRect.height > 0) {
        this.hoverLine = `block:${first}:${last}`;
        this.setHoverMarkerRect(liveRect, 10, 0);
        return;
      }
    }

    // Quotierte Leerzeilen innerhalb eines Callouts sind echte LMS-Blöcke,
    // aber ihre Geometrie ist die sichtbare Lücke zwischen den Absätzen.
    // Niemals auf die .cm-line-Geometrie zurückfallen, weil diese beim
    // Live-Preview-Widget den gesamten Callout umfassen kann.
    if (target.isCalloutEmpty) {
      // 0.18.138: Quoted empty lines that actually have a visual spacer are
      // individually selectable. Preserve the former invisible fallback for
      // gaps without measurable height.
      if (target.isCalloutVisualEmpty && target.visualRect) {
        this.hoverLine = `block:${first}:${last}`;
        this.setHoverMarkerRect(target.visualRect, 10, 0);
        return;
      }
      // Eine quotierte Leerzeile innerhalb eines Callouts bleibt ein echter
      // LMS-Block und kann weiterhin als Ziel für Auswahl/Move dienen.
      // Visuell soll sie aber keinen Hover-Rahmen erzeugen: Die `>`-Zeile ist
      // im Live Preview nicht als eigener sichtbarer Block vorhanden und die
      // Darstellung als Rahmen würde eine künstliche Linie zwischen den
      // Absätzen erzeugen.
      this.hoverLine = `block:${first}:${last}`;
      this.hoverMarker.style.display = 'none';
      this.hoverMarker.style.clipPath = 'none';
      return;
    }

    const firstLine = doc.line(first);
    const lastLine = doc.line(last);

    // A selected generic file widget can be replaced on CM6 view updates.
    // Reacquire it by its verified source line; never fall back to the
    // neighboring Markdown .cm-line while the file widget is not available.
    if (target.visualElement instanceof Element &&
        target.visualElement.matches('.internal-embed.file-embed.mod-generic')) {
      const sourceLine = target.logicalLine ?? target.line;
      const fileEl = target.visualElement.isConnected
        ? target.visualElement
        : currentGenericFileElementForLine(this.view, sourceLine);
      const liveRect = fileEl?.getBoundingClientRect();
      if (liveRect && liveRect.width > 0 && liveRect.height > 0) {
        target.visualElement = fileEl;
        this.hoverLine = `block:${first}:${last}`;
        this.setHoverMarkerRect(liveRect, 10, 6);
      }
      return;
    }

    // Ein tatsächlich erkanntes visuelles Embed ist maßgeblich. Seine DOM-
    // Geometrie darf nicht anschließend durch die Breite der .cm-line
    // überschrieben werden. Das ist insbesondere für per CSS verkleinerte
    // PDFs wichtig.
    if (target.visualElement instanceof Element) {
      const isPdf = target.visualElement.classList.contains('pdf-embed');

      if (isPdf) {
        // Der native PDF-Embed kann beim Scrollen von Obsidian neu erzeugt
        // werden. Dann zeigt target.visualElement noch auf das alte,
        // inzwischen abgehängte DOM-Element. In diesem Fall darf der PDF-
        // Rahmen NICHT in den normalen .cm-line-Fallback fallen: Die
        // ausgeblendete Markdown-Quellzeile würde sonst zu einem
        // fensterbreiten Rahmen führen. Das aktuelle Embed wird deshalb über
        // die logische Quellzeile erneut gesucht.
        const logicalLine = target.logicalLine ?? pdfSourceLineForElement(this.view, target.visualElement);
        let pdfEl = target.visualElement.isConnected ? target.visualElement : null;
        if (!pdfEl && logicalLine != null) {
          pdfEl = currentPdfElementForLine(this.view, logicalLine);
          if (pdfEl) target.visualElement = pdfEl;
        }

        const liveRect = pdfEl
          ? (pdfVisualGeometry(pdfEl) || pdfEl.getBoundingClientRect())
          : null;

        if (liveRect && liveRect.width > 0 && liveRect.height > 0) {
          this.hoverLine = `block:${first}:${last}`;
          this.setHoverMarkerRect(liveRect, 10, 6);
          return;
        }

        // PDF erkannt, aber aktuell kein gültiges Embed-DOM verfügbar:
        // keinesfalls auf die normale Zeilen-/Fensterbreiten-Geometrie
        // zurückfallen.
        return;
      }

      const liveRect = target.visualElement.getBoundingClientRect();
      if (liveRect.width > 0 && liveRect.height > 0) {
        this.hoverLine = `block:${first}:${last}`;
        this.setHoverMarkerRect(liveRect, 10, 6);
        return;
      }
    }

    // Native tables are a single element. Even if an Obsidian re-render has
    // replaced the table, never draw a single-row fallback selection frame.
    if (target.block?.kind === 'table') {
      const table=Array.from(this.view.contentDOM.querySelectorAll('table'))
        .find(el=>lmsRenderedTableSource(this.view,el)?.first===first);
      if (table) {
        const r=table.getBoundingClientRect();
        if(r.width>0&&r.height>0) {
          this.hoverLine=`block:${first}:${last}`;
          this.setHoverMarkerRect(r,10,6);
        }
      }
      return;
    }

    // Bei einem Markdown-Block (z. B. fenced Code) markieren wir die gesamte
    // visuelle Höhe des Blocks und nicht nur die einzelne .cm-line unter dem
    // Mauszeiger. Dadurch ist Hover bereits auf Blockebene konsistent mit
    // Auswahl und Drag.
    // Für den sichtbaren Hover-Rahmen verwenden wir ausschließlich die
    // tatsächlich gerenderten .cm-line-Rechtecke. lineBlockAt().top/bottom
    // sind CodeMirror-interne Dokumentkoordinaten und dürfen hier nicht
    // mit Bildschirmkoordinaten vermischt werden.
    const lineRects = [];
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      const rects = sourceRangeRects(this.view, line.from, line.to);
      // Range-Rechtecke können bei einer leeren Zeile fehlen. In diesem Fall
      // greifen wir direkt auf das gerenderte .cm-line-Element zurück.
      if (rects.length) lineRects.push(...rects);
    }

    let visualRect = target.visualRect || rectUnion(lineRects);

    // Wenn die Zielermittlung bereits das tatsächlich sichtbare Embed-Element
    // geliefert hat, behalten wir dessen Geometrie. Das ist insbesondere bei
    // per CSS verkleinerten PDF-Containern wichtig.
    if (target.visualElement instanceof Element) {
      const liveRect = target.visualElement.getBoundingClientRect();
      if (liveRect.width > 0 && liveRect.height > 0) visualRect = liveRect;
    }

    // Für normale Textzeilen ist das Range-Rechteck manchmal nur so breit wie
    // der Text. Der Rahmen soll jedoch die komplette Editorbreite umfassen.
    const lineElements = Array.from(this.view.contentDOM.querySelectorAll('.cm-line'))
      .filter(el => {
        if (!(el instanceof HTMLElement)) return false;
        try {
          const pos = this.view.posAtDOM(el, 0);
          if (pos == null) return false;
          const number = doc.lineAt(pos).number;
          return number >= first && number <= last;
        } catch (_) {
          return false;
        }
      });

    const elementRects = lineElements
      .map(el => el.getBoundingClientRect())
      .filter(r => r.width > 0 && r.height > 0);

    if (elementRects.length) {
      const elementUnion = rectUnion(elementRects);
      if (elementUnion) visualRect = elementUnion;
    }

    // PDFs können per CSS vom normalen Editor-/Zeilenmaß auf eine feste
    // Breite/Höhe reduziert werden (z. B. .pdf-embed { width: 600px }).
    // Die .cm-line selbst bleibt dabei weiterhin so breit wie der Editor.
    // Deshalb verwenden wir für einen PDF-Block die tatsächlich gerenderte
    // Geometrie des äußeren PDF-Containers. Damit folgt der Rahmen exakt
    // der vom Benutzer per CSS festgelegten Größe.
    let pdfVisualRect = null;
    const pdfElements = Array.from(this.view.contentDOM.querySelectorAll('.pdf-embed'))
      .filter(el => el instanceof HTMLElement);

    for (const el of pdfElements) {
      const sourceNumber = pdfSourceLineForElement(this.view, el);
      if (sourceNumber == null || sourceNumber < first || sourceNumber > last) continue;

      const rect = pdfVisualGeometry(el);
      if (rect && rect.width > 0 && rect.height > 0) {
        pdfVisualRect = rect;
        break;
      }
    }

    if (pdfVisualRect) {
      visualRect = pdfVisualRect;
    }

    if (!visualRect) {
      // Nur als letzter Fallback CodeMirror-Geometrie verwenden.
      const firstBlock = this.view.lineBlockAt(firstLine.from);
      const lastBlock = this.view.lineBlockAt(lastLine.from);
      if (!firstBlock || !lastBlock) return;
      const contentRect = this.view.contentDOM.getBoundingClientRect();
      visualRect = {
        left: contentRect.left,
        top: contentRect.top + firstBlock.top,
        right: contentRect.right,
        bottom: contentRect.top + lastBlock.bottom,
        width: contentRect.width,
        height: lastBlock.bottom - firstBlock.top
      };
    }

    const contentRect = this.view.contentDOM.getBoundingClientRect();
    const useVisualWidth = Boolean(pdfVisualRect);
    const left = useVisualWidth ? visualRect.left : contentRect.left;
    const right = useVisualWidth ? visualRect.right : contentRect.right;

    this.hoverLine = `block:${first}:${last}`;
    const hoverRect = {
      left,
      top: visualRect.top,
      right,
      bottom: visualRect.bottom,
      width: right - left,
      height: visualRect.bottom - visualRect.top
    };
    this.setHoverMarkerRect(hoverRect, 10, 0);
  }

  setSelectionVisualActive(active, preserveHeadingMarkup = false) {
    // Die Heading-Markierung muss vor dem Aktivieren der sichtbaren LMS-Auswahl
    // ausgeblendet werden. Dadurch gibt es keinen sichtbaren Zwischenzustand,
    // in dem erst die # erscheinen und danach verschwinden.
    if (active) this.syncSelectedHeadingMarkupVisibility();

    if (this.view?.dom) {
      // 0.19.104 – Isolationstest: Die Zustandsklasse gehört nur auf die
      // CodeMirror-Auswahlebene, nicht auf den gesamten Editor. Ein Klassen-
      // wechsel am Editor-Root invalidierte im PDF-Trace tausende Nachfahren
      // unmittelbar vor einer notwendigen Geometriemessung.
      // Ein eventuell verbliebener Root-Zustand aus einer alten Laufzeit wird
      // einmalig entfernt, danach bleibt der Editor-Root unangetastet.
      if (this.view.dom.classList.contains('lms-selection-active')) {
        this.view.dom.classList.remove('lms-selection-active');
      }
      const selectionLayer = this.view.scrollDOM?.querySelector('.cm-selectionLayer');
      if (selectionLayer && selectionLayer.classList.contains('lms-selection-active') !== Boolean(active)) {
        selectionLayer.classList.toggle('lms-selection-active', Boolean(active));
      }
    }
    if (!active) {
      this.clearSelectionMarkers(true);
      if (this.hoverMarker) this.hoverMarker.classList.remove('lms-selected-marker');
      if (!preserveHeadingMarkup) this.clearHeadingMarkupOverlays();
    }
  }

  syncSelectedHeadingMarkupVisibility() {
    if (!this.view?.dom) return;
    if (!this.marginSelectionActive) {
      this.clearHeadingMarkupOverlays();
      return;
    }

    // Wichtig: Bei einer bereits aktiven LMS-Auswahl darf die bestehende
    // Verdeckung der Heading-Markierung nicht kurz entfernt und unmittelbar
    // danach wieder gesetzt werden. Genau dieses Entfernen/Wieder-Setzen
    // verursacht den beobachteten kurzen Sprung der Überschrift bei einem
    // weiteren Klick auf den Mausfläche.
    //
    // Deshalb behalten wir die bereits verborgenen Elemente bei und ergänzen
    // nur solche Marker, die nach einem DOM-Refresh neu entstanden sind.
    const hidden = new Set(this.headingMarkupHiddenWrappers || []);

    const ranges = this.selectionLineRangesForLms();
    if (!ranges.length) return;
    const doc = this.view.state.doc;
    const seenLines = new Set();
    for (const [first, last] of ranges) {
      for (let lineNo = first; lineNo <= last; lineNo++) seenLines.add(lineNo);
    }

    for (const lineNo of seenLines) {
      const line = doc.line(lineNo);
      const match = line.text.match(/^(\s*)(#{1,6})(?=\s+)/);
      if (!match) continue;
      const hashCount = match[2].length;

      let lineEl = null;
      try {
        const dom = this.view.domAtPos(line.from);
        const node = dom?.node;
        lineEl = node?.nodeType === Node.ELEMENT_NODE
          ? node.closest('.cm-line')
          : node?.parentElement?.closest('.cm-line');
      } catch (_) {}
      if (!lineEl) continue;

      const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue || '';
        const startIndex = text.search(/#{1,6}(?=\s|$)/);
        if (startIndex < 0) continue;

        let before = '';
        try {
          const beforeRange = document.createRange();
          beforeRange.setStart(lineEl, 0);
          beforeRange.setEnd(node, startIndex);
          before = beforeRange.toString();
        } catch (_) { continue; }
        if (!/^\s*$/.test(before)) continue;

        const hashText = text.slice(startIndex, startIndex + hashCount);
        if (!/^#{1,6}$/.test(hashText)) continue;

        // Nicht den Textknoten umschließen: CodeMirror kann dadurch die
        // Live-Preview-Struktur neu aufbauen und einen sichtbaren Sprung
        // verursachen. Stattdessen wird das bereits vorhandene DOM-Element
        // verwendet, das die Markdown-Marker enthält.
        let markerEl = node.parentElement;
        while (markerEl && markerEl !== lineEl) {
          const markerText = (markerEl.textContent || '').trim();
          if (markerText === hashText) break;
          markerEl = markerEl.parentElement;
        }
        if (!markerEl || markerEl === lineEl) continue;

        try {
          if (!hidden.has(markerEl)) {
            markerEl.classList.add('lms-heading-markup-hidden');
            this.headingMarkupHiddenWrappers.push(markerEl);
          }
        } catch (_) {}
        break;
      }
    }
  }

  clearHeadingMarkupOverlays() {
    if (!this.headingMarkupHiddenWrappers) this.headingMarkupHiddenWrappers = [];
    for (const element of this.headingMarkupHiddenWrappers) {
      try {
        element.classList.remove('lms-heading-markup-hidden');
      } catch (_) {}
    }
    this.headingMarkupHiddenWrappers = [];
  }

  setImageCaretSuppressed(active) {
    if (!this.view?.dom) return;
    // 0.19.102: The caret belongs to the content and cursor layer, not the
    // entire CodeMirror editor. Mutating a class on the editor root invalidated
    // thousands of descendant styles just before a synchronous embed measure.
    // Keep the existing visual behavior, but scope each write to its real owner.
    const hidden = Boolean(active);
    const content = this.view.contentDOM;
    const cursorLayer = this.view.scrollDOM?.querySelector('.cm-cursorLayer');
    for (const el of [content, cursorLayer]) {
      if (el && el.classList.contains('lms-image-selected-no-caret') !== hidden) {
        el.classList.toggle('lms-image-selected-no-caret', hidden);
      }
    }
  }

  showSelectedMarker(target) {
    if (!target || !this.hoverMarker) return;
    this.selectedHoverTarget = target;
    this.setHover(target, true);
    this.hoverMarker.classList.remove('lms-selected-marker');
    this.hoverMarker.style.display = 'none';
  }

  appendSelectionMarker(marker) {
    // Attach to the original CodeMirror scroll layer only if a second
    // selection frame is actually drawn. Preserve the original positioning.
    if (this.selectionMarkerHost.parentNode !== this.view.scrollDOM) {
      this.view.scrollDOM.appendChild(this.selectionMarkerHost);
    }
    this.selectionMarkerHost.appendChild(marker);
  }

  clearSelectionMarkers(disconnectResizeObserver = false) {
    for (const marker of this.selectionMarkers || []) {
      try { marker.remove(); } catch (_) {}
    }
    this.selectionMarkers = [];
    if (this.selectionMarkerHost?.childNodes.length) this.selectionMarkerHost.replaceChildren();
    if (!this.marginSelectionActive) this.selectedPdfElements?.clear();
    if (disconnectResizeObserver && this.selectionResizeObserver) {
      this.selectionResizeObserver.disconnect();
      this.selectionResizeElements.clear();
    }
  }

  syncSelectionResizeObserver(blocks, doc) {
    if (!this.selectionResizeObserver) return;

    const next = new Set();
    for (const block of blocks) {
      // Ein repräsentativer cm-line pro Block reicht für die Größenänderungs-
      // Erkennung: Änderungen an Schriftgröße/Zeilenhöhe verändern auch diese
      // Zeile. Dadurch müssen bei großen Code-/Textblöcken nicht sämtliche
      // Zeilen beobachtet werden.
      const el = Array.from(this.view.contentDOM.querySelectorAll('.cm-line')).find(el => {
        try {
          const pos = this.view.posAtDOM(el, 0);
          if (pos == null) return false;
          const n = doc.lineAt(pos).number;
          return n === block.first;
        } catch (_) { return false; }
      });
      if (el) next.add(el);
    }

    for (const el of this.selectionResizeElements) {
      if (!next.has(el)) this.selectionResizeObserver.unobserve(el);
    }
    for (const el of next) {
      if (!this.selectionResizeElements.has(el)) this.selectionResizeObserver.observe(el);
    }
    this.selectionResizeElements = next;
  }

  // Only a logically selected block may act as a special callout-geometry
  // anchor. The current selection is the LMS range snapshot, not the old
  // selectedHoverTarget pointer.
  lmsTargetIsCoveredBySelection(target, ranges) {
    const first = target?.first ?? target?.line;
    const last = target?.last ?? target?.line;
    return Number.isInteger(first) && Number.isInteger(last) &&
      (ranges || []).some(([rangeFirst, rangeLast]) =>
        first >= rangeFirst && last <= rangeLast);
  }

  refreshSelectionMarkers() {
    this.clearSelectionMarkers();
    if (!this.marginSelectionActive) return;

    const ranges = this.selectionLineRangesForLms();
    if (!ranges.length) return;
    const doc = this.view.state.doc;
    const blocks = [];
    const livePreview = this.isLivePreview();
    const calloutSelectionPairs = new Map();

    // Zerlegt jede Auswahl in die darin enthaltenen LMS-Blöcke. Dadurch
    // bleiben Cmd-Auswahlen wirklich getrennt und eine Shift-Auswahl wird
    // als Reihe einzelner Blöcke dargestellt statt als ein großer Rahmen.
    for (const [rangeFirst, rangeLast] of ranges) {
      let n = rangeFirst;
      while (n <= rangeLast) {
        const block = markdownBlockRange(this.view, n);
        // A normal Callout's marker is intentionally only one logical LMS
        // source block, while clicking its title selects its ENTIRE source
        // range. When that complete range is selected (including via Cmd),
        // render ONE container frame instead of a marker-line frame plus
        // child frames. Partial selections inside a Callout retain their
        // existing independent child markers.
        const info = block?.kind === 'callout' && block?.callout?.first === n
          ? block.callout : null;
        const completeContainer = info && !['LMS-GRID', 'LMS-WEB', 'LMS-FILE'].includes(info.type) &&
          info.last <= rangeLast;
        const first = block?.first ?? n;
        const last = completeContainer ? info.last : Math.min(rangeLast, block?.last ?? n);
        const key = `${first}:${last}`;
        // Required separators never get their own selection frame.
        if (!(first === last && isRequiredLmsSelectionSeparatorLine(this.view, first)) &&
            !blocks.some(b => b.key === key)) blocks.push({ first, last, key,
              kind: completeContainer ? 'callout' : block?.kind });
        n = Math.max(n + 1, last + 1);
      }
    }

    // Die Resize-Beobachtung wird nur bei einer echten Änderung der Auswahl
    // synchronisiert. Beim normalen Refresh (z. B. durch andere UI-Aktionen)
    // bleiben bereits beobachtete Elemente registriert. Dadurch erzeugt ein
    // Resize-Callback keine neue Beobachtungs-Kaskade.
    this.syncSelectionResizeObserver(blocks, doc);

    // 0.18.143: A Cmd-click can remove the first selected callout child
    // while other children remain selected.  The former visual anchor must
    // not draw a selection marker after it has left the LMS selection ranges.
    // Preserve the special geometry of an anchor that IS still selected.
    let current = this.selectedHoverTarget;
    const currentFirst = current?.block?.first ?? current?.first ?? current?.line;
    const currentLast = current?.block?.last ?? current?.last ?? current?.line;
    if (currentFirst === currentLast &&
        isRequiredLmsSelectionSeparatorLine(this.view, currentFirst)) {
      // No stale single-target frame after a document normalization/refresh.
      this.selectedHoverTarget = null;
      current = null;
    }
    const isStandaloneImage = block => block?.kind === 'image' && !block.callout &&
      block.first >= 1 && block.first <= doc.lines && Boolean(lmsGridImageSource(doc.line(block.first).text));
    const currentIsImage = isStandaloneImage(current?.block);
    if ((current?.block?.callout || currentIsImage) &&
        !this.lmsTargetIsCoveredBySelection(current, ranges)) {
      this.selectedHoverTarget = null;
      current = null;
    }
    // Images have their own geometry for every selected source line. A
    // clipped hover marker may disappear entirely when its image scrolls out.
    if (currentIsImage) current = null;

    for (const block of blocks) {
      // Der aktuell angeklickte einzelne Block wird weiterhin vom normalen
      // hoverMarker dargestellt. Bei einer Mehrblock-Auswahl erzeugen wir
      // dagegen auch für ihn einen eigenen Auswahlrahmen.
      const isExactCurrent = current &&
        (current.first ?? current.line) === block.first &&
        (current.last ?? current.line) === block.last;

      // Für den aktuellen PDF-/Bildblock ist die bestehende visuelle
      // Geometrie zuverlässiger als die Markdown-Zeilen-Geometrie. Bei einer
      // alleinigen Auswahl bleibt deshalb ausschließlich der bestehende
      // Marker zuständig.
      if (isExactCurrent) continue;

      // Native table selection is one visible unit, never isolated cells.
      if (livePreview && block.kind === 'table') {
        const table=Array.from(this.view.contentDOM.querySelectorAll('table'))
          .find(el=>lmsRenderedTableSource(this.view,el)?.first===block.first);
        if (table) {
          const rect=table.getBoundingClientRect();
          if (rect.width>0&&rect.height>0) {
            const marker=document.createElement('div');
            marker.className='lms-hover-marker lms-selected-marker lms-multi-selection-marker';
            marker.setAttribute('aria-hidden','true');
            marker.style.display='block';
            marker.style.position='absolute';
            const scrollRect=this.view.scrollDOM.getBoundingClientRect();
            marker.style.top=`${Math.round(rect.top-scrollRect.top+this.view.scrollDOM.scrollTop)}px`;
            marker.style.left=`${Math.round(rect.left-scrollRect.left+this.view.scrollDOM.scrollLeft-10)}px`;
            marker.style.width=`${Math.round(rect.width+20)}px`;
            marker.style.height=`${Math.round(rect.height)}px`;
            this.appendSelectionMarker(marker);
            this.selectionMarkers.push(marker);
          }
        }
        continue;
      }

      // Independently selected trailing quoted empty line: never use the
      // encompassing CodeMirror callout-widget rectangle as a selection box.
      if (livePreview && /^\s*>\s*$/.test(doc.line(block.first).text) && block.first === block.last) {
        const emptyRect = calloutQuotedEmptyVisualForLine(this.view, block.first);
        if (emptyRect) {
          const marker = document.createElement('div');
          marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
          marker.setAttribute('aria-hidden', 'true');
          marker.style.display = 'block';
          const scroller = this.view.scrollDOM;
          const scrollRect = scroller.getBoundingClientRect();
          marker.style.position = 'absolute';
          marker.style.top = `${Math.round(emptyRect.top - scrollRect.top + scroller.scrollTop)}px`;
          marker.style.left = `${Math.round(emptyRect.left - scrollRect.left + scroller.scrollLeft - 10)}px`;
          marker.style.width = `${Math.round(emptyRect.width + 20)}px`;
          marker.style.height = `${Math.max(1, Math.round(emptyRect.height))}px`;
          this.appendSelectionMarker(marker);
          this.selectionMarkers.push(marker);
          continue;
        }
      }

      // Generic files are CM6 block widgets without a .cm-line. A second
      // selected file must therefore use its own live DOM rectangle.
      if (livePreview && block.first === block.last && isGenericFileEmbedTarget(this.view, {line: block.first})) {
        const fileEl = currentGenericFileElementForLine(this.view, block.first);
        const fileRect = fileEl?.getBoundingClientRect();
        if (fileRect && fileRect.width > 0 && fileRect.height > 0) {
          const marker = document.createElement('div');
          marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
          marker.setAttribute('aria-hidden', 'true');
          marker.style.display = 'block';
          marker.style.position = 'absolute';
          const scroller = this.view.scrollDOM;
          const scrollRect = scroller.getBoundingClientRect();
          marker.style.top = `${Math.round(fileRect.top - scrollRect.top + scroller.scrollTop - 6)}px`;
          marker.style.left = `${Math.round(fileRect.left - scrollRect.left + scroller.scrollLeft - 10)}px`;
          marker.style.width = `${Math.round(fileRect.width + 20)}px`;
          marker.style.height = `${Math.max(1, Math.round(fileRect.height + 12))}px`;
          this.appendSelectionMarker(marker);
          this.selectionMarkers.push(marker);
        }
        continue;
      }

      // PDFs werden zuerst über den logischen Markdown-Block identifiziert. Das visuelle
      // Element wird über DOM-Neuaufbauten von Live Preview hinweg zwischengespeichert, sodass spätere Cmd-/Shift-
      // selection cannot make an already selected PDF disappear.
      const pdfLinesInBlock = [];
      for (let n = block.first; livePreview && n <= block.last; n++) {
        const text = doc.line(n).text;
        if (/!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]|!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(text)) {
          pdfLinesInBlock.push(n);
        }
      }
      if (pdfLinesInBlock.length) {
        let selectedPdf = null;
        let selectedLine = null;
        for (const pdfLine of pdfLinesInBlock) {
          let candidate = this.selectedPdfElements.get(pdfLine);
          if (!(candidate instanceof Element) || !candidate.isConnected) {
            candidate = currentPdfElementForLine(this.view, pdfLine);
            if (candidate instanceof Element) this.selectedPdfElements.set(pdfLine, candidate);
          }
          if (candidate instanceof Element) {
            selectedPdf = candidate;
            selectedLine = pdfLine;
            break;
          }
        }
        const pdfRect = selectedPdf ? pdfVisualGeometry(selectedPdf) : null;
        if (selectedPdf && pdfRect && pdfRect.width > 0 && pdfRect.height > 0) {
          const marker = document.createElement('div');
          marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
          marker.setAttribute('aria-hidden', 'true');
          marker.style.display = 'block';
          const scrollRect = this.view.scrollDOM.getBoundingClientRect();
          const scrollTop = this.view.scrollDOM.scrollTop;
          const scrollLeft = this.view.scrollDOM.scrollLeft;
          marker.style.position = 'absolute';
          marker.style.top = `${Math.round(pdfRect.top - scrollRect.top + scrollTop)}px`;
          marker.style.left = `${Math.round(pdfRect.left - scrollRect.left + scrollLeft - 10)}px`;
          marker.style.width = `${Math.round(pdfRect.width + 20)}px`;
          marker.style.height = `${Math.max(1, Math.round(pdfRect.height + 12))}px`;
          this.appendSelectionMarker(marker);
          this.selectionMarkers.push(marker);
        }
        continue;
      }

      // Ein ausgewählter Callout wird visuell als Ganzes markiert. Der
      // Callout-Titel ist kein eigener LMS-Block; deshalb darf hier nicht die
      // Markerzeile bzw. deren .cm-line-Geometrie als Auswahlrahmen dienen.
      if (livePreview && block.kind === 'callout') {
        const calloutEl = lmsCalloutPairs(this.view).find(({info}) =>
          info.first === block.first && info.last === block.last)?.el || null;
        if (calloutEl) {
          const calloutRect = calloutEl.getBoundingClientRect();
          if (calloutRect.width > 0 && calloutRect.height > 0) {
            const marker = document.createElement('div');
            marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
            marker.setAttribute('aria-hidden', 'true');
            marker.style.display = 'block';
            const scrollRect = this.view.scrollDOM.getBoundingClientRect();
            const scrollTop = this.view.scrollDOM.scrollTop;
            const scrollLeft = this.view.scrollDOM.scrollLeft;
            marker.style.position = 'absolute';
            marker.style.top = `${Math.round(calloutRect.top - scrollRect.top + scrollTop)}px`;
            marker.style.left = `${Math.round(calloutRect.left - scrollRect.left + scrollLeft - 10)}px`;
            marker.style.width = `${Math.round(calloutRect.width + 20)}px`;
            marker.style.height = `${Math.max(1, Math.round(calloutRect.height))}px`;
            this.appendSelectionMarker(marker);
            this.selectionMarkers.push(marker);
            continue;
          }
        }
      }

      // Gerenderte Callout-Kinder besitzen normalerweise keine eigenen
      // .cm-line-Elemente. Die alte Fallback-Suche konnte deshalb nur den
      // zuletzt geklickten Absatz über selectedHoverTarget darstellen;
      // Cmd- und Shift-Auswahlen zeigten stattdessen häufig lediglich die
      // dazwischenliegenden >-Leerzeilen. Die Geometrie kommt nun für ALLE
      // ausgewählten Absätze aus derselben Zuordnung wie bei Hover/Klick.
      const calloutChildBlock = markdownBlockRange(this.view, block.first);
      if (livePreview && calloutChildBlock?.callout && calloutChildBlock.kind !== 'empty' &&
          calloutChildBlock.kind !== 'callout') {
        const info = calloutChildBlock.callout;
        const calloutKey = `${info.first}:${info.last}`;
        if (!calloutSelectionPairs.has(calloutKey)) {
          const pair = lmsCalloutPairs(this.view).find(item =>
            item.info.first === info.first && item.info.last === info.last
          );
          const contentEl = pair?.el?.querySelector('.callout-content');
          calloutSelectionPairs.set(calloutKey, contentEl
            ? calloutRenderedBlockVisualPairs(this.view, info, contentEl).pairs
            : []);
        }
        const visual = calloutSelectionPairs.get(calloutKey).find(pair =>
          pair.block.first === block.first && pair.block.last === block.last
        );
        if (visual?.visual?.rect) {
          const rect = visual.visual.rect;
          if (rect.width > 0 && rect.height > 0) {
            const marker = document.createElement('div');
            marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
            marker.setAttribute('aria-hidden', 'true');
            marker.style.display = 'block';
            marker.style.position = 'absolute';
            const scroller = this.view.scrollDOM;
            const scrollRect = scroller.getBoundingClientRect();
            marker.style.top = `${Math.round(rect.top - scrollRect.top + scroller.scrollTop)}px`;
            marker.style.left = `${Math.round(rect.left - scrollRect.left + scroller.scrollLeft - 10)}px`;
            marker.style.width = `${Math.round(rect.width + 20)}px`;
            marker.style.height = `${Math.max(1, Math.round(rect.height))}px`;
            this.appendSelectionMarker(marker);
            this.selectionMarkers.push(marker);
          }
        }
        // Do not fall back to .cm-line here: this would select the whole
        // CodeMirror callout widget or an unrelated quoted separator.
        continue;
      }

      const image = isStandaloneImage(block);
      let rect;
      if (image && livePreview) {
        rect = visualEmbedForLine(this.view, block.first)?.rect;
      }
      if (!rect && (!image || !livePreview)) {
        const elements = Array.from(this.view.contentDOM.querySelectorAll('.cm-line')).filter(el => {
          try {
            const pos = this.view.posAtDOM(el, 0);
            if (pos == null) return false;
            const n = doc.lineAt(pos).number;
            return n >= block.first && n <= block.last;
          } catch (_) { return false; }
        });
        rect = rectUnion(elements.map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0));
      }
      if (!rect) continue;

      const marker = document.createElement('div');
      marker.className = 'lms-hover-marker lms-selected-marker lms-multi-selection-marker';
      marker.setAttribute('aria-hidden', 'true');
      marker.style.display = 'block';
      const scrollRect = this.view.scrollDOM.getBoundingClientRect();
      const scrollTop = this.view.scrollDOM.scrollTop;
      const scrollLeft = this.view.scrollDOM.scrollLeft;
      marker.style.position = "absolute";
      const padY = image && livePreview ? 6 : 0;
      marker.style.top = `${Math.round(rect.top - scrollRect.top + scrollTop - padY)}px`;
      marker.style.left = `${Math.round(rect.left - scrollRect.left + scrollLeft - 10)}px`;
      marker.style.width = `${Math.round(rect.width + 20)}px`;
      marker.style.height = `${Math.max(1, Math.round(rect.height + 2 * padY))}px`;
      this.appendSelectionMarker(marker);
      this.selectionMarkers.push(marker);
    }

    // Der aktuell ausgewählte Block wird immer aus seiner echten Hover-
    // Geometrie übernommen. Das ist für Bilder und PDFs wichtig und sorgt
    // zugleich dafür, dass der normale hoverMarker anschließend frei für
    // den Block unter der Maus bleibt.
    if (current) {
      this.setHover(current, true);
      if (this.hoverMarker.style.display !== 'none') {
        const selected = this.hoverMarker.cloneNode(false);
        selected.classList.add('lms-selected-marker');
        selected.style.display = 'block';
        // The fixed hover is viewport-clipped. Selection frames live in the
        // editor's scroll layer, which clips them naturally as content moves.
        selected.style.clipPath = 'none';
        selected.setAttribute('aria-hidden', 'true');
        selected.style.position = "absolute";

        // Bei einem ausgewählten PDF niemals die Geometrie des Hover-Rahmens
        // als Quelle verwenden: Diese kann während eines Cmd/Shift-Dispatches
        // durch die Markdown-Quellzeile beeinflusst werden. Stattdessen wird
        // die aktuelle PDF-Visualgeometrie direkt aus dem Embed genommen.
        let selectedRect = null;
        let selectedRectFromHoverMarker = false;
        const selectedVisual = current.visualElement instanceof Element ? current.visualElement : null;
        const isSelectedImage = Boolean(selectedVisual && selectedVisual.matches?.('.image-embed, .internal-embed.image-embed, .media-embed'));
        if (selectedVisual?.classList.contains('pdf-embed')) {
          const logicalLine = current.logicalLine ?? pdfSourceLineForElement(this.view, selectedVisual);
          const pdfEl = selectedVisual.isConnected
            ? selectedVisual
            : (logicalLine != null ? currentPdfElementForLine(this.view, logicalLine) : null);
          selectedRect = pdfEl ? pdfVisualGeometry(pdfEl) : null;
        }
        if (!selectedRect && current?.block?.kind === 'list-item') {
          selectedRect = lmsListItemScreenRect(this.view, current.block);
        }
        if (!selectedRect) {
          selectedRect = this.hoverMarker.getBoundingClientRect();
          selectedRectFromHoverMarker = true;
        }
        const selectedScrollRect = this.view.scrollDOM.getBoundingClientRect();
        const selectedScrollTop = this.view.scrollDOM.scrollTop;
        const selectedScrollLeft = this.view.scrollDOM.scrollLeft;
        const pdfSelectionPadX = selectedVisual?.classList.contains('pdf-embed') ? 10 : 0;
        const pdfSelectionPadY = selectedVisual?.classList.contains('pdf-embed') ? 6 : 0;
        selected.style.top = `${Math.round(selectedRect.top - selectedScrollRect.top + selectedScrollTop - pdfSelectionPadY)}px`;
        selected.style.left = `${Math.round(selectedRect.left - selectedScrollRect.left + selectedScrollLeft - pdfSelectionPadX)}px`;
        if (selectedRectFromHoverMarker) {
          // Der Hover-Rahmen enthält bereits seine vollständige visuelle
          // Geometrie inklusive der für normale Textblöcke vorgesehenen
          // 10px-Seitenränder. Eine weitere +20-Erweiterung würde den
          // Auswahlrahmen gegenüber dem Hover-Rahmen vergrößern.
          // Deshalb übernimmt der Auswahlrahmen hier exakt dieselbe
          // Geometrie wie der Hover-Rahmen. Das gilt für Textblöcke und
          // Bilder gleichermaßen.
          selected.style.width = `${Math.round(selectedRect.width)}px`;
          selected.style.height = `${Math.max(1, Math.round(selectedRect.height))}px`;
        } else {
          // Für PDFs stammt selectedRect direkt aus der PDF-Visualgeometrie.
          // Der Hover-Rahmen erhält dafür 10px Seiten- und 6px Vertikal-
          // Padding. Der Auswahlrahmen übernimmt exakt dieselbe Geometrie.
          selected.style.width = `${Math.round(selectedRect.width + 20)}px`;
          selected.style.height = `${Math.max(1, Math.round(selectedRect.height + 12))}px`;
        }
        this.appendSelectionMarker(selected);
        this.selectionMarkers.push(selected);
        // Der ausgewählte Block darf nicht gleichzeitig den normalen Hover-Rahmen tragen.
        // setHover() kann außerdem .lms-hover-line am zugrunde liegenden
        // CodeMirror line; that pseudo-element would otherwise produce a
        // einen zweiten Rahmen über dem LMS-Auswahlrahmen legt. Deshalb den vollständigen
        // Hover-Zustand löschen, nachdem der Auswahlrahmen seine Geometrie übernommen hat.
        this.clearHover();
      }
      this.hoverMarker.classList.remove('lms-selected-marker');
      this.hoverMarker.style.display = 'none';

      // Der hoverMarker darf nach dem Erzeugen der Auswahlmarker nicht
      // dauerhaft verborgen bleiben. Bei aktiver Auswahl soll er weiterhin
      // den Block unter dem Mauszeiger anzeigen. Das ist besonders wichtig,
      // wenn refreshSelectionMarkers() durch Scrollen oder ResizeObserver
      // erneut aufgerufen wird.
      if (this.lastMouseX != null && this.lastMouseY != null &&
          this.insideOverlay(this.lastMouseX, this.lastMouseY) && !this.moveDrag) {
        const hoverTarget = targetAtY(this.view, this.lastMouseY);
        const hoverKey = hoverTarget
          ? (hoverTarget.kind === 'inline'
              ? `inline:${hoverTarget.subtype}:${hoverTarget.from}:${hoverTarget.to}`
              : `block:${hoverTarget.first ?? hoverTarget.line}:${hoverTarget.last ?? hoverTarget.line}`)
          : null;
        const selectedKey = current
          ? `block:${current.first ?? current.line}:${current.last ?? current.line}`
          : null;
        if (hoverTarget && hoverKey !== selectedKey) {
          this.setHover(hoverTarget, true);
        }
      }
    }
    this.syncSelectedHeadingMarkupVisibility();
  }

  scheduleSelectionVisualRefresh() {
    if (this.selectionVisualRefreshFrame != null) return;
    this.selectionVisualRefreshFrame = requestAnimationFrame(() => {
      this.selectionVisualRefreshFrame = null;
      if (!this.marginSelectionActive) return;
      // Obsidian kann nach einem Cmd/Shift-Dispatch die Live-Preview-DOM-
      // Struktur erst im folgenden Layout-Frame neu aufbauen. PDFs sind davon
      // besonders betroffen: Embed und Quellzeile können dabei ersetzt werden.
      // Deshalb werden die visuellen Selection-Marker genau einmal nach dem
      // DOM-Update erneut aus den aktuellen Elementen aufgebaut. Das betrifft
      // Auswahländerungen und von CodeMirror neu gerenderte Viewports.
      this.refreshSelectionMarkers();
      this.syncSelectedEmbedSourceVisibility();
      this.syncSelectedHeadingMarkupVisibility();
    });
  }

  refreshSelectedMarker() {
    if (!this.marginSelectionActive) return;
    this.refreshSelectionMarkers();
  }

  onMouseLeave() {
    this.stopHoverRefresh();
    this.stopAutoScroll();
    if (!this.marginSelectionActive) this.clearHover();
  }

  clearHover() {
    // Avoid DOM writes when clearing an already inactive hover state.
    if (this.hoverEl?.classList.contains('lms-hover-line')) {
      this.hoverEl.classList.remove('lms-hover-line');
    }
    this.hoverEl = null;
    this.hoverMediaEl = null;
    this.hoverLine = null;
    if (this.hoverMarker && this.hoverMarker.style.display !== 'none') {
      this.hoverMarker.style.display = 'none';
    }
  }

  onWheel(event) {
    // Die Overlay-Fläche liegt absichtlich über dem Editor. Deshalb würde
    // das normale Browser-Wheel-Scrolling hier beim Overlay enden. Wir geben
    // die Scrollbewegung stattdessen direkt an den CodeMirror-Scrollcontainer
    // dieses Editors weiter.
    //
    // Ctrl+Wheel wird nicht abgefangen, weil Browser/Obsidian dies u. a. für
    // Trackpad-Zoom bzw. vergleichbare Sonderfunktionen verwenden können.
    if (event.ctrlKey) return;

    const scrollDOM = this.view.scrollDOM;
    if (!scrollDOM) return;

    let factor = 1;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) factor = 16;
    else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) factor = scrollDOM.clientHeight || 1;

    event.preventDefault();
    event.stopPropagation();

    scrollDOM.scrollBy({
      left: event.deltaX * factor,
      top: event.deltaY * factor,
      behavior: "auto"
    });

    // Das Overlay übernimmt das Wheel selbst. Deshalb verlassen wir uns hier
    // nicht auf ein nachgelagertes scroll-Event: direkt nach scrollBy() wird
    // im nächsten Layout-Frame der Hover-Rahmen anhand der neuen
    // Bildschirmgeometrie neu aufgebaut. Das ist wichtig, weil der Rahmen
    // sonst an seiner alten Bildschirmposition stehen bleiben kann, obwohl
    // der Editor bereits weitergescrollt wurde.
    const refreshHover = () => {
      // Eine bestehende LMS-Auswahl gehört zum ausgewählten Dokumentblock.
      // Das Wheel darf sie niemals wieder in einen mausabhängigen Hover-
      // Rahmen verwandeln. Die Position der Auswahl wird ausschließlich
      // über onScroll()/refreshSelectedMarker() aktualisiert.
      if (this.lastMouseX == null || this.lastMouseY == null) return;
      if (!this.insideOverlay(this.lastMouseX, this.lastMouseY)) return;
      this.setHover(targetAtY(this.view, this.lastMouseY), true);
    };

    // Der Scrollcontainer und CodeMirrors Viewport-Messung können sich in
    // unterschiedlichen Frames aktualisieren. Deshalb prüfen wir nicht nur
    // einmal, sondern in den unmittelbar folgenden Layout-Frames erneut.
    // Es bleibt trotzdem eine endliche Folge pro Wheel-Ereignis.
    requestAnimationFrame(() => {
      refreshHover();
      requestAnimationFrame(() => {
        refreshHover();
        requestAnimationFrame(refreshHover);
      });
    });
  }


  getAutoScrollState(clientY) {
    if (!lmsPluginSettings?.autoScroll) return null;

    const rect = this.overlay.getBoundingClientRect();
    const zone = Math.max(1, Number(lmsPluginSettings.scrollZone) || DEFAULT_SCROLL_ZONE);
    const maxSpeed = Math.max(1, Number(lmsPluginSettings.scrollSpeed) || DEFAULT_SCROLL_SPEED);

    if (clientY < rect.top || clientY > rect.bottom) return null;

    if (clientY <= rect.top + zone) {
      const position = Math.max(0, Math.min(1, (rect.top + zone - clientY) / zone));
      // Bereits an der inneren Grenze der Zone soll Scrollen einsetzen.
      // Es beginnt dort bewusst langsam (20 % der Maximalgeschwindigkeit)
      // und steigt linear bis zur Maximalgeschwindigkeit am äußeren Rand.
      const intensity = 0.2 + position * 0.8;
      return { direction: -1, speed: maxSpeed * intensity };
    }

    if (clientY >= rect.bottom - zone) {
      const position = Math.max(0, Math.min(1, (clientY - (rect.bottom - zone)) / zone));
      const intensity = 0.2 + position * 0.8;
      return { direction: 1, speed: maxSpeed * intensity };
    }

    return null;
  }

  stopAutoScroll() {
    this.autoScrollPointerY = null;
    this.autoScrollDirection = 0;
    this.autoScrollSpeed = 0;
    // lastMouseX/lastMouseY gehören zur Hover-Verfolgung und dürfen hier
    // nicht gelöscht werden. Auch ohne aktiven Auto-Scroll benötigt
    // refreshHoverLoop() die letzte Bildschirmposition der Maus, um beim
    // Scrollen das Element unter dem unveränderten Mauszeiger neu zu bestimmen.
    if (this.autoScrollTimer != null) {
      window.clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
  }

  autoScrollStep() {
    if (this.autoScrollPointerY == null || !this.autoScrollDirection || !this.autoScrollSpeed) return;

    const scrollDOM = this.view.scrollDOM;
    if (!scrollDOM) return;

    // 16 ms entspricht ca. 60 Aktualisierungen pro Sekunde.
    const delta = this.autoScrollDirection * this.autoScrollSpeed * 0.016;
    const before = scrollDOM.scrollTop;
    const max = Math.max(0, scrollDOM.scrollHeight - scrollDOM.clientHeight);
    const target = Math.max(0, Math.min(max, before + delta));

    if (Math.abs(target - before) < 0.01) {
      this.stopAutoScroll();
      return;
    }

    scrollDOM.scrollTop = target;
    this.updateScrollIndicators();

    // Bei Drag-Auswahl muss sich die Selection mit dem neu sichtbaren Bereich
    // weiterbewegen. Beim bloßen Hover aktualisieren wir nur den Marker.
    if (this.moveDrag) {
      this.updateMoveTarget(this.autoScrollPointerY);
    } else {
      // Auto-Scroll verändert die Auswahl nicht. Während eines echten
      // Moves aktualisiert updateMoveTarget() die Drop-Position; ohne Move
      // bleibt es bei der reinen Hover-Anzeige.
      this.setHover(targetAtY(this.view, this.autoScrollPointerY));
    }
  }

  updateAutoScroll(clientY) {
    this.autoScrollPointerY = clientY;
    const state = this.getAutoScrollState(clientY);

    if (!state || state.speed <= 0) {
      this.stopAutoScroll();
      return;
    }

    this.autoScrollDirection = state.direction;
    this.autoScrollSpeed = state.speed;

    if (this.autoScrollTimer == null) {
      this.autoScrollTimer = window.setInterval(() => this.autoScrollStep(), 16);
    }
  }

  startMoveDrag(event, source) {
    if (!source) return false;

    this.moveDrag = {
      source,
      sources: Array.isArray(source) ? source : [source],
      targetLine: null,
      insertAt: null,
      active: true
    };
    this.pendingMove = null;

    // Während eines echten Moves darf ausschließlich die Ziellinie sichtbar
    // sein. Der normale Hover-Rahmen muss deshalb unmittelbar beim Übergang
    // von pendingMove -> moveDrag entfernt werden.
    this.clearHover();
    this.overlay.classList.add('lms-moving');
    this.updateMoveTarget(event.clientY);
    return true;
  }

  // Die CSS-Margins/Paddings der Fence-Zeilen (seit 0.18.191) sind nicht
  // zwingend in den zwischengespeicherten CodeMirror-LineBlock-Koordinaten
  // enthalten. Fuer die ZIELLINIE an einem Codeblock daher ausschliesslich
  // den tatsaechlichen Rahmen der ersten/letzten gerenderten Fence-Zeile
  // verwenden. Die semantische Einfuegeposition bleibt davon unberuehrt.
  renderedCodeblockDropEdge(block, after) {
    if (block?.kind !== 'codeblock') return null;
    const view = this.view;
    const lineNumber = after ? block.last : block.first;
    const className = after ? 'HyperMD-codeblock-end' : 'HyperMD-codeblock-begin';
    const selector = `.cm-line.${className}`;
    const docLine = view.state.doc.line(lineNumber);
    let row = null;

    // Bevorzugt die konkrete Markdown-Zeile, nicht irgendeinen Codeblock.
    try {
      const dom = view.domAtPos(docLine.from, 1);
      const node = dom?.node;
      const element = node?.nodeType === 1 ? node : node?.parentElement;
      const candidate = element?.closest('.cm-line');
      if (candidate?.classList.contains(className) && view.contentDOM.contains(candidate) &&
          view.state.doc.lineAt(view.posAtDOM(candidate, 0)).number === lineNumber) {
        row = candidate;
      }
    } catch (_) {}

    // CodeMirror kann an einer Fence-Grenze auf ein benachbartes DOM-Element
    // zeigen. Dann den gerenderten Fence ueber seine echte Quellzeile suchen.
    if (!row) {
      // At the closing fence, domAtPos(from, +1) can resolve to the next
      // rendered line. Looking backward from its END is more reliable.
      try {
        const dom = view.domAtPos(docLine.to, -1);
        const node = dom?.node;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        const candidate = element?.closest('.cm-line');
        if (candidate?.classList.contains(className) && view.contentDOM.contains(candidate)) {
          row = candidate;
        }
      } catch (_) {}
    }
    if (!row) {
      for (const candidate of view.contentDOM.querySelectorAll(selector)) {
        try {
          if (view.state.doc.lineAt(view.posAtDOM(candidate, 0)).number === lineNumber) {
            row = candidate;
            break;
          }
        } catch (_) {}
      }
    }
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || rect.width <= 0) return null;
    return after ? rect.bottom : rect.top;
  }

  // Wenn unmittelbar auf einen Codeblock ein anderer Block folgt, sind
  // "nach dem Codeblock" und "vor dem Folgeblock" dieselbe Markdown-Position.
  // Bei CodeMirror mit Codeblock-Margins kann dessen LineBlock.top jedoch
  // innerhalb des sichtbaren Codeblock-Rahmens liegen. Beide Zielbereiche
  // muessen daher auf dieselbe *gerenderte* Unterkante zeigen. Nur die
  // Ziellinie wird normalisiert, niemals Einfuegeposition/-richtung.
  renderedPrecedingCodeblockDropEdge(drop) {
    if (!drop || drop.after || !drop.targetBlock ||
        drop.targetBlock.kind === 'empty' || drop.targetBlock.callout) return null;
    const first = drop.targetBlock.first;
    if (!Number.isInteger(first) || first <= 1) return null;
    const previous = markdownBlockRange(this.view, first - 1);
    if (!previous || previous.kind !== 'codeblock' || previous.last !== first - 1) return null;
    // Eine echte Leerzeile oder eine abweichende Einfuegestelle darf niemals
    // auf die Codeblock-Kante abgebildet werden.
    if (drop.insertAt !== (previous.moveTo ?? previous.to)) return null;
    return this.renderedCodeblockDropEdge(previous, true);
  }

  // 0.18.202: Beim Hochziehen eines Codeblocks über die unmittelbar
  // davorliegende normale Leerzeile bleibt die in 0.18.201 korrigierte
  // Einfügeposition erhalten. Die Ziellinie wird aber am tatsächlichen
  // DOM-Rand DIESER Leerzeile platziert, nicht am (bei Codeblock-Margins
  // mitunter ungenauen) gecachten CodeMirror-LineBlock.top.
  renderedUpwardCodeblockBlankDropEdge(sources, drop) {
    if (!drop || !Array.isArray(sources) || sources.length !== 1) return null;
    const source = sources[0];
    const blank = drop.targetBlock;
    if (source?.kind !== 'codeblock' || source.callout ||
        !blank || blank.kind !== 'empty' || blank.callout ||
        blank.first !== blank.last || source.first !== blank.last + 1 ||
        drop.after !== false || drop.insertAt !== blank.from) return null;

    const view = this.view;
    const line = view.state.doc.line(blank.first);
    // Bei Leerzeilen kann domAtPos() auf beiden Seiten desselben Offsets
    // unterschiedliche Nachbarzeilen liefern. Nur die eindeutig passende
    // gerenderte .cm-line verwenden.
    for (const side of [1, -1]) {
      try {
        const dom = view.domAtPos(line.from, side);
        const node = dom?.node;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        const row = element?.closest('.cm-line');
        if (!row || !view.contentDOM.contains(row) ||
            row.classList.contains('HyperMD-codeblock') ||
            view.state.doc.lineAt(view.posAtDOM(row, 0)).number !== blank.first) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0) return rect.top;
      } catch (_) {}
    }
    // Fallback: tatsächliche Caret-Koordinate der Leerzeile; keine
    // Editor-Container-basierte LineBlock-Rechnung.
    try {
      const rect = view.coordsAtPos(line.from, 1);
      if (rect && Number.isFinite(rect.top)) return rect.top;
    } catch (_) {}
    return null;
  }

  // 0.18.206: Beim Abwaertsziehen eines einzelnen Codeblocks ueber echte,
  // unmittelbar folgende Leerzeilen muss die Ziellinie an der tatsaechlichen
  // Grenze der jeweils uebersprungenen Leerzeile liegen. Die zwischengespeicherte
  // CodeMirror-LineBlock-Geometrie kann den 30px-Margin des Codeblocks anders
  // behandeln und die Linie bereits am ANFANG der Leerzeile zeichnen.
  // Nur die Darstellung wird geaendert; insertAt/after und moveTextRanges()
  // bleiben unveraendert. Keine Callout- oder Mehrfachauswahl-Aenderungen.
  renderedDownwardCodeblockBlankDropEdge(sources, drop) {
    if (!drop || !Array.isArray(sources) || sources.length !== 1) return null;
    const source = sources[0];
    const blank = drop.targetBlock;
    if (source?.kind !== 'codeblock' || source.callout ||
        blank?.kind !== 'empty' || blank.callout ||
        blank.first !== blank.last || blank.first <= source.last) return null;

    const view = this.view;
    const doc = view.state.doc;
    const originalEnd = source.moveTo ?? source.to;
    if (drop.insertAt <= originalEnd) return null;
    // Nur eine direkt auf den Codeblock folgende Folge NORMALER Leerzeilen.
    // Dadurch bleiben Trennlinien, Ueberschriften und andere Nachbarbloecke
    // sowie alle Callout-spezifischen Zielbereiche unberuehrt.
    for (let n = source.last + 1; n <= blank.first; n++) {
      if (doc.line(n).text.trim() !== '') return null;
    }
    const line = doc.line(blank.first);
    const expectedInsertAt = drop.after
      ? (blank.first < doc.lines ? doc.line(blank.first + 1).from : line.to)
      : line.from;
    if (drop.insertAt !== expectedInsertAt) return null;

    // Prefer the physical DOM edge of the BLANK, not the codeblock fence or
    // lineBlockAt(): after blank N is its bottom; before blank N+1 is its top.
    // Both sides of the same Markdown insertion must therefore coincide.
    for (const side of [1, -1]) {
      try {
        const dom = view.domAtPos(line.from, side);
        const node = dom?.node;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        const row = element?.closest('.cm-line');
        if (!row || !view.contentDOM.contains(row) ||
            row.classList.contains('HyperMD-codeblock') ||
            doc.lineAt(view.posAtDOM(row, 0)).number !== blank.first) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0) return drop.after ? rect.bottom : rect.top;
      } catch (_) {}
    }
    return null;
  }

  // 0.18.205: Beim Abwaertsziehen eines Codeblocks ueber normale Leerzeilen
  // gibt es neben den Leerzeilen-Zielen auch das eigenstaendige Ziel NACH dem
  // folgenden Absatz. Die bisherige LineBlock.bottom-Koordinate kann durch
  // Codeblock-Margins/Zeilenumbruch innerhalb des Absatzes liegen. Nur die
  // visuelle Ziellinie dieses letzten Ziels an das gerenderte Absatzende
  // setzen; `after`, `insertAt` und die beiden Leerzeilen-Ziele bleiben gleich.
  renderedFollowingParagraphAfterCodeblockBlanksEdge(sources, drop) {
    if (!drop?.after || !Array.isArray(sources) || sources.length !== 1) return null;
    const source = sources[0];
    const target = drop.targetBlock;
    if (source?.kind !== 'codeblock' || source.callout ||
        target?.kind !== 'line' || target.callout ||
        target.first <= source.last + 1) return null;

    const view = this.view;
    const doc = view.state.doc;
    // Nur die unmittelbar aufeinanderfolgenden normalen Leerzeilen zwischen
    // Quelle und Absatz, niemals einen anderen Block oder einen Callout.
    for (let n = source.last + 1; n < target.first; n++) {
      if (doc.line(n).text.trim() !== '') return null;
    }
    // Aussenliegende ATX-Ueberschriften haben auch `kind: 'line'`.
    if (/^#{1,6}\s+/.test(doc.line(target.first).text.trim())) return null;
    const finalLine = doc.line(target.last);
    // Im Gegensatz zu view.lineBlockAt() hat die gerenderte `.cm-line`
    // die tatsaechliche Hoehe aller umgebrochenen visuellen Textzeilen.
    for (const side of [-1, 1]) {
      try {
        const dom = view.domAtPos(finalLine.to, side);
        const element = dom?.node?.nodeType === 1 ? dom.node : dom?.node?.parentElement;
        const row = element?.closest('.cm-line');
        if (!row || !view.contentDOM.contains(row) ||
            row.classList.contains('HyperMD-codeblock')) continue;
        const rowLine = doc.lineAt(view.posAtDOM(row, 0)).number;
        if (rowLine < target.first || rowLine > target.last) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && Number.isFinite(rect.bottom)) return rect.bottom;
      } catch (_) {}
    }
    // Bei nicht direkt erreichbarer DOM-Zeile den Caret der letzten
    // Absatzzeile verwenden, niemals einen gecachten LineBlock der ersten.
    try {
      const caret = view.coordsAtPos(finalLine.to, -1);
      if (caret && Number.isFinite(caret.bottom)) return caret.bottom;
    } catch (_) {}
    return null;
  }

  // 0.18.207: Normal paragraphs/headings can occupy several visual lines in
  // Live Preview even though they are one Markdown source line. CodeMirror's
  // cached lineBlockAt() may address a fragment of this visual block, causing
  // an insertion indicator to cut straight through the text. Use the full
  // rendered .cm-line rectangle for display only; never modify the target
  // or its Markdown insertAt/after semantics. Apply this to ordinary real
  // empty editor rows too: their DOM top/bottom is the most legible boundary.
  // Callout children and embedded media retain their specialized geometry.
  renderedOrdinaryTextDropEdge(drop) {
    const target = drop?.targetBlock;
    if (!target || target.callout ||
        (target.kind !== 'line' && target.kind !== 'heading' && target.kind !== 'empty') ||
        !Number.isInteger(target.first) || !Number.isInteger(target.last)) return null;
    const view = this.view;
    const doc = view.state.doc;
    const lineNumber = drop.after ? target.last : target.first;
    if (lineNumber < 1 || lineNumber > doc.lines) return null;
    const line = doc.line(lineNumber);
    // Editor decorations can place domAtPos() on either neighbouring line,
    // especially around headings. Verify the source line before using a DOM
    // rectangle; otherwise leave the existing geometry fallback in place.
    for (const [pos, side] of [
      [line.from, 1], [line.to, -1], [line.from, -1], [line.to, 1]
    ]) {
      try {
        const mapped = view.domAtPos(pos, side);
        const node = mapped?.node;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        const row = element?.closest('.cm-line');
        if (!row || !view.contentDOM.contains(row)) continue;
        const rowLine = doc.lineAt(view.posAtDOM(row, 0)).number;
        if (rowLine !== lineNumber) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && Number.isFinite(rect.top) && Number.isFinite(rect.bottom)) {
          return drop.after ? rect.bottom : rect.top;
        }
      } catch (_) {}
    }
    return null;
  }

  // Only while moving an entire image grid: keep the last VALID drop target
  // active across short renderer/blank gaps. This is visual target hysteresis,
  // not a new Markdown insertion point. Never retain a target inside the
  // source grid itself or more than 44 px away from the actual drop line.
  keepGalleryDragBoundary(clientY) {
    const drag = this.moveDrag;
    if (!drag || !drag.sources?.some(source => source.gallery) ||
        drag.insertAt == null || drag.targetLine == null ||
        !Number.isFinite(drag.indicatorScreenY) ||
        Math.abs(clientY - drag.indicatorScreenY) > 44) return false;
    const hitGrid = lmsGalleryTargetAtY(this.view, clientY);
    if (hitGrid?.block && drag.sources.some(source =>
        source.first <= hitGrid.block.last && source.last >= hitGrid.block.first)) return false;
    return true;
  }

  updateMoveTarget(clientY) {
    if (!this.moveDrag) return;

    const secondTrailingEmptyTarget = trailingCalloutSecondEmptyLineTargetAtY(this.view, clientY);
    const calloutAboveTarget = calloutBoundaryTargetAboveAtY(this.view, clientY);
    const eofTarget = documentEndDropTargetAtY(this.view, clientY);
    const calloutDrop = secondTrailingEmptyTarget || calloutAboveTarget ||
      eofTarget || calloutDragTargetAtY(this.view, clientY);
    let target = calloutDrop;
    if (!target) {
      // Wenn der Mauszeiger innerhalb eines bestehenden Callouts liegt,
      // darf die allgemeine targetAtY()-Logik nicht als zweiter, konkurrierender
      // Drag-Zielresolver einspringen. Genau das konnte bislang zwischen
      // Absatz, virtueller Leerzeile und Callout-Grenze mehrere unterschiedliche
      // Drop-Positionen erzeugen. Die Callout-Dropauflösung ist für diesen
      // Bereich allein maßgeblich.
      const calloutProbe = calloutChildLineAtY(this.view, clientY);
      if (calloutProbe && calloutProbe.kind !== 'none') {
        target = null;
      } else {
        target = targetAtY(this.view, clientY);
      }
    }
    // A sole structural `>` between two paragraphs is one insertion stop,
    // regardless of whether the pointer is above, on, or below that row.
    // Moving the immediately preceding paragraph into its OWN gap is a no-op:
    // without this guard it would manufacture a leading `>` in the Callout.
    const dragSource = this.moveDrag.sources?.length ? this.moveDrag.sources : this.moveDrag.source;
    const moveSources = Array.isArray(dragSource) ? dragSource : [dragSource];
    target = canonicalRequiredCalloutParagraphGapDrop(this.view, target);
    target = canonicalInternalCalloutLastBlankDrop(this.view, moveSources, target);
    if (isRedundantOwnRequiredCalloutGapTarget(moveSources, target)) target = null;
    // Die automatisch beim Erzeugen eines Callouts vorhandene leere Zeile
    // direkt darunter ist KEIN eigenständiges Move-Ziel. Ihre normale
    // Ziellinie liegt optisch unmittelbar an der Callout-Unterkante und
    // konkurriert deshalb mit der echten `after-last`-Ziellinie innerhalb
    // des Callouts. Ein Drop auf diese Leerzeile kann außerdem den letzten
    // Callout-Absatz mit dem verschobenen Absatz fusionieren.
    // Andere Leerzeilen bleiben unverändert voll funktionsfähig.
    if (target?.block && isCalloutTrailingEmptyLine(this.view, target.block) && !target.isCalloutInsertionGap) {
      target = null;
    }

    if (!target) {
      if (this.keepGalleryDragBoundary(clientY)) return;
      this.moveDrag.targetLine = null;
      this.moveDrag.insertAt = null;
      this.moveDrag.indicatorScreenY = null;
      this.dropIndicator.style.display = 'none';
      return;
    }
    const targetLine = target.line;
    const drop = lmsTableProtectedDrop(this.view, normalizeCodeblockUpwardBlankDrop(
      this.view, moveSources,
      dragInsertionPoint(this.view, dragSource, targetLine, clientY, target)
    ));
    if (!drop || !lmsMoveRespectsFrontmatter(this.view.state.doc, moveSources, drop.insertAt) ||
        isRedundantRequiredSeparatorEdgeForParagraph(this.view, moveSources, drop) ||
        isRedundantOwnEdgeTargetForTextSource(moveSources, drop) ||
        isRedundantCodeblockOwnStartTarget(moveSources, drop) ||
        isRedundantBlankTargetBeforeCodeblock(this.view, moveSources, drop) ||
        isRedundantParagraphAfterTargetForTrailingBlank(this.view, moveSources, drop) ||
        isRedundantBlankAfterCodeblockForFollowingParagraph(this.view, moveSources, drop) ||
        isRedundantTrailingBlankTargetForParagraphBetweenBlanks(this.view, moveSources, drop)) {
      if (this.keepGalleryDragBoundary(clientY)) return;
      this.moveDrag.targetLine = null;
      this.moveDrag.insertAt = null;
      this.moveDrag.indicatorScreenY = null;
      this.dropIndicator.style.display = 'none';
      return;
    }

    this.moveDrag.targetLine = targetLine;
    this.moveDrag.insertAt = drop.insertAt;
    // Die Drop-Richtung gehört zur tatsächlichen Zielgeometrie und muss bis
    // finishMoveDrag() erhalten bleiben. Ohne diesen Zustand ist
    // destinationAfter dort undefined; die Callout-spezifische Logik in
    // moveTextRanges() kann dann nicht erkennen, ob vor oder hinter einem
    // Absatz eingefügt wurde. Gerade innerhalb eines Callouts fehlt dadurch
    // der notwendige quotierte Absatztrenner `>` zwischen zwei LMS-Blöcken.
    this.moveDrag.after = drop.after;
    this.moveDrag.targetBlock = drop.targetBlock || target.block || null;

    const targetDocLine = this.view.state.doc.line(targetLine);
    let block = null;
    try { block = this.view.lineBlockAt(targetDocLine.from); } catch (_) {}

    const editorRect = this.view.dom.getBoundingClientRect();
    const contentRect = this.view.contentDOM.getBoundingClientRect();
    const after = drop.after;
    let y;
    const upwardBlankEdge = this.renderedUpwardCodeblockBlankDropEdge(moveSources, drop);
    const codeblockEdge = this.renderedCodeblockDropEdge(drop.targetBlock, after)
      ?? this.renderedPrecedingCodeblockDropEdge(drop);
    const followingParagraphEdge = this.renderedFollowingParagraphAfterCodeblockBlanksEdge(moveSources, drop);
    const downwardBlankEdge = this.renderedDownwardCodeblockBlankDropEdge(moveSources, drop);
    const ordinaryTextEdge = this.renderedOrdinaryTextDropEdge(drop);
    if (Number.isInteger(drop.lmsTableIndicatorAt)) {
      const pointLine = this.view.state.doc.lineAt(drop.lmsTableIndicatorAt);
      const pointBlock = this.view.lineBlockAt(pointLine.from);
      y = this.view.documentTop + pointBlock.top - editorRect.top;
    } else if (upwardBlankEdge != null) {
      y = upwardBlankEdge - editorRect.top;
    } else if (codeblockEdge != null) {
      // Die Ziellinie liegt exakt an der sichtbaren Border-Kante, statt durch
      // Fence-Padding/CodeMirror-Messwerte einige Pixel im Block zu sitzen.
      y = codeblockEdge - editorRect.top;
    } else if (followingParagraphEdge != null) {
      y = followingParagraphEdge - editorRect.top;
    } else if (downwardBlankEdge != null) {
      y = downwardBlankEdge - editorRect.top;
    } else if (ordinaryTextEdge != null) {
      y = ordinaryTextEdge - editorRect.top;
    } else if (target.visualRect) {
      y = after ? target.visualRect.bottom - editorRect.top : target.visualRect.top - editorRect.top;
    } else if (block) {
      // Dieselbe Dokument-/Bildschirm-Umrechnung auch für die Ziellinie.
      y = after
        ? this.view.documentTop + block.bottom - editorRect.top
        : this.view.documentTop + block.top - editorRect.top;
    } else {
      // No geometry means no valid visible target; do not retain a previous
      // indicator after this drag state has already accepted a new semantic target.
      this.moveDrag.targetLine = null;
      this.moveDrag.insertAt = null;
      this.moveDrag.indicatorScreenY = null;
      this.dropIndicator.style.display = 'none';
      return;
    }

    this.moveDrag.indicatorScreenY = editorRect.top + y;
    this.dropIndicator.style.display = 'block';
    this.dropIndicator.style.top = `${Math.round(y - 1)}px`;
    this.dropIndicator.style.left = `${Math.round(contentRect.left - editorRect.left - 10)}px`;
    this.dropIndicator.style.width = `${Math.round(contentRect.width + 20)}px`;
  }

  finishMoveDrag() {
    if (!this.moveDrag) return false;

    const move = this.moveDrag;
    this.moveDrag = null;
    this.overlay.classList.remove('lms-moving');
    this.dropIndicator.style.display = 'none';

    if (move.insertAt == null) return false;
    const destinationBlock = move.targetBlock || null;
    const destinationLine = move.targetLine ?? null;
    const moved = moveTextRanges(
      this.view,
      move.sources || [move.source],
      move.insertAt,
      destinationBlock,
      destinationLine,
      move.after
    );
    if (moved) {
      // Ein Move ist eine abgeschlossene Aktion: keine LMS-Auswahl mehr
      // anzeigen und keinen alten Shift-Anker weiterverwenden.
      this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
      this.virtualEmptySelectionLine = null;
      this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
      this.selectedHoverTarget = null;
      this.setSelectionVisualActive(false);

      // Bei einem verschobenen Bild-/PDF-Embed liegt der Cursor nach
      // moveTextRanges() zunächst auf dessen Markdown-Quellzeile.
      // In Live Preview macht Obsidian dadurch den Markdown-Code sichtbar.
      // Verlasse deshalb die Quellzeile automatisch, damit unmittelbar nach
      // dem Move wieder der normale Embed-Zustand hergestellt wird.
      this.leaveEmbedSourceLine();
    }
    return moved;
  }

  cancelMoveDrag() {
    this.pendingMove = null;
    this.moveDrag = null;
    this.overlay.classList.remove('lms-moving');
    if (this.dropIndicator) this.dropIndicator.style.display = 'none';
  }


  lmsGalleryApply(change, eventName = 'input.lms-image-grid') {
    if (!change) return;
    // Invalidate native selection snapshots before synchronous CM dispatch.
    this.drag = null;
    this.pendingMove = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    this.dispatchSelection({ changes: change.changes || change,
      scrollIntoView:false, userEvent:eventName });
    try { this.view.contentDOM.blur(); } catch (_) {}
  }

  lmsPdfOpenWidthModal(number) {
    const initialDoc=this.view.state.doc;
    const initial=lmsPdfWidth.sourceLines(initialDoc.toString()).find(p=>p.line===number);
    const note=lmsPluginApp&&lmsFileForEditor(lmsPluginApp,this.view);
    if(!initial||!note||!this.isLivePreview())return;
    let width=initial.width;
    const modal=new Modal(lmsPluginApp);
    modal.onOpen=()=>{
      modal.setTitle(uiText("ui.pdf-width"));
      new Setting(modal.contentEl).setName(uiText("ui.width-of-this-pdf-embed"))
        .setDesc(uiText("ui.uses-the-available-note-width-on-desktop"))
        .addDropdown(d=>d.addOption('native',uiText("ui.default-desktop-2-3")).addOption('half',uiText("ui.half-width-1-2"))
          .addOption('two-thirds',uiText("ui.two-thirds-2-3")).addOption('full',uiText("ui.full-width"))
          .setValue(width).onChange(value=>{width=value;}));
      new Setting(modal.contentEl)
        .addButton(b=>b.setButtonText(uiText("ui.apply")).setCta().onClick(()=>{
          // A modal must not edit a different occurrence after typing, Undo,
          // external reload or a note switch. Source mode remains fully editable.
          if(this.lmsViewDestroyed||!this.isLivePreview()||this.view.state.doc!==initialDoc||
              lmsFileForEditor(lmsPluginApp,this.view)!==note){
            new Notice(uiText("ui.the-note-changed-select-the-pdf-again"));modal.close();return;
          }
          const next=lmsPdfWidth.withWidth(initial.text,width);
          if(next!==null&&next!==initial.text){const line=initialDoc.line(number);
            this.lmsGalleryApply({from:line.from,to:line.to,insert:next},'input.lms-pdf-width');}
          modal.close();
        }))
        .addButton(b=>b.setButtonText(uiText("calendar.cancel")).onClick(()=>modal.close()));
    };
    modal.open();
  }

  lmsGalleryOpenSettingsModal(marker) {
    const initial = lmsGridItems(this.view, marker);
    if (!initial) return;
    const doc = this.view.state.doc;
    const initialText = doc.sliceString(doc.line(initial.info.first).from,
      doc.line(initial.info.last).to);
    const initialColumns = initial.info.columns ??
      Math.max(1, Math.min(8, Math.round(Number(lmsPluginSettings.gridLegacyColumns) || LEGACY_GRID_COLUMNS)));
    const initialRatio = initial.info.aspectRatio;
    const modal = new Modal(lmsPluginApp);
    let columns = initialColumns;
    let aspectRatio = initialRatio;
    const border = lmsGridBorder(initial.info);
    modal.onOpen = () => {
      modal.setTitle(uiText("ui.image-grid-settings"));
      new Setting(modal.contentEl)
        .setName(uiText("ui.number-of-columns"))
        .setDesc(uiText("ui.applies-only-to-this-image-grid-1"))
        .addSlider(slider => slider
          .setLimits(1, 8, 1)
          .setValue(initialColumns)
          .setDynamicTooltip()
          .onChange(next => { columns = next; }));
      new Setting(modal.contentEl)
        .setName(uiText("ui.aspect-ratio"))
        .setDesc(uiText("ui.shape-of-the-image-tiles-in-this"))
        .addDropdown(dropdown => dropdown
          .addOption('1:1', uiText("ui.square-1-1"))
          .addOption('4:3', uiText("ui.landscape-4-3"))
          .addOption('3:2', uiText("ui.landscape-3-2"))
          .addOption('16:9', uiText("ui.widescreen-16-9"))
          .addOption('3:4', uiText("ui.portrait-3-4"))
          .addOption('2:3', uiText("ui.portrait-2-3"))
          .addOption('original', uiText("ui.original-aspect-ratio-full-image"))
          .setValue(initialRatio)
          .onChange(next => { aspectRatio = next; }));
      new Setting(modal.contentEl)
        .setName(uiText("ui.show-border"))
        .setDesc(uiText("ui.use-a-1-px-border-and-12"))
        .addToggle(toggle => toggle.setValue(border.borderEnabled)
          .onChange(next => { border.borderEnabled = next; }));
      new Setting(modal.contentEl)
        .setName(uiText("ui.border-color"))
        .addColorPicker(picker => picker.setValue(border.borderColor)
          .onChange(next => { border.borderColor = next; }));
      new Setting(modal.contentEl)
        .addButton(button => button.setButtonText(uiText("ui.apply")).setCta().onClick(() => {
          const current = lmsGridItems(this.view, marker);
          if (!current || current.info.last !== initial.info.last ||
              this.view.state.doc.sliceString(this.view.state.doc.line(current.info.first).from,
                this.view.state.doc.line(current.info.last).to) !== initialText) {
            new Notice(uiText("ui.the-image-grid-changed-open-it-again"));
            modal.close();
            return;
          }
          // All grid settings are written in a single undoable transaction.
          this.lmsGalleryApply(lmsGridSetLayout(this.view, marker, columns, aspectRatio, border),
            'input.lms-image-grid-settings');
          modal.close();
        }))
        .addButton(button => button.setButtonText(uiText("calendar.cancel")).onClick(() => modal.close()));
    };
    modal.open();
  }

  lmsGalleryOpenCaptionModal(marker, imageIndex) {
    const initial = lmsGridItems(this.view, marker);
    if (!initial || imageIndex < 0 || imageIndex >= initial.images.length) return;
    const doc = this.view.state.doc;
    const initialText = doc.sliceString(doc.line(initial.info.first).from,
      doc.line(initial.info.last).to);
    const original = lmsGridImageSource(initial.images[imageIndex]);
    if (!original) return;
    const modal = new Modal(lmsPluginApp);
    let caption = original.caption;
    modal.onOpen = () => {
      modal.setTitle(uiText("ui.edit-image-caption"));
      modal.modalEl.addClass('lms-grid-caption-modal');
      new Setting(modal.contentEl)
        .setName(uiText("calendar.description"))
        .setDesc(uiText("ui.shown-under-this-image-in-the-grid"))
        .addTextArea(area => area
          .setPlaceholder(uiText("ui.enter-image-caption"))
          .setValue(caption)
          .onChange(value => { caption = value; }));
      new Setting(modal.contentEl)
        .addButton(button => button.setButtonText(uiText("ui.apply")).setCta().onClick(() => {
          const current = lmsGridItems(this.view, marker);
          if (!current || current.info.last !== initial.info.last ||
              this.view.state.doc.sliceString(this.view.state.doc.line(current.info.first).from,
                this.view.state.doc.line(current.info.last).to) !== initialText) {
            new Notice(uiText("ui.the-image-grid-changed-open-it-again"));
            modal.close();
            return;
          }
          this.lmsGalleryApply(lmsGridSetCaption(this.view, marker, imageIndex, caption),
            'input.lms-image-grid-caption');
          modal.close();
        }))
        .addButton(button => button.setButtonText(uiText("calendar.cancel")).onClick(() => modal.close()));
    };
    modal.open();
  }

  lmsOpenImageInformation(image) {
    if (!lmsPluginApp || !image) return;
    const note = lmsFileForEditor(lmsPluginApp, this.view);
    new LmsImageInformationModal(lmsPluginApp, note, image).open();
  }

  lmsAddImageDownloadMenuItem(menu, image) {
    const note=lmsPluginApp && lmsFileForEditor(lmsPluginApp,this.view);
    const file=note && lmsImageMetadataSource(lmsPluginApp,note,image)?.file;
    if (!(file instanceof TFile)) return;
    lmsAddImageCoverMenuItem(lmsPluginApp,menu,note,image,()=>lmsFileForEditor(lmsPluginApp,this.view));
    const sourcePath=note.path, filePath=file.path;
    menu.addItem(item=>item.setTitle(uiText("ui.download-image")).setIcon('download')
      .onClick(()=>{
        const current=lmsFileForEditor(lmsPluginApp,this.view);
        if (!current || current.path!==sourcePath) return;
        const latest=lmsImageMetadataSource(lmsPluginApp,current,image)?.file;
        if (latest?.path===filePath) void lmsDownloadResolvedAttachment(lmsPluginApp,latest);
      }));
  }

  // Only standalone, source-backed images. All other editor context menus
  // (text, PDFs, links and grids) retain their previous handlers.
  onStandaloneImageContextMenu(event) {
    if (!(event.target instanceof Element) ||
        event.target.closest('.callout[data-callout="lms-grid"]')) return;
    const line = this.lmsStandaloneImageLine(event);
    if (line == null) return;
    const image = lmsGridImageSource(this.view.state.doc.line(line).text);
    if (!image) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const menu = new Menu();
    menu.setUseNativeMenu(false);
    menu.addItem(item => item.setTitle(uiText("ui.image-information")).setIcon('info')
      .onClick(() => this.lmsOpenImageInformation(image)));
    this.lmsAddImageDownloadMenuItem(menu,image);

    menu.showAtMouseEvent(event);
  }

  lmsGalleryOpenRemoveModal(marker,index,expectedDoc) {
    if(this.view.state.doc!==expectedDoc){new Notice(uiText("ui.the-note-changed-open-the-menu-again"));return;}
    const note=lmsPluginApp&&lmsFileForEditor(lmsPluginApp,this.view);
    if(note)new LmsGridRemoveImageModal(lmsPluginApp,note,this.view,marker,index,change=>this.lmsGalleryApply(change,'input.lms-image-grid-remove')).open();
  }

  onGalleryContextMenu(event) {
    const gallery = event.target instanceof Element
      ? event.target.closest('.callout[data-callout="lms-grid"]') : null;
    if (!gallery || !this.view.dom.contains(gallery)) return;
    const marker = lmsGridMarkerAtElement(this.view, gallery);
    if (!marker) return;
    let index = lmsGridDomImageIndex(gallery, event.target);
    if (index < 0 && event.target instanceof Element &&
        event.target.closest('.lms-grid-caption')) {
      const tile = event.target.closest('p');
      const image = tile?.querySelector('.internal-embed[src],img');
      if (image) index = lmsGridDomImageIndex(gallery,image);
    }
    const items = lmsGridItems(this.view, marker);
    if (!items) return;
    const menuDoc=this.view.state.doc;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    menu.setUseNativeMenu(false);
    if (index >= 0 && index < items.images.length) {
      const selectedImage=lmsGridImageSource(items.images[index]);
      menu.addItem(it => it.setTitle(uiText("ui.image-information")).setIcon('info')
        .onClick(() => this.lmsOpenImageInformation(selectedImage)));
      if (selectedImage) this.lmsAddImageDownloadMenuItem(menu,selectedImage);
      menu.addItem(it => it.setTitle(uiText("ui.edit-image-caption-2")).setIcon('text')
        .onClick(() => this.lmsGalleryOpenCaptionModal(marker, index)));
      menu.addSeparator();
      menu.addItem(it => it.setTitle(uiText("ui.move-image-left")).setIcon('arrow-left')
        .setDisabled(index === 0)
        .onClick(() => this.lmsGalleryApply(lmsGridAction(this.view, marker, 'left', index))));
      menu.addItem(it => it.setTitle(uiText("ui.move-image-right")).setIcon('arrow-right')
        .setDisabled(index === items.images.length - 1)
        .onClick(() => this.lmsGalleryApply(lmsGridAction(this.view, marker, 'right', index))));
      menu.addItem(it => it.setTitle(uiText("ui.detach-image-from-grid")).setIcon('arrow-up-right')
        .onClick(() => this.lmsGalleryApply(lmsGridAction(this.view, marker, 'extract', index))));
      menu.addItem(it=>it.setTitle(uiText("ui.remove-image-from-grid")).setIcon('trash-2').onClick(()=>this.lmsGalleryOpenRemoveModal(marker,index,menuDoc)));
      menu.addSeparator();
    }
    menu.addItem(it => it.setTitle(uiText("ui.image-grid-settings-2")).setIcon('columns-3')
      .onClick(() => this.lmsGalleryOpenSettingsModal(marker)));
    menu.addItem(it => it.setTitle(uiText("ui.dissolve-image-grid")).setIcon('layout-grid')
      .onClick(() => this.lmsGalleryApply(lmsGridAction(this.view, marker, 'dissolve'))));
    menu.showAtMouseEvent(event);
  }

  lmsOpenNoteImageLightbox(lineNumber) {
    if (!lmsPluginApp) return;
    const images = lmsNoteImageSources(this.view);
    const index = images.findIndex(it => it.line === lineNumber);
    if (index < 0) return;
    // The drag grip lives in document.body. Without explicitly hiding it,
    // it remains visible over the lightbox until the next pointer movement.
    new LmsNoteImageLightbox(lmsPluginApp, images, index).open();
  }

  onGalleryImageMouseDown(event) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const gallery = event.target.closest('.callout');
    if (!gallery || gallery.getAttribute('data-callout')?.toLowerCase() !== 'lms-grid' ||
        !this.view.dom.contains(gallery)) return;
    const index = lmsGridDomImageIndex(gallery, event.target);
    const marker = lmsGridMarkerAtElement(this.view, gallery);
    const data = marker != null ? lmsGridItems(this.view, marker) : null;
    if (index < 0 || !data || index >= data.images.length) return;
    // The document mouse handlers must not activate the CM Markdown source.
    event.preventDefault();
    event.stopImmediatePropagation();
    const doc = this.view.state.doc;
    let itemIndex = 0;
    for (let n = data.info.contentFirst; n <= data.info.last; n++) {
      if (!lmsGridImageSource(doc.line(n).text.replace(/^\s*> ?/, ''))) continue;
      if (itemIndex++ === index) {
        this.lmsOpenNoteImageLightbox(n);
        return;
      }
    }
  }

  onGalleryImageClick(event) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const gallery = event.target.closest('.callout[data-callout="lms-grid"]');
    if (!gallery || !this.view.dom.contains(gallery)) return;
    const index = lmsGridDomImageIndex(gallery, event.target);
    if (index < 0) return;
    const marker = lmsGridMarkerAtElement(this.view, gallery);
    const data = marker != null ? lmsGridItems(this.view, marker) : null;
    if (!data || index >= data.images.length) return;
    const doc = this.view.state.doc;
    let count = -1;
    for (let n = data.info.contentFirst;n<=data.info.last;n++) {
      if (lmsGridImageSource(doc.line(n).text.replace(/^\s*> ?/, ''))) count++;
      if (count === index) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.lmsOpenNoteImageLightbox(n);
        return;
      }
    }
  }

  // Option-click opens the LMS note-wide slideshow. Plain clicks remain
  // untouched, so the user's existing Fullscreen Image plugin can operate.
  // Handle the modifier at capture phase, BEFORE other editor click handlers.
  lmsStandaloneImageLine(event) {
    if (!(event.target instanceof Element) || !this.view.dom.contains(event.target) ||
        event.target.closest('.callout[data-callout="lms-grid"]')) return null;
    const embed = event.target.closest('.image-embed, .internal-embed.image-embed');
    if (!embed) return null;
    const doc = this.view.state.doc;
    const candidates = [embed.closest('.cm-line'),embed.closest('.cm-embed-block'),embed];
    for (const node of candidates) {
      if (!node) continue;
      try {
        const n=doc.lineAt(this.view.posAtDOM(node,0)).number;
        if (lmsGridImageSource(doc.line(n).text)) return n;
      } catch (_) {}
    }
    // Fallback for CM6's detached embed widgets: a source-backed matching
    // visual embed is more reliable than posAtCoords() in this layout.
    for (let n=1;n<=doc.lines;n++) {
      if (!lmsGridImageSource(doc.line(n).text)) continue;
      const visible=visualEmbedForLine(this.view,n);
      if (visible?.element && (visible.element===embed || visible.element.contains?.(embed) || embed.contains?.(visible.element)))
        return n;
    }
    return null;
  }

  onStandaloneImageModifierMouseDown(event) {
    if (event.button !== 0 || !event.altKey ||
        this.lmsStandaloneImageLine(event) == null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  onStandaloneImageModifierClick(event) {
    if (event.button !== 0 || !event.altKey) return;
    const line=this.lmsStandaloneImageLine(event);
    if (line == null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.lmsOpenNoteImageLightbox(line);
  }

  onContextMenu(event) {
    // Der Rechtsklick auf der Margin-Fläche wird bewusst hier abgefangen.
    // Dadurch kann das Plugin ein eigenes Obsidian-Kontextmenü anzeigen,
    // obwohl die eigentliche Mausfläche als Overlay über dem Editor liegt.
    event.preventDefault();
    event.stopPropagation();
    if(this.mobileSurface && (this.mobileTouch || event.pointerType==='touch' ||
        event.sourceCapabilities?.firesTouchEvents))return;

    // Eine eventuell vorhandene native Browser-Textauswahl darf die LMS-
    // Darstellung beim Kontextmenü nicht überlagern. Die CodeMirror-Auswahl
    // bleibt davon unberührt: Sie liegt ausschließlich im Editor-State.
    try { window.getSelection()?.removeAllRanges(); } catch (_) {}

    // Wir erzwingen auf Desktop ein DOM-Menü. Dadurch kann das Menü über CSS
    // gestaltet werden. Das ist insbesondere auf macOS wichtig: Ein natives
    // OS-Menü würde sich nicht durch Obsidian-CSS anpassen lassen.
    const menu = new Menu();
    menu.setUseNativeMenu(false);

    // 0.19.47: Submenus reduce the length of the margin context menu.
    // setSubmenu() is present in Obsidian 1.14, but not part of the public
    // MenuItem declarations. If it disappears, keep all original commands
    // accessible on the parent menu instead of losing any functionality.
    const lmsCreateSubmenu = (title, icon, currentLabel = null) => {
      let targetMenu = menu;
      menu.addItem(item => {
        item.setTitle(title).setIcon(icon);
        if (currentLabel && item.dom) {
          const titleEl = item.dom.querySelector('.menu-item-title');
          if (titleEl) {
            item.dom.classList.add('lms-block-type-parent');
            const status = document.createElement('span');
            status.className = 'lms-block-type-current';
            status.textContent = currentLabel;
            titleEl.appendChild(status);
            item.dom.setAttribute('aria-label', uiText("ui.currently", {0: (title), 1: (currentLabel)}));
          }
        }
        if (typeof item.setSubmenu === 'function') {
          targetMenu = item.setSubmenu();
          // The root menu uses an Obsidian DOM menu on desktop. A submenu
          // has its own Menu instance and does not inherit that setting;
          // without this call macOS can display it as a differently styled
          // native OS menu. Preserve Obsidian's built-in hover navigation.
          if (typeof targetMenu.setUseNativeMenu === 'function') {
            targetMenu.setUseNativeMenu(false);
          }
        } else {
          item.setDisabled(true);
        }
      });
      return targetMenu;
    };

    // Keine globale body-Klasse beim Öffnen/Schließen des Menüs setzen:
    // sie invalidiert den gesamten Obsidian-DOM und erzwingt im anschließenden
    // targetAtScreenY() einen teuren synchronen Style-Recalc. Die visuelle
    // LMS-Auswahl wird bereits editorlokal per .lms-selection-active gestylt.
    menu.onHide(() => {
      this.contextMenuOpen = false;
      // Beim Schließen des Kontextmenüs erhält der Editor den Fokus zurück.
      // Obsidian/CodeMirror kann dabei die native visuelle Auswahl erneut
      // anzeigen. Solange die LMS-Auswahl unverändert aktiv ist, muss ihre
      // Darstellung deshalb unmittelbar wiederhergestellt werden.
      if (this.marginSelectionActive && this.lmsSelectionSnapshot?.length) {
        const current = this.view.state.selection.ranges.map(r => [r.from, r.to]);
        const snapshot = this.lmsSelectionSnapshot;
        const same = snapshot.length === current.length &&
          snapshot.every((r, i) => r[0] === current[i][0] && r[1] === current[i][1]);
        if (same) this.setSelectionVisualActive(true);
      }
    });

    // Für das LMS-Kontextmenü ist der zuletzt vom LMS gesetzte Selection-
    // Snapshot maßgeblich. Beim Rechtsklick kann CodeMirror/Obsidian den
    // Fokus wechseln und dabei kurzzeitig eine andere native Selection melden.
    // Die sichtbare LMS-Auswahl darf dadurch nicht verschwinden.
    const menuDocument = this.view.state.doc;
    const menuSourceUnchanged = () => this.view.state.doc === menuDocument;
    const liveSelections = this.view.state.selection.ranges.filter(range => !range.empty);
    const snapshotSelections = (this.lmsSelectionSnapshot || [])
      .map(([from, to]) => EditorSelection.range(from, to))
      .filter(range => !range.empty);
    const originalSelections = this.marginSelectionActive && snapshotSelections.length
      ? snapshotSelections : liveSelections;
    const selectedRanges = this.marginSelectionActive && originalSelections.length
      ? this.selectionLineRangesForLms() : [];
    const calloutHoverTarget = targetAtY(this.view, event.clientY);
    const hoverRanges = lmsMenuHoverRanges(this.view, calloutHoverTarget);
    // A right-click *inside* a selected block retains the multi-selection;
    // outside the selection the hovered block becomes authoritative. Unlike
    // the old mixed logic this SAME decision drives visibility and execution.
    const isInsideSelection = hoverRanges.length && selectedRanges.some(([first,last]) =>
      hoverRanges[0][0] >= first && hoverRanges[0][1] <= last);
    const hasLmsSelection = selectedRanges.length > 0 &&
      (!hoverRanges.length || Boolean(isInsideSelection));
    // The menu is now bound to the hovered DIFFERENT block. Remove the
    // unrelated old selection frame immediately; otherwise the visible
    // highlight could suggest that Cut/Delete will affect those old blocks.
    if (selectedRanges.length && hoverRanges.length && !isInsideSelection) {
      this.clearMarginSelection();
    }
    const selectedCalloutRanges = hasLmsSelection
      ? selectedRanges.map(r => [...r]) : hoverRanges.map(r => [...r]);
    const hasMenuBlock = selectedCalloutRanges.length > 0;
    const menuSelections = hasLmsSelection ? originalSelections
      : hoverRanges.map(([first,last]) => {
          const range = lineSelection(this.view, first, last);
          return EditorSelection.range(Math.min(range.anchor,range.head),
            Math.max(range.anchor,range.head));
        });
    const menuTargetIsSelection = hasLmsSelection;
    const menuBlocks = hasMenuBlock
      ? selectedLmsBlocksInRanges(this.view,selectedCalloutRanges) : [];
    const listGroupForMenu = !hasLmsSelection && hoverRanges.length
      ? lmsListGroupAtLine(this.view,calloutHoverTarget?.line) : null;
    const blockTypeFormattingLines = lmsBlockTypeFormattingLines(this.view, selectedCalloutRanges);
    const canChangeBlockType = Boolean(blockTypeFormattingLines);
    const currentBlockTypeLabel = canChangeBlockType
      ? lmsCurrentBlockTypeLabel(menuDocument, blockTypeFormattingLines) : null;

    const calloutHoverLine = calloutHoverTarget?.line ?? 1;
    const calloutHoverBlock = hoverRanges.length
      ? markdownBlockRange(this.view, hoverRanges[0][0]) : null;
    const canInsertCalloutOnHover = this.view.state.doc.length === 0 ||
      Boolean(calloutHoverBlock && !calloutHoverBlock.callout &&
        !calloutLineInfo(this.view, calloutHoverLine));

    // Disable Callout creation atomically for mixed LMS selections containing
    // a horizontal rule (or another forbidden content block). The action
    // itself repeats this check immediately before changing Markdown.
    const calloutCreationForbidden = selectedCalloutRanges.some(([first, last]) =>
      calloutRangeContainsForbiddenContent(this.view, first, last)) ||
      selectedLmsBlocksInRanges(this.view, selectedCalloutRanges).some(block =>
        !isCalloutContentBlockAllowed(this.view, block));
    const selectionContainsCallout = hasMenuBlock &&
      selectionIncludesCalloutLine(this.view, selectedCalloutRanges);
    const canConvertCallout = hasMenuBlock && !calloutCreationForbidden &&
      selectedLmsBlocksInRanges(this.view, selectedCalloutRanges).length > 0;

    // 0.18.146: The only `>` blank between two surviving callout
    // paragraphs is a required Markdown separator, not a deletable empty
    // line. Reflect the existing delete guard in the context menu instead of
    // offering an action which silently performs no document transaction.
    // Additional `>` blanks, mixed selections and ordinary blanks remain
    // deletable under the existing rules.
    const onlyRequiredCalloutSeparator = (() => {
      if (selectedCalloutRanges.length !== 1 ||
          selectedCalloutRanges[0][0] !== selectedCalloutRanges[0][1]) return false;
      const n=selectedCalloutRanges[0][0];
      const doc=this.view.state.doc;
      if (n < 1 || n > doc.lines) return false;
      const block=markdownBlockRange(this.view,n);
      if (isCalloutTrailingEmptyLine(this.view,block)) return true;
      return /^\s*>\s*$/.test(doc.line(n).text) &&
        requiredCalloutParagraphSeparators(this.view,new Set([n])).has(n);
    })();
    const onlyRequiredStructuralSeparator = selectedCalloutRanges.length === 1 &&
      selectedCalloutRanges[0][0] === selectedCalloutRanges[0][1] &&
      isRequiredStructuralSeparatorLine(this.view,selectedCalloutRanges[0][0]);

    // Blocktyp converts COMPLETE, simple Markdown lines as ONE CodeMirror
    // transaction. Lists are native Markdown; no proprietary list container.
    // Callout formatting remains restricted to paragraphs/headings because
    // the Callout-specific move/separator rules do not yet model list children.
    const canChangeListType = canChangeBlockType && blockTypeFormattingLines.every(n =>
      !markdownBlockRange(this.view, n)?.callout);
    const applyBlockStyle = (style) => {
      if (!menuSourceUnchanged()) return;
      const changes = lmsBlockStyleChanges(this.view, selectedCalloutRanges, style);
      if (!changes?.length) return;
      this.dispatchSelection({
        changes, scrollIntoView: false,
        userEvent: ['bullet', 'numbered', 'task'].includes(style) ? 'input.format-list' : 'input.format-heading'
      });
      this.marginSelectionActive = false;
      this.lmsVirtualSelectionActive = false;
      this.selectedHoverTarget = null;
      this.setSelectionVisualActive(false);
      this.clearSelectionMarkers(true);
    };

    const blockTypeMenu = canChangeBlockType
      ? lmsCreateSubmenu(uiText("ui.block-type"), "pilcrow", currentBlockTypeLabel) : null;
    if (blockTypeMenu) blockTypeMenu.addItem(item => {
      item
        .setTitle(uiText("ui.paragraph"))
        .setIcon("pilcrow")
        .onClick(() => applyBlockStyle(0));
    });

    if (blockTypeMenu) blockTypeMenu.addItem(item => {
      item
        .setTitle("H1")
        .setIcon("heading-1")
        .onClick(() => applyBlockStyle(1));
    });

    if (blockTypeMenu) blockTypeMenu.addItem(item => {
      item
        .setTitle("H2")
        .setIcon("heading-2")
        .onClick(() => applyBlockStyle(2));
    });

    if (blockTypeMenu) blockTypeMenu.addItem(item => {
      item
        .setTitle("H3")
        .setIcon("heading-3")
        .onClick(() => applyBlockStyle(3));
    });

    if (blockTypeMenu) blockTypeMenu.addItem(item => {
      item
        .setTitle("H4")
        .setIcon("heading-4")
        .onClick(() => applyBlockStyle(4));
    });

    // Lists are separate Blocktyp choices so they work on one selected
    // paragraph or on complete multi-block LMS selections. Existing simple
    // list items can be converted between list types or back to paragraphs.
    if (blockTypeMenu && canChangeListType && !hasLmsSelection) {
      blockTypeMenu.addSeparator();
      for (const [style, label, icon] of LMS_LIST_FORMATS) {
        blockTypeMenu.addItem(item => item.setTitle(uiText(label)).setIcon(icon)
          .onClick(() => applyBlockStyle(style)));
      }
    }

    // Native Markdown quote: ordinary `>` syntax, NOT an Obsidian Callout.
    // The full quote is a movable, selectable container in LMS.
    const emptyQuoteLine = calloutHoverLine;
    const quoteToInsert = !hasLmsSelection &&
      lmsNativeEmptyQuoteInsertion(this.view,emptyQuoteLine);
    if (quoteToInsert) {
      menu.addItem(item => item.setTitle(uiText("ui.insert-quote")).setIcon('quote')
        .onClick(() => {
          if (!menuSourceUnchanged()) return;
          const change=lmsNativeEmptyQuoteInsertion(this.view,emptyQuoteLine);
          if (!change) return;
          this.clearMarginSelection();
          this.dispatchSelection({changes:{from:change.from,to:change.to,insert:change.insert},
            selection:{anchor:change.cursor},scrollIntoView:false,
            userEvent:'input.insert-quote'});
          this.view.focus();
        }));
    }
    const quoteToCreate = lmsNativeQuoteConversion(this.view,selectedCalloutRanges,false);
    const quoteToUnwrap = lmsNativeQuoteConversion(this.view,selectedCalloutRanges,true);
    if (quoteToCreate || quoteToUnwrap) {
      menu.addItem(item => item
        .setTitle(quoteToUnwrap ? uiText("ui.remove-the-quotation") : uiText("ui.formatting-as-a-citation"))
        .setIcon('quote')
        .onClick(() => {
          if (!menuSourceUnchanged()) return;
          const changes=lmsNativeQuoteConversion(this.view, selectedCalloutRanges,
            Boolean(quoteToUnwrap));
          if (!changes?.length) return;
          this.marginSelectionActive=false;
          this.lmsVirtualSelectionActive=false;
          this.virtualEmptySelectionLine=null;
          this.lmsSelectionSnapshot=null;
          this.selectedHoverTarget=null;
          this.setSelectionVisualActive(false);
          this.clearSelectionMarkers(true);
          this.dispatchSelection({changes,scrollIntoView:false,userEvent:'input.format-quote'});
          try { this.view.contentDOM.blur(); } catch (_) {}
        }));
    }

    // Select an entire (possibly loose) list only on explicit request.
    // The ordinary margin click keeps selecting just one complete root item.
    if (listGroupForMenu && listGroupForMenu.count > 1) {
      menu.addItem(item => item.setTitle(uiText("ui.select-entire-list"))
        .setIcon('list-tree').onClick(() => {
          if (!menuSourceUnchanged()) return;
          const group=lmsListGroupAtLine(this.view,calloutHoverTarget?.line);
          if (!group || group.first!==listGroupForMenu.first ||
              group.last!==listGroupForMenu.last) return;
          const r=lineRangeToDocRange(this.view,group.first,group.last);
          this.marginSelectionActive=true;
          this.lmsVirtualSelectionActive=true;
          this.virtualEmptySelectionLine=null;
          this.shiftAnchorLine=group.first;
          this.shiftAnchorBlock={first:group.first,last:group.last};
          this.dispatchVirtualLmsSelection([[r.from,r.to]],r.from);
          this.setSelectionVisualActive(true);
          this.refreshSelectionMarkers();
        }));
    }
    menu.addSeparator();

    if (hasMenuBlock && !onlyRequiredCalloutSeparator && !onlyRequiredStructuralSeparator) menu.addItem(item => {
      item.setTitle(uiText("ui.copy")).setIcon("copy").onClick(async () => {
        if (!menuSourceUnchanged()) return;
        const text=menuSelections.map(range => this.view.state.sliceDoc(range.from,range.to)).join('\n');
        await navigator.clipboard.writeText(text);
        lmsRememberBlockClipboard(
          this.view,selectedCalloutRanges,menuSelections,text);
      });
    });

    if (hasMenuBlock && !onlyRequiredCalloutSeparator && !onlyRequiredStructuralSeparator) menu.addItem(item => {
      item
        .setTitle(uiText("ui.insert"))
        .setIcon("clipboard")
        .onClick(async () => {
          try {
            const text=await navigator.clipboard.readText();
            if (!text || !menuSourceUnchanged()) return;
            // Selected blocks are replaced as before. With hover alone paste
            // BELOW the source block instead of at an unrelated CM caret.
            const plain=lmsPlainBlockClipboardText === text;
            const baseChanges=menuTargetIsSelection
              ? (plain
                  ? lmsPlainBlockPasteChanges(this.view,menuSelections,text)
                  : menuSelections.map(r=>({from:r.from,to:r.to,insert:text})))
              : [lmsMenuHoverPasteChange(this.view,hoverRanges,text)].filter(Boolean);
            if (!baseChanges.length) return;
            const plan = menuTargetIsSelection &&
              (lmsStructuredBlockClipboardText === text ||
               lmsClipboardContainsRenderableBlock(text))
              ? lmsStructuredClipboardPastePlan(this.view,baseChanges) : null;
            const changes = plan?.changes || baseChanges;
            const first=changes[0];
            const suffix=plain && menuTargetIsSelection && !text.endsWith('\n') &&
              first.insert.endsWith('\n') ? 1 : 0;
            const cursor=plan?.cursor ?? first.from+first.insert.length-suffix;
            this.marginSelectionActive=false;
            this.lmsVirtualSelectionActive=false;
            this.virtualEmptySelectionLine=null;
            this.lmsSelectionSnapshot=null;
            this.selectedHoverTarget=null;
            this.setSelectionVisualActive(false);
            this.clearSelectionMarkers(true);
            this.selectedPdfElements?.clear();
            this.dispatchSelection({changes,selection:EditorSelection.cursor(cursor),
              scrollIntoView:false,userEvent:'input.paste'});
            if (plan) this.view.contentDOM?.blur();
            else this.view.focus();
          } catch (_) { /* clipboard permission denied; no document edit */ }
        });

    });

    // Duplicating a selection is an atomic document edit, not a clipboard
    // operation. Invalid inline or partial Callout selections never produce
    // partial copies.
    if (hasMenuBlock && duplicateLmsBlocksChange(this.view, selectedCalloutRanges)) menu.addItem(item => {
      item
        .setTitle(uiText("ui.duplicate"))
        .setIcon("copy-plus")
        .onClick(() => {
          if (!menuSourceUnchanged()) return;
          const change = duplicateLmsBlocksChange(this.view,selectedCalloutRanges);
          if (!change) return;

          // CodeMirror updates its ViewPlugins synchronously. Clear the old
          // LMS snapshot BEFORE dispatch, otherwise its positions may refer
          // to invalid blocks after the document changes.
          this.drag = null;
          this.shiftAnchorLine = null;
          this.shiftAnchorBlock = null;
          this.marginSelectionActive = false;
          this.lmsVirtualSelectionActive = false;
          this.virtualEmptySelectionLine = null;
          this.lmsSelectionSnapshot = null;
          this.selectedHoverTarget = null;
          this.lmsCalloutBoundaryProvenance = null;
          this.setSelectionVisualActive(false);
          this.clearSelectionMarkers(true);
          this.clearHover();
          try { this.view.contentDOM.blur(); } catch (_) {}
          this.dispatchSelection({
            changes: { from: change.from, to: change.to, insert: change.insert },
            selection: EditorSelection.cursor(change.cursor),
            scrollIntoView: false,
            userEvent: 'input.duplicate-block'
          });
        });
    });

    if (hasMenuBlock && !lmsCutWouldRemoveProtectedSeparator(this.view,selectedCalloutRanges) &&
        !onlyRequiredCalloutSeparator && !onlyRequiredStructuralSeparator) menu.addItem(item => {
      item.setTitle(uiText("ui.cut")).setIcon('scissors').onClick(async () => {
        if (!menuSourceUnchanged() ||
            lmsCutWouldRemoveProtectedSeparator(this.view,selectedCalloutRanges)) return;
        const text=menuSelections.map(r=>this.view.state.sliceDoc(r.from,r.to)).join('\n');
        try { await navigator.clipboard.writeText(text); } catch (_) { return; }
        if (!menuSourceUnchanged()) return;
        lmsRememberBlockClipboard(
          this.view,selectedCalloutRanges,menuSelections,text);
        // Preserve the previous exact-range semantics for an explicitly
        // selected inline region; all complete blocks use safe block deletion.
        if (menuTargetIsSelection && menuSelections.some(range=>{
          const inline=inlineMoveSource(this.view,range.from,range.to);
          if (!inline) return false;
          const line=this.view.state.doc.lineAt(range.from);
          return range.from!==line.from || range.to!==line.to;
        })) this.deleteSelections(menuSelections);
        else this.deleteSelectedLmsBlocks(selectedCalloutRanges);
      });
    });

    // 0.19.45: An explicitly selected group remains authoritative. Without
    // LMS selection, the hovered whole image or whole grid is sufficient.
    // Capture the target/document before opening the menu: clicking inside a
    // popup is not a new hover over the editor and must not retarget actions.
    const gridMenuDocument = this.view.state.doc;
    const gridMenuRanges = hasLmsSelection
      ? selectedCalloutRanges.map(([first, last]) => [first, last])
      : lmsGridHoverRanges(this.view, calloutHoverTarget);
    const gridSourceUnchanged = () => this.view.state.doc === gridMenuDocument;
    const createGrid = lmsGridCreate(this.view, gridMenuRanges);
    const selectedGrid = gridMenuRanges.length === 1
      ? lmsGridItems(this.view, gridMenuRanges[0][0]) : null;
    const completeGrid = selectedGrid &&
      gridMenuRanges[0][1] === selectedGrid.info.last ? selectedGrid : null;
    const appendTargets = lmsGridAppendTargets(this.view, gridMenuRanges);
    if (createGrid || appendTargets.length || completeGrid) menu.addSeparator();
    const gridMenu = createGrid || appendTargets.length || completeGrid
      ? lmsCreateSubmenu(uiText("ui.image-grids"), 'layout-grid') : null;
    if (gridMenu && createGrid) gridMenu.addItem(item => item.setTitle(uiText("ui.create-image-grid"))
      .setIcon('layout-grid')
      .setDisabled(!createGrid)
      .onClick(() => {
        if (!gridSourceUnchanged()) return;
        this.lmsGalleryApply(lmsGridCreate(this.view, gridMenuRanges),
          'input.lms-image-grid-create');
      }));
    if (gridMenu && appendTargets.length) gridMenu.addItem(item => item.setTitle(uiText("ui.add-images-to-grid"))
      .setIcon('images')
      .setDisabled(!appendTargets.length)
      .onClick(() => {
        if (!gridSourceUnchanged()) return;
        const targets = lmsGridAppendTargets(this.view, gridMenuRanges);
        if (targets.length === 1) {
          this.lmsGalleryApply(lmsGridAppendSelected(this.view, gridMenuRanges, targets[0].line),
            'input.lms-image-grid-append');
        } else if (targets.length > 1) {
          const modal = new Modal(lmsPluginApp);
          modal.onOpen = () => {
            modal.setTitle(uiText("ui.choose-destination-grid"));
            const box = modal.contentEl;
            for (let i=0;i<targets.length;i++) {
              const target=targets[i];
              const button=box.createEl('button',{
                text:uiText("ui.grid-line-images", {0: (i+1), 1: (target.line), 2: (target.count)}),
                cls:'lms-grid-target-button'
              });
              button.addEventListener('click',() => {
                modal.close();
                // The chosen grid and image source may have been edited while
                // the modal was open; fail closed rather than moving an image
                // from a stale Markdown line.
                if (!gridSourceUnchanged()) {
                  new Notice(uiText("ui.the-note-changed-open-it-again"));
                  return;
                }
                this.lmsGalleryApply(lmsGridAppendSelected(this.view, gridMenuRanges, target.line),
                  'input.lms-image-grid-append');
              });
            }
          };
          modal.open();
        }
      }));
    if (gridMenu && completeGrid) gridMenu.addItem(item => item.setTitle(uiText("ui.image-grid-settings-2"))
      .setIcon('columns-3')
      .setDisabled(!completeGrid)
      .onClick(() => {
        if (gridSourceUnchanged()) this.lmsGalleryOpenSettingsModal(completeGrid.info.first);
      }));
    if (gridMenu && completeGrid) gridMenu.addItem(item => item.setTitle(uiText("ui.dissolve-image-grid"))
      .setIcon('ungroup')
      .setDisabled(!completeGrid)
      .onClick(() => {
        if (!gridSourceUnchanged()) return;
        this.lmsGalleryApply(lmsGridAction(this.view, completeGrid.info.first, 'dissolve'));
      }));

    // 0.19.66: Table creation is an INSERT action, not an operation that
    // requires one fully selected existing table. Keep the command visible
    // in the LMS menu independently of the source table recognizer.
    // The actual insertion anchor is captured from the hovered source block.
    const nativeTableDoc = this.view.state.doc;
    const tableHoverBlock = calloutHoverTarget &&
      calloutHoverTarget.kind !== 'none' &&
      Number.isInteger(calloutHoverTarget.line)
        ? markdownBlockRange(this.view,calloutHoverTarget.line) : null;
    const tableSelectedBlock = selectedCalloutRanges.length === 1
      ? markdownBlockRange(this.view,selectedCalloutRanges[0][0]) : null;
    const nativeTableSource = tableHoverBlock?.kind === 'table'
      ? tableHoverBlock : tableSelectedBlock?.kind === 'table' &&
        selectedCalloutRanges[0][0] === tableSelectedBlock.first &&
        selectedCalloutRanges[0][1] === tableSelectedBlock.last
          ? tableSelectedBlock : null;
    const completeTable = nativeTableSource?.kind === 'table'
      ? lmsTableAtLine(nativeTableDoc,nativeTableSource.first) : null;
    // No hover selection is necessary to insert BELOW a regular block.
    // A source-backed hover block is preferred to a stale/multi-selection.
    // Never use the CodeMirror caret as a fallback insertion target.
    const tableInsertionAnchor = [tableHoverBlock,tableSelectedBlock].find(block =>
      block && Number.isInteger(block.first) &&
      Number.isInteger(block.last) &&
      !block.callout && block.kind !== 'document-end' &&
      !lmsTableIsFrontmatterLine(nativeTableDoc,block.first) &&
      !isRequiredStructuralSeparatorLine(this.view,block.first) &&
      !(block.kind === 'empty' && isCalloutTrailingEmptyLine(this.view,block)));
    const canInsertNativeTable = nativeTableDoc.length === 0 || Boolean(tableInsertionAnchor);
    menu.addSeparator();
    const nativeTableMenu = lmsCreateSubmenu(uiText("ui.table-1"),'table-2');
    nativeTableMenu.addItem(item=>item
      .setTitle(uiText("ui.insert-table-2")).setIcon('table-2')
      .setDisabled(!canInsertNativeTable)
      .onClick(()=>{
        if(!canInsertNativeTable || !menuSourceUnchanged()) return;
        lmsOpenNativeTableInsertDialog(lmsPluginApp,(columns,rows)=>{
          if(!menuSourceUnchanged()) {
            new Notice(uiText("ui.the-note-changed-try-again"));
            return;
          }
          const current = tableInsertionAnchor
            ? markdownBlockRange(this.view,tableInsertionAnchor.first) : null;
          if (tableInsertionAnchor && (!current ||
              current.first !== tableInsertionAnchor.first ||
              current.last !== tableInsertionAnchor.last ||
              current.kind !== tableInsertionAnchor.kind)) return;
          const markdown=lmsNewTableMarkdown(columns,rows);
          const change=lmsTableInsertAfterChange(this.view,current,markdown);
          if(change) this.lmsGalleryApply(change,'input.lms-table-insert');
        });
      }));
    if(completeTable) {
      const fmt=lmsTableFormat(nativeTableDoc,completeTable);
      nativeTableMenu.addItem(item=>item.setTitle(uiText("ui.duplicate-table"))
        .setIcon('copy-plus').onClick(()=>{
          if(!menuSourceUnchanged()) return;
          const current=markdownBlockRange(this.view,completeTable.first);
          const change=current?.kind==='table' &&
            current.last===completeTable.last?lmsTableDuplicateChange(this.view,current):null;
          if(change) this.lmsGalleryApply(change,'input.lms-table-duplicate');
        }));
      nativeTableMenu.addSeparator();
      nativeTableMenu.addItem(item=>item.setTitle(uiText("ui.highlight-header-row"))
        .setIcon(fmt.header?'check-square':'square').onClick(()=>{
          if(!menuSourceUnchanged()) return;
          const change=lmsTableFormatChange(this.view.state.doc,completeTable,'header',!fmt.header);
          if(change) this.lmsGalleryApply(change,'input.lms-table-format');
          else new Notice(uiText("ui.cannot-format-a-table-at-this-position"));
        }));
      nativeTableMenu.addItem(item=>item.setTitle(uiText("ui.highlight-first-column"))
        .setIcon(fmt.firstColumn?'check-square':'square').onClick(()=>{
          if(!menuSourceUnchanged()) return;
          const change=lmsTableFormatChange(this.view.state.doc,completeTable,'firstColumn',!fmt.firstColumn);
          if(change) this.lmsGalleryApply(change,'input.lms-table-format');
          else new Notice(uiText("ui.cannot-format-a-table-at-this-position"));
        }));
    }
    // Native cells and Shift+Enter remain Obsidian's responsibility.
    // Failed experimental resize overlays from 0.19.67-0.19.71 are excluded.

    // An image selected through the LMS margin can be inspected here as
    // well. No multi-selection or non-image row is reinterpreted as an image.
    const imageInfoLine = hasLmsSelection && selectedCalloutRanges.length === 1 &&
      selectedCalloutRanges[0][0] === selectedCalloutRanges[0][1]
      ? selectedCalloutRanges[0][0]
      : !hasLmsSelection ? targetAtY(this.view, event.clientY)?.line : null;
    const marginImage = imageInfoLine != null && imageInfoLine >= 1 &&
      imageInfoLine <= this.view.state.doc.lines
      ? lmsGridImageSource(this.view.state.doc.line(imageInfoLine).text) : null;
    if(marginImage)lmsAddImageCoverMenuItem(lmsPluginApp,gridMenu||menu,lmsFileForEditor(lmsPluginApp,this.view),marginImage,()=>lmsFileForEditor(lmsPluginApp,this.view));
    if (marginImage) (gridMenu || menu).addItem(item => item.setTitle(uiText("ui.image-information"))
      .setIcon('info').onClick(() => this.lmsOpenImageInformation(marginImage)));

    // Only standalone links and native YouTube video blocks are eligible.
    const linkLine = hasLmsSelection && selectedCalloutRanges.length === 1 &&
      selectedCalloutRanges[0][0] === selectedCalloutRanges[0][1]
      ? selectedCalloutRanges[0][0]
      : !hasLmsSelection ? targetAtY(this.view, event.clientY)?.line : null;
    const webDoc=this.view.state.doc;
    const linkText=Number.isInteger(linkLine) && linkLine>=1 && linkLine<=webDoc.lines
      ? webDoc.line(linkLine).text : null;
    const embeddedYoutube = linkText !== null && lmsRenderedMediaBlocks(webDoc)
      .some(block => block.kind === 'youtube' && block.first === linkLine);
    const eligibleLink = linkText === null ? null : embeddedYoutube
      ? lmsYoutubeWebCardData(linkText) : lmsWebInlineData(linkText);
    const webCard=selectedCalloutRanges.length===1
      ? lmsWebCardData(this.view,selectedCalloutRanges[0][0]) : null;
    const selectedWeb = webCard && webCard.info.last === selectedCalloutRanges[0][1] ? webCard : null;
    // Keep YouTube as ONE unobtrusive context-menu entry. Existing native
    // embeds can be edited, standalone links and web cards can be converted, and
    // on ordinary blocks a new video is inserted BELOW the hovered block.
    const youtubeRange = selectedCalloutRanges.length === 1 &&
      selectedCalloutRanges[0][0] === selectedCalloutRanges[0][1]
      ? selectedCalloutRanges[0][0] : null;
    const youtubeLine = youtubeRange && youtubeRange>=1 && youtubeRange<=webDoc.lines
      ? webDoc.line(youtubeRange).text : null;
    const youtubeSource = youtubeLine == null ? null : lmsYoutubeLineSource(youtubeLine);
    const inlineWeb = !youtubeSource && youtubeLine !== null &&
      !lmsTableIsFrontmatterLine(webDoc,youtubeRange) &&
      markdownBlockRange(this.view,youtubeRange)?.kind !== 'codeblock'
      ? lmsWebInlineData(youtubeLine) : null;
    const webLink = selectedWeb || inlineWeb;
    const convertibleWebLink = webLink && lmsYoutubeUrl(webLink.url) &&
      (!selectedWeb || lmsWebCardCanBecomeVideo(webDoc,selectedWeb))
      ? {url:webLink.url, last:selectedWeb?.info.last ?? youtubeRange} : null;
    const youtubeTargetBlock = !hasLmsSelection && calloutHoverTarget &&
      Number.isInteger(calloutHoverTarget.line)
      ? markdownBlockRange(this.view,calloutHoverTarget.line) : null;
    const youtubeMayInsert = !hasLmsSelection && (webDoc.length === 0 ||
      Boolean(youtubeTargetBlock && !youtubeTargetBlock.callout &&
        !lmsTableIsFrontmatterLine(webDoc,youtubeTargetBlock.first) &&
        !isRequiredStructuralSeparatorLine(this.view,youtubeTargetBlock.first)));
    const youtubeFile=lmsPluginApp ? lmsFileForEditor(lmsPluginApp,this.view) : null;
    const youtubeMode=youtubeSource?.embedded ? 'edit' : youtubeSource || convertibleWebLink ? 'convert' : 'insert';
    const webSourceFile=lmsPluginApp ? lmsFileForEditor(lmsPluginApp,this.view) : null;
    const weblinkBlock = calloutHoverTarget && markdownBlockRange(this.view,calloutHoverTarget.line);
    const weblinkAnchor = weblinkBlock?.callout
      ? {first:weblinkBlock.callout.first,last:weblinkBlock.callout.last} : weblinkBlock;
    const openingFence = weblinkAnchor?.kind === 'codeblock'
      ? /^\s*(`{3,}|~{3,})/.exec(webDoc.line(weblinkAnchor.first).text)?.[1] : null;
    const closingFence = openingFence && weblinkAnchor.last > weblinkAnchor.first &&
      /^\s*(`{3,}|~{3,})\s*$/.exec(webDoc.line(weblinkAnchor.last).text)?.[1];
    const insideUnclosedFence = openingFence &&
      (!closingFence || closingFence[0] !== openingFence[0] || closingFence.length < openingFence.length);
    const editableWeb = selectedWeb || eligibleLink;
    const canShowYoutube = youtubeFile && !this.view.state.readOnly &&
      (youtubeSource || convertibleWebLink || youtubeMayInsert);
    const canInsertWeblink = webSourceFile && !this.view.state.readOnly && !insideUnclosedFence &&
      lmsCanInsertAfterBlock(this.view,weblinkAnchor);
    const canEditWeblink = editableWeb && webSourceFile && !this.view.state.readOnly &&
      (editableWeb.info || markdownBlockRange(this.view,linkLine)?.kind !== 'codeblock');
    const hasWeblinkActions = canShowYoutube || canInsertWeblink || canEditWeblink;
    if (hasWeblinkActions) menu.addSeparator();

    lmsAddFileBlockInsertItem(menu,lmsPluginApp,this.view,
      selectedCalloutRanges.at(-1)?.[1] ?? calloutHoverTarget?.line,
      {separator:!hasWeblinkActions});
    if (canShowYoutube) {
      menu.addItem(item=>item
        .setTitle(youtubeMode==='edit'?uiText("ui.editing-youtube-video-2"):
          youtubeMode==='convert'?uiText("ui.embedding-youtube-link-as-a-video"):uiText("ui.insert-youtube-video"))
        .setIcon('youtube')
        .onClick(()=>{
          if (!menuSourceUnchanged() ||
              lmsFileForEditor(lmsPluginApp,this.view)?.path!==youtubeFile.path) return;
          const insertionAnchor=youtubeTargetBlock;
          const at=youtubeMode==='insert' ? (insertionAnchor?.first||0) : selectedWeb?.info.first ?? youtubeRange;
          const source=youtubeMode==='insert' ? '' : webDoc.line(at).text;
          const modal=new LmsYoutubeEmbedModal(lmsPluginApp,this.view,youtubeFile,
            youtubeMode,at,source,webDoc,
            change=>this.lmsGalleryApply(change,'input.lms-youtube-embed'),convertibleWebLink);
          modal.insertAnchor=insertionAnchor && {
            first:insertionAnchor.first,last:insertionAnchor.last,kind:insertionAnchor.kind};
          modal.open();
        }));
    }
    if (canInsertWeblink) {
      menu.addItem(item=>item.setTitle(uiText('weblink.insert')).setIcon('globe').onClick(()=>{
        if (!menuSourceUnchanged()) return;
        void lmsPluginInstance?.suiteChooseWeblink?.(webSourceFile,(file,info,display)=>{
          if (this.lmsViewDestroyed || !menuSourceUnchanged() || this.view.state.readOnly ||
              lmsFileForEditor(lmsPluginApp,this.view) !== webSourceFile) {
            new Notice(uiText('weblink.insertStale'));
            return;
          }
          const data={...info,title:file.basename};
          const markdown = display === 'inline' ? lmsWebInlineMarkdown(data) : lmsWebCardMarkdown(data,'',true);
          const change = lmsTableInsertAfterChange(this.view,weblinkAnchor,markdown);
          if (change) this.lmsGalleryApply(change,'input.lms-weblink-insert');
        });
      }));
    }
    if (canEditWeblink) {
      const first=editableWeb.info?.first ?? linkLine;
      const last=editableWeb.info?.last ?? first;
      menu.addItem(item=>item.setTitle(editableWeb.fromYoutubeEmbed
        ? uiText('weblink.convertYoutube') : uiText('weblink.edit'))
        .setIcon(editableWeb.fromYoutubeEmbed ? 'globe' : 'pencil').onClick(()=>{
        if (!menuSourceUnchanged()) return;
        const snapshot=webDoc.sliceString(webDoc.line(first).from,webDoc.line(last).to);
        new LmsWebCardModal(lmsPluginApp,this.view,webSourceFile,first,snapshot,editableWeb,
          change=>this.lmsGalleryApply(change,'input.lms-web-edit')).open();
      }));
    }
    if (hasWeblinkActions) menu.addSeparator();

    // LMS 0.19.139: reversible file card ⇄ native embedded PDF.
    // A single authoritative source block is required; mixed selections are
    // not converted. Explicitly preserve the original target and #options.
    const fileBlockCandidate = selectedCalloutRanges.length === 1
      ? selectedCalloutRanges[0][0]
      : (!hasLmsSelection ? calloutHoverTarget?.line ?? -1 : -1);
    const singleFileLine = fileBlockCandidate > 0 &&
      (selectedCalloutRanges.length === 0 ||
       (selectedCalloutRanges.length === 1 && selectedCalloutRanges[0][1] === fileBlockCandidate));
    const pdfCandidate = singleFileLine
      ? lmsStandalonePdfLine(this.view.state.doc,fileBlockCandidate) : null;
    const attachmentCandidate = singleFileLine
      ? lmsStandaloneAttachmentLine(this.view.state.doc,fileBlockCandidate) : null;
    const markdownPdfCandidate = singleFileLine && !pdfCandidate
      ? lmsMarkdownPdfDownloadLine(this.view.state.doc,fileBlockCandidate) : null;
    const cardCandidate = fileBlockCandidate > 0
      ? lmsFileCardAt(this.view.state.doc,fileBlockCandidate) : null;
    const sourceFile = lmsPluginApp ? lmsFileForEditor(lmsPluginApp,this.view) : null;
    // Local images (including Markdown image syntax), PDFs, ordinary vault
    // attachments and file cards share the same non-destructive export path.
    // Only an unambiguous single source block may expose this action: a
    // multi-selection must never silently download the wrong attachment.
    const downloadImage = selectedCalloutRanges.length === 1 &&
      selectedCalloutRanges[0][0] === selectedCalloutRanges[0][1] &&
      sourceFile && !lmsTableIsFrontmatterLine(this.view.state.doc,selectedCalloutRanges[0][0])
      ? lmsGridImageSource(this.view.state.doc.line(selectedCalloutRanges[0][0]).text.replace(/^\s*> ?/, ''))
      : null;
    const imageForDownload = downloadImage &&
      lmsImageMetadataSource(lmsPluginApp,sourceFile,downloadImage)?.file;
    const fileForDownload = !imageForDownload && sourceFile &&
      (pdfCandidate || markdownPdfCandidate || attachmentCandidate || cardCandidate?.link);
    if (imageForDownload || fileForDownload) {
      menu.addSeparator();
      menu.addItem(item=>item
        .setTitle(imageForDownload ? uiText("ui.download-image") :
          pdfCandidate || markdownPdfCandidate || cardCandidate && /\.pdf$/i.test(cardCandidate.link.filePath)
            ? uiText("ui.download-pdf") : uiText("ui.download-file"))
        .setIcon('download')
        .onClick(()=>{
          if (!menuSourceUnchanged() || !sourceFile ||
              lmsFileForEditor(lmsPluginApp,this.view)?.path !== sourceFile.path) return;
          if (imageForDownload) {
            const now=lmsGridImageSource(this.view.state.doc.line(fileBlockCandidate).text.replace(/^\s*> ?/, ''));
            const latest=now && lmsImageMetadataSource(lmsPluginApp,sourceFile,now)?.file;
            if (latest?.path !== imageForDownload.path) return;
            void lmsDownloadResolvedAttachment(lmsPluginApp,latest);
          } else {
            // Re-check the source-backed identity, not a stale hover position.
            const latest=pdfCandidate ? lmsStandalonePdfLine(this.view.state.doc,fileBlockCandidate)
              : markdownPdfCandidate ? lmsMarkdownPdfDownloadLine(this.view.state.doc,fileBlockCandidate)
              : attachmentCandidate ? lmsStandaloneAttachmentLine(this.view.state.doc,fileBlockCandidate)
              : lmsFileCardAt(this.view.state.doc,fileBlockCandidate)?.link;
            if (!latest || latest.target !== fileForDownload.target) return;
            void lmsDownloadCardAttachment(lmsPluginApp,sourceFile.path,latest.target);
          }
        }));
    }
    if(singleFileLine&&sourceFile&&!gridMenu&&lmsPdfWidth.parseLine(this.view.state.doc.line(fileBlockCandidate).text)){
      menu.addItem(item=>item.setTitle(uiText("ui.pdf-width-2")).setIcon('columns-2')
        .onClick(()=>{if(menuSourceUnchanged()&&lmsFileForEditor(lmsPluginApp,this.view)===sourceFile)this.lmsPdfOpenWidthModal(fileBlockCandidate);}));
    }
    if (singleFileLine && sourceFile && !gridMenu &&
        lmsPdfLinkForEmbed(lmsPluginApp, sourceFile, this.view.state.doc.line(fileBlockCandidate).text)) {
      menu.addSeparator();
      menu.addItem(item => item.setTitle(uiText("ui.embed-pdf")).setIcon('file-text').onClick(() => {
        if (!menuSourceUnchanged() || lmsFileForEditor(lmsPluginApp, this.view) !== sourceFile) return;
        const line = this.view.state.doc.line(fileBlockCandidate);
        const embed = lmsPdfLinkForEmbed(lmsPluginApp, sourceFile, line.text);
        if (embed) this.lmsGalleryApply({from: line.from, to: line.to, insert: embed}, 'input.lms-link-to-pdf');
      }));
    }
    if (pdfCandidate && sourceFile && !gridMenu) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.show-as-a-file-block"))
        .setIcon('file-down').onClick(()=>{
          if (!menuSourceUnchanged() || lmsFileForEditor(lmsPluginApp,this.view)!==sourceFile ||
              !lmsFileResolve(lmsPluginApp,sourceFile.path,pdfCandidate.target)) return;
          const line=this.view.state.doc.line(fileBlockCandidate);
          if (lmsStandalonePdfLine(this.view.state.doc,fileBlockCandidate)?.target !== pdfCandidate.target) return;
          this.lmsGalleryApply({from:line.from,to:line.to,insert:lmsFileCardMarkdown(pdfCandidate)},
            'input.lms-pdf-to-file');
        }));
    }
    if (attachmentCandidate && sourceFile && !gridMenu && !pdfCandidate) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.show-as-a-file-block"))
        .setIcon('file-down').onClick(()=>{
          if (!menuSourceUnchanged() || lmsFileForEditor(lmsPluginApp,this.view)!==sourceFile ||
              !lmsFileResolve(lmsPluginApp,sourceFile.path,attachmentCandidate.target)) return;
          const line=this.view.state.doc.line(fileBlockCandidate);
          if (lmsStandaloneAttachmentLine(this.view.state.doc,fileBlockCandidate)?.target !== attachmentCandidate.target) return;
          this.lmsGalleryApply({from:line.from,to:line.to,insert:lmsFileCardMarkdown(attachmentCandidate)},
            'input.lms-attachment-to-file');
        }));
    }
    if (cardCandidate && sourceFile && !gridMenu) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.show-as-a-regular-file-link"))
        .setIcon('link').onClick(()=>{
          if (!menuSourceUnchanged() || lmsFileForEditor(lmsPluginApp,this.view)!==sourceFile) return;
          const current=lmsFileCardAt(this.view.state.doc,cardCandidate.first);
          if (!current || current.link.target!==cardCandidate.link.target ||
              !lmsFileResolve(lmsPluginApp,sourceFile.path,current.link.target)) return;
          const first=this.view.state.doc.line(current.first);
          const last=this.view.state.doc.line(current.last);
          this.lmsGalleryApply({from:first.from,to:last.to,insert:`[[${current.link.target}]]`},
            'input.lms-file-to-link');
        }));
    }
    if (cardCandidate && sourceFile && !gridMenu && /\.pdf$/i.test(cardCandidate.link.filePath)) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.show-as-a-pdf-preview"))
        .setIcon('file-text').onClick(()=>{
          if (!menuSourceUnchanged() || lmsFileForEditor(lmsPluginApp,this.view)!==sourceFile) return;
          const current=lmsFileCardAt(this.view.state.doc,cardCandidate.first);
          if (!current || current.first!==cardCandidate.first ||
              current.link.target!==cardCandidate.link.target ||
              !lmsFileResolve(lmsPluginApp,sourceFile.path,current.link.target)) return;
          const first=this.view.state.doc.line(current.first);
          const last=this.view.state.doc.line(current.last);
          this.lmsGalleryApply({from:first.from,to:last.to,insert:`![[${current.link.target}]]`},
            'input.lms-file-to-pdf');
        }));
    }

    // Wandelt die ausgewählten normalen Text-/Heading-Blöcke in einen
    // einfachen Obsidian-Callout um. Jeder zusammenhängende LMS-Bereich
    // erhält einen eigenen Callout; nicht zusammenhängende Cmd-Auswahlen
    // werden dadurch nicht versehentlich zu einem gemeinsamen Container.
    // Bilder, PDFs und andere Spezialblöcke werden in dieser ersten
    // Callout-Version bewusst nicht verändert.
    // The context menu can close/restore the CodeMirror focus before its
    // callback executes. Keep the source-backed LMS selection from the moment
    // the menu was opened for the newly added Note action. Reject a changed
    // document rather than using offsets from a stale selection.
    const noteCalloutSelection = selectedCalloutRanges.map(([first,last])=>[first,last]);
    const noteCalloutDoc = this.view.state.doc;
    const applyCallout = (type, capturedRanges = null) => {
      if (this.view.state.doc !== noteCalloutDoc) return;
      // Die LMS-Auswahl ist die autoritative Auswahl für Aktionen aus dem
      // Kontextmenü. Die native CodeMirror-Auswahl kann während des geöffneten
      // Menüs veraltet sein bzw. von Obsidian verändert werden. Insbesondere
      // bei einer virtuellen Mehrfachauswahl darf deshalb nicht erneut aus
      // `selections` rekonstruiert werden.
      const ranges = capturedRanges || noteCalloutSelection;
      if (ranges.some(([first, last]) => calloutRangeContainsForbiddenContent(this.view, first, last))) {
        return;
      }
      const selectedBlocks = selectedLmsBlocksInRanges(this.view, ranges);
      // Fail as one transaction: an invalid block in any Cmd/Shift group must
      // not leave the other groups converted while the rule remains outside.
      if (!selectedBlocks.length ||
          selectedBlocks.some(block => !isCalloutContentBlockAllowed(this.view, block))) return;
      const doc = this.view.state.doc;

      // 0.18.36 DIAGNOSTIC: Die Callout-Aktion darf die bestehende LMS-Auswahl
      // nicht stillschweigend anders interpretieren. Diese Ausgabe dokumentiert
      // deshalb einmalig die tatsächlich übergebenen Zeilenbereiche und die
      // daraus ermittelten Blöcke. Sie verändert keine Auswahl- oder Dokumentlogik.
      console.log('[LMS 0.18.36] applyCallout ranges:', ranges.map(r => [...r]));
      console.log('[LMS 0.18.36] applyCallout blocks:', selectedBlocks.map(b => ({ first: b.first, last: b.last, kind: b.kind, callout: Boolean(b.callout) })));
      const markerTitle = type === 'INFO' ? 'Info' : type === 'WARNING' ? 'Achtung' : uiText("ui.note");

      // Die Callout-Aktion arbeitet ausschließlich mit der bereits aufgelösten
      // LMS-Blockliste. Dadurch kann ein späterer Zeilenbereich nicht mehr
      // versehentlich weitere, nicht ausgewählte Blöcke einbeziehen.
      const selectedGroups = [];
      if (selectedBlocks.length) {
        let current = [];
        for (const block of selectedBlocks) {
          if (!isCalloutContentBlockAllowed(this.view, block)) {
            current = [];
            break;
          }
          if (!current.length) {
            current.push(block);
            continue;
          }
          const previous = current[current.length - 1];
          let onlyBlankLines = true;
          for (let n = previous.last + 1; n < block.first; n++) {
            if (doc.line(n).text.trim() !== '') {
              onlyBlankLines = false;
              break;
            }
          }
          if (onlyBlankLines) current.push(block);
          else {
            selectedGroups.push(current);
            current = [block];
          }
        }
        if (current.length) selectedGroups.push(current);
      }

      if (!selectedGroups.length) return;

      // Auswahlgruppen, die nur durch Dokument-Leerzeilen getrennt sind,
      // gehören in denselben Callout. Befindet sich echter nicht ausgewählter
      // Inhalt dazwischen, bleiben es getrennte Callouts.
      const groups = [];
      for (const blocks of selectedGroups) {
        const previous = groups[groups.length - 1];
        const first = blocks[0];
        if (previous) {
          const previousLast = previous[previous.length - 1];
          let onlyBlankLines = true;
          for (let n = previousLast.last + 1; n < first.first; n++) {
            if (doc.line(n).text.trim() !== '') {
              onlyBlankLines = false;
              break;
            }
          }
          if (onlyBlankLines) {
            previous.push(...blocks);
            continue;
          }
        }
        groups.push([...blocks]);
      }

      const changes = [];
      // Record which trailing neutral line THIS action had to create. The
      // actual Markdown cannot reveal whether a neutral line was pre-existing
      // or generated. Keep transaction-local provenance only while the exact
      // resulting document remains unchanged; otherwise preserve the blank.
      const createdCalloutBoundaries = [];
      const newEmptyCalloutCarets = [];

      for (const blocks of groups) {
        const firstBlock = blocks[0];
        const lastBlock = blocks[blocks.length - 1];
        const first = firstBlock.first;
        const last = lastBlock.last;

        // Einen zusammenhängenden Quellbereich ersetzen. Dadurch werden
        // Marker, Blockinhalt und Absatztrenner in EINEM Markdown-String
        // aufgebaut. Keine konkurrierenden Einzeländerungen pro Zeile.
        const output = [`> [!${type}] ${markerTitle}`];

        // A single selected empty line becomes a ready-to-write callout.
        // Its ONE quoted content line is inserted in the same transaction as
        // the marker, so the cursor can land after "> " without ever selecting
        // or overwriting the marker. Explicit extra blank lines stay intact.
        const singleEmptyCallout = blocks.length === 1 && blocks[0].kind === 'empty';
        if (singleEmptyCallout) output.push('> ');
        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i];
          const blockLines = [];

          if (!singleEmptyCallout) {
            for (let n = block.first; n <= block.last; n++) {
              const text = doc.line(n).text;
              blockLines.push(text.trim() ? `> ${text}` : '>');
            }
          }

          output.push(...blockLines);

          // Separate Cmd-selected blocks may have unselected blank lines
          // between them. They are still part of the contiguous source range
          // being replaced when building one Callout. Copy those source blanks
          // into the Callout instead of silently discarding them. A selected
          // blank is already represented by its own LMS block and is not
          // duplicated by this gap-only loop.
          const nextBlock = blocks[i + 1];
          if (nextBlock) {
            for (let n = block.last + 1; n < nextBlock.first; n++) {
              if (doc.line(n).text.trim() === '') output.push('>');
            }
          }

          // The paragraph separator is ADDITIONAL to any explicit blank
          // lines between two ordinary text blocks. Previously, an existing
          // blank was reused as the separator and its provenance was lost;
          // unwrapping could then erase a user-created blank. Create exactly
          // one structural `>` independently of the explicit blanks.
          // Headings remain independent and require no such separator.
          const isHeading = (b) => /^ {0,3}#{1,6}[ \t]+/.test(doc.line(b.first).text);
          if (block.kind !== 'empty' && !isHeading(block)) {
            let nextTextIndex = i + 1;
            while (nextTextIndex < blocks.length && blocks[nextTextIndex].kind === 'empty') {
              nextTextIndex++;
            }
            const nextText = blocks[nextTextIndex];
            if (nextText && !isHeading(nextText)) output.push('>');
          }
        }

        // Preserve a neutral separator after trailing quoted empty lines at EOF.
        if (last === doc.lines && lastBlock.kind === 'empty') output.push('');

        const firstLine = doc.line(first);
        const lastLine = doc.line(last);
        changes.push({
          from: firstLine.from,
          to: lastLine.to,
          insert: output.join('\n')
        });
        if (singleEmptyCallout) newEmptyCalloutCarets.push({
          markerFrom: firstLine.from,
          offset: output[0].length + 3
        });

        // Nach dem letzten ausgewählten Block muss der Callout auch
        // syntaktisch eindeutig enden. Ohne eine echte, nicht quotierte
        // Leerzeile darf Markdown den unmittelbar folgenden, nicht
        // ausgewählten Text als "lazy continuation" des Blockquotes lesen.
        // Deshalb wird die Trennzeile nur dann eingefügt, wenn direkt danach
        // noch Inhalt steht und dort nicht bereits eine Leerzeile vorhanden ist.
        const followingLineNo = last + 1;
        const createsOuterSeparator = followingLineNo <= doc.lines &&
          doc.line(followingLineNo).text.trim() !== '';
        createdCalloutBoundaries.push({ from: firstLine.from, createsOuterSeparator });
        if (createsOuterSeparator) {
          changes.push({
            from: lastLine.to,
            to: lastLine.to,
            insert: '\n'
          });
        }

        // Ein leerer Callout braucht ebenfalls eine nicht quotierte Leerzeile
        // danach, damit ein nachfolgendes Bild/PDF/anderer Block nicht
        // hineingezogen wird. Der allgemeine Trenner oben deckt den Fall mit
        // folgendem Inhalt bereits ab; am Dokumentende bleibt die bestehende
        // Sonderbehandlung erhalten.
        // Blank-ended EOF groups already include their neutral line above.

        // A horizontal rule after the selection is already a non-empty
        // following line and therefore covered by createsOuterSeparator.
        // Do NOT insert a second neutral boundary here: that produced two
        // blank lines after the Callout, of which unwrap removed only one.
      }

      if (!changes.length) return;

      // Focus only a unique newly empty callout. Multi-block conversions
      // retain their old cursor/selection behavior. Map previous source
      // edits to the new document; all changes are disjoint and sorted.
      const newCaret = newEmptyCalloutCarets.length === 1 && groups.length === 1
        ? newEmptyCalloutCarets[0] : null;
      let caretPosition = null;
      if (newCaret) {
        caretPosition = newCaret.markerFrom + newCaret.offset;
        for (const change of changes) {
          if (change.to <= newCaret.markerFrom && change.from < newCaret.markerFrom)
            caretPosition += change.insert.length - (change.to - change.from);
        }
      }
      this.dispatchSelection({
        changes,
        ...(caretPosition == null ? {} : { selection: {anchor: caretPosition} }),
        scrollIntoView: caretPosition != null,
        userEvent: 'input.format-callout'
      });
      // Offsets of newly created marker lines, mapped through earlier changes.
      // This deliberately does not persist outside the current document state:
      // a later edit or app reload invalidates the proof, never user blanks.
      const docAfterCreation = this.view.state.doc;
      const entries = createdCalloutBoundaries.map(entry => {
        let markerFrom = entry.from;
        for (const ch of changes) {
          if (ch.from < entry.from && ch.to <= entry.from) {
            markerFrom += ch.insert.length - (ch.to - ch.from);
          }
        }
        const marker = docAfterCreation.lineAt(markerFrom);
        return marker.from === markerFrom && parseLmsCalloutMarker(marker.text)
          ? { markerFrom, createsOuterSeparator: entry.createsOuterSeparator }
          : null;
      }).filter(Boolean);
      this.lmsCalloutBoundaryProvenance = { doc: docAfterCreation, entries };

      // Die beim Callout bewusst erzeugte äußere Leerzeile ist eine
      // strukturell notwendige Trennzeile. Sie soll nicht zur unmittelbaren
      // Cursorposition werden: Ein Backspace auf dieser Zeile würde die
      // Trennung entfernen und den folgenden Text wieder als Lazy
      // Continuation des Callouts interpretierbar machen.
      //
      // Nach der Umwandlung parken wir den Cursor deshalb auf dem folgenden
      // normalen Block. Gibt es keinen folgenden Block, bleibt der Cursor
      // außerhalb des Callout-Inhalts am Dokumentende.
      if (caretPosition == null) {
        const current = this.view.state.selection.main;
        const currentLine = this.view.state.doc.lineAt(current.head);
        if (currentLine.text === '' && isCalloutTrailingEmptyLine(this.view, markdownBlockRange(this.view, currentLine.number))) {
          const docAfter = this.view.state.doc;
          if (currentLine.number < docAfter.lines) {
            this.dispatchSelection({
              selection: { anchor: docAfter.line(currentLine.number + 1).from },
              scrollIntoView: false,
              userEvent: 'input.format-callout'
            });
          } else {
            try { this.view.contentDOM.blur(); } catch (_) {}
          }
        }
      }

      this.marginSelectionActive = false;
      this.lmsVirtualSelectionActive = false;
      this.selectedHoverTarget = null;
      this.setSelectionVisualActive(false);
      this.clearSelectionMarkers(true);
      if (caretPosition != null) this.view.focus();
    };

    const editableCallout = this.isLivePreview() && !this.view.state.readOnly && lmsOrdinaryCalloutAtY(this.view,event.clientY);
    if (editableCallout) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.edit-callout")).setIcon('pencil')
        .onClick(()=>{
          // Wait for Obsidian's menu to restore its prior focus before
          // positioning the insertion point in the callout.
          this.view.dom.ownerDocument.defaultView.requestAnimationFrame(()=>{
            if (!this.lmsViewDestroyed && menuSourceUnchanged()) this.editOrdinaryCallout(editableCallout);
          });
        }));
      const types = lmsCreateSubmenu(uiText("ui.callout-type"),'panel-top');
      const marker = menuDocument.line(editableCallout.first);
      const source = parseLmsCalloutMarker(marker.text);
      for (const [type,icon,...aliases] of lmsCalloutTypes) {
        const current = [type,...aliases].includes(source.type.toLowerCase());
        types.addItem(item=>item.setTitle(uiText('callout.type.'+type)).setIcon(icon).setChecked(current)
          .onClick(()=>{
            if (current || !menuSourceUnchanged() || this.view.state.readOnly) return;
            this.lmsGalleryApply({
              from:marker.from+source.offset, to:marker.from+source.offset+source.length, insert:type
            },'input.lms-callout-type');
          }));
      }
    }

    const selectedContainerLine = selectedCalloutRanges.length === 1
      ? selectedCalloutContainerMarker(this.view,selectedCalloutRanges,calloutHoverTarget)
      : null;
    if (canInsertCalloutOnHover || canConvertCallout || selectedContainerLine != null) menu.addSeparator();
    const calloutMenu = canInsertCalloutOnHover || canConvertCallout || selectedContainerLine != null
      ? lmsCreateSubmenu('Callout','panel-top') : null;
    // Insertion and conversion are distinct commands regardless of whether
    // the source was targeted by Hover or an explicit selection.
    if (canInsertCalloutOnHover) {
      for (const [type,title,icon] of [
        ['INFO',uiText("ui.insert-information"),'info'],
        ['NOTE',uiText("ui.insert-note"),'sticky-note'],
        ['WARNING',uiText("ui.insert-caution"),'alert-triangle']]) {
        calloutMenu.addItem(item=>item.setTitle(title).setIcon(icon)
          .onClick(()=>{
            if (!menuSourceUnchanged()) return;
            this.insertCalloutAfter(calloutHoverLine,type,calloutHoverBlock,true);
          }));
      }
    }
    if (canConvertCallout) {
      if (canInsertCalloutOnHover) calloutMenu.addSeparator();
      for (const [type,title,icon] of [
        ['INFO','In Info umwandeln','info'],
        ['NOTE','In Note umwandeln','sticky-note'],
        ['WARNING','In Achtung umwandeln','alert-triangle']]) {
        calloutMenu.addItem(item=>item.setTitle(title).setIcon(icon)
          .onClick(()=>applyCallout(type,noteCalloutSelection)));
      }
    }
    // A click on the Callout title selects the COMPLETE container in LMS,
    // including every child. Check its identity instead of incorrectly
    // expecting the selection to cover only the marker line.
    if (selectedContainerLine != null) {
      calloutMenu.addItem(item => {
        item.setTitle(uiText("ui.continue-callout"))
          .setIcon('pencil')
          .setDisabled(!lmsCalloutContinueSpec(this.view, selectedContainerLine))
          .onClick(() => {
            if (!menuSourceUnchanged() ||
                selectedCalloutContainerMarker(this.view,noteCalloutSelection,calloutHoverTarget) !== selectedContainerLine) return;
            const spec = lmsCalloutContinueSpec(this.view, selectedContainerLine);
            if (!spec) return;
            this.clearMarginSelection();
            this.dispatchSelection(spec);
            this.view.focus();
          });
      });
      calloutMenu.addItem(item => {
        item
          .setTitle(uiText("ui.remove-callout-formatting"))
          .setIcon("ungroup")
          .onClick(() => {
            // Revalidate the live LMS selection: no partial transformation
            // if another block was selected while the menu was open.
            if (!menuSourceUnchanged() || selectedCalloutContainerMarker(
                  this.view,noteCalloutSelection,calloutHoverTarget) !== selectedContainerLine) return;
            const docBefore = this.view.state.doc;
            const provenance = this.lmsCalloutBoundaryProvenance;
            const generatedOuterBlank = Boolean(provenance?.doc === docBefore &&
              provenance.entries.some(e => e.markerFrom === docBefore.line(selectedContainerLine).from &&
                e.createsOuterSeparator));
            const change = unwrapCalloutChange(this.view, selectedContainerLine, generatedOuterBlank);
            if (!change) return;
            // A changed document invalidates previous creation provenance.
            this.lmsCalloutBoundaryProvenance = null;

            // If we consumed the generated neutral separator, do not park the
            // caret on the now-deleted blank line. Prefer the following real
            // block, otherwise the block preceding the former Callout.
            const followingOutsideNo = change.info.last +
              (change.to > docBefore.line(change.info.last).to ? 2 : 1);
            const outsideLine = followingOutsideNo <= docBefore.lines
              ? docBefore.line(followingOutsideNo)
              : (change.info.first > 1 ? docBefore.line(change.info.first - 1) : null);
            const replacement = { from: change.from, to: change.to, insert: change.insert };
            // Keep the caret outside the former container when possible.
            // Otherwise blur first so an unwrapped heading does not briefly
            // show its Markdown markers as an actively edited line.
            let cursor = change.from;
            if (outsideLine) {
              try {
                cursor = ChangeSet.of([replacement], docBefore.length)
                  .mapPos(outsideLine.from, 1);
              } catch (_) {}
            }
            // Clear the old container selection BEFORE changing the document.
            // CodeMirror calls ViewPlugin.update() synchronously during dispatch.
            // The old LMS snapshot may point past the end of the shortened
            // document after unwrapping; using it in update() can throw and
            // cause CodeMirror to disable the entire LMS ViewPlugin.
            this.marginSelectionActive = false;
            this.lmsVirtualSelectionActive = false;
            this.virtualEmptySelectionLine = null;
            this.shiftAnchorLine = null;
            this.shiftAnchorBlock = null;
            this.selectedHoverTarget = null;
            this.lmsSelectionSnapshot = null;
            this.setSelectionVisualActive(false);
            this.clearSelectionMarkers(true);
            try { this.view.contentDOM.blur(); } catch (_) {}
            this.dispatchSelection({
              changes: replacement,
              selection: EditorSelection.cursor(cursor),
              scrollIntoView: false,
              userEvent: 'input.format-callout'
            });
          });
      });
    }

    // Markdown-Strukturelemente beginnen bewusst in einem eigenen Bereich.

    let target = targetAtY(this.view, event.clientY);
    // Wenn gerade eine LMS-Auswahl aktiv ist, soll ein Rechtsklick innerhalb
    // ihres sichtbaren Rahmens nicht plötzlich auf eine andere Hover-Zeile
    // umschalten. Das ist besonders wichtig bei Leerzeilen, deren Textbreite
    // null ist und deren DOM-Geometrie von CodeMirror je nach Layout anders
    // behandelt werden kann.
    // Der hoverMarker ist bei aktiver Auswahl inzwischen frei für das
    // aktuell unter der Maus liegende Element. Er darf deshalb nicht mehr
    // pauschal als Trefferfläche des zuvor ausgewählten Blocks verwendet
    // werden. Andernfalls würde ein Cmd-/Shift-Klick auf einen anderen Block
    // fälschlich wieder auf selectedHoverTarget umgeleitet.
    // Die normale targetAtY()-Ermittlung liefert auch für bereits
    // ausgewählte Blöcke das korrekte Ziel.

    const targetLine = target.line;
    const targetBlock = target.kind === 'inline'
      ? {
          kind: 'inline',
          first: target.line,
          last: target.line,
          from: target.from,
          to: target.to,
          moveTo: target.to,
          text: this.view.state.sliceDoc(target.from, target.to)
        }
      : (() => {
          const candidate = markdownBlockRange(this.view, targetLine);
          if (candidate) return candidate;

          // Horizontale Linien sind bewusst keine normalen Textblöcke.
          // Für die Kontextmenü-Aktion müssen sie aber als gültiges Ziel
          // behandelt werden, damit eine weitere *** direkt danach
          // eingefügt werden kann.
          const targetText = this.view.state.doc.line(targetLine).text.trim();
          if (/^(?:---+|\*\*\*+|___+)$/.test(targetText)) {
            const hrLine = this.view.state.doc.line(targetLine);
            return {
              kind: 'horizontal-rule',
              first: targetLine,
              last: targetLine,
              from: hrLine.from,
              to: hrLine.to,
              moveTo: targetLine < this.view.state.doc.lines ? hrLine.to + 1 : hrLine.to,
              text: this.view.state.doc.sliceString(hrLine.from, targetLine < this.view.state.doc.lines ? hrLine.to + 1 : hrLine.to)
            };
          }

          return null;
        })();

    // New list ELEMENTS, independent of the Blocktyp conversions above:
    // an empty LMS row becomes the list's first row, otherwise insert below
    // the hovered block. Only native Markdown is written.
    const canInsertList = !selectionContainsCallout &&
      !isHorizontalRuleInsertionInsideCallout(this.view, targetLine, targetBlock) &&
      (Boolean(targetBlock && targetBlock.kind !== 'inline') || this.view.state.doc.length === 0);
    const canFormatSelectionAsList = hasLmsSelection && canChangeListType;
    if (canFormatSelectionAsList) {
      const formatListMenu = lmsCreateSubmenu(uiText('editor.formatSelectionAsList'), 'list');
      for (const [style, label, icon] of LMS_LIST_FORMATS) {
        formatListMenu.addItem(item => item.setTitle(uiText(label)).setIcon(icon)
          .onClick(() => applyBlockStyle(style)));
      }
    }
    if (canInsertList) {
      const newListMenu = lmsCreateSubmenu(uiText("ui.insert-list"), 'list-plus');
      for (const [kind, label, icon] of LMS_LIST_FORMATS) newListMenu.addItem(item => item.setTitle(uiText(label)).setIcon(icon)
        .onClick(() => {
          if (menuSourceUnchanged()) this.insertListAfter(targetLine, targetBlock, kind);
        }));
    }
    if (canFormatSelectionAsList || canInsertList) menu.addSeparator();

    const selectedCodeblock = selectedCalloutRanges.length
      ? lmsSelectedCodeblockForLanguageChange(this.view,selectedCalloutRanges) : null;
    const canInsertCodeblock = !selectionContainsCallout &&
      !isHorizontalRuleInsertionInsideCallout(this.view, targetLine, targetBlock) &&
      (Boolean(targetBlock && targetBlock.kind !== 'inline') || this.view.state.doc.length === 0);
    if ((canInsertCodeblock || selectedCodeblock) && !canInsertList && !canFormatSelectionAsList) menu.addSeparator();
    const codeblockMenu = canInsertCodeblock || selectedCodeblock
      ? lmsCreateSubmenu(uiText("ui.code-block"), 'code-2') : null;
    if (canInsertCodeblock) codeblockMenu.addItem(item => {
      item
        .setTitle(uiText("ui.insert-code-block"))
        .setIcon('code-2')
        .setDisabled(selectionContainsCallout ||
          isHorizontalRuleInsertionInsideCallout(this.view, targetLine, targetBlock) ||
          (!targetBlock && this.view.state.doc.length > 0))
        .onClick(() => {
          if (!lmsPluginApp || !menuSourceUnchanged()) return;
          // A modal changes focus; keep the originating document as the
          // reference so an intervening edit cannot insert at a stale offset.
          const initialDoc = this.view.state.doc;
          openLmsCodeblockLanguageDialog(lmsPluginApp, language => {
            if (this.view.state.doc !== initialDoc) return;
            this.insertCodeblockAfter(targetLine, language, targetBlock, true);
          });
        });
    });

    if (selectedCodeblock) codeblockMenu.addItem(item => {
      item
        .setTitle(uiText("ui.change-code-block-language"))
        .setIcon('file-code-2')
        .setDisabled(!selectedCodeblock)
        .onClick(() => {
          if (!lmsPluginApp || !selectedCodeblock || !menuSourceUnchanged()) return;
          const initialDoc = this.view.state.doc;
          const originalLine = selectedCodeblock.opening.text;
          const ranges = [[selectedCodeblock.block.first, selectedCodeblock.block.last]];
          openLmsCodeblockLanguageDialog(lmsPluginApp, language => {
            if (this.view.state.doc !== initialDoc ||
                this.view.state.doc.line(ranges[0][0]).text !== originalLine) return;
            this.changeCodeblockLanguage(ranges, language);
          }, { mode: 'change', initialLanguage: selectedCodeblock.language });
        });
    });

    const canInsertHorizontalRule = !selectionContainsCallout &&
      !isHorizontalRuleInsertionInsideCallout(this.view, targetLine, targetBlock);
    if (codeblockMenu && canInsertHorizontalRule) menu.addSeparator();
    if (canInsertHorizontalRule) menu.addItem(item => {
      item
        .setTitle(uiText("ui.horizontal-rule"))
        .setIcon("minus")
        .setDisabled(selectionContainsCallout ||
          isHorizontalRuleInsertionInsideCallout(this.view, targetLine, targetBlock))
        .onClick(() => {
          if (menuSourceUnchanged()) this.insertHorizontalRule(targetLine,targetBlock,true);
        });
    });

    if (codeblockMenu || canInsertHorizontalRule) menu.addSeparator();

    menu.addItem(item => {
      item
        .setTitle(uiText("ui.insert-line-above"))
        .setIcon("arrow-up")
        .onClick(() => { if (menuSourceUnchanged()) this.insertLineRelative(targetLine, "above", targetBlock); });
    });

    menu.addItem(item => {
      item
        .setTitle(uiText("ui.insert-line-below"))
        .setIcon("arrow-down")
        .onClick(() => { if (menuSourceUnchanged()) this.insertLineRelative(targetLine, "below", targetBlock); });
    });

    menu.addItem(item => {
      item
        .setTitle(uiText("ui.remove-all-blank-lines"))
        .setIcon('list-x')
        .onClick(() => this.removeExtraBlankLines());
    });

    menu.addSeparator();
    const noteMenu = lmsCreateSubmenu(uiText("ui.note"), 'file-text');

    // Native property editor even for notes without frontmatter. Do not
    // create empty YAML or a proprietary LMS properties form.
    noteMenu.addItem(item => {
      const leaf = lmsPluginApp ? lmsLeafForEditor(lmsPluginApp, this.view) : null;
      item.setTitle(uiText("ui.add-properties"))
        .setIcon('list-plus')
        .setDisabled(!leaf)
        .onClick(() => {
          if (lmsPluginApp && !lmsInvokeNativeAddProperty(lmsPluginApp, this.view)) {
            new Notice(uiText("ui.obsidian-could-not-open-add-properties-use"));
          }
        });
    });
    // Read-only note metadata, associated with the ACTUAL editor pane (not the
    // active file in a possibly different split view). No LMS block selection needed.
    noteMenu.addItem(item => {
      const file = lmsPluginApp ? lmsFileForEditor(lmsPluginApp, this.view) : null;
      item.setTitle(uiText("ui.note-information-2"))
        .setIcon('info')
        .setDisabled(!file)
        .onClick(() => { if (file && lmsPluginApp) new LmsNoteInformationModal(lmsPluginApp, file.path).open(); });
    });
    // Note-level tags belong to native Obsidian frontmatter, never to the
    // currently selected LMS block. The editor leaf identifies the note in
    // split workspaces; no CodeMirror transaction is performed.
    noteMenu.addItem(item => {
      const file = lmsPluginApp ? lmsFileForEditor(lmsPluginApp, this.view) : null;
      item.setTitle(uiText("ui.edit-note-tags-2"))
        .setIcon('tags')
        .setDisabled(!file)
        .onClick(() => { if (file) new LmsNoteTagsModal(lmsPluginApp, file).open(); });
    });
    // Single-note operation. Resolve the source through the editor that
    // opened the LMS menu, never through workspace.getActiveFile() (which
    // may refer to a different pane). No attachment or VN/VTN data changes.
    noteMenu.addSeparator();
    noteMenu.addItem(item => {
      const file = lmsPluginApp ? lmsFileForEditor(lmsPluginApp, this.view) : null;
      item.setTitle(uiText("ui.move-note-to-trash"))
        .setIcon('trash-2')
        .setDisabled(!(file instanceof TFile) || file.extension.toLowerCase() !== 'md')
        .onClick(() => {
          if (file && lmsPluginApp && lmsFileForEditor(lmsPluginApp, this.view) === file) {
            if (!lmsPluginInstance?.suiteTrashNote?.(file.path))
              new LmsNoteTrashConfirmModal(lmsPluginApp, file, this.view).open();
          }
        });
    });
    // Selection-specific commands are not shown on a hover-only target.
    if (hasLmsSelection) menu.addSeparator();
    if (hasLmsSelection) menu.addItem(item => {
      item
        .setTitle(uiText("ui.clear-selection"))
        .setIcon("x")
        .setDisabled(!hasLmsSelection)
        .onClick(() => this.clearMarginSelection());
    });

    if (hasMenuBlock && !onlyRequiredCalloutSeparator && !onlyRequiredStructuralSeparator) {
      menu.addSeparator();
      menu.addItem(item=>item.setTitle(uiText("ui.delete-selected-blocks")).setIcon('trash-2').onClick(()=>{
        if (!menuSourceUnchanged()) return;
        this.deleteSelectedLmsBlocks(selectedCalloutRanges);
      }));
    }

    this.contextMenuOpen = true;
    menu.showAtMouseEvent(event);
  }

  removeExtraBlankLines() {
    const { changes, removed } = lmsExtraBlankLineRemovalChanges(this.view);
    if (!changes.length) {
      new Notice(uiText("ui.no-extra-blank-lines-found"));
      return;
    }
    // Exactly one undoable CodeMirror transaction, preserving the mapped
    // editor selection internally but never focusing another rendered block.
    const before = this.view.state.doc;
    const mapped = this.view.state.selection.map(ChangeSet.of(changes, before.length));
    try { this.view.contentDOM.blur(); } catch (_) {}
    this.drag = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.lmsCalloutBoundaryProvenance = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    this.dispatchSelection({
      changes,
      selection: mapped,
      scrollIntoView: false,
      userEvent: 'input.remove-extra-blank-lines'
    });
    new Notice(uiText("ui.extra-blank-lines-removed", {0: (removed), 1: (removed === 1 ? '' : uiText('grammar.pluralSuffix.n'))}));
  }

  changeCodeblockLanguage(ranges, language) {
    const change = lmsCodeblockLanguageChange(this.view, ranges, language);
    if (!change) return;
    const oldDoc = this.view.state.doc;
    const replacement = { from: change.from, to: change.to, insert: change.insert };
    const cursor = ChangeSet.of([replacement], oldDoc.length)
      .mapPos(change.cursorBeforeChange, 1);

    // Clear stale multi-line LMS ranges BEFORE the synchronous CM6 update.
    this.drag = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.lmsCalloutBoundaryProvenance = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    try { this.view.contentDOM.blur(); } catch (_) {}
    this.dispatchSelection({
      changes: replacement,
      selection: EditorSelection.cursor(cursor),
      scrollIntoView: false,
      userEvent: 'input.change-codeblock-language'
    });
  }

  insertCalloutAfter(lineNumber, type, targetBlock = null, explicitInsert = false) {
    if (this.marginSelectionActive && !explicitInsert) return;
    const change = lmsCalloutInsertAfterChange(this.view, lineNumber, targetBlock, type);
    if (!change) return;
    this.drag = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    this.dispatchSelection({
      changes: { from: change.from, to: change.to, insert: change.insert },
      selection: EditorSelection.cursor(change.cursor),
      scrollIntoView: true,
      userEvent: 'input.insert-callout'
    });
    // Match existing Callout creation: only the exact resulting source state
    // proves which trailing neutral separator was generated by LMS.
    this.lmsCalloutBoundaryProvenance = {
      doc: this.view.state.doc,
      entries: [{ markerFrom: change.markerFrom,
        createsOuterSeparator: change.createsOuterSeparator }]
    };
    this.view.focus();
  }

  insertListAfter(lineNumber, targetBlock = null, style = 'bullet') {
    const change = lmsListInsertChange(this.view, lineNumber, targetBlock, style);
    if (!change) return;
    // Drop stale LMS selections BEFORE synchronous CodeMirror updates.
    this.drag = null;
    this.pendingMove = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    this.dispatchSelection({
      changes: {from: change.from, to: change.to, insert: change.insert},
      selection: EditorSelection.cursor(change.cursor),
      scrollIntoView: true,
      userEvent: 'input.insert-list'
    });
    this.view.focus();
  }

  insertCodeblockAfter(lineNumber, language, targetBlock = null, explicitMenuTarget = false) {
    if (!explicitMenuTarget && this.marginSelectionActive && selectionIncludesCalloutLine(
      this.view, this.selectionLineRangesForLms())) return;
    const change = lmsCodeblockInsertChange(this.view, lineNumber, targetBlock, language);
    if (!change) return;

    // Invalidate the old LMS selection before CodeMirror synchronously updates
    // its view plugins; otherwise the snapshot can refer to stale ranges.
    this.drag = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.lmsSelectionSnapshot = null;
    this.selectedHoverTarget = null;
    this.lmsCalloutBoundaryProvenance = null;
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.clearHover();
    this.dispatchSelection({
      changes: { from: change.from, to: change.to, insert: change.insert },
      selection: EditorSelection.cursor(change.cursor),
      scrollIntoView: true,
      userEvent: 'input.insert-codeblock'
    });
    this.view.focus();
  }

  insertHorizontalRule(lineNumber, targetBlock = null, explicitMenuTarget = false) {
    const doc = this.view.state.doc;
    if (lineNumber < 1 || lineNumber > doc.lines) return;

    // Die horizontale Linie ist ein eigenständiges Markdown-Blockelement.
    // Sie wird direkt NACH dem aktuell angezielten LMS-Block eingefügt.
    // Bei einem Block mitten im Dokument enthält moveTo bereits den
    // abschließenden Zeilenumbruch. Am Dokumentende muss der Zeilenumbruch
    // dagegen vor dem neuen *** eingefügt werden, damit die Linie nicht an
    // den bestehenden Text angehängt wird.
    const line = doc.line(lineNumber);
    const block = targetBlock || markdownBlockRange(this.view, lineNumber);
    if (!block) return;
    if (isHorizontalRuleInsertionInsideCallout(this.view, lineNumber, block) ||
        (!explicitMenuTarget && this.marginSelectionActive && selectionIncludesCalloutLine(
          this.view, this.selectionLineRangesForLms()))) return;

    const isLastLine = block.last >= doc.lines;
    const insertAt = block.moveTo ?? block.to ?? line.to;

    // Bei einer ausgewählten Leerzeile soll die neu eingefügte horizontale
    // Linie nicht die bereits darunter vorhandene HR-Zeile in den Markdown-
    // Quellmodus ziehen. Deshalb bleibt unter der neuen *** bewusst eine
    // zusätzliche Leerzeile; der Cursor landet dort und nicht auf der
    // vorhandenen unteren horizontalen Linie.
    const isEmptyBlock = block.kind === 'empty';

    // Steht direkt hinter dem Ziel eine Überschrift, darf der Cursor nach
    // dem Einfügen der horizontalen Linie nicht auf deren Markdown-Zeile
    // landen. Sonst aktiviert Obsidian dort den Quellmodus und die `#`-
    // Marker werden sichtbar. Wir erzeugen deshalb zwischen `***` und der
    // folgenden Überschrift eine Leerzeile und setzen den Cursor auf diese
    // Leerzeile.
    const nextLineNumber = block.last + 1;
    const nextLineText = !isLastLine && nextLineNumber <= doc.lines
      ? doc.line(nextLineNumber).text.trim()
      : '';
    const nextIsHeading = /^#{1,6}\s+/.test(nextLineText);
    const nextIsHorizontalRule = /^(?:---+|\*\*\*+|___+)$/.test(nextLineText);
    const nextIsPdf = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]/i.test(nextLineText) ||
      /!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(nextLineText);

    // Wenn direkt hinter der neuen horizontalen Linie bereits ein
    // Markdown-Strukturelement steht, darf der Cursor nicht auf dieses
    // Element bzw. auf die neue ***-Zeile geraten. Das gilt insbesondere
    // für eine weitere horizontale Linie und für PDF-Embeds: In beiden
    // Fällen würde Obsidian sonst den Markdown-Quellmodus aktivieren.
    const needsBlankLineAfterRule =
      !isLastLine && (isEmptyBlock || nextIsHeading || nextIsHorizontalRule || nextIsPdf);
    const insertedText = needsBlankLineAfterRule
      ? "***\n\n"
      : (isLastLine ? "\n***\n" : "***\n");

    // Wenn eine Leerzeile zwischen der neuen Linie und dem folgenden Block
    // erzeugt wurde, landet der Cursor auf dieser neuen Leerzeile — niemals
    // auf der folgenden Überschrift bzw. horizontalen Linie.
    // Am Dokumentende wird ebenfalls bewusst ein abschließender Zeilenumbruch
    // erzeugt, damit nach `***` eine neue, editierbare Zeile existiert.
    const cursorAfterInsert = needsBlankLineAfterRule
      ? insertAt + 4 // `***\n`, danach beginnt die neue Leerzeile
      : (isLastLine ? insertAt + 5 : insertAt + insertedText.length);

    this.dispatchSelection({
      changes: {
        from: insertAt,
        insert: insertedText
      },
      selection: { anchor: cursorAfterInsert },
      scrollIntoView: false,
      userEvent: "input.insert-horizontal-rule"
    });

    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.clearSelectionMarkers(true);
    this.setSelectionVisualActive(false);
    this.view.focus();
  }

  insertLineRelative(lineNumber, position, targetBlock = null) {
    const doc = this.view.state.doc;
    if (lineNumber < 1 || lineNumber > doc.lines) return;

    // Bei logischen Mehrzeilen-Blöcken (z. B. Fenced Code Blocks) muss
    // „oberhalb/unterhalb“ sich auf den gesamten Block beziehen, nicht auf
    // die einzelne Editorzeile, auf der der Mauszeiger gerade steht.
    const block = targetBlock || markdownBlockRange(this.view, lineNumber);
    const line = doc.line(lineNumber);

    // 0.18.147: The context menu operates on the whole Callout when its
    // title/marker is targeted. In that case, "below" must mean below the
    // entire quoted block and AFTER its mandatory unquoted separator -- not
    // just after the one-line `[!INFO]` marker. The protected separator can
    // itself also be the context-menu target; treat that case identically.
    // Other targets (including ordinary Callout children) remain unchanged.
    if (position === 'below') {
      const callout = block?.kind === 'callout' && block.callout?.first === block.first
        ? block.callout
        : (isCalloutTrailingEmptyLine(this.view, block)
            ? calloutLineInfo(this.view, block.first - 1)
            : null);
      if (callout) {
        const separatorNo = callout.last + 1;
        const separator = separatorNo <= doc.lines ? doc.line(separatorNo) : null;
        const hasProtectedSeparator = Boolean(separator && separator.text === '');
        let insertAt, insertedText, cursorAfterInsert;

        if (hasProtectedSeparator && separatorNo < doc.lines) {
          // Keep the first outside blank at its current position. Insert a
          // new, freely editable line immediately after it, before content.
          insertAt = separator.to + 1;
          insertedText = '\n';
          cursorAfterInsert = insertAt;
        } else if (hasProtectedSeparator) {
          // The protected separator is the final (empty) document line.
          insertAt = doc.length;
          insertedText = '\n';
          cursorAfterInsert = insertAt + 1;
        } else if (separator) {
          // No protected separator yet: create that structural line AND a
          // distinct user line before the following non-callout content.
          insertAt = separator.from;
          insertedText = '\n\n';
          cursorAfterInsert = insertAt + 1;
        } else {
          // The last Callout source line is the document's final line.
          insertAt = doc.length;
          insertedText = '\n\n';
          cursorAfterInsert = insertAt + 2;
        }

        this.dispatchSelection({
          changes: { from: insertAt, insert: insertedText },
          selection: { anchor: cursorAfterInsert },
          scrollIntoView: false,
          userEvent: 'input.insert-line'
        });
        this.shiftAnchorLine = null;
        this.shiftAnchorBlock = null;
        this.marginSelectionActive = false;
        this.lmsVirtualSelectionActive = false;
        this.virtualEmptySelectionLine = null;
        // Context-menu insertion ends LMS block selection. Remove its visual
        // overlay before returning to ordinary text editing.
        this.selectedHoverTarget = null;
        this.setSelectionVisualActive(false);
        this.drag = null;
        this.view.focus();
        return;
      }
    }

    // Below a PDF, code block, generic attachment or horizontal rule, a
    // protected separator is already reserved. Insert an independent user row
    // AFTER it, matching the established whole-Callout behavior above.
    const structuralBelow = position === 'below' && !block?.callout
      ? lmsStructuralLineBelowPlan(this.view, block)
      : null;
    const structuralAbove = position === 'above' &&
      !(block?.callout && block.first > block.callout.first)
      ? lmsStructuralLineAbovePlan(this.view, block)
      : null;
    const insertAt = structuralAbove?.from ?? structuralBelow?.from ?? (block?.kind === 'inline'
      ? (position === "above" ? block.from : block.moveTo)
      : (position === "above"
        ? (block?.from ?? line.from)
        : (block?.moveTo ?? block?.to ?? line.to)));
    // Wenn beim Einfügen UNTER einem Block unmittelbar danach ein Callout
    // beginnt, liegt die neu erzeugte Leerzeile genau zwischen dem Block
    // und dem Callout. Der Cursor muss auf diese Leerzeile gesetzt werden
    // (insertAt) und darf nicht auf die erste Callout-Zeile springen
    // (insertAt + 1). Andernfalls aktiviert Obsidian dort die Markdown-
    // Quellansicht des Callouts.
    const nextLine = (block?.last ?? line.number) + 1;
    const nextIsCallout = position === "below" &&
      nextLine <= doc.lines &&
      Boolean(parseLmsCalloutMarker(doc.line(nextLine).text));
    // When the following block is a PDF embed, place the caret on the
    // inserted blank line, not at the start of the PDF source. Focusing the
    // PDF source line would otherwise switch that embed into Markdown mode.
    const nextText = nextLine <= doc.lines ? doc.line(nextLine).text.trim() : '';
    const nextIsPdf = position === "below" && (
      /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]/i.test(nextText) ||
      /!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(nextText)
    );
    // A required blank separating the following PDF/codeblock/callout/file/rule
    // already exists in the source. Inserting `\n` at the beginning of that
    // blank creates a NEW empty row *before* it. The cursor belongs at
    // `insertAt`, not `insertAt + 1` (which focuses the old separator). Do not
    // change the ability to type directly into an existing separator.
    const nextIsRequiredSeparator = position === "below" &&
      nextLine <= doc.lines &&
      isRequiredLmsSelectionSeparatorLine(this.view, nextLine);
    // Innerhalb eines Callouts ist eine echte Leerzeile als `>` zu kodieren.
    // Ein neutrales `\n` würde den Blockquote beenden und den folgenden
    // Absatz ungewollt aus dem Callout herauslösen.
    const withinCallout = Boolean(block?.callout &&
      block.first > block.callout.first && block.last <= block.callout.last);
    const appendAtDocEnd = withinCallout && position === 'below' && insertAt === doc.length;
    const insertedText = structuralAbove?.insert ?? structuralBelow?.insert ?? (withinCallout
      ? (appendAtDocEnd ? '\n>' : '>\n')
      : '\n');

    // Der Quelltext der neuen `>`-Zeile soll in Live Preview nicht durch
    // den fokussierten CodeMirror-Cursor sichtbar werden. Wenn möglich,
    // den Cursor auf die neutrale Trennzeile hinter dem Callout setzen.
    const outsideLine = withinCallout && block.callout.last < doc.lines
      ? doc.line(block.callout.last + 1) : null;
    const neutralOutside = Boolean(outsideLine && outsideLine.text === '');
    const cursorAfterInsert = structuralAbove?.cursor ?? structuralBelow?.cursor ?? (withinCallout
      ? (neutralOutside ? outsideLine.from + (insertAt <= outsideLine.from ? insertedText.length : 0)
        : insertAt + (appendAtDocEnd ? 2 : 0))
      : (position === 'above' ? insertAt : ((nextIsCallout || nextIsPdf || nextIsRequiredSeparator) ? insertAt : insertAt + 1)));

    this.dispatchSelection({
      changes: {
        from: insertAt,
        insert: insertedText
      },
      selection: { anchor: cursorAfterInsert },
      scrollIntoView: false,
      userEvent: "input.insert-line"
    });

    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    // The new caret replaces the preceding LMS block selection. Clear the
    // drawn selection markers, not just the selection state flag.
    this.selectedHoverTarget = null;
    this.setSelectionVisualActive(false);
    this.drag = null;
    if (withinCallout && !neutralOutside) {
      // Ohne neutrale Außenzeile den Editor unfokussiert lassen, anstatt
      // den Callout-Marker oder den neuen `>` als Quelltext zu aktivieren.
      try { this.view.contentDOM.blur(); } catch (_) {}
    } else {
      this.view.focus();
    }
  }

  leaveEmbedSourceLine() {
    const main = this.view.state.selection.main;
    if (!main.empty) return;

    const doc = this.view.state.doc;
    if (!doc.lines) return;

    const line = doc.lineAt(Math.min(main.head, doc.length));
    const embedRegex = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/;
    if (!embedRegex.test(line.text)) return;

    let cursor = main.head;
    if (line.number < doc.lines) {
      const nextLine = doc.line(line.number + 1);
      const nextText = nextLine.text.trim();
      const isHorizontalRule = /^(?:---+|\*\*\*+|___+)$/.test(nextText);
      const isHeading = /^#{1,6}(?:\s|$)/.test(nextText);

      if (isHorizontalRule || isHeading) {
        // Nach einem verschobenen Embed darf der Cursor nicht direkt auf einer
        // folgenden Markdown-Strukturzeile landen. Sonst zeigt Obsidian im
        // Live-Preview-Modus deren Markdown-Quelltext an (`***` bzw. `#`).
        // Wie bei der umgekehrten Move-Richtung wird deshalb eine neutrale
        // Leerzeile zwischen Embed und Strukturzeile geschaffen.
        const insertAt = nextLine.from;
        this.dispatchSelection({
          changes: { from: insertAt, to: insertAt, insert: "\n" },
          selection: { anchor: insertAt },
          scrollIntoView: false,
          userEvent: "move.embed-normalize"
        });
        this.view.focus();
        return;
      }

      cursor = nextLine.from;
    } else if (line.number > 1) {
      cursor = doc.line(line.number - 1).to;
    }

    this.dispatchSelection({
      selection: { anchor: cursor },
      scrollIntoView: false,
      userEvent: "move.embed-normalize"
    });
    this.view.focus();
  }

  clearMarginSelection(preserveHeadingMarkup = false) {
    // Das ist die zentrale Funktion zum Aufheben einer LMS-Auswahl.
    //
    // Wichtig: Wir verwenden bewusst denselben Mechanismus wie beim normalen
    // zweiten Klick auf eine bereits ausgewählte Zeile: Die komplette
    // Mehrfach-/Bereichsauswahl wird zu EINEM Cursor reduziert.
    //
    // Bei einer Mehrfachauswahl nehmen wir die Hauptauswahl als Bezugspunkt
    // und setzen den Cursor auf deren Anfang. Dadurch bleibt die Position
    // nachvollziehbar und wir verschieben den Cursor nicht wie etwa bei einem
    // pauschalen EditorSelection.cursor(0) an den Anfang des Dokuments.
    const main = this.view.state.selection.main;
    const cursor = main.empty ? main.head : main.from;

    this.drag = null;
    this.shiftPending = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.setImageCaretSuppressed(false);

    // Zuerst den Editor aus dem Editiermodus nehmen, solange die LMS-eigene
    // Ausblendung der Heading-Markierung noch aktiv ist. Wenn zuerst
    // setSelectionVisualActive(false) aufgerufen wird, werden die # sichtbar
    // und erst das anschließende blur() lässt Obsidian wieder in den
    // Live-Preview-Zustand wechseln. Genau dieser Zwischenzustand erzeugt
    // den kurzen sichtbaren Sprung der Überschrift.
    //
    // Deshalb: blur zuerst, LMS-Visualisierung erst danach aufheben.
    // Bei einem reinen zweiten Klick auf den Mausfläche bleibt die bereits
    // verborgene Heading-Markierung absichtlich verborgen. Der Editor ist dann
    // nicht im Editierzustand. Sie wird erst bei einem echten Klick zurück in
    // den Editor freigegeben.
    try { this.view.contentDOM.blur(); } catch (_) {}
    this.setSelectionVisualActive(false, preserveHeadingMarkup);

    // Die LMS-Auswahl ist virtuell. Beim Aufheben erfolgt weiterhin kein
    // CodeMirror-Selection-Dispatch und kein Cursor-Trick.
  }

  deleteSelectedLmsBlocks(lineRanges) {
    const doc = this.view.state.doc;
    const normalized = (lineRanges || [])
      .map(([first, last]) => [Math.min(first, last), Math.max(first, last)])
      .filter(([first, last]) => first >= 1 && last >= first && first <= doc.lines)
      .sort((a, b) => a[0] - b[0]);

    if (!normalized.length) return;

    // Standalone LMS table-format metadata is not a deletable LMS paragraph.
    // A complete table can still be deleted together with its metadata.
    if (lmsSelectionWouldOrphanTableFormat(doc, normalized)) {
      this.clearMarginSelection();
      return;
    }

    // Ein ausgewählter Callout ist ein eigener LMS-Block. Die virtuelle
    // Auswahl kann zwar über dieselben Dokumentzeilen laufen, aber beim
    // Löschen darf sie niemals auf der Markerzeile enden. Sobald eine
    // Auswahl den Callout-Marker enthält, erweitern wir sie atomar bis zum
    // tatsächlichen Ende des zusammenhängenden Quote-Blocks. Dadurch bleibt
    // kein Rest-Quote-Block zurück.
    const expanded = [];
    for (const [first, last] of normalized) {
      const marker = parseLmsCalloutMarker(doc.line(first).text);
      if (marker) {
        const info = calloutLineInfo(this.view, first);
        if (info && info.first === first && info.last > last) {
          expanded.push([info.first, info.last]);
          continue;
        }
      }
      expanded.push([first, last]);
    }
    normalized.length = 0;
    normalized.push(...expanded);

    // Die automatisch erzeugte äußere Leerzeile eines Callouts ist kein
    // gewöhnlicher löschbarer Leerzeilen-Block. Sie bildet die notwendige
    // Markdown-Trennung zum folgenden unquotierten Inhalt. Eine explizite
    // LMS-Löschaktion auf genau dieser Zeile wird deshalb ignoriert.
    const protectedCalloutSeparators = new Set();
    for (const [first, last] of normalized) {
      if (first !== last) continue;
      const block = markdownBlockRange(this.view, first);
      if (isCalloutTrailingEmptyLine(this.view, block)) {
        protectedCalloutSeparators.add(first);
      }
    }
    if (protectedCalloutSeparators.size) {
      const filtered = normalized.filter(([first, last]) => !protectedCalloutSeparators.has(first) || first !== last);
      normalized.length = 0;
      normalized.push(...filtered);
    }

    // A single, indispensable PDF-adjacent Markdown blank must not be
    // removed by Backspace/Cut either. Mixed selections still use the
    // transaction normalizer, allowing a PDF and its blanks to be removed.
    if (normalized.length === 1 && normalized[0][0] === normalized[0][1] &&
        isRequiredStructuralSeparatorLine(this.view, normalized[0][0])) {
      this.clearMarginSelection();
      return;
    }

    // Retain one quoted separator only where the two independent paragraphs
    // on either side will both survive the delete. Split ranges if needed so
    // an additional selected blank can still be removed independently.
    const deletedLines = new Set();
    for (const [first, last] of normalized) {
      for (let n = first; n <= last; n++) deletedLines.add(n);
    }
    const retainedSeparators = requiredCalloutParagraphSeparators(this.view, deletedLines);
    if (retainedSeparators.size) {
      const withoutStructuralSeparator = [];
      for (const [first, last] of normalized) {
        let runStart = null;
        for (let n = first; n <= last + 1; n++) {
          if (n <= last && !retainedSeparators.has(n)) {
            if (runStart == null) runStart = n;
          } else if (runStart != null) {
            withoutStructuralSeparator.push([runStart, n - 1]);
            runStart = null;
          }
        }
      }
      normalized.length = 0;
      normalized.push(...withoutStructuralSeparator);
    }
    if (!normalized.length) {
      // Nothing can legally be deleted here (e.g. sole quoted paragraph
      // separator). Deselect without changing the document or parking a
      // cursor on a Callout source line.
      this.clearMarginSelection();
      return;
    }

    // LMS behandelt eine Löschaktion als eine gemeinsame Benutzeraktion.
    // Bei mehreren räumlich getrennten Auswahlen darf dabei der nicht
    // ausgewählte Inhalt zwischen den Bereichen NICHT verschwinden. Deshalb
    // werden die einzelnen Bereiche separat gelöscht, aber nur am Anfang
    // der gesamten Aktion bleibt eine einzige leere Zeile als neutrale
    // Einfügeposition zurück.
    //
    // Beispiel:
    //   Absatz A
    //   Bild        <- ausgewählt
    //   Absatz B
    //   PDF         <- ausgewählt
    //   Absatz C
    //
    // wird zu:
    //   Absatz A
    //   [Leerzeile] <- gemeinsamer Cursor
    //   Absatz B
    //   Absatz C

    const changes = [];

    // Ein normaler Absatz ist in LMS ein einzelner `line`-Block.
    // Für reine Absatz-Löschungen soll keine künstliche Leerzeile als
    // Einfügeposition zurückbleiben.
    const allPlainParagraphs = normalized.every(([first, last]) => {
      for (let line = first; line <= last; line++) {
        const block = markdownBlockRange(this.view, line);
        if (block?.kind !== 'line') return false;
      }
      return true;
    });

    // A contiguous multi-selection of ordinary empty lines must remove all
    // selected blank lines. Unlike embeds, no neutral replacement line is
    // needed for cursor parking; otherwise exactly one unwanted blank remains.
    // Scope this to selections containing ONLY unquoted empty lines so mixed
    // media selections and quoted Callout separators keep their prior rules.
    const allOrdinaryEmptyLines = normalized.every(([first, last]) => {
      for (let n = first; n <= last; n++) {
        if (doc.line(n).text.trim() !== '' ||
            isCalloutTrailingEmptyLine(this.view, markdownBlockRange(this.view, n))) return false;
      }
      return true;
    });

    // A mixed selection of ordinary, unquoted text paragraphs and actual
    // empty lines also needs no replacement line. Otherwise the first normal
    // paragraph contributes an artificial blank even though every selected
    // blank has been removed. Keep embedded media and Callout children out of
    // this path: their established cursor-parking/separator rules differ.
    const allOrdinaryTextAndEmptyLines = normalized.every(([first, last]) => {
      for (let n = first; n <= last; n++) {
        const block = markdownBlockRange(this.view, n);
        if (!block || block.callout) return false;
        if (block.kind === 'line') continue;
        if (block.kind !== 'empty' || doc.line(n).text.trim() !== '' ||
            isCalloutTrailingEmptyLine(this.view, block)) return false;
      }
      return true;
    });

    // The old generic deletion deliberately parks the caret in an additional
    // blank. For a deleted PDF/codeblock/Callout/attachment this stacked on
    // BOTH pre-existing required separators, producing THREE empty lines.
    // Instead replace the selected complete special block AND its adjacent
    // unquoted blank runs in one edit; never consume quoted Callout children.
    const specialIndex = lmsStructuralBlockIndex(this.view);
    const singleSpecialDeletion = normalized.length === 1 &&
      specialIndex.blocks.find(b => b.first === normalized[0][0] &&
        b.last === normalized[0][1]);
    if (singleSpecialDeletion) {
      const first = singleSpecialDeletion.first;
      const last = singleSpecialDeletion.last;
      let before = first - 1;
      let after = last + 1;
      while (before >= 1 && !doc.line(before).text.trim()) before--;
      while (after <= doc.lines && !doc.line(after).text.trim()) after++;
      const bothSides = before >= 1 && after <= doc.lines;
      const from = before >= 1 ? (bothSides ? doc.line(before + 1).from : doc.line(before).to) : 0;
      const to = after <= doc.lines ? doc.line(after).from : doc.length;
      changes.push({ from, to, insert: bothSides ? '\n' : '' });
    } else {
    for (let i = 0; i < normalized.length; i++) {
      const [first, last] = normalized[i];
      const fromLine = doc.line(first);
      const toLine = doc.line(Math.min(last, doc.lines));
      let from = fromLine.from;
      let to = toLine.to;

      // Eine einzelne leere Zeile ist ein Sonderfall: Ihre logische Auswahl
      // besteht aus ihrem Zeilenumbruch. Dieser darf nicht wie bei einem
      // normalen Block durch einen weiteren Zeilenumbruch ersetzt werden,
      // sonst wäre das Löschen ein No-op. Stattdessen wird die leere Zeile
      // tatsächlich entfernt. Der Cursor wird anschließend an ihrer früheren
      // Position gesetzt; der Fokus darf dabei nicht auf ein nachfolgendes
      // Embed springen.
      const isSingleEmptyLine = first === last && (
        toLine.text.trim() === '' ||
        (Boolean(calloutLineInfo(this.view, first)) && /^\s*>\s*$/.test(toLine.text))
      );
      if (isSingleEmptyLine) {
        if (last < doc.lines) {
          to = toLine.to + 1;
        } else if (last > 1 && toLine.from === doc.length) {
          from = doc.line(last - 1).to;
          to = doc.length;
        } else {
          // Eine alleinige leere Dokumentzeile kann nicht sinnvoll entfernt
          // werden, ohne das Dokument auf Länge 0 zu reduzieren. In diesem
          // Sonderfall bleibt sie als neutrale Einfügeposition erhalten.
          continue;
        }

        changes.push({ from, to, insert: "" });
        continue;
      }

      // When the last ordinary paragraph of a Callout is deleted, its
      // immediately preceding `>` may be the paragraph separator created by
      // LMS. That separator is no longer needed after the paragraph is gone.
      // Consume EXACTLY one such line, and only when another ordinary quoted
      // paragraph remains before it. Additional explicit quoted blank lines
      // stay in the document; a blank before a heading is not structural.
      if (first === last && first > 1) {
        const removedBlock = markdownBlockRange(this.view, first);
        const info = removedBlock?.callout;
        if (removedBlock?.kind === 'line' && info?.last === first &&
            /^\s*>\s*$/.test(doc.line(first - 1).text)) {
          let previousContent = first - 2;
          while (previousContent > info.first &&
              /^\s*>\s*$/.test(doc.line(previousContent).text)) {
            previousContent--;
          }
          const precedingBlock = previousContent > info.first
            ? markdownBlockRange(this.view, previousContent) : null;
          if (precedingBlock?.kind === 'line' &&
              precedingBlock.callout?.first === info.first) {
            from = doc.line(first - 1).from;
          }
        }
      }

      // Die letzte Dokumentzeile hat keinen nachfolgenden Zeilenumbruch.
      // Wird sie gelöscht, reicht das Entfernen ihres Inhalts; der bereits
      // vorhandene Zeilenumbruch davor repräsentiert anschließend die leere
      // letzte Zeile.
      if (to < doc.length) to += 1;

      if (to < from) continue;

      // Bei normalen Absätzen wird ausschließlich der Absatz selbst entfernt.
      // Für spezielle LMS-Blöcke bleibt die bisherige neutrale Leerzeile als
      // Schutz vor dem unbeabsichtigten Aktivieren angrenzender Markdown-/Embed-
      // Quellen erhalten.
      // An unquoted replacement newline INSIDE a callout terminates its
      // blockquote and can split one Callout into two. A callout-child deletion
      // therefore never inserts the generic neutral outside separator.
      const deletingCalloutChild = Boolean(calloutLineInfo(this.view, first)) &&
        !parseLmsCalloutMarker(fromLine.text);
      const insert = (allPlainParagraphs || deletingCalloutChild ||
        allOrdinaryEmptyLines || allOrdinaryTextAndEmptyLines)
        ? "" : (i === 0 ? "\n" : "");
      changes.push({ from, to, insert });
    }
    } // End unchanged general multi-block deletion path.

    if (!changes.length) return;

    // Removing a selected heading INSIDE a callout must not activate the
    // following quoted paragraph as editable Markdown. Both context-menu
    // Delete and Backspace reach this same deletion path. Scope the special
    // focus handling to a single callout heading; all other deletion paths
    // keep their existing cursor/focus behavior.
    const deletingCalloutHeading = normalized.length === 1 &&
      normalized[0][0] === normalized[0][1] &&
      (() => {
        const block = markdownBlockRange(this.view, normalized[0][0]);
        return block?.kind === 'heading' && Boolean(block.callout);
      })();

    // Wenn ausschließlich bereits leere Zeilen gelöscht werden, soll LMS
    // anschließend keinen neuen Editierfokus erzwingen. Andernfalls kann
    // Obsidian den Cursor in die nun nachgerückte Zeile setzen und dabei z. B.
    // das Markdown eines direkt folgenden PDFs oder einer Überschrift zeigen.
    const deletingOnlyEmptyLines = normalized.every(([first, last]) => {
      if (first !== last) return false;
      return doc.line(first).text.trim() === '' ||
        (Boolean(calloutLineInfo(this.view, first)) && /^\s*>\s*$/.test(doc.line(first).text));
    });

    // 0.19.40: Every LMS block deletion must relinquish the editor focus
    // BEFORE dispatching its transaction. CodeMirror requires an internal
    // mapped cursor position but MUST NOT activate adjacent rendered source,
    // e.g. an LMS web card immediately above a deleted callout.
    try { this.view.contentDOM.blur(); } catch (_) {}

    // Die visuellen Auswahlmarker müssen VOR dem Dokument-Dispatch entfernt
    // werden. Andernfalls können Bild-/PDF-Marker mit ihren alten
    // getBoundingClientRect()-Koordinaten als Geisterrahmen stehen bleiben.
    this.drag = null;
    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.setImageCaretSuppressed(false);
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.selectedPdfElements?.clear();
    if (this.hoverMarker) {
      this.hoverMarker.classList.remove('lms-selected-marker');
      this.hoverMarker.style.display = 'none';
    }

    // Die erste Änderung ist zugleich die gemeinsame Einfügeposition. Sie
    // liegt nach der Änderung weiterhin am Anfang der neu eingesetzten
    // Leerzeile. Spätere Änderungen liegen ausschließlich rechts davon und
    // verändern diese Position nicht.
    let cursor = changes[0].from;
    if (deletingCalloutHeading) {
      const callout = calloutLineInfo(this.view, normalized[0][0]);
      if (callout) {
        // Map the first unquoted line AFTER the callout through the complete
        // deletion transaction, as in the established callout move handling.
        // Do not generate an additional blank line for cursor parking.
        const outsideLine = callout.last < doc.lines
          ? doc.line(callout.last + 1)
          : (callout.first > 1 ? doc.line(callout.first - 1) : null);
        if (outsideLine) {
          try {
            cursor = ChangeSet.of(changes, doc.length).mapPos(outsideLine.from, 1);
          } catch (_) {
            // Remain unfocused even if no safe external mapping is available.
          }
        }
      }
    }

    // A block may be deleted without its attachment ever being shared.
    // Capture physical candidates now, before the lines disappear.
    const blockOwner=lmsPluginApp ? lmsFileForEditor(lmsPluginApp,this.view) : null;
    const blockDeleteAssets=blockOwner ?
      lmsBlockDeleteAssets(lmsPluginApp,blockOwner,doc,normalized,changes) : [];
    this.dispatchSelection({
      changes,
      selection: EditorSelection.cursor(cursor),
      scrollIntoView: false,
      userEvent: "delete.selection"
    });
    if(blockDeleteAssets.length && blockOwner){
      const resultingText=this.view.state.doc.toString();
      void lmsCleanupDeletedBlockAssets(lmsPluginApp,blockOwner,this.view,
        resultingText,blockDeleteAssets);
    }

    // No focus() here. The CM6 cursor stays valid internally so Undo and
    // future explicit editing work, but the editor does not seize focus or
    // display the source of the previous/next embed after deletion.
  }

  deleteSelections(selections) {
    if (!selections.length) return;

    // „Auswahl löschen“ im LMS-Kontextmenü verwendet denselben zentralen
    // Block-Löschmechanismus wie Backspace. Diese Funktion bleibt für
    // „Ausschneiden“ erhalten, weil dort die bisherige exakte Range-Semantik
    // benötigt wird.
    this.dispatchSelection({
      changes: selections.map(range => ({
        from: range.from,
        to: range.to,
        insert: ""
      })),
      selection: EditorSelection.cursor(0),
      scrollIntoView: false,
      userEvent: "delete.selection"
    });

    this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
    this.marginSelectionActive = false;
    this.lmsVirtualSelectionActive = false;
    this.virtualEmptySelectionLine = null;
    this.selectedHoverTarget = null;
    this.setImageCaretSuppressed(false);
    this.setSelectionVisualActive(false);
    this.clearSelectionMarkers(true);
    this.selectedPdfElements?.clear();
  }

  onMouseDown(event) {
    if (event.button !== 0 || !this.insideOverlay(event.clientX, event.clientY)) return;
    const target = targetAtY(this.view, event.clientY);
    if (!target) return;
    // Bei einer bereits aktiven Auswahl hat deren sichtbarer Rahmen Vorrang
    // vor der normalen Hover-Zielermittlung. So trifft ein zweiter Klick auf
    // eine ausgewählte Leerzeile zuverlässig dieselbe logische Auswahl.
    // Der hoverMarker ist bei aktiver Auswahl inzwischen frei für das
    // aktuell unter der Maus liegende Element. Er darf deshalb nicht mehr
    // pauschal als Trefferfläche des zuvor ausgewählten Blocks verwendet
    // werden. Andernfalls würde ein Cmd-/Shift-Klick auf einen anderen Block
    // fälschlich wieder auf selectedHoverTarget umgeleitet.
    // Die normale targetAtY()-Ermittlung liefert auch für bereits
    // ausgewählte Blöcke das korrekte Ziel.

    const pdfLogicalLine = (target?.visualElement instanceof Element &&
      target.visualElement.classList.contains('pdf-embed'))
      ? (target.logicalLine ?? pdfSourceLineForElement(this.view, target.visualElement))
      : null;
    const line = pdfLogicalLine ?? target.line;
    // A click in the LMS margin prevents native mousedown focus transfer.
    // Consequently, a focused note-preview card in another Obsidian pane
    // (e.g. VN) can retain keyboard focus even after an LMS block is selected.
    // Backspace would then go to that pane, not to LMS's virtual selection.
    // Release only a stale foreign focus on an actual LMS margin click;
    // never steal the keyboard while the pointer is merely hovering.
    const previouslyFocused = document.activeElement;
    if (previouslyFocused instanceof Element &&
        previouslyFocused !== this.view.contentDOM) {
      const foreignEditable = Boolean(previouslyFocused.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"], [role="searchbox"]'));
      const foreignPaneFocus = !this.view.dom.contains(previouslyFocused) &&
        !this.overlay.contains(previouslyFocused) &&
        Boolean(previouslyFocused.closest('.workspace-leaf'));
      if (foreignEditable || foreignPaneFocus) {
        try { previouslyFocused.blur(); } catch (_) {}
      }
    }
    const effectiveBlock = pdfLogicalLine != null
      ? (markdownBlockRange(this.view, pdfLogicalLine) || target.block)
      : target.block;

    // A mandatory Markdown separator provides orientation through its
    // existing Hover frame, but can never start an LMS block selection/drag.
    // Check before Cmd/Shift/single-click selection; normal extra blank lines
    // and standalone horizontal rules continue through the original paths.
    const firstHitLine = effectiveBlock?.first ?? target?.first ?? line;
    const lastHitLine = effectiveBlock?.last ?? target?.last ?? line;
    if (firstHitLine === lastHitLine &&
        isRequiredLmsSelectionSeparatorLine(this.view, firstHitLine)) {
      this.pendingMove = null;
      this.drag = null;
      this.shiftPending = null;
      this.shiftDrag = null;
      this.setHover(target);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    this.setHover(target);

    const commandKey = event.metaKey || event.ctrlKey;

    if (event.shiftKey) {
      // Shift-Klick ist eine reine Bereichsauswahl. Eine zuvor beim ersten
      // Klick angelegte pendingMove darf dabei NICHT bis mouseup erhalten
      // bleiben: onMouseUp würde sie sonst als zweiten Klick behandeln und
      // die gerade aufgebaute Shift-Auswahl wieder löschen.
      this.pendingMove = null;
      this.drag = null;

      // Ein Shift-Klick ist zunächst eine reine Bereichsauswahl. Die bisherige
      // Implementierung aktivierte shiftDrag bereits beim mousedown. Schon eine
      // minimale, unbeabsichtigte Mausbewegung während des Klicks konnte dadurch
      // die gerade berechnete Auswahl sofort wieder mit einem anderen Zielblock
      // überschreiben. Erst nach einer echten Bewegung wird deshalb aus einem
      // Shift-Klick ein Shift-Drag.
      this.shiftDrag = null;
      const targetBlock = { first: firstHitLine, last: lastHitLine };
      let anchorBlock = this.shiftAnchorBlock;
      if (!anchorBlock && this.shiftAnchorLine != null) {
        const [first, last] = blockLineRange(this.view, this.shiftAnchorLine);
        anchorBlock = { first, last };
      }
      this.shiftPending = commandKey ? null : {
        anchorBlock: anchorBlock ?? targetBlock,
        startX: event.clientX,
        startY: event.clientY
      };

      this.shiftAnchorBlock = anchorBlock ?? targetBlock;
      this.shiftAnchorLine = this.shiftAnchorBlock.first;
      this.marginSelectionActive = true;
      this.virtualEmptySelectionLine = null;
      this.setSelectionVisualActive(true);

      if (!anchorBlock) {
        const range = lineRangeToDocRange(this.view, targetBlock.first, targetBlock.last);
        this.dispatchVirtualLmsSelection([[range.from, range.to]], range.from);
      } else {
        const blockRanges = lmsShiftBlockRanges(this.view, anchorBlock, targetBlock);
        let lineRanges = blockRanges;
        if (commandKey) {
          lineRanges = this.selectionLineRangesForLms();
          for (const [first, last] of blockRanges) {
            lineRanges = addLineRange(lineRanges, first, last);
          }
        }
        const shiftDocRanges = lineRanges.map(([first, last]) => {
          const range = lineRangeToDocRange(this.view, first, last);
          return [range.from, range.to];
        });

        // Der interne CodeMirror-Cursor darf bei einer Shift-Auswahl niemals
        // auf der Markdown-Quellzeile eines ausgewählten PDFs landen. Genau
        // das passiert sonst, wenn das PDF das letzte Shift-Ziel ist:
        // Live Preview zeigt die PDF-Markdownquelle wieder an.
        // Die LMS-Auswahl selbst bleibt davon vollständig unabhängig.
        let safeShiftCursorLine = null;
        const shiftCursorRanges = shiftDocRanges.map(([from, to]) => [
          this.view.state.doc.lineAt(from).number,
          this.view.state.doc.lineAt(Math.max(from, to - 1)).number
        ]);
        for (const [a, b] of shiftCursorRanges) {
          for (let n = a; n <= b; n++) {
            const text = this.view.state.doc.line(n).text;
            const isPdfSource = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]|!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(text);
            if (!isPdfSource) {
              safeShiftCursorLine = n;
              break;
            }
          }
          if (safeShiftCursorLine != null) break;
        }

        const safeShiftCursor = safeShiftCursorLine != null
          ? this.view.state.doc.line(safeShiftCursorLine).from
          : (this.view.state.selection.main.empty
              ? this.view.state.selection.main.from
              : 0);

        this.dispatchVirtualLmsSelection(shiftDocRanges, safeShiftCursor);
      }
      // PDF-Sonderfall auch bei Shift/Shift+Cmd: Die Quellzeile muss bereits
      // vor dispatchVirtualLmsSelection() verborgen sein. Andernfalls kann
      // CodeMirror beim Cmd/Shift-Update die PDF-Markdownquelle kurz bzw.
      // dauerhaft sichtbar machen und damit die PDF-Geometrie verschieben.
      if (target.kind !== 'inline' && target.visualElement instanceof Element &&
          target.visualElement.classList.contains('pdf-embed')) {
        this.selectedHoverTarget = target;
        this.syncSelectedEmbedSourceVisibility();
      }
      // 0.18.139: On a Shift range from a rendered callout paragraph down
      // to its quoted empty lines, keep the existing paragraph as the
      // geometry anchor. The ordinary .cm-line lookup cannot reconstruct
      // a separately rendered paragraph inside Obsidian's callout widget.
      // The blank lines themselves are represented by their dedicated
      // visual rows in refreshSelectionMarkers(). Replacing the paragraph
      // anchor with the last empty line made the paragraph look deselected.
      const oldAnchorTarget = this.selectedHoverTarget;
      const anchorCallout = oldAnchorTarget?.block?.callout;
      const clickedCallout = target?.block?.callout;
      const preserveRenderedParagraph = Boolean(
        target?.block?.kind === 'empty' && clickedCallout &&
        anchorCallout && oldAnchorTarget?.block?.kind !== 'empty' &&
        anchorCallout.first === clickedCallout.first
      );
      if (!preserveRenderedParagraph) this.showSelectedMarker(target);
      this.refreshSelectionMarkers();
      this.syncSelectedEmbedSourceVisibility();
      this.scheduleSelectionVisualRefresh();

      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (commandKey) {
      this.shiftAnchorLine = firstHitLine;
      this.shiftAnchorBlock = { first: firstHitLine, last: lastHitLine };
      this.marginSelectionActive = true;
      this.virtualEmptySelectionLine = null;
      this.setSelectionVisualActive(true);
      this.drag = null;

      if (target.kind === 'inline') {
        toggleExactSelection(this.view, target.from, target.to, spec => this.dispatchSelection(spec));
      } else {
        // Command-Klick ergänzt einen ganzen LMS-Block oder entfernt genau
        // diesen Block aus der bestehenden Mehrfachauswahl.
        const first = effectiveBlock?.first ?? blockLineRange(this.view, line)[0];
        const last = effectiveBlock?.last ?? blockLineRange(this.view, line)[1];
        const beforeRanges = this.selectionLineRangesForLms();
        const wasAlreadySelected = beforeRanges.some(([rangeFirst, rangeLast]) =>
          first >= rangeFirst && last <= rangeLast
        );
        const ranges = toggleBlockLineRange(beforeRanges, first, last);
        const docRanges = ranges.map(([a, b]) => { const r = lineRangeToDocRange(this.view, a, b); return [r.from, r.to]; });
        if (docRanges.length) {
          // Wichtig für PDFs: Der virtuelle CodeMirror-Cursor darf bei einer
          // Cmd-Mehrfachauswahl niemals auf der Markdown-Quellzeile eines
          // ausgewählten PDFs landen. Genau das würde Live Preview die
          // Markdown-Quelle wieder sichtbar machen. Wir wählen deshalb für
          // den internen Cursor die erste ausgewählte Dokumentzeile, die
          // selbst kein PDF-Embed ist. Die LMS-Auswahl bleibt davon völlig
          // unberührt.
          let safeCursorLine = null;
          const cursorRanges = this.selectionLineRangesForLms();
          for (const [a, b] of [...cursorRanges, [first, last]]) {
            for (let n = a; n <= b; n++) {
              const text = this.view.state.doc.line(n).text;
              const isPdfSource = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]|!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(text);
              if (!isPdfSource) { safeCursorLine = n; break; }
            }
            if (safeCursorLine != null) break;
          }
          // Falls ausschließlich ein PDF ausgewählt ist, bleibt der Cursor
          // an seiner bisherigen sicheren Position statt auf die PDF-Quelle
          // gesetzt zu werden.
          const safeCursor = safeCursorLine != null
            ? this.view.state.doc.line(safeCursorLine).from
            : (this.view.state.selection.main.empty
                ? this.view.state.selection.main.from
                : 0);

          // PDF-Sonderfall: wie bei der normalen Einzelauswahl die
          // Markdown-Quellzeile bereits VOR dem Dispatch verstecken.
          if (target.visualElement instanceof Element &&
              target.visualElement.classList.contains('pdf-embed')) {
            this.selectedHoverTarget = target;
            this.syncSelectedEmbedSourceVisibility();
          }
          this.dispatchVirtualLmsSelection(docRanges, safeCursor);

          // Reihenfolgeproblem bei generischen Datei-Embeds:
          // Wird die Datei als ERSTES Element ausgewählt, ist sie bereits
          // selectedHoverTarget und ihr normaler Hover-Marker bleibt sichtbar.
          // Wird zuerst ein Textblock und danach die Datei per Cmd hinzugefügt,
          // bleibt bislang der Textblock als selectedHoverTarget erhalten.
          // Der Datei-Block hat dann keinen eigenen stabilen Markerpfad.
          // Deshalb übernimmt nur beim HINZUFÜGEN eines generischen Datei-Embeds
          // dieser neu angeklickte Block die Rolle des aktuellen visuellen Ziels.
          // Beim umgekehrten Fall Datei -> Text bleibt das bisherige Verhalten
          // unverändert. Bild und PDF laufen ebenfalls unverändert.
          if (!wasAlreadySelected && isGenericFileEmbedTarget(this.view, target)) {
            this.showSelectedMarker(target);
          }
          // 0.18.139: A newly Cmd-selected rendered callout paragraph must
          // own the current geometry anchor. Otherwise, if the first
          // selection was an empty quoted line, the paragraph is drawn via
          // .cm-line instead of its rendered child and can disappear from
          // the multiple-selection overlay. Existing PDF/file logic stays
          // untouched; only ordinary callout content is eligible.
          if (!wasAlreadySelected && target?.block?.callout &&
              target.block.kind !== 'empty' &&
              target.block.kind !== 'callout') {
            this.showSelectedMarker(target);
          }
        } else {
          // Der letzte Block wurde per Cmd-Klick aus der Mehrfachauswahl
          // entfernt. Jetzt wirklich vollständig in den neutralen Zustand
          // zurückkehren. Insbesondere darf der gerade angeklickte Block
          // nicht anschließend durch showSelectedMarker() wieder als
          // ausgewählt dargestellt werden.
          this.marginSelectionActive = false;
          this.virtualEmptySelectionLine = null;
          this.lmsSelectionSnapshot = null;
          this.lmsVirtualSelectionActive = false;
          this.selectedHoverTarget = null;
          this.shiftAnchorLine = null;
    this.shiftAnchorBlock = null;
          this.setSelectionVisualActive(false);
          this.clearSelectionMarkers(true);
          this.clearHover();
          this.syncSelectedEmbedSourceVisibility();
          this.scheduleSelectionVisualRefresh();
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      // Die visuelle Auswahl darf hier nicht mehr pauschal auf `target`
      // gesetzt werden. Bei Cmd-Klick kann `target` gerade der Block sein,
      // den wir aus einer bestehenden Mehrfachauswahl entfernt haben.
      // refreshSelectionMarkers() baut die Marker ausschließlich aus dem
      // aktualisierten LMS-Auswahlzustand auf und bildet damit Add und
      // Deselect identisch ab.
      this.refreshSelectionMarkers();
      this.syncSelectedEmbedSourceVisibility();
      this.scheduleSelectionVisualRefresh();

      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const sel = this.view.state.selection.main;
    if (target.kind === 'inline') {
      if (exactRangeSelected(this.view, target.from, target.to)) {
        this.pendingMove = {
          source: inlineMoveSource(this.view, target.from, target.to),
          startX: event.clientX,
          startY: event.clientY,
          selectedBeforeMove: true
        };
        this.drag = null;
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      this.shiftAnchorLine = line;
      this.shiftAnchorBlock = { first: target.first ?? line, last: target.last ?? line };
      this.marginSelectionActive = true;
      this.setSelectionVisualActive(true);
      this.drag = null;
      const inlineSource = inlineMoveSource(this.view, target.from, target.to);
      this.dispatchVirtualLmsSelection([[Math.min(target.from, target.to), Math.max(target.from, target.to)]], target.from);
      this.showSelectedMarker(target);
      this.refreshSelectionMarkers();
      this.pendingMove = inlineSource ? {
        source: inlineSource,
        startX: event.clientX,
        startY: event.clientY
      } : null;
      try { window.getSelection()?.removeAllRanges(); } catch (_) {}
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const lineObj = this.view.state.doc.line(line);
    const selectedRanges = this.selectionLineRangesForLms();
    const blockFirst = effectiveBlock?.first ?? (target.first ?? line);
    const blockLast = effectiveBlock?.last ?? (target.last ?? line);
    const lineSelected = (this.virtualEmptySelectionLine === line) ||
      selectedRanges.some(([first, last]) => blockFirst >= first && blockLast <= last);
    if (lineSelected) {
      // Eine bereits ausgewählte Zeile bleibt zunächst ausgewählt. Beim
      // zweiten Klick kann dadurch entweder ein Deselect oder – nach einer
      // echten Mausbewegung – ein Drag der GESAMTEN aktuellen Auswahl starten.
      // Beim Verschieben einer bestehenden LMS-Auswahl darf die interne
      // CodeMirror-Cursorposition keine Rolle spielen. Insbesondere bei
      // Cmd-Auswahl mit PDF liegt der reale Cursor absichtlich auf einer
      // sicheren, anderen Zeile. Die virtuelle LMS-Auswahl ist jedoch die
      // tatsächliche Move-Quelle.
      const sources = moveSourcesForLmsSelection(
        this.view,
        this.lmsSelectionSnapshot,
        selectedRanges
      );
      // Auch eine leere Zeile muss einen zweiten Klick als Deselect
      // behandeln können. Falls die Auswahl nicht als Move-Quelle
      // normalisiert werden kann, muss der reine Klick trotzdem bis
      // onMouseUp erhalten bleiben, damit dort der Deselect erfolgt.
      let moveSources = sources;
      if (!moveSources && selectedRanges.length) {
        const fallback = [];
        for (const [first, last] of selectedRanges) {
          const block = markdownBlockRange(this.view, first);
          if (!block) { moveSources = null; break; }
          // Auswahlbereiche können mehrere LMS-Blöcke enthalten. Deshalb
          // nicht den gesamten Bereich als einen Block behandeln, sondern
          // exakt dieselbe Blockzerlegung wie die Selection verwenden.
          let n = first;
          while (n <= last) {
            const b = markdownBlockRange(this.view, n);
            if (!b) { moveSources = null; break; }
            fallback.push(b);
            n = Math.max(n + 1, b.last + 1);
          }
          if (moveSources === null) break;
        }
        if (moveSources !== null) moveSources = fallback;
      }
      this.pendingMove = {
        source: moveSources ? (moveSources.length === 1 ? moveSources[0] : moveSources) : null,
        startX: event.clientX,
        startY: event.clientY,
        selectedBeforeMove: true
      };
      this.drag = null;
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Normaler Klick: genau diese Zeile wird als LMS-Auswahl gespeichert.
    // CodeMirror erhält dabei nur einen Cursor; die sichtbare und logische
    // Auswahl liegt im LMS-Snapshot. Das ist derselbe Mechanismus wie bei
    // der erfolgreichen virtuellen Leerzeilen-Auswahl aus 0.16.45.
    this.shiftAnchorLine = line;
    this.shiftAnchorBlock = { first: blockFirst, last: blockLast };
    this.marginSelectionActive = true;
    this.setSelectionVisualActive(true);
    this.drag = null;
    const source = target.isCalloutTarget && target.block
      ? target.block
      : movableLineRange(this.view, line);
    this.pendingMove = source ? {
      source,
      startX: event.clientX,
      startY: event.clientY
    } : null;

    const block = effectiveBlock || movableLineRange(this.view, line);
    const first = block?.first ?? line;
    const last = block?.last ?? line;
    const docRange = lineRangeToDocRange(this.view, first, last);
    this.virtualEmptySelectionLine = block?.kind === 'empty' ? line : null;
    const isPdfTarget = target?.visualElement instanceof Element &&
      target.visualElement.classList.contains('pdf-embed');
    const isImageTarget = target?.visualElement instanceof Element &&
      (target.visualElement.matches('.image-embed, .internal-embed.image-embed, .media-embed') ||
       Boolean(target.visualElement.querySelector?.('.image-embed, img')));
    const isGenericFileTarget = Boolean(target?.visualElement instanceof Element &&
      target.visualElement.matches('.internal-embed.file-embed.mod-generic') &&
      isGenericFileEmbedTarget(this.view, {line: target.logicalLine ?? line}));
    this.setImageCaretSuppressed(false);

    // Bei einem PDF darf der reale CodeMirror-Cursor NICHT auf die
    // Markdown-Quellzeile gesetzt werden. Genau das aktiviert in Live Preview
    // die Quellzeile und lässt das Markup erscheinen; dadurch ändert sich die
    // Layout-Geometrie und der ansonsten korrekte PDF-Rahmen springt nach oben.
    // Die LMS-Auswahl ist ohnehin virtuell. Für ein PDF bleibt der reale
    // Cursor deshalb einfach an seiner bisherigen Position. Das ist kein
    // Verschieben auf einen anderen Block, sondern bewahrt den bestehenden
    // Cursorzustand.
    // Bilder sind visuelle Blöcke und keine editierbaren Cursorpositionen. Den
    // echten CodeMirror-Cursor deshalb nicht an den Anfang der Bild-Quellzeile setzen:
    // In Live Preview wird diese Position unmittelbar oberhalb des Bildes gerendert
    // und erzeugt dadurch den irreführenden Cursor, der wie eine zusätzliche Zeile aussieht. Die
    // vorhandenen Cursor beibehalten, wenn er bereits auf einer anderen Zeile steht; wenn er auf der
    // image line, use the nearest non-image line as a harmless technical
    // Cursorposition. Die LMS-Auswahl bleibt virtuell und verweist weiterhin auf
    // exclusively at the image block.
    let cursor;
    if (isPdfTarget || isGenericFileTarget) {
      // The visual selection is virtual. Moving the native CM cursor onto
      // a generic file widget's source would expose its Markdown and detach
      // the DOM widget that is currently being selected.
      const doc = this.view.state.doc;
      const head = this.view.state.selection.main.head;
      if (!isGenericFileTarget || doc.lineAt(head).number !== line) {
        cursor = head;
      } else {
        let safeLine = null;
        for (let d = 1; d < doc.lines; d++) {
          for (const n of [line - d, line + d]) {
            if (n < 1 || n > doc.lines) continue;
            const block = markdownBlockRange(this.view, n);
            if (block?.callout || isGenericFileEmbedTarget(this.view, {line:n}) ||
                block?.kind === 'image' || block?.kind === 'pdf') continue;
            safeLine = n; break;
          }
          if (safeLine != null) break;
        }
        cursor = safeLine != null ? doc.line(safeLine).from : head;
      }
    } else if (isImageTarget) {
      const currentHead = this.view.state.selection.main.head;
      const currentLine = this.view.state.doc.lineAt(currentHead).number;
      if (currentLine !== line || !isStandaloneImageEmbed(this.view.state.doc.line(currentLine).text)) {
        cursor = currentHead;
      } else {
        let safeLine = null;
        for (let d = 1; d < this.view.state.doc.lines; d++) {
          const candidates = [currentLine - d, currentLine + d];
          for (const n of candidates) {
            if (n < 1 || n > this.view.state.doc.lines) continue;
            if (!isStandaloneImageEmbed(this.view.state.doc.line(n).text)) {
              safeLine = n;
              break;
            }
          }
          if (safeLine != null) break;
        }
        cursor = safeLine != null
          ? this.view.state.doc.line(safeLine).from
          : 0;
      }
    } else {
      cursor = block?.from ?? this.view.state.doc.line(line).from;
    }

    // PDF-Sonderfall: Die Quellzeile muss bereits VOR der virtuellen
    // CodeMirror-Auswahl verborgen werden. dispatchVirtualLmsSelection()
    // löst synchron ein Update aus, bevor der LMS-Snapshot geschrieben ist.
    // Wenn selectedHoverTarget erst danach gesetzt wird, kann die
    // Quellzeile in diesem Zyklus kurz sichtbar werden und die PDF-Geometrie
    // um genau eine Quellzeilenhöhe verschieben.
    if (isPdfTarget) {
      this.selectedHoverTarget = target;
      this.syncSelectedEmbedSourceVisibility();
    }

    this.dispatchVirtualLmsSelection([[docRange.from, docRange.to]], cursor);
    this.showSelectedMarker(target);
    this.refreshSelectionMarkers();

    // Ein ausgewähltes Bild darf keinen aktiven CodeMirror-Cursor in der
    // ansonsten leeren Quellzeile unmittelbar oberhalb des gerenderten Bildes hinterlassen.
    // Dieser Cursor ist kein sinnvoll bearbeitbarer LMS-Block: Eingaben dort würden genau den
    // Inline-Bild-Sonderfall wieder erzeugen, den wir verhindern wollen. Das Bild bleibt über
    // die LMS-Mausfläche vollständig auswähl- und verschiebbar; wir entfernen lediglich den
    // Editorfokus, damit kein Cursor gerendert wird.
    if (isImageTarget) {
      this.setImageCaretSuppressed(true);
      try { this.view.contentDOM.blur(); } catch (_) {}
      // Obsidian kann den Editor nach dem Selection-Dispatch synchron oder im
      // nächsten Render-Zyklus erneut fokussieren. Die Sperre wird deshalb
      // einmal im nächsten Frame nochmals gesetzt. Das ändert weder die
      // Dokumentstruktur noch die LMS-Auswahl.
      requestAnimationFrame(() => {
        if (!this.marginSelectionActive) return;
        const activeTarget = this.selectedHoverTarget;
        const activeIsImage = activeTarget?.visualElement instanceof Element &&
          (activeTarget.visualElement.matches('.image-embed, .internal-embed.image-embed, .media-embed') ||
           Boolean(activeTarget.visualElement.querySelector?.('.image-embed, img')));
        if (!activeIsImage) return;
        this.setImageCaretSuppressed(true);
        try { this.view.contentDOM.blur(); } catch (_) {}
      });
    }

    try { window.getSelection()?.removeAllRanges(); } catch (_) {}
    event.preventDefault();
    event.stopPropagation();
  }

  updateShiftDragSelection(clientY) {
    if (!this.shiftDrag) return false;

    const target = targetAtY(this.view, clientY);
    if (!target) return false;
    const line = target.logicalLine ?? target.line;
    const block = target.block ?? markdownBlockRange(this.view, line);
    const targetBlock = { first: block?.first ?? line, last: block?.last ?? line };
    const anchorBlock = this.shiftDrag.anchorBlock;
    const ranges = lmsShiftBlockRanges(this.view, anchorBlock, targetBlock);
    const shiftDocRanges = ranges.map(([first, last]) => {
      const range = lineRangeToDocRange(this.view, first, last);
      return [range.from, range.to];
    });

    this.shiftAnchorBlock = anchorBlock;
    this.shiftAnchorLine = anchorBlock.first;
    this.marginSelectionActive = true;
    this.virtualEmptySelectionLine = null;
    this.setSelectionVisualActive(true);

    // Der technische Cursor darf auch während des laufenden Drags nicht auf
    // einer PDF-Markdownquelle landen.
    const first = Math.min(anchorBlock.first, targetBlock.first);
    const last = Math.max(anchorBlock.last, targetBlock.last);
    let safeCursorLine = null;
    for (let n = first; n <= last; n++) {
      const text = this.view.state.doc.line(n).text;
      const isPdfSource = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]|!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i.test(text);
      if (!isPdfSource) { safeCursorLine = n; break; }
    }
    const safeCursor = safeCursorLine != null
      ? this.view.state.doc.line(safeCursorLine).from
      : (this.view.state.selection.main.empty ? this.view.state.selection.main.from : 0);

    if (target.visualElement instanceof Element && target.visualElement.classList.contains('pdf-embed')) {
      this.selectedHoverTarget = target;
      this.syncSelectedEmbedSourceVisibility();
    }

    this.dispatchVirtualLmsSelection(shiftDocRanges, safeCursor);
    if (ranges.some(([from, to]) => from <= targetBlock.first && targetBlock.last <= to)) {
      this.showSelectedMarker(target);
    }
    this.refreshSelectionMarkers();
    this.syncSelectedEmbedSourceVisibility();
    this.scheduleSelectionVisualRefresh();
    return true;
  }

  onMouseMove(event) {
    const calloutPending = this.pendingCalloutContinue;
    if (calloutPending && (event.buttons & 1) &&
        Math.hypot(event.clientX - calloutPending.x, event.clientY - calloutPending.y) > 3) {
      calloutPending.moved = true;
    }
    // Disarm deferred single-click correction as soon as text selection
    // starts. Never overwrite a real mouse-drag selection on mouseup.
    const pendingCaret = this.pendingNativeCaretCorrection;
    if (pendingCaret && (event.buttons & 1) &&
        Math.hypot(event.clientX - pendingCaret.x, event.clientY - pendingCaret.y) > 3) {
      pendingCaret.moved = true;
    }
    this.lastMouseX = event.clientX;
    this.lastMouseY = event.clientY;

    // Eine reine Mausbewegung ohne gedrückte Maustaste ist ausschließlich
    // Hover. Sie darf unter keinen Umständen einen noch vorhandenen
    // pendingMove-/Drag-Zustand fortsetzen oder eine Auswahl verändern.
    // Das ist besonders wichtig bei mehrzeiligen Markdown-Blöcken, weil
    // document-level mousemove auch außerhalb des eigentlichen Overlays
    // eintrifft.
    if (event.buttons === 0) {
      if (this.pendingMove) this.pendingMove = null;
      if (this.moveDrag) this.cancelMoveDrag();
      this.drag = null;
    }

    const over = this.insideOverlay(event.clientX, event.clientY);
    if (over) {
      // Während eines Shift-Auswahl-Drags darf der normale Hover-Rahmen nicht
      // aktualisiert werden. Die Shift-Auswahl verwendet bereits ihre eigenen
      // Auswahlrahmen; ein zusätzlicher Hover-Rahmen auf demselben Block würde
      // beim kleinsten Mausmove mit dem Auswahlrahmen konkurrieren und kann
      // dadurch sichtbar flackern. Auto-Scroll bleibt davon unabhängig aktiv.
      if (!this.moveDrag && !this.shiftDrag) {
        // Auch bei aktiver LMS-Auswahl bleibt der Maus-Hover sichtbar.
        // Die bereits ausgewählten Blöcke werden separat in selectionMarkers
        // gehalten; der hoverMarker darf deshalb den jeweils unter der Maus
        // liegenden Block anzeigen.
        this.setHover(targetAtY(this.view, event.clientY));
        this.startHoverRefresh();
      }
      this.updateAutoScroll(event.clientY);
    } else {
      this.stopAutoScroll();
      this.stopHoverRefresh();
      if (!this.drag && !this.shiftDrag) this.clearHover();
    }

    if (this.moveDrag) {
      this.updateMoveTarget(event.clientY);
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // Ein Shift-Klick bleibt bis zu einer echten Mausbewegung ein Klick.
    // Dadurch kann eine minimale Bewegung zwischen mousedown und mouseup die
    // bereits berechnete Shift-Auswahl nicht mehr verändern.
    if (this.shiftPending) {
      if (event.buttons & 1) {
        const dx = event.clientX - this.shiftPending.startX;
        const dy = event.clientY - this.shiftPending.startY;
        if ((dx * dx + dy * dy) >= 25) {
          this.shiftDrag = { anchorBlock: this.shiftPending.anchorBlock };
          this.shiftPending = null;
          this.stopHoverRefresh();
          this.updateShiftDragSelection(event.clientY);
        }
        event.preventDefault();
        event.stopPropagation();
      } else {
        this.shiftPending = null;
      }
      return;
    }

    // Shift + Ziehen ist ausschließlich Bereichsauswahl. Niemals in
    // pendingMove/moveDrag weiterreichen.
    if (this.shiftDrag) {
      if (event.buttons & 1) {
        this.updateShiftDragSelection(event.clientY);
        event.preventDefault();
        event.stopPropagation();
      } else {
        this.shiftDrag = null;
      }
      return;
    }

    if (this.pendingMove) {
      const dx = event.clientX - this.pendingMove.startX;
      const dy = event.clientY - this.pendingMove.startY;
      if ((dx * dx + dy * dy) >= 25) {
        const source = this.pendingMove.source;
        this.drag = null;
        if (this.startMoveDrag(event, source)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
    }

    // Kein Maus-Hover darf eine bestehende Auswahl verändern.
    // Auswahländerungen erfolgen ausschließlich durch Klick/Shift/Cmd;
    // Bewegung mit gedrückter Maustaste wird nur über pendingMove/moveDrag
    // als tatsächlicher Block-Drag behandelt.
  }

  onMouseUp(event) {
    const pendingContinue = this.pendingCalloutContinue;
    this.pendingCalloutContinue = null;
    if (pendingContinue && event.button === 0 && !pendingContinue.moved &&
        Math.hypot(event.clientX - pendingContinue.x,
          event.clientY - pendingContinue.y) <= 3) {
      // Mouseup must finish BEFORE we replace CodeMirror's initial selection.
      // No action for a drag, changed document or a different editor.
      requestAnimationFrame(() => {
        if (this.lmsViewDestroyed || !this.view?.dom?.isConnected ||
            this.view.state.doc !== pendingContinue.doc) return;
        const info = calloutLineInfo(this.view, pendingContinue.markerLine);
        if (!info || info.first !== pendingContinue.markerLine) return;
        // A genuine text drag was already excluded by the mouse-movement
        // check above. On a single click, CM6 may temporarily select ONLY
        // the marker or another fragment of rendered Markdown while switching
        // to source mode. That accidental selection must not veto the edit.
        // Double-click and modifier selections do not arm this path.
        const spec = lmsCalloutContinueSpec(this.view, pendingContinue.markerLine);
        if (!spec) return;
        if (this.marginSelectionActive) this.clearMarginSelection();
        try { window.getSelection()?.removeAllRanges(); } catch (_) {}
        this.dispatchSelection(spec);
        this.view.focus();
      });
    }
    const pendingCaret = this.pendingNativeCaretCorrection;
    this.pendingNativeCaretCorrection = null;
    if (pendingCaret && event.button === 0 && !pendingCaret.moved &&
        Math.hypot(event.clientX - pendingCaret.x, event.clientY - pendingCaret.y) <= 3) {
      // Run *after* CM6's native mouseup and respect native selections where
      // CodeMirror was allowed to handle the original mousedown.
      requestAnimationFrame(() => {
        if (this.lmsViewDestroyed || !this.view?.dom?.isConnected ||
            this.view.state.doc !== pendingCaret.doc) return;
        if (pendingCaret.type === 'grid-end') {
          if (!this.isLivePreview() || this.view.state.readOnly) return;
          if (!pendingCaret.protect && !this.view.state.selection.main.empty) return;
          if (this.marginSelectionActive) this.clearMarginSelection();
          this.setImageCaretSuppressed(false);
          this.dispatchSelection({
            changes: pendingCaret.changes,
            selection: {anchor: pendingCaret.anchor},
            scrollIntoView: true,
            // A caret click may add the missing row, but must not trigger
            // whole-note Markdown normalization.
            userEvent: 'select.lms-grid-end'
          });
          this.view.focus();
          return;
        }
        if (!this.view.state.selection.main.empty || this.marginSelectionActive) return;
        const current = this.view.state.selection.main.head;
        if (current === pendingCaret.anchor) return;
        this.dispatchSelection({
          selection: { anchor: pendingCaret.anchor },
          scrollIntoView: false,
          userEvent: pendingCaret.type === 'empty'
            ? 'select.lms-empty-line-dom' : 'select.lms-text-line-dom'
        });
        this.view.focus();
      });
    }
    if (this.shiftPending) {
      this.shiftPending = null;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.shiftDrag) {
      this.shiftDrag = null;
      this.stopAutoScroll();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.moveDrag) {
      this.finishMoveDrag();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.pendingMove) {
      const wasSelected = this.pendingMove.selectedBeforeMove === true;
      this.pendingMove = null;

      if (wasSelected) {
        // Kein Überschreiten des Drag-Schwellenwerts: Der zweite Klick war
        // tatsächlich nur ein Klick und hebt die bestehende LMS-Auswahl auf.
        this.clearMarginSelection(true);
      } else {
        // Beim ersten normalen Klick wurde `this.drag` für die klassische
        // Bereichsauswahl gesetzt. Nach mouseup darf dieser Zustand aber
        // keinesfalls bestehen bleiben: Sonst interpretiert ein späteres
        // reines Überfahren des Margins (ohne gedrückte Maustaste) die
        // Bewegung fälschlich als fortgesetzte Auswahl.
        this.drag = null;
      }
      return;
    }
    if (!this.drag) return;
    this.drag = null;
    event.preventDefault();
    event.stopPropagation();
  }

  syncSelectedEmbedSourceVisibility() {
    // Rewriting classList for every CodeMirror line, even when the class is
    // absent, mutates the DOM attribute and invalidates style on every update.
    // Only touch lines which actually carry LMS's hidden-PDF-source class.
    const lines = this.view.contentDOM.querySelectorAll('.cm-line.lms-embed-source-hidden');
    for (const el of lines) el.classList.remove('lms-embed-source-hidden');

    // Switching from Live Preview to Source Mode may retain this CodeMirror
    // view. Never make raw PDF Markdown transparent in the editable source.
    if (!this.marginSelectionActive || !this.isLivePreview()) {
      this.selectedPdfElements?.clear();
      return;
    }

    const selectedPdfLines = new Set();
    const ranges = this.selectionLineRangesForLms();
    const doc = this.view.state.doc;
    const pdfPattern = /!\[\[[^\]\n]*\.pdf[^\]\n]*\]\]|!\[[^\]\n]*\]\([^\)\n]*\.pdf[^\)\n]*\)/i;

    // Die logische PDF-Identität stammt direkt aus dem Markdown-Dokument.
    // Sie darf weder von der PDF-DOM-Geometrie noch davon abhängen, ob die Quellzeile
    // aktuell sichtbar. Das ist insbesondere nach Cmd-/Shift-Änderungen wichtig.
    for (const [first, last] of ranges) {
      for (let n = Math.max(1, first); n <= Math.min(doc.lines, last); n++) {
        if (pdfPattern.test(doc.line(n).text)) selectedPdfLines.add(n);
      }
    }

    const selectedVisual = this.selectedHoverTarget?.visualElement;
    if (selectedVisual instanceof Element && selectedVisual.classList.contains('pdf-embed')) {
      const pdfLine = this.selectedHoverTarget.logicalLine ?? pdfSourceLineForElement(this.view, selectedVisual);
      if (pdfLine != null) selectedPdfLines.add(pdfLine);
    }

    // Die aktuellen PDF-Elemente über DOM-Neuaufbauten von Live Preview hinweg zwischenspeichern.
    // Dies ist bewusst vom Marker-DOM getrennt: Der Marker kann
    // neu erzeugt werden, ohne die visuelle Identität des ausgewählten PDFs zu verlieren.
    for (const lineNumber of selectedPdfLines) {
      let el = this.selectedPdfElements.get(lineNumber);
      if (!(el instanceof Element) || !el.isConnected) {
        el = currentPdfElementForLine(this.view, lineNumber);
      }
      if (el instanceof Element) this.selectedPdfElements.set(lineNumber, el);
    }
    for (const lineNumber of Array.from(this.selectedPdfElements.keys())) {
      if (!selectedPdfLines.has(lineNumber)) this.selectedPdfElements.delete(lineNumber);
    }

    // Find the actual CodeMirror line directly from its document position.
    // posAtDOM() is deliberately not used here because the PDF source line can
    // be visually hidden and can therefore be absent from the normal reverse
    // DOM mapping.
    for (const lineNumber of selectedPdfLines) {
      const line = doc.line(lineNumber);
      try {
        const dom = this.view.domAtPos(line.from, 1);
        let el = dom?.node instanceof Element ? dom.node : dom?.node?.parentElement;
        while (el && el !== this.view.dom && !el.classList?.contains('cm-line')) el = el.parentElement;
        if (el?.classList?.contains('cm-line')) el.classList.add('lms-embed-source-hidden');
      } catch (_) {}
    }
  }

  syncSelectedEmbedSelectionLayer() {
    const root = this.view.dom;
    if (!root) return;

    // CodeMirror zeichnet die eigentliche Textauswahl in einer eigenen
    // Selection-Layer. Bei einem ausgewählten PDF wollen wir nur diese
    // visuelle Quellzeilen-Markierung ausblenden, nicht die logische
    // Selection selbst. Dadurch bleibt Drag/Cmd/Shift vollständig erhalten.
    const selectionBackgrounds = Array.from(
      root.querySelectorAll('.cm-selectionLayer .cm-selectionBackground')
    );
    for (const el of selectionBackgrounds) {
      // classList.remove() fires a class-attribute mutation in Chromium even
      // if the token was never present. Avoid needless re-styling on scroll.
      if (el.classList.contains('lms-hide-embed-selection')) {
        el.classList.remove('lms-hide-embed-selection');
      }
    }

    if (!this.marginSelectionActive || !this.isLivePreview()) return;

    const ranges = this.view.state.selection.ranges.filter(range => !range.empty);
    if (!ranges.length) return;

    const doc = this.view.state.doc;
    const embedRegex = /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\)\n]+\)/;
    const embedRects = [];

    for (const range of ranges) {
      const line = doc.lineAt(Math.min(range.from, doc.length));
      if (!embedRegex.test(line.text)) continue;
      const embed = visualEmbedForLine(this.view, line.number);
      if (!embed) continue;

      const lineEl = embed.element.closest('.cm-line');
      if (!lineEl) continue;
      const lineRect = lineEl.getBoundingClientRect();
      if (lineRect.width > 0 && lineRect.height > 0) embedRects.push(lineRect);
    }

    if (!embedRects.length) return;

    for (const el of selectionBackgrounds) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (embedRects.some(er =>
        r.left < er.right && r.right > er.left &&
        r.top < er.bottom && r.bottom > er.top
      )) {
        el.classList.add('lms-hide-embed-selection');
      }
    }
  }

  update(update) {
    this.bindKeyDocument();
    if (this.inlineEditor) return;
    this.pdfWidths?.schedule();
    // CodeMirror can retain this ViewPlugin across mode changes. Drop the
    // old mode's geometry once, so Source Mode can keep a new selection.
    const livePreview = this.isLivePreview();
    if (livePreview !== this.selectionModeLivePreview) {
      this.selectionModeLivePreview = livePreview;
      this.releaseBlockSelectionForNativeEditor();
    }
    if(update.docChanged || update.viewportChanged) {
      requestAnimationFrame(()=>{
        if(this.view?.dom?.isConnected) {
          lmsTableFormatLive(this.view); lmsStyleRenderedGrids(this.view.dom);
        }
      });
    }
    if (update.docChanged) {
      this.shiftPending = null;
      if (this.shiftDrag) this.stopAutoScroll();
      this.shiftDrag = null;
      if (!this.marginSelectionActive) this.lmsSelectionSnapshot = null;
    }
    // Reconcile the snapshot BEFORE any visual update uses its character
    // offsets. CM6 already maps native selections; LMS virtual ranges need
    // their own conservative mapping/invalidation on document changes.
    if (update?.docChanged && this.marginSelectionActive &&
        this.lmsSelectionSnapshot?.length) {
      const previous = this.lmsSelectionSnapshot;
      const mapped = reconcileLmsSnapshotAfterDocChange(update, previous);
      if (!mapped) {
        this.drag = null;
        this.pendingMove = null;
        this.moveDrag = null;
        this.marginSelectionActive = false;
        this.lmsVirtualSelectionActive = false;
        this.virtualEmptySelectionLine = null;
        this.lmsSelectionSnapshot = null;
        this.shiftAnchorLine = null;
        this.shiftAnchorBlock = null;
        this.selectedHoverTarget = null;
        this.setSelectionVisualActive(false);
        this.clearSelectionMarkers(true);
        this.clearHover();
      } else {
        this.lmsSelectionSnapshot = mapped;
        // Rebase a still-valid Shift anchor and any selected virtual empty
        // line using the same CM6 ChangeDesc. Never reuse old line numbers.
        const oldDoc = update.startState.doc;
        const newDoc = update.state.doc;
        const remapUnchangedLine = n => {
          if (!Number.isInteger(n) || n < 1 || n > oldDoc.lines) return null;
          const oldLine = oldDoc.line(n);
          const pos = update.changes.mapPos(oldLine.from, 1);
          if (pos < 0 || pos > newDoc.length) return null;
          const newLine = newDoc.lineAt(pos);
          return newLine.text === oldLine.text ? newLine.number : null;
        };
        const oldAnchor = this.shiftAnchorBlock;
        const anchorFirst = remapUnchangedLine(oldAnchor?.first);
        const anchorLast = remapUnchangedLine(oldAnchor?.last);
        this.shiftAnchorBlock = anchorFirst != null && anchorLast != null &&
          anchorLast - anchorFirst === oldAnchor.last - oldAnchor.first
          ? { first: anchorFirst, last: anchorLast } : null;
        this.shiftAnchorLine = this.shiftAnchorBlock
          ? this.shiftAnchorBlock.first : remapUnchangedLine(this.shiftAnchorLine);
        const mappedEmpty = remapUnchangedLine(this.virtualEmptySelectionLine);
        this.virtualEmptySelectionLine = mappedEmpty != null &&
          newDoc.line(mappedEmpty).text === '' ? mappedEmpty : null;
        // A previous DOM hit target references obsolete line numbers and DOM.
        this.selectedHoverTarget = null;
        this.clearHover();
        this.scheduleSelectionVisualRefresh();
      }
    }
    // Wenn die Auswahl außerhalb des Margin Selectors verändert wurde
    // (z. B. der Cursor wird einfach in den Text gesetzt), darf diese
    // Cursorposition später nicht als Shift-Anker verwendet werden.
    if (!this.internalSelectionUpdate && update?.selectionSet) {
      // Obsidian/CodeMirror kann auch bei Fokus-, Kontextmenü- oder Layout-
      // Vorgängen ein selectionSet melden, obwohl die vom LMS gesetzte
      // Auswahl unverändert geblieben ist. Das darf eine bestehende LMS-
      // Auswahl nicht beenden. Nur wenn sich die Range tatsächlich geändert
      // hat, handelt es sich um eine externe Auswahl-/Cursorbewegung.
      const current = this.view.state.selection.ranges.map(r => [r.from, r.to]);
      const snapshot = this.lmsSelectionSnapshot;
      const sameAsLmsSelection = snapshot && snapshot.length === current.length &&
        snapshot.every((r, i) => r[0] === current[i][0] && r[1] === current[i][1]);

      if (this.marginSelectionActive && !sameAsLmsSelection) {
        if (!this.lmsVirtualSelectionActive) {
          this.marginSelectionActive = false;
          this.selectedHoverTarget = null;
          this.setSelectionVisualActive(false);
          this.clearHover();
        }
      }
      if (!this.marginSelectionActive) {
        this.shiftAnchorLine = null;
        this.shiftAnchorBlock = null;
      }
    }
    this.syncSelectedEmbedSourceVisibility();
    this.syncSelectedEmbedSelectionLayer();
    this.syncSelectedHeadingMarkupVisibility();
    // Normal doc/selection/viewport updates do not move the fixed margin.
    // Pane/width changes are also observed by overlayResizeObserver.
    if (update.geometryChanged) this.scheduleOverlayPositionUpdate();
    // CodeMirror can remount selected images as the viewport scrolls. Rebuild
    // their frames from the live DOM while keeping the logical selection.
    if (update.viewportChanged && this.marginSelectionActive) this.scheduleSelectionVisualRefresh();
    if (update.docChanged || update.viewportChanged || update.geometryChanged) {
      this.scheduleCalloutEmptyVisualRefresh();
    }
  }

  destroy() {
    if (this.inlineEditor) return;
    if (this.view?.dom) delete this.view.dom.__lmsVirtualBlockSelection;
    this.lmsViewDestroyed = true;
    this.pdfWidths?.destroy();
    this.pendingCalloutContinue = null;
    this.pendingNativeCaretCorrection = null;
    // Finish the continuous hover loop before removing the view/overlay.
    this.stopHoverRefresh();
    // The deferred selection refresh must not run after the view is destroyed.
    if (this.selectionVisualRefreshFrame != null) {
      cancelAnimationFrame(this.selectionVisualRefreshFrame);
      this.selectionVisualRefreshFrame = null;
    }
    if (this.calloutEmptyVisualFrame != null) cancelAnimationFrame(this.calloutEmptyVisualFrame);
    if (this.calloutEmptyFollowupFrame != null) cancelAnimationFrame(this.calloutEmptyFollowupFrame);
    clearCalloutTrailingEmptyVisuals(this.view);
    clearCalloutInteriorEmptyVisuals(this.view);
    this.drag = null;
    // A view can be destroyed while an embed remains selected. Restore the
    // editor DOM classes that hide source text, selection backgrounds, or the
    // image caret before Obsidian reuses the DOM for another editor state.
    this.marginSelectionActive = false;
    this.setSelectionVisualActive(false);
    this.setImageCaretSuppressed(false);
    this.syncSelectedEmbedSourceVisibility();
    this.syncSelectedEmbedSelectionLayer();
    this.cancelMoveDrag();
    this.stopAutoScroll();
    this.clearHover();
    this.view.dom.classList.remove('lms-mobile-surface-owner');
    this.mobileTouch=null;
    if (this.mobilePointer) for (const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']) this.overlay.removeEventListener(type,this.mobilePointer);
    this.overlay.removeEventListener("mousedown", this.onMouseDown, true);
    this.overlay.removeEventListener("contextmenu", this.onContextMenu, true);
    this.overlay.removeEventListener("wheel", this.onWheel, true);
    this.overlay.removeEventListener("mouseleave", this.onMouseLeave, true);
    document.removeEventListener("mousemove", this.onMouseMove, true);
    this.view.dom.removeEventListener('dragover', this.onExternalImageDragOver, true);
    this.view.dom.removeEventListener('drop', this.onExternalImageDrop, true);
    this.view.dom.removeEventListener('dragleave', this.onExternalImageDragLeave, true);
    this.view.dom.removeEventListener('dragover', this.onGridDragOver, true);
    this.view.dom.removeEventListener('drop', this.onGridDrop, true);
    this.view.dom.removeEventListener('dragover', this.onGridExternalDragOver, true);
    this.view.dom.removeEventListener('drop', this.onGridExternalDrop, true);
    this.view.dom.removeEventListener('dragleave', this.onGridExternalDragLeave, true);
    document.removeEventListener('drop', this.hideGridExternalDropMarker, true);
    document.removeEventListener('dragend', this.hideGridExternalDropMarker, true);
    window.removeEventListener('blur', this.hideGridExternalDropMarker, true);
    this.view.dom.removeEventListener('dragstart', this.onStandaloneImageDragStart, true);
    document.removeEventListener('dragend', this.onGridDragEnd, true);
    window.removeEventListener('blur', this.onGridDragEnd);
    this.clearGridDrag();
    this.imageGridPointer?.dispose();
    this.gridDragLine.remove();
    document.removeEventListener('drop', this.hideExternalImageDropMarker, true);
    document.removeEventListener('dragend', this.hideExternalImageDropMarker, true);
    window.removeEventListener('blur', this.hideExternalImageDropMarker, true);
    this.keyDocument?.removeEventListener("keydown", this.onKeyDown, true);
    this.view.contentDOM.removeEventListener("beforeinput", this.onBeforeInput, true);
    this.view.contentDOM.removeEventListener("paste", this.onPaste, true);
    document.removeEventListener('mousedown', this.onStandaloneImageModifierMouseDown, true);
    document.removeEventListener('mousedown', this.onGalleryImageMouseDown, true);
    document.removeEventListener("mousedown", this.onDocumentMouseDown, true);
    this.view.dom.removeEventListener("mousedown", this.onOrdinaryCalloutMouseDown, true);
    this.view.dom.removeEventListener("click", this.onOrdinaryCalloutClick, true);
    this.view.contentDOM.removeEventListener('contextmenu', this.onGalleryContextMenu, true);
    this.view.contentDOM.removeEventListener('contextmenu', this.onStandaloneImageContextMenu, true);
    this.view.contentDOM.removeEventListener('click', this.onGalleryImageClick, true);
    document.removeEventListener('click', this.onStandaloneImageModifierClick, true);
    document.removeEventListener("mouseup", this.onMouseUp, true);
    document.removeEventListener("lms-settings-changed", this.onSettingsChanged);
    window.removeEventListener("resize", this.scheduleOverlayPositionUpdate, true);
    if (this.overlayPositionFrame != null) {
      cancelAnimationFrame(this.overlayPositionFrame);
      this.overlayPositionFrame = null;
    }
    if (this.overlayResizeObserver) this.overlayResizeObserver.disconnect();
    this.overlayResizeObserver = null;
    if (this.view.scrollDOM) {
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll, true);
    }
    if (this.selectionResizeFrame != null) {
      cancelAnimationFrame(this.selectionResizeFrame);
      this.selectionResizeFrame = null;
    }
    if (this.selectionResizeObserver) this.selectionResizeObserver.disconnect();
    this.selectionResizeElements?.clear();
    this.selectionResizeObserver = null;
    this.clearSelectionMarkers(true);
    // Release references if a detached overlay/marker is retained elsewhere.
    if (this.overlay) delete this.overlay.__lmsOwnerEditorDom;
    if (this.hoverMarker) delete this.hoverMarker.__lmsOwnerEditorDom;
    if (this.hoverMarker) this.hoverMarker.remove();
    if (this.dropIndicator) this.dropIndicator.remove();
    if (this.externalImageDropMarker?.parentNode) this.externalImageDropMarker.remove();
    if (this.selectionMarkerHost?.parentNode) this.selectionMarkerHost.remove();
    this.overlay.remove();
    if (this.overlayGutterApplied) this.clearOverlayGutter();
  }
})
];

class LineMarginSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName(uiText("ui.distance-from-text"))
      .setDesc(uiText("ui.space-between-the-text-area-and-block"))
      .addSlider(slider => slider
        .setLimits(0, 100, 1)
        .setValue(this.plugin.settings.gap)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.gap = value;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.applySettings();
        }));

    new Setting(containerEl)
      .setName(uiText("ui.block-margin-width"))
      .setDesc(uiText("ui.width-of-the-block-margin-in-pixels"))
      .addSlider(slider => slider
        .setLimits(20, 300, 5)
        .setValue(this.plugin.settings.width)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.width = value;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.applySettings();
        }));

    new Setting(containerEl)
      .setName(uiText("ui.minimum-block-margin-width"))
      .setDesc(uiText("ui.percentage-of-the-note-window-width-narrow"))
      .addSlider(slider => slider
        .setLimits(5, 30, 1)
        .setValue(this.plugin.settings.minWidthVw)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.minWidthVw = value;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.applySettings();
        }));

    new Setting(containerEl)
      .setName("Auto-Scroll")
      .setDesc(uiText("ui.scroll-automatically-at-the-top-and-bottom"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.autoScroll)
        .onChange(async value => {
          this.plugin.settings.autoScroll = value;
          lmsPluginSettings = this.plugin.settings;
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(containerEl)
      .setName(uiText("ui.auto-scroll-zone"))
      .setDesc(uiText("ui.height-of-the-top-and-bottom-zones"))
      .addSlider(slider => slider
        .setLimits(20, 200, 5)
        .setValue(this.plugin.settings.scrollZone)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.scrollZone = value;
          lmsPluginSettings = this.plugin.settings;
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(containerEl)
      .setName(uiText("ui.maximum-scroll-speed"))
      .setDesc(uiText("ui.maximum-speed-at-the-far-edge-in"))
      .addSlider(slider => slider
        .setLimits(20, 800, 10)
        .setValue(this.plugin.settings.scrollSpeed)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.scrollSpeed = value;
          lmsPluginSettings = this.plugin.settings;
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(containerEl)
      .setName(uiText("ui.blank-line-at-end-of-note"))
      .setDesc(uiText("ui.add-a-blank-line-at-the-end"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.finalNewline)
        .onChange(async value => {
          this.plugin.settings.finalNewline = value;
          lmsPluginSettings = this.plugin.settings;
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(containerEl)
      .setName(uiText("ui.reduce-blank-space-between-paragraphs"))
      .setDesc(uiText("ui.reduce-blank-lines-in-live-preview-and"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.compactBlankLinesEnabled)
        .onChange(async value => {
          this.plugin.settings.compactBlankLinesEnabled = value;
          this.plugin.syncCompactBlankLinesStyle();
          await this.plugin.saveData(this.plugin.settings);
        }));

    containerEl.createEl('h3',{text:uiText("ui.image-grid-image-viewer")});
    containerEl.createEl('p',{cls:'setting-item-description',text:uiText("ui.use-the-arrow-keys-to-browse-images")});
    const lightbox=normalizeLightbox(this.plugin.settings.lightbox);
    const saveLightbox=async(key,value)=>{try{await this.plugin.setLightboxOption(key,value);}catch(error){new Notice(error.message,10000);this.display();}};
    const modeRow=new Setting(containerEl).setName(uiText("ui.image-viewer-size")).setDesc(uiText("ui.fit-image-sizes-the-frame-to-the"));modeRow.settingEl.dataset.lightboxControl='mode';
    modeRow.addDropdown(d=>d.addOption('image',uiText("ui.fit-image")).addOption('fixed',uiText("ui.fixed-width")).addOption('window',uiText("ui.full-window")).setValue(lightbox.mode).onChange(async value=>{await saveLightbox('mode',value);this.display();}));
    const widthRow=new Setting(containerEl).setName(uiText("ui.image-viewer-fixed-width")).setDesc(lightbox.widthPercent+uiText("ui.of-the-width-of-the-obsidian-window"));widthRow.settingEl.dataset.lightboxControl='widthPercent';widthRow.addSlider(d=>d.setLimits(30,100,1).setValue(lightbox.widthPercent).setDisabled(lightbox.mode!=='fixed').setDynamicTooltip().onChange(async value=>{await saveLightbox('widthPercent',value);widthRow.setDesc(value+uiText("ui.of-the-width-of-the-obsidian-window-2"));}));
    if(typeof this.plugin.suiteNoteBackdrop==='function')new Setting(containerEl).setName(uiText("ui.dim-behind-the-image-viewer")).setDesc(uiText("ui.uses-the-backdrop-from-pkm-suite-windows"));
    else {
    const customRow=new Setting(containerEl).setName(uiText("ui.customize-the-image-viewer-backdrop")).setDesc(uiText("ui.these-controls-affect-the-area-outside-the"));customRow.settingEl.dataset.lightboxControl='customBackground';customRow.addToggle(t=>t.setValue(lightbox.customBackground).setDisabled(lightbox.mode==='window').onChange(async value=>{await saveLightbox('customBackground',value);this.display();}));
    for(const [key,label,desc]of [['brightness',uiText("ui.background-brightness-behind-the-window"),uiText("ui.0-black-100-white")],['opacity',uiText("ui.background-opacity-behind-the-window"),uiText("windows.backdropOpacityScale")]]){const row=new Setting(containerEl).setName(uiText("ui.figure-view")+label).setDesc(lightbox[key]+' % · '+desc);row.settingEl.dataset.lightboxControl=key;row.addSlider(d=>d.setLimits(0,100,1).setValue(lightbox[key]).setDisabled(lightbox.mode==='window'||!lightbox.customBackground).setDynamicTooltip().onChange(async value=>{await saveLightbox(key,value);row.setDesc(value+' % · '+desc);}));}

    }

    new Setting(containerEl)
      .setName(uiText("ui.image-grid-default-column-count"))
      .setDesc(uiText("ui.columns-for-new-grids-1-8-default"))
      .addSlider(slider => slider
        .setLimits(1, 8, 1)
        .setValue(this.plugin.settings.gridColumns)
        .setDynamicTooltip()
        .onChange(async value => {
          this.plugin.settings.gridColumns = value;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.applySettings();
        }));

    // Only "Feste Breite" uses the pixel slider. Keep its stored value when
    // switching modes, but disable and visually dim the inactive control.
    let youtubeFixedWidthSlider = null;
    let youtubeFixedWidthSetting = null;
    const syncYoutubeFixedWidthControl = () => {
      const disabled = lmsYoutubeSizingMode(this.plugin.settings.youtubeWidthMode) !== 'fixed';
      if (youtubeFixedWidthSlider) youtubeFixedWidthSlider.setDisabled(disabled);
      if (youtubeFixedWidthSetting) {
        youtubeFixedWidthSetting.settingEl.classList.toggle('lms-youtube-width-inactive', disabled);
      }
    };

    new Setting(containerEl)
      .setName(uiText("ui.youtube-video-size"))
      .setDesc(uiText("ui.applies-to-youtube-embeds-in-live-preview"))
      .addDropdown(dropdown => dropdown
        .addOption('native', uiText("ui.obsidian-default"))
        .addOption('fixed', uiText("ui.fixed-width-pixels"))
        .addOption('fluid', uiText("ui.automatic-editor-width"))
        .setValue(this.plugin.settings.youtubeWidthMode)
        .onChange(async value => {
          this.plugin.settings.youtubeWidthMode = lmsYoutubeSizingMode(value);
          syncYoutubeFixedWidthControl();
          this.plugin.applySettings();
          await this.plugin.saveData(this.plugin.settings);
        }));

    youtubeFixedWidthSetting = new Setting(containerEl)
      .setName(uiText("ui.youtube-videos-fixed-width"))
      .setDesc(uiText("ui.320-1200-px-applies-only-to-fixed"))
      .addSlider(slider => {
        youtubeFixedWidthSlider = slider;
        slider
          .setLimits(320, 1200, 20)
          .setValue(this.plugin.settings.youtubeFixedWidth)
          .setDynamicTooltip()
          .onChange(async value => {
            this.plugin.settings.youtubeFixedWidth = lmsYoutubeSizingWidth(value);
            this.plugin.applySettings();
            await this.plugin.saveData(this.plugin.settings);
          });
      });
    syncYoutubeFixedWidthControl();

    new Setting(containerEl)
      .setName(uiText("ui.youtube-video-thumbnail"))
      .setDesc(uiText("ui.show-the-video-thumbnail-with-a-play"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.youtubePosterEnabled)
        .onChange(async value => {
          this.plugin.settings.youtubePosterEnabled = Boolean(value);
          this.plugin.youtubePosters?.refresh();
          await this.plugin.saveData(this.plugin.settings);
        }));

    new Setting(containerEl)
      .setName(uiText("ui.youtube-diagnostics"))
      .setDesc(uiText("ui.show-the-dom-snapshot-captured-while-the"))
      .addButton(button=>button.setButtonText(uiText("ui.show-diagnostics"))
        .onClick(()=>new LmsYoutubeDiagnosticModal(this.app,this.plugin.youtubeSizing).open()));

    new Setting(containerEl)
      .setName(uiText("ui.block-margin-color"))
      .setDesc(uiText("ui.color-of-the-block-margin-opacity-stays"))
      .addColorPicker(picker => picker
        .setValue(this.plugin.settings.color)
        .onChange(async value => {
          this.plugin.settings.color = value;
          await this.plugin.saveData(this.plugin.settings);
          this.plugin.applySettings();
        }));


  }
}

// 0.19.116: Die Dateiansicht-managed native INFO Weblinks. Presentation only: leave the
// Markdown URL, the existing anchor and Die Sammlungsansicht/Die Dateiansicht click handlers untouched.
// Scope to the exact Die Dateiansicht callout signature, never to ordinary INFO callouts.
function lmsFormatVtnWeblinkCallouts(root) {
  if (!(root instanceof Element)) return;
  const callouts = [];
  if (root.matches('.callout[data-callout="info"]')) callouts.push(root);
  for (const callout of root.querySelectorAll('.callout[data-callout="info"]')) callouts.push(callout);
  for (const callout of callouts) {
    // Do not interpret a nested callout as a title or link of its parent.
    const title = callout.querySelector(':scope > .callout-title .callout-title-inner');
    if (!title || title.textContent.trim() !== 'Weblink') continue;
    const content = callout.querySelector(':scope > .callout-content');
    const paragraph = content?.querySelector(':scope > p');
    if (!paragraph) continue;
    const links = paragraph.querySelectorAll('a[href]');
    if (links.length !== 1 || paragraph.textContent.trim() !== 'Webseite öffnen') continue;
    const anchor = links[0];
    // No guessing on URL schemes or credentials; never create active content.
    const raw = anchor.getAttribute('href');
    let url;
    try {
      url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
          url.username || url.password) continue;
    } catch (_) { continue; }
    let address = content.querySelector(':scope > .lms-vtn-weblink-address');
    if (!address) {
      address = document.createElement('div');
      address.className = 'lms-vtn-weblink-address';
      address.setAttribute('contenteditable', 'false');
      const label = document.createElement('div');
      label.className = 'lms-vtn-weblink-address-label';
      label.textContent = uiText("ui.web-address");
      const value = document.createElement('div');
      value.className = 'lms-vtn-weblink-address-value';
      address.append(label, value);
      content.insertBefore(address, paragraph);
    }
    const value = address.querySelector('.lms-vtn-weblink-address-value');
    if (value && value.textContent !== url.href) value.textContent = url.href;
    if (!callout.classList.contains('lms-vtn-weblink')) callout.classList.add('lms-vtn-weblink');
    if (!anchor.classList.contains('lms-vtn-weblink-open-link')) anchor.classList.add('lms-vtn-weblink-open-link');
  }
}

function lmsMobileWeblinkClick(app, event) {
  if (!document.body.classList.contains('is-mobile') || event.button !== 0) return;
  const link = event.target?.closest?.('.callout[data-callout="lms-web"] a.external-link, .lms-vtn-weblink-open-link');
  if (!link || !openMobileWeblink(app, link.getAttribute('href'))) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function lmsRenderedWebCardLink(card) {
  const content = card?.querySelector(':scope > .callout-content');
  return [...(content?.querySelectorAll('a[href]') || [])].find(anchor =>
    anchor.closest('.callout') === card && lmsWebUrl(anchor.getAttribute('href')));
}

function lmsDecorateWebCards(root) {
  const selector='.callout[data-callout="lms-web"]';
  const cards=[...(root.querySelectorAll?.(selector) || [])];
  if (root.matches?.(selector)) cards.unshift(root);
  for (const card of cards) {
    const link=lmsRenderedWebCardLink(card);
    if (!link || link.querySelector('.lms-web-globe')) continue;
    const icon=link.ownerDocument.createElement('span');
    icon.className='lms-web-globe';
    icon.setAttribute('aria-hidden','true');
    setIcon(icon,'globe');
    link.prepend(icon);
  }
}

// Render-only mobile flow: move the existing embed, never clone an asset/link.
function lmsWebMobileLayout(root) {
  const doc = root.ownerDocument || root;
  if (!doc.body?.classList.contains('is-mobile')) return;
  const selector = '.callout[data-callout="lms-web"]';
  const cards = [...(root.querySelectorAll?.(selector) || [])];
  if (root.matches?.(selector)) cards.unshift(root);
  for (const card of cards) {
    const content = card.querySelector(':scope > .callout-content');
    const text = content?.children[0], media = content?.children[1];
    if (!text?.matches('p') || !media?.matches('p') ||
        text.querySelector('.lms-web-mobile-image')) continue;
    const embed = media.firstElementChild;
    // Reading View calls postprocessors before native internal embeds resolve.
    // Recognize image placeholders by their original src; do not wait for img.
    const pendingImage = embed?.matches('.internal-embed') &&
      /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:[?#]|$)/i.test(embed.getAttribute('src') || '');
    if (!embed || !(embed.matches('.image-embed, img') || pendingImage)) continue;
    embed.classList.add('lms-web-mobile-image');
    media.classList.add('lms-web-mobile-image-origin');
    text.prepend(embed);
  }
}

// MarkdownPostProcessor handles Reading View. Live Preview uses a separate,
// idle-in-other-notes CM6 view plugin because post-processors are not
// guaranteed to run on the editor's internally rendered callout DOM.
function lmsHasVtnWeblinkMarker(doc) {
  const iter = doc.iterLines();
  while (!iter.next().done) {
    if (/^> \[!(?:info\] Weblink|lms-web(?:\|pkm-weblink)?\])$/i.test(iter.value.trim())) return true;
  }
  return false;
}
const lmsVtnWeblinkLiveExtension = ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.frame = null;
    this.hasWeblink = lmsHasVtnWeblinkMarker(view.state.doc);
    if (this.hasWeblink) this.schedule();
  }
  schedule() {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (!this.hasWeblink || this.view.destroyed) return;
      lmsFormatVtnWeblinkCallouts(this.view.dom);
      lmsDecorateWebCards(this.view.dom);
      lmsWebMobileLayout(this.view.dom);
    });
  }
  update(update) {
    if (update.docChanged) {
      if (this.hasWeblink) {
        // Only documents already containing a Die Dateiansicht marker need a full recheck
        // (in case that marker has been deleted).
        this.hasWeblink = lmsHasVtnWeblinkMarker(update.state.doc);
      } else {
        // All ordinary notes: inspect ONLY newly changed lines. Never scan
        // a large document on each keystroke and never read DOM geometry.
        const doc = update.state.doc;
        update.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
          if (this.hasWeblink) return;
          const first = doc.lineAt(fromB).number;
          const last = doc.lineAt(toB).number;
          for (let n = first; n <= last; n++) {
            if (/^> \[!(?:info\] Weblink|lms-web(?:\|pkm-weblink)?\])$/i.test(doc.line(n).text.trim())) {
              this.hasWeblink = true;
              break;
            }
          }
        });
      }
    }
    if (this.hasWeblink && (update.docChanged || update.viewportChanged || update.selectionSet)) this.schedule();
  }
  destroy() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
});

// LMS 0.19.120: per-note, floating back-to-top button.
// No CodeMirror transaction, global DOM observer or continuous polling.
// The native scroller (including its cursor/selection) is left untouched.
class LmsNoteGoToTop {
  constructor(plugin) {
    this.plugin = plugin;
    this.items = new Map(); // one instance per Markdown workspace leaf
    this.frame = 0;
    this.retryTimer = 0;
    this.disposed = false;
  }

  start() {
    if (this.disposed) return;
    const workspace = this.plugin.app.workspace;
    this.plugin.registerEvent(workspace.on('layout-change', () => this.scheduleRefresh()));
    this.plugin.registerEvent(workspace.on('active-leaf-change', () => this.scheduleRefresh()));
    this.plugin.registerEvent(workspace.on('file-open', () => this.scheduleRefresh()));
    this.plugin.registerEvent(workspace.on('pkm-suite:note-scroll-request',(view,owner)=>{
      if(owner==='top')return;
      for(const [leaf,item]of this.items)if(leaf.view===view)this.cancelTopScroll(item);
    }));
    this.plugin.registerDomEvent(window, 'resize', () => this.scheduleRefresh());
    this.scheduleRefresh();
  }

  // Obsidian's mode change may finish mounting the new scroller just after
  // layout-change. One deferred retry avoids a document-wide observer.
  scheduleRefresh() {
    if (this.disposed) return;
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.refresh();
      });
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = 0;
      if (!this.disposed) this.refresh();
    }, 110);
  }

  findScroller(view) {
    if (!view?.contentEl) return null;
    // The editor scroller and reading scroller are different DOM elements.
    const mode = typeof view.getMode === 'function' ? view.getMode() : null;
    const selector = mode === 'preview' ? '.markdown-preview-view' : '.cm-scroller';
    const scroller = view.contentEl.querySelector(selector);
    // Do not accidentally attach to an embedded Markdown preview.
    return scroller?.isConnected ? scroller : null;
  }

  refresh() {
    if (this.disposed) return;
    const leaves = this.plugin.app.workspace.getLeavesOfType('markdown');
    const current = new Set();
    for (const leaf of leaves) {
      const view = leaf?.view;
      if (!view?.file || view.file.extension !== 'md' || !view.contentEl?.isConnected) continue;
      current.add(leaf);
      let item = this.items.get(leaf);
      if (item && item.host !== view.contentEl) {
        this.remove(leaf);
        item = null;
      }
      if (!item) {
        item = this.create(leaf, view.contentEl);
        this.items.set(leaf, item);
      }
      const scroller = this.findScroller(view);
      if (item.scroller !== scroller) {
        this.cancelTopScroll(item);
        if (item.scroller) item.scroller.removeEventListener('scroll', item.onScroll);
        item.scroller = scroller;
        if (scroller) scroller.addEventListener('scroll', item.onScroll, { passive: true });
      }
      this.update(item);
    }
    for (const leaf of this.items.keys()) {
      if (!current.has(leaf)) this.remove(leaf);
    }
  }

  create(leaf, host) {
    host.classList.add('lms-go-top-host');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lms-go-top';
    button.title = uiText("ui.go-to-top-of-note");
    button.setAttribute('aria-label', uiText("ui.scroll-to-top-of-note"));
    button.setAttribute('aria-hidden', 'true');
    button.tabIndex = -1;
    // Native icon via an inline, static SVG: no dependency on Obsidian internals.
    // 0.19.128: Faithful to the user drawing: CHEVRON ONLY (no vertical shaft),
    // line weight 1 CSS px (SVG viewBox and rendered dimensions both 36),
    // slight corner rounding on the 54px square, no drop shadow.
    button.innerHTML = '<svg viewBox="0 0 36 36" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 23 L18 9.5 L31.5 23"/></svg>';
    const item = { host, button, scroller: null, visible: false, onScroll: null, topTask: null };
    item.onScroll = () => this.update(item);
    // Prevent mouse-driven focus changes in CodeMirror when clicking the button.
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this.scrollNoteToTop(item);
    });
    host.appendChild(button);
    return item;
  }

  cancelTopScroll(item) {
    const task = item.topTask;
    if (!task) return;
    item.topTask = null;
    if (task.frame) cancelAnimationFrame(task.frame);
    if (task.fallback) clearTimeout(task.fallback);
    if (task.verify) clearTimeout(task.verify);
    task.scroller.removeEventListener('scrollend', task.onScrollEnd);
    for (const eventName of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      task.scroller.removeEventListener(eventName, task.onUserInput);
    }
  }

  scrollNoteToTop(item) {
    const leaf=[...this.items].find(([,candidate])=>candidate===item)?.[0];
    if(leaf)this.plugin.app.workspace.trigger?.('pkm-suite:note-scroll-request',leaf.view,'top');
    this.cancelTopScroll(item);
    const scroller = item.scroller;
    if (!scroller?.isConnected) return;
    const reduceMotion = typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      scroller.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }

    // CodeMirror may interrupt a native smooth scroll while updating its
    // virtual viewport. Correct the endpoint only once scrolling has ended.
    // No cursor change, document dispatch, forced layout or persistent timer.
    const task = { scroller, frame: 0, fallback: 0, verify: 0, onScrollEnd: null, onUserInput: null };
    item.topTask = task;
    let finished = false;
    const finish = () => {
      if (item.topTask !== task || finished) return;
      finished = true;
      if (task.fallback) clearTimeout(task.fallback);
      task.fallback = 0;
      scroller.removeEventListener('scrollend', task.onScrollEnd);
      if (!scroller.isConnected) {
        this.cancelTopScroll(item);
        return;
      }
      // 'instant' overrides any theme-level scroll-behavior: smooth.
      if (scroller.scrollTop > 1) scroller.scrollTo({ top: 0, behavior: 'instant' });
      // Check once more after CodeMirror's next viewport reconciliation.
      task.verify = setTimeout(() => {
        if (item.topTask !== task) return;
        if (scroller.isConnected && scroller.scrollTop > 1) {
          scroller.scrollTo({ top: 0, behavior: 'instant' });
        }
        this.cancelTopScroll(item);
      }, 120);
    };
    task.onScrollEnd = finish;
    // Never fight manual scrolling or editing during the animation.
    task.onUserInput = () => this.cancelTopScroll(item);
    const mobile = scroller.ownerDocument.body.classList.contains('is-mobile');
    if (!mobile) scroller.addEventListener('scrollend', task.onScrollEnd);
    for (const eventName of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      scroller.addEventListener(eventName, task.onUserInput, { passive: true });
    }
    // scrollend is available in current Chromium; timer is a bounded fallback.
    task.fallback = setTimeout(finish, 900);
    if (mobile) {
      // Native Reading/CodeMirror viewport updates can end a WebView smooth
      // scroll early. Animate the one scroller explicitly, without touching
      // selection/focus; cancellation still belongs to the user's next input.
      const start = scroller.scrollTop, began = performance.now();
      const duration = Math.min(650, 280 + Math.sqrt(start) * 4);
      const step = now => {
        task.frame = 0;
        if (item.topTask !== task) return;
        if (!scroller.isConnected) { this.cancelTopScroll(item); return; }
        const progress = Math.min(1, Math.max(0, (now - began) / duration));
        const eased = 1 - Math.pow(1 - progress, 3);
        scroller.scrollTo({ top: start * (1 - eased), behavior: 'instant' });
        if (progress < 1) task.frame = requestAnimationFrame(step);
        else finish();
      };
      task.frame = requestAnimationFrame(step);
    } else scroller.scrollTo({ top: 0, behavior: 'smooth' });
  }

  update(item) {
    const scroller = item.scroller;
    // The button appears only once the user has scrolled a substantial way
    // into a note that is significantly longer than the viewport.
    const visible = Boolean(scroller?.isConnected &&
      scroller.scrollHeight - scroller.clientHeight >= Math.max(450, scroller.clientHeight * 0.75) &&
      scroller.scrollTop >= Math.min(350, scroller.clientHeight * 0.45));
    if (visible === item.visible) return; // no repeated class/style mutations
    item.visible = visible;
    item.button.classList.toggle('is-visible', visible);
    item.button.setAttribute('aria-hidden', String(!visible));
    item.button.tabIndex = visible ? 0 : -1;
  }

  remove(leaf) {
    const item = this.items.get(leaf);
    if (!item) return;
    this.cancelTopScroll(item);
    if (item.scroller) item.scroller.removeEventListener('scroll', item.onScroll);
    item.button.remove();
    item.host.classList.remove('lms-go-top-host');
    this.items.delete(leaf);
  }

  destroy() {
    this.disposed = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = 0;
    for (const leaf of this.items.keys()) this.remove(leaf);
  }
}

// LMS 0.19.149: A filename header on Obsidian's native audio embed.
// Source is the embed's existing path; no vault read, audio replacement, polling,
// audio wrapper reparenting or additional observer. Applied once per rendered
// embed and refreshed on native metadata events (including VN modal editors).
function lmsAudioFilenameFromSource(source) {
  if (typeof source !== 'string') return '';
  let path = source.trim();
  if (!path || /^(?:data|blob):/i.test(path)) return '';
  // Prefer the original Obsidian embed path. HTTP/app/file paths are only a
  // fallback and must not leak query strings, fragments or local vault paths.
  if (/^(?:https?|app|file):/i.test(path)) {
    try { path = new URL(path).pathname; } catch (_) { return ''; }
  }
  path = path.split('#')[0].split('?')[0].split('|')[0].replace(/\\/g, '/');
  try { path = decodeURIComponent(path); } catch (_) { /* keep original */ }
  const filename = path.split('/').pop()?.trim() || '';
  return filename && !/[\u0000-\u001f]/.test(filename) ? filename : '';
}
function lmsAudioEnsureFilename(audio) {
  if (!(audio instanceof HTMLAudioElement) || !audio.controls ||
      !audio.closest('.markdown-source-view, .markdown-reading-view, .markdown-preview-view')) return;
  // Only native embedded files, never arbitrary <audio> elements in note HTML.
  const embed = audio.closest('.audio-embed, .internal-embed[src]');
  if (!embed) return;
  const raw = embed.getAttribute('src') || embed.getAttribute('data-href') ||
              embed.getAttribute('data-src') || audio.getAttribute('src') ||
              audio.querySelector('source[src]')?.getAttribute('src');
  const filename = lmsAudioFilenameFromSource(raw);
  if (!filename) return;
  let header = Array.from(embed.children).find(child =>
    child.classList?.contains('lms-audio-title'));
  if (!header) {
    header = document.createElement('div');
    header.className = 'lms-audio-title';
    header.setAttribute('contenteditable', 'false');
    const iconEl = document.createElement('span');
    iconEl.className = 'lms-audio-title-icon';
    const { setIcon } = require('obsidian');
    setIcon(iconEl, 'music-2');
    const name = document.createElement('span');
    name.className = 'lms-audio-title-filename';
    header.append(iconEl, name);
    // The filename label is presentation only. A click on it must not
    // activate the Markdown source line in Live Preview.
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      header.addEventListener(type, event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
      }, true);
    }
    embed.insertBefore(header, embed.firstChild);
  }
  const name = header.querySelector('.lms-audio-title-filename');
  if (name && name.textContent !== filename) {
    name.textContent = filename;
    name.title = filename;
  }
  embed.classList.add('lms-audio-labeled');
}

// LMS 0.19.148: Persistently visible seek position for native Chromium audio.
// Keep Obsidian's actual HTMLAudioElement controls; only paint a lightweight
// indicator on the native timeline. No playback timer, custom player or DOM
// observer. Native media events update the ratio while audio is in use.
function lmsAudioUpdateSeekIndicator(eventOrAudio) {
  const audio = eventOrAudio instanceof HTMLAudioElement
    ? eventOrAudio : eventOrAudio?.target;
  if (!(audio instanceof HTMLAudioElement) || !audio.controls ||
      !audio.closest('.markdown-source-view, .markdown-reading-view, .markdown-preview-view')) return;
  lmsAudioEnsureFilename(audio);
  const duration = audio.duration;
  if (!Number.isFinite(duration) || duration <= 0) {
    audio.classList.remove('lms-audio-seek-indicator');
    audio.style.removeProperty('--lms-audio-seek-ratio');
    return;
  }
  const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const ratio = Math.max(0, Math.min(1, current / duration)).toFixed(4);
  if (!audio.classList.contains('lms-audio-seek-indicator')) {
    audio.classList.add('lms-audio-seek-indicator');
  }
  if (audio.style.getPropertyValue('--lms-audio-seek-ratio') !== ratio) {
    audio.style.setProperty('--lms-audio-seek-ratio', ratio);
  }
}
function lmsAudioRefreshRendered(root) {
  if (!(root instanceof Element || root instanceof Document)) return;
  if (root instanceof HTMLAudioElement) lmsAudioUpdateSeekIndicator(root);
  root.querySelectorAll?.('audio[controls]').forEach(lmsAudioUpdateSeekIndicator);
}

// Shared implementation; retain each module's native Obsidian API bindings.
const {exclusiveInstall} = require('../asset-ownership.cjs')({TFile,TFolder,Notice});





// LMS 0.19.183: Poster preview follows native property-panel layout changes.
// Keep the thumbnail visible during YouTube startup. Only reveal the native
// iframe when the official IFrame Player API confirms PLAYING (state 1).
// Error and blocked-autoplay states retain a user-operated player fallback.
// No Markdown is changed and no additional plugin is bundled.
// Note: the native renderer may have initiated a network request before a
// MutationObserver can suspend the newly inserted iframe. Do not advertise
// absolute zero pre-click connections.
class LmsYoutubePosterController {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.previews = new Map(); // iframe -> cover and geometry state
    this.played = new WeakSet();
    this.active = false;
    this.pending = 0;
    this.positionPending = 0;
    this.mo = null;
    this.ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.positionSoon()) : null;
    this.onScroll = () => this.positionSoon();
    this.onResize = () => this.positionSoon();
  }
  static layoutRoot(frame) {
    // Properties can be a sibling of the whole editor, outside cm-content.
    // Keep observation local to this note, also in a native leaf inside VN.
    return frame.closest('.view-content') ||
      frame.closest('.markdown-source-view, .markdown-reading-view, .markdown-preview-view') ||
      frame.closest('.modal-content, .cm-editor');
  }
  observeGeometry(frame,info) {
    const root=LmsYoutubePosterController.layoutRoot(frame);
    const previous=info.geometryRoots || [];
    const next=[...new Set([
      frame.closest('.cm-content'),frame.closest('.cm-scroller'),root,
      ...(root?.querySelectorAll('.metadata-container') || [])
    ].filter(Boolean))];
    info.layoutRoot=root;
    info.geometryRoots=next;
    for(const node of next)if(!previous.includes(node))this.ro?.observe(node);
    for(const node of previous)if(!next.includes(node) &&
        ![...this.previews.values()].some(other=>other.geometryRoots?.includes(node)))
      this.ro?.unobserve(node);
  }
  // Return video metadata only when a frame's URL is itself a validated
  // YouTube link, or a precise CM6 source-line association is available.
  // Never infer by searching an unrelated note or matching arbitrary text.
  static videoFor(frame) {
    if (!(frame instanceof HTMLIFrameElement) || !frame.isConnected ||
        !frame.classList.contains('external-embed')) return null;
    // Only Obsidian's native external embeds. Third-party code-block players
    // (including Paste YouTube embed) retain their own rendering and controls.
    const direct = lmsYoutubeUrl(frame.getAttribute('src') || '');
    if (direct) return direct;
    if (!frame.classList.contains('external-embed')) return null;
    const root = frame.closest('.cm-editor');
    const source = frame.closest('.markdown-source-view');
    if (!root || (source && !source.classList.contains('is-live-preview'))) return null;
    let view;
    try {view=EditorView.findFromDOM?.(root);} catch (_) {return null;}
    const doc=view?.state?.doc;
    if (!doc || typeof doc.lineAt !== 'function') return null;
    const at = pos => {
      if (!Number.isInteger(pos) || pos<0 || pos>doc.length) return null;
      try {
        const candidate=lmsYoutubeLineSource(doc.lineAt(pos).text);
        return candidate?.embedded ? candidate : null;
      } catch (_) {return null;}
    };
    try {
      if (typeof view.posAtDOM==='function') {
        const match=at(view.posAtDOM(frame,0));
        if (match) return match;
      }
    } catch (_) { /* CM6 widget may not map directly to a document position. */ }
    if (typeof view.posAtCoords==='function') {
      const r=frame.getBoundingClientRect();
      if (r.width>0 && r.height>0) {
        for (const y of [r.top+2,r.top+Math.min(30,r.height/2),r.bottom-2]) {
          for (const x of [r.left+2,r.left+Math.min(50,r.width/2)]) {
            try {const match=at(view.posAtCoords({x,y}));if(match) return match;}
            catch (_) { /* no guessed position */ }
          }
        }
      }
    }
    // Same fail-closed, unique-widget fallback proven with VN 0.19.177.
    const frames=root.querySelectorAll('iframe.external-embed');
    if (frames.length!==1 || frames[0]!==frame) return null;
    const from=Math.max(0,Math.min(doc.length,view.viewport?.from ?? 0));
    const to=Math.max(from,Math.min(doc.length,view.viewport?.to ?? doc.length));
    const first=doc.lineAt(from).number,last=doc.lineAt(to).number;
    if (last-first>1500) return null;
    let external=0,video=null;
    for(let i=first;i<=last;i++) {
      const raw=doc.line(i).text.trim();
      if(!/^!\[[^\]\n]*\]\(https?:\/\//i.test(raw)) continue;
      external++;
      const parsed=lmsYoutubeLineSource(raw);
      if(parsed?.embedded) video=parsed;
      if(external>1) return null;
    }
    return external===1 ? video : null;
  }
  static playUrl(video) {
    // Canonical and strictly validated 11-character video id, never raw HTML
    // or a URL copied from the note. Playback requires the user's click.
    const url=new URL('https://www.youtube.com/embed/'+video.id);
    url.searchParams.set('autoplay','1');
    url.searchParams.set('playsinline','1');
    url.searchParams.set('rel','0');
    if(video.start>0)url.searchParams.set('start',String(video.start));
    return url.href;
  }
  scrollPoster(frame,event) {
    // The cover is portaled outside the note's native scroll ancestry. Route
    // only its wheel input back to that note; never cover/intercept a player.
    if (event.ctrlKey || event.defaultPrevented || !frame.isConnected ||
        !this.previews.has(frame) || (!event.deltaX && !event.deltaY)) return;
    const root=LmsYoutubePosterController.layoutRoot(frame);
    if (!root) return;
    let target=null,nearest=null;
    const horizontal=event.shiftKey && !event.deltaX;
    const dx=horizontal?event.deltaY:event.deltaX,dy=horizontal?0:event.deltaY;
    for (let node=frame.parentElement;node;node=node.parentElement) {
      const style=getComputedStyle(node),x=/^(auto|scroll|overlay)$/.test(style.overflowX),
        y=/^(auto|scroll|overlay)$/.test(style.overflowY);
      if (x || y) {
        nearest ||= node;
        if ((x && (dx<0?node.scrollLeft>0:dx>0 && node.scrollLeft<node.scrollWidth-node.clientWidth)) ||
            (y && (dy<0?node.scrollTop>0:dy>0 && node.scrollTop<node.scrollHeight-node.clientHeight))) {
          target=node;break;
        }
      }
      if (node===root) break;
    }
    if (!nearest) return;
    event.preventDefault();event.stopPropagation();
    // Notify existing note input listeners (TOC/Top animation cancellation).
    // Synthetic wheel events have no native default scroll, so move once below.
    const routed=new WheelEvent('wheel',{bubbles:true,cancelable:true,
      deltaX:event.deltaX,deltaY:event.deltaY,deltaZ:event.deltaZ,deltaMode:event.deltaMode,
      shiftKey:event.shiftKey,altKey:event.altKey,metaKey:event.metaKey});
    (target || nearest).dispatchEvent(routed);
    if (!target || routed.defaultPrevented) return;
    const line=event.deltaMode===WheelEvent.DOM_DELTA_LINE,
      page=event.deltaMode===WheelEvent.DOM_DELTA_PAGE;
    target.scrollBy({left:dx*(line?16:page?target.clientWidth:1),
      top:dy*(line?16:page?target.clientHeight:1),behavior:'auto'});
    this.positionSoon();
  }
  makePoster(frame,video) {
    if(this.previews.has(frame) || this.played.has(frame)) return;
    const originalSrc=frame.getAttribute('src');
    if(!originalSrc || originalSrc==='about:blank') return;
    const button=document.createElement('button');
    button.type='button';
    button.className='lms-youtube-poster';
    button.setAttribute('aria-label',uiText("ui.play-youtube-video"));
    button.setAttribute('title',uiText("ui.play-youtube-video"));
    const img=document.createElement('img');
    img.className='lms-youtube-poster-image';
    img.alt=uiText("ui.youtube-preview-image");
    img.decoding='async';
    img.loading='eager';
    img.draggable=false;
    // The standard poster is available for more videos than the optional
    // maxres/sd variants. The play button also works without a thumbnail.
    img.addEventListener('load',()=>{
      if(img.naturalWidth<300)button.classList.add('lms-youtube-poster-noimage');
    });
    img.addEventListener('error',()=>button.classList.add('lms-youtube-poster-noimage'));
    img.src=`https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
    const play=document.createElement('span');
    play.className='lms-youtube-poster-play';
    play.setAttribute('aria-hidden','true');
    play.textContent='▶';
    button.append(img,play);
    const activation=event=>{
      event.preventDefault();event.stopPropagation();
      if(!frame.isConnected)return;
      const info=this.previews.get(frame);
      if(!info)return;
      // The player stays inside its iframe. Expose its controls even if
      // the browser blocks autoplay after the click.
      this.played.add(frame);
      const currentAllow=frame.getAttribute('allow') || '';
      frame.setAttribute('allow', [...new Set((currentAllow+'; autoplay; encrypted-media; picture-in-picture; fullscreen').split(';').map(s=>s.trim()).filter(Boolean))].join('; '));
      frame.setAttribute('src',LmsYoutubePosterController.playUrl(video));
      this.removePoster(frame);
    };
    button.addEventListener('click',activation);
    const wheel=event=>this.scrollPoster(frame,event);
    button.addEventListener('wheel',wheel,{passive:false});
    // Mount in the *same* modal stacking context as the iframe. Portals in
    // document.body can fall behind VN modals after their transition completes.
    // Never mutate the native frame before clicking: this prevents the empty
    // about:blank frame when CodeMirror/Obsidian rerenders the embed.
    const host=frame.closest('.modal') || document.body;
    const isModalHost=host!==document.body;
    // Respect VN's native positioning; only supply a containing block if
    // the host unexpectedly uses position:static.
    const changedHostPosition=isModalHost && getComputedStyle(host).position==='static';
    const originalHostPosition=changedHostPosition?host.style.position:null;
    if(changedHostPosition)host.style.position='relative';
    button.style.position=isModalHost?'absolute':'fixed';
    host.appendChild(button);
    // Follow the rendered Markdown block's geometry, not merely the video's
    // width/height. Backspace above the embed can move the iframe while its
    // dimensions stay identical. A frame-only ResizeObserver misses that.
    // CodeMirror owns these nodes: observe them but never reparent or replace
    // its iframe (unlike a custom Markdown code-block renderer).
    this.previews.set(frame,{button,video,host,isModalHost,changedHostPosition,originalHostPosition,geometryRoots:[],wheel});
    this.ro?.observe(frame);
    this.observeGeometry(frame,this.previews.get(frame));
    this.positionPoster(frame,this.previews.get(frame));
  }
  removePoster(frame) {
    const info=this.previews.get(frame);
    if(!info)return;
    this.ro?.unobserve(frame);
    info.button.removeEventListener('wheel',info.wheel);
    info.button.remove();
    this.previews.delete(frame);
    // Geometry roots may be shared by several previews in one note.
    for(const root of info.geometryRoots || []) {
      if(![...this.previews.values()].some(other=>other.geometryRoots?.includes(root)))
        this.ro?.unobserve(root);
    }
    if(info.changedHostPosition && !info.host.querySelector('.lms-youtube-poster'))
      info.host.style.position=info.originalHostPosition;
  }
  positionPoster(frame,info) {
    if(!frame.isConnected || !info.button.isConnected)return;
    const r=frame.getBoundingClientRect();
    let left=Math.max(0,r.left),top=Math.max(0,r.top);
    let right=Math.min(window.innerWidth,r.right),bottom=Math.min(window.innerHeight,r.bottom);
    const clip=frame.closest('.cm-scroller, .markdown-preview-view, .markdown-reading-view, .modal-content');
    if(clip) {
      const c=clip.getBoundingClientRect();
      left=Math.max(left,c.left);top=Math.max(top,c.top);
      right=Math.min(right,c.right);bottom=Math.min(bottom,c.bottom);
    }
    const modal=frame.closest('.modal');
    if(modal) {
      const m=modal.getBoundingClientRect();
      left=Math.max(left,m.left);top=Math.max(top,m.top);
      right=Math.min(right,m.right);bottom=Math.min(bottom,m.bottom);
    }
    const button=info.button;
    if(r.width<2 || r.height<2 || right-left<3 || bottom-top<3) {
      button.style.display='none';return;
    }
    const hostRect=info.isModalHost?info.host.getBoundingClientRect():null;
    // Account for any modal animation scale: CSS coordinates and the
    // viewport's getBoundingClientRect() are in different spaces then.
    const scaleX=hostRect && info.host.offsetWidth ? hostRect.width/info.host.offsetWidth : 1;
    const scaleY=hostRect && info.host.offsetHeight ? hostRect.height/info.host.offsetHeight : 1;
    const sx=scaleX>0?scaleX:1,sy=scaleY>0?scaleY:1;
    button.style.display='flex';
    button.style.left=`${info.isModalHost?(r.left-hostRect.left-info.host.clientLeft*sx)/sx:r.left}px`;
    button.style.top=`${info.isModalHost?(r.top-hostRect.top-info.host.clientTop*sy)/sy:r.top}px`;
    button.style.width=`${r.width/sx}px`;
    button.style.height=`${r.height/sy}px`;
    // clip-path clips both pixels and hit-testing in obscured scroll regions.
    const insetTop=Math.max(0,top-r.top),insetRight=Math.max(0,r.right-right);
    const insetBottom=Math.max(0,r.bottom-bottom),insetLeft=Math.max(0,left-r.left);
    button.style.clipPath=`inset(${insetTop/sy}px ${insetRight/sx}px ${insetBottom/sy}px ${insetLeft/sx}px)`;
  }
  positionSoon() {
    if(!this.active || this.positionPending)return;
    this.positionPending=requestAnimationFrame(()=>{
      this.positionPending=0;
      for(const [frame,info] of this.previews)this.positionPoster(frame,info);
    });
  }
  schedule() {
    if(!this.active || this.pending)return;
    this.pending=requestAnimationFrame(()=>{
      this.pending=0;
      if(this.active)this.sync();
    });
  }
  sync() {
    for(const [frame,info] of [...this.previews.entries()]) {
      // If the source line is edited or removed while CM6 still retains the
      // iframe briefly, the old cover must never survive as an orphan.
      const current=frame.isConnected
        ? LmsYoutubePosterController.videoFor(frame) : null;
      if(!frame.isConnected || !LmsYoutubeSizingController.renderedIframe(frame) ||
         (!current || current.id!==info.video.id || current.start!==info.video.start))
        this.removePoster(frame);
      else this.observeGeometry(frame,info);
    }
    for(const frame of document.querySelectorAll('iframe')) {
      if(this.played.has(frame) || this.previews.has(frame))continue;
      if(!LmsYoutubeSizingController.renderedIframe(frame))continue;
      const video=LmsYoutubePosterController.videoFor(frame);
      if(video)this.makePoster(frame,video);
    }
    this.positionSoon();
  }
  refresh() {
    if(!this.getSettings().youtubePosterEnabled) {this.stop();return;}
    if(!this.active) {
      this.active=true;
      this.mo=new MutationObserver(changes=>{
        for(const change of changes) {
          const parent=change.target.nodeType===1 ? change.target : change.target.parentElement;
          // Portal positioning writes style attributes itself. Never feed
          // these back into another layout pass or a permanent RAF loop.
          if(parent?.closest?.('.lms-youtube-poster'))continue;
          const nodes=change.type==='childList'
            ? [...change.addedNodes,...change.removedNodes] : [];
          if(nodes.length && nodes.every(node=>node.nodeType===1 &&
              node.matches?.('.lms-youtube-poster')))continue;
          if(change.type==='attributes' && change.attributeName==='src') {this.schedule();return;}
          // A switch back from Source Mode must discover the preview even
          // after the last cover (and its saved layout root) was removed.
          if(change.type==='attributes' &&
              parent?.matches?.('.markdown-source-view, .markdown-reading-view, .markdown-preview-view, .cm-editor') &&
              parent.querySelector('iframe.external-embed')) {this.schedule();return;}
          // Native property expand/collapse changes class/style outside
          // CodeMirror. ResizeObserver on metadata tracks animated heights;
          // this also discovers property panels inserted after the preview.
          const inNote=[...this.previews.entries()].some(([frame,info])=>
            info.layoutRoot?.contains(parent) || parent?.contains?.(frame));
          if(inNote) {this.schedule();return;}
          // A CM6 transaction can change text or remove preceding rows without
          // resizing the iframe or replacing it. Its portal cover must then
          // be repositioned in the same rendering cycle. Observe only editor
          // mutations; unrelated text in the app needs no layout work.
          if(parent?.closest?.('.cm-editor')) {this.schedule();return;}
          if(change.type!=='childList')continue;
          for(const node of [...change.addedNodes,...change.removedNodes]) {
            if(node.nodeType!==1)continue;
            if(node.matches?.('iframe, .cm-editor, .markdown-preview-view') ||
                node.querySelector?.('iframe')) {this.schedule();return;}
          }
        }
      });
      this.mo.observe(document.body,{childList:true,subtree:true,characterData:true,
        attributes:true,attributeFilter:['src','class','style','hidden','open']});
      window.addEventListener('scroll',this.onScroll,true);
      window.addEventListener('resize',this.onResize,{passive:true});
    }
    this.schedule();
  }
  stop() {
    this.active=false;
    if(this.pending)cancelAnimationFrame(this.pending);
    if(this.positionPending)cancelAnimationFrame(this.positionPending);
    this.pending=0;this.positionPending=0;
    this.mo?.disconnect();this.mo=null;
    window.removeEventListener('scroll',this.onScroll,true);
    window.removeEventListener('resize',this.onResize);
    for(const frame of [...this.previews.keys()])this.removePoster(frame);
    this.ro?.disconnect();
  }
  destroy(){this.stop();}
}

// LMS 0.19.176: Native YouTube embeds in Obsidian Markdown views and in
// VN's independent CodeMirror modal. Unlike 0.19.172, neither rendering
// context nor width measurement depends on the usual MarkdownView wrapper
// or the potentially fixed-width .cm-content text column. Preserve player,
// controls, URL, underlying Markdown, and unrelated iframe styles.
class LmsYoutubeSizingController {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.frames = new Map(); // iframe -> original inline CSS values
    this.roots = new Set();
    this.pending = 0;
    this.active = false;
    this.mutationObserver = null;
    this.resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => this.schedule()) : null;
    this.windowResize = () => this.schedule();
    this.lastModalCapture = null; // only technical, sanitized in-memory snapshot
  }
  // 0.19.176: Obsidian 1.15.1/VN can create iframe.external-embed as a
  // direct child of cm-content with a src that is not accepted by the strict
  // *input-link* parser. That parser remains strict for user-provided URLs;
  // rendered-player recognition is a separate, read-only operation.
  static iframeOriginKind(frame) {
    const raw = frame.getAttribute('src');
    if (!raw) return 'missing';
    try {
      const url = new URL(raw, document.baseURI);
      const host = url.hostname.toLowerCase();
      if (['youtube.com','www.youtube.com','m.youtube.com',
        'www.youtube-nocookie.com','youtube-nocookie.com','music.youtube.com',
        'youtu.be','www.youtu.be'].includes(host)) return 'youtube-host';
      if (['about:','blob:','data:','app:','obsidian:'].includes(url.protocol))
        return 'local-or-opaque';
      // Another known video provider is not a YouTube embed, even when an
      // unrelated YouTube Markdown line happens to share the editor viewport.
      // The rest of the hostnames require positive backing-source proof.
      if (['vimeo.com','dailymotion.com','twitch.tv','tiktok.com','facebook.com',
          'instagram.com','twitchcdn.net'].some(base => host === base || host.endsWith('.'+base)))
        return 'other-video-host';
      return 'other-host';
    } catch (_) { return 'unparseable'; }
  }
  static backingSourceMatch(frame) {
    const root = frame.closest('.cm-editor');
    if (!root || !frame.classList.contains('external-embed')) return '';
    const source = root.closest('.markdown-source-view');
    if (source && !source.classList.contains('is-live-preview')) return '';
    let view;
    try {view = EditorView.findFromDOM?.(root);} catch (_) {return '';}
    const doc = view?.state?.doc;
    if (!doc || typeof doc.lineAt !== 'function') return '';
    const isVideoAt = pos => {
      if (!Number.isInteger(pos) || pos < 0 || pos > doc.length) return false;
      try {return Boolean(lmsYoutubeLineSource(doc.lineAt(pos).text)?.embedded);}
      catch (_) {return false;}
    };
    // First associate the frame with its actual CM6 position. A native
    // iframe widget can occupy a much taller visual block than its line.
    try {
      if (typeof view.posAtDOM === 'function' && isVideoAt(view.posAtDOM(frame,0)))
        return 'markdown-position';
    } catch (_) { /* CM6 may not expose the widget as a text position. */ }
    if (typeof view.posAtCoords === 'function') {
      const r = frame.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        for (const y of [r.top+2,r.top+Math.min(30,r.height/2),r.bottom-2]) {
          for (const x of [r.left+2,r.left+Math.min(50,r.width/2)]) {
            try {
              if (isVideoAt(view.posAtCoords({x,y}))) return 'markdown-coordinates';
            } catch (_) { /* No guessed mapping on an invalid coordinate. */ }
          }
        }
      }
    }
    // Last resort for virtual CM6 widgets with no coordinate mapping: a
    // *single* native external iframe backed by exactly one visible remote
    // Markdown embed, which is a validated YouTube source line. Do not infer
    // by merely finding some unrelated YouTube link in the document.
    const externalFrames = root.querySelectorAll('iframe.external-embed');
    if (externalFrames.length !== 1 || externalFrames[0] !== frame) return '';
    const from = Math.max(0,Math.min(doc.length,view.viewport?.from ?? 0));
    const to = Math.max(from,Math.min(doc.length,view.viewport?.to ?? doc.length));
    const first = doc.lineAt(from).number, last = doc.lineAt(to).number;
    if (last-first > 1500) return ''; // avoid scanning huge editor viewports
    let externalCount = 0, youtubeCount = 0;
    for (let i=first; i<=last; i++) {
      const raw = doc.line(i).text.trim();
      if (!/^!\[[^\]\n]*\]\(https?:\/\//i.test(raw)) continue;
      externalCount++;
      if (lmsYoutubeLineSource(raw)?.embedded) youtubeCount++;
      if (externalCount > 1) return '';
    }
    return externalCount === 1 && youtubeCount === 1 ? 'markdown-unique' : '';
  }
  static recognition(frame) {
    if (!(frame instanceof HTMLIFrameElement) || !frame.isConnected) return '';
    if (lmsYoutubeUrl(frame.getAttribute('src') || '')) return 'validated-url';
    const kind = LmsYoutubeSizingController.iframeOriginKind(frame);
    if (kind === 'youtube-host') return 'youtube-host';
    if (kind === 'other-video-host') return '';
    // 0.19.177: Obsidian 1.15.1 embeds can expose an external-embed iframe
    // whose *rendered src* is on a different host from the backing Markdown
    // YouTube URL (verified in the user's open-VN-modal diagnostics). 0.19.176
    // rejected `other-host` here BEFORE consulting its source document, so
    // the valid 600x350 player was never resized. Do not trust the frame's
    // non-YouTube hostname by itself; only a positive, unambiguous connection
    // to a valid YouTube Markdown embed in this exact CodeMirror editor may
    // authorize the resize. An unrelated iframe remains unchanged.
    return LmsYoutubeSizingController.backingSourceMatch(frame);
  }
  static frameScope(frame) {
    if (!(frame instanceof HTMLIFrameElement) || !frame.isConnected)
      return 'Kein verbundenes iframe';
    if (!LmsYoutubeSizingController.recognition(frame))
      return 'Kein bestätigter YouTube-Player';
    // Source Mode must not be changed; only rendered video blocks.
    const source = frame.closest('.markdown-source-view');
    if (source && !source.classList.contains('is-live-preview') &&
        !(frame.closest('.modal .cm-editor') && frame.closest('.cm-embed-block, .markdown-rendered')))
      return 'Source Mode';
    if (source) return 'Live Preview';
    if (frame.closest('.markdown-reading-view, .markdown-preview-view'))
      return 'Leseansicht';
    if (frame.closest('.modal .cm-editor')) return 'Notizfenster';
    if (frame.closest('.cm-editor .cm-content') &&
        frame.closest('.cm-embed-block, .markdown-rendered'))
      return 'CodeMirror-Einbettung';
    if (frame.closest('.modal .markdown-rendered, .modal .markdown-preview-section'))
      return 'Modal-Vorschau';
    return 'Kein erkannter Notizkontext';
  }
  static renderedIframe(frame) {
    return ['Live Preview','Leseansicht','Notizfenster','CodeMirror-Einbettung',
      'Modal-Vorschau'].includes(LmsYoutubeSizingController.frameScope(frame));
  }
  static viewport(frame) {
    // .cm-content and .markdown-preview-sizer may have readable-line-length
    // max-width: DO NOT use them as the available width. The user explicitly
    // chose editor width, i.e. the real scrollable display surface.
    return frame.closest('.cm-scroller') ||
      frame.closest('.markdown-preview-view') ||
      frame.closest('.markdown-reading-view') ||
      frame.closest('.modal-content');
  }
  static availableWidth(frame, viewport) {
    if (!viewport || !viewport.isConnected) return 0;
    const container = viewport.getBoundingClientRect();
    const video = frame.getBoundingClientRect();
    if (container.width < 1 || video.width < 1 ||
        !Number.isFinite(video.left) || video.left >= container.right) return 0;
    const css = getComputedStyle(viewport);
    const rightPad = parseFloat(css.paddingRight) || 0;
    // Account for a visible scrollbar (offsetWidth includes it, clientWidth
    // does not). Use viewport coordinates consistently with scaled layouts.
    const scrollbar = viewport.offsetWidth > 0
      ? Math.max(0, viewport.offsetWidth - viewport.clientWidth -
          (parseFloat(css.borderRightWidth) || 0) -
          (parseFloat(css.borderLeftWidth) || 0))
      : 0;
    const scale = viewport.offsetWidth > 0
      ? container.width / viewport.offsetWidth : 1;
    const available = container.right - video.left - (rightPad + scrollbar) * scale;
    return Math.max(0, Math.floor(available));
  }
  // LMS 0.19.178: Fluid width follows the actual note column. In VN's
  // Live Preview, .cm-scroller can be 1448px wide while .cm-content is
  // only 1100px. The old viewport-only calculation sized an iframe to
  // 1234px and let it overflow the note column. Fixed mode is unchanged.
  static noteColumn(frame) {
    return frame.closest('.cm-content, .markdown-preview-sizer');
  }
  static noteColumnAvailableWidth(frame, column) {
    if (!column || !column.isConnected) return 0;
    const r = column.getBoundingClientRect();
    const video = frame.getBoundingClientRect();
    if (r.width < 1 || !Number.isFinite(video.left) ||
        video.left >= r.right) return 0;
    const css = getComputedStyle(column);
    const rightPad = parseFloat(css.paddingRight) || 0;
    const scale = column.offsetWidth > 0 ? r.width / column.offsetWidth : 1;
    return Math.max(0, Math.floor(r.right - video.left - rightPad * scale));
  }
  static cssSnapshot(frame) {
    const props = ['width','height','max-width','min-width','aspect-ratio','display'];
    return Object.fromEntries(props.map(name => [name, [
      frame.style.getPropertyValue(name), frame.style.getPropertyPriority(name)
    ]]));
  }
  reset(frame, previous) {
    if (!frame || !previous) return;
    for (const [name,[value,priority]] of Object.entries(previous)) {
      if (value) frame.style.setProperty(name,value,priority);
      else frame.style.removeProperty(name);
    }
    frame.classList.remove('lms-youtube-resized');
    frame.style.removeProperty('--lms-youtube-render-width');
    frame.style.removeProperty('--lms-youtube-render-height');
  }
  sync() {
    // Capture before a modal vanishes; do not overwrite with the empty
    // document after a modal closes.
    this.captureModalSnapshot();
    const settings = this.getSettings();
    const mode = lmsYoutubeSizingMode(settings.youtubeWidthMode);
    if (mode === 'native') return;
    const seen = new Set();
    const nextRoots = new Set();
    for (const frame of document.querySelectorAll('iframe')) {
      if (!LmsYoutubeSizingController.renderedIframe(frame)) continue;
      const viewport = LmsYoutubeSizingController.viewport(frame);
      if (!viewport) continue;
      const available = LmsYoutubeSizingController.availableWidth(frame, viewport);
      if (available < 1) continue;
      const column = mode === 'fluid'
        ? LmsYoutubeSizingController.noteColumn(frame) : null;
      const columnAvailable = column
        ? LmsYoutubeSizingController.noteColumnAvailableWidth(frame, column) : 0;
      const width = mode === 'fixed'
        ? Math.min(available, lmsYoutubeSizingWidth(settings.youtubeFixedWidth))
        : (columnAvailable > 0 ? Math.min(available, columnAvailable) : available);
      const renderedWidth = `${width}px`;
      const renderedHeight = `${Math.round(width * 9 / 16)}px`;
      if (!this.frames.has(frame)) this.frames.set(frame,LmsYoutubeSizingController.cssSnapshot(frame));
      // Inline !important beats fixed dimensions supplied by Obsidian, a
      // theme or the VN modal. Do not replace iframe or reset playback state.
      if (frame.style.getPropertyValue('width') !== renderedWidth ||
          frame.style.getPropertyPriority('width') !== 'important')
        frame.style.setProperty('width', renderedWidth, 'important');
      if (frame.style.getPropertyValue('height') !== renderedHeight ||
          frame.style.getPropertyPriority('height') !== 'important')
        frame.style.setProperty('height', renderedHeight, 'important');
      if (frame.style.getPropertyValue('max-width') !== 'none' ||
          frame.style.getPropertyPriority('max-width') !== 'important')
        frame.style.setProperty('max-width', 'none', 'important');
      frame.style.setProperty('min-width', '0px', 'important');
      frame.style.setProperty('aspect-ratio','16 / 9','important');
      frame.style.setProperty('display','block','important');
      frame.classList.add('lms-youtube-resized');
      seen.add(frame);
      nextRoots.add(viewport);
      if (column) nextRoots.add(column); // React to readable-line-width changes.
    }
    for (const [frame,previous] of this.frames) {
      if (!seen.has(frame)) { this.reset(frame,previous);this.frames.delete(frame); }
    }
    if (this.resizeObserver) {
      for (const oldRoot of this.roots) if (!nextRoots.has(oldRoot))
        this.resizeObserver.unobserve(oldRoot);
      for (const root of nextRoots) if (!this.roots.has(root))
        this.resizeObserver.observe(root);
    }
    this.roots = nextRoots;
  }
  schedule() {
    if (!this.active || this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      if (this.active) this.sync();
    });
  }
  refresh() {
    const mode = lmsYoutubeSizingMode(this.getSettings().youtubeWidthMode);
    if (mode === 'native') {this.stop();return;}
    if (!this.active) {
      this.active = true;
      this.mutationObserver = new MutationObserver(mutations => {
        for (const record of mutations) {
          if (record.type === 'attributes') {this.schedule();return;}
          for (const node of [...record.addedNodes,...record.removedNodes]) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.('iframe, .cm-embed-block, .external-embed, .markdown-embed') ||
                node.querySelector?.('iframe, .cm-embed-block, .external-embed, .markdown-embed')) {
              this.schedule();return;
            }
          }
        }
      });
      this.mutationObserver.observe(document.body, {
        childList:true,subtree:true,attributes:true,attributeFilter:['src']
      });
      window.addEventListener('resize',this.windowResize,{passive:true});
    }
    this.schedule();
  }
  stop() {
    this.active = false;
    if (this.pending) cancelAnimationFrame(this.pending);
    this.pending = 0;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    window.removeEventListener('resize',this.windowResize);
    this.resizeObserver?.disconnect();
    this.roots.clear();
    for (const [frame,previous] of this.frames) this.reset(frame,previous);
    this.frames.clear();
  }
  // 0.19.175: VN modals cannot leave a command palette open. Capture technical
  // layout facts WHILE the modal is present and keep a sanitized in-memory
  // snapshot after it closes. No note text, file paths, iframe URLs or IDs.
  captureModalSnapshot() {
    const describe = element => {
      if (!element?.tagName) return '-';
      const classes = [...(element.classList || [])].filter(name =>
        /^(?:cm-[a-z0-9_-]+|markdown-[a-z0-9_-]+|is-live-preview|modal|modal-content|external-embed|internal-embed|view-content|lms-youtube-resized)$/i.test(name)).slice(0,5);
      return element.tagName.toLowerCase() + (classes.length ? '.' + classes.join('.') : '');
    };
    const rect = element => {
      if (!element?.getBoundingClientRect) return '-';
      const r = element.getBoundingClientRect();
      return `${Math.round(r.width)}×${Math.round(r.height)} @ ${Math.round(r.left)},${Math.round(r.top)}`;
    };
    // Target only visible rendered note editors, not the settings dialog or
    // this diagnostic dialog. Avoid reading textContent/innerHTML at any point.
    const modals = [...document.querySelectorAll('.modal')].filter(modal =>
      modal.getClientRects().length &&
      modal.querySelector('.cm-editor, .markdown-preview-view, .markdown-reading-view'));
    if (!modals.length) return false;
    const scored = modals.map(modal => {
      const frames = [...modal.querySelectorAll('iframe')];
      const youtube = frames.filter(frame => LmsYoutubeSizingController.renderedIframe(frame));
      const embeds = [...modal.querySelectorAll('.cm-embed-block, .external-embed, .internal-embed, .markdown-embed')];
      const webviews = modal.querySelectorAll('webview').length;
      const videos = modal.querySelectorAll('video').length;
      return {modal,frames,youtube,embeds,webviews,videos};
    }).sort((a,b) => (b.youtube.length-a.youtube.length) || (b.embeds.length-a.embeds.length));
    const best = scored[0];
    const setting = this.getSettings();
    const lines = [
      'PKM Suite · YouTube-Aufnahme im Notizfenster',
      `Zeitpunkt: ${new Date().toLocaleString('de-AT')}`,
      `Modus: ${lmsYoutubeSizingMode(setting.youtubeWidthMode)}, feste Breite: ${lmsYoutubeSizingWidth(setting.youtubeFixedWidth)} px`,
      `Größensteuerung aktiv: ${this.active}`,
      `Sichtbare Notizmodals: ${modals.length}`,
      `Modal: ${rect(best.modal)}`,
      `iframe im Modal: ${best.frames.length}; davon YouTube erkannt: ${best.youtube.length}`,
      `Embed-Blöcke: ${best.embeds.length}; webview: ${best.webviews}; video: ${best.videos}`
    ];
    // Include geometry even if no URL was recognized. This distinguishes an
    // incorrect URL validator from a genuinely missing iframe.
    for (const [index,frame] of best.frames.slice(0,4).entries()) {
      const evidence = LmsYoutubeSizingController.recognition(frame);
      const recognized = LmsYoutubeSizingController.renderedIframe(frame);
      const viewport = LmsYoutubeSizingController.viewport(frame);
      const chain=[];
      for(let el=frame,n=0;el && n<8;el=el.parentElement,n++) chain.push(describe(el));
      lines.push(`iframe ${index+1}: YouTube erkannt=${recognized}; Kontext=${recognized ? LmsYoutubeSizingController.frameScope(frame) : 'nicht als YouTube erkannt'}; Zuordnung=${evidence || '-'}; src-Typ=${LmsYoutubeSizingController.iframeOriginKind(frame)}`);
      if (!recognized && frame.classList.contains('external-embed')) {
        const cmRoot = frame.closest('.cm-editor');
        let cmView=null;
        try {cmView=cmRoot && EditorView.findFromDOM?.(cmRoot);} catch (_) { /* diagnostic only */ }
        lines.push(`  Quellprüfung: CodeMirror-View=${Boolean(cmView)}; Dokument=${Boolean(cmView?.state?.doc)}; src-external-embed=true`);
      }
      lines.push(`  Position/Größe: ${rect(frame)}; CSS Breite=${getComputedStyle(frame).width}; Inline-Breite=${frame.style.getPropertyValue('width') || '-'}`);
      lines.push(`  Elternteil: ${describe(frame.parentElement)} ${rect(frame.parentElement)}`);
      lines.push(`  Viewport: ${describe(viewport)} ${rect(viewport)}; freie Breite=${LmsYoutubeSizingController.availableWidth(frame,viewport)} px`);
      const noteColumn = LmsYoutubeSizingController.noteColumn(frame);
      if (noteColumn) lines.push(`  Notizspalte: ${describe(noteColumn)} ${rect(noteColumn)}; freie Breite=${LmsYoutubeSizingController.noteColumnAvailableWidth(frame,noteColumn)} px`);
      lines.push(`  DOM-Hierarchie: ${chain.join(' > ')}`);
    }
    if (!best.frames.length) {
      // Structural evidence without content or attributes: useful for media
      // widgets which Obsidian may render without an exposed iframe.
      for(const [index,embed] of best.embeds.slice(0,3).entries()) {
        const children=[...embed.children].slice(0,5).map(describe);
        lines.push(`Embed-Block ${index+1}: ${describe(embed)} ${rect(embed)}; direkte Kindtypen: ${children.join(', ') || '-'}`);
      }
    }
    lines.push('Datenschutz: keine URLs, Video-IDs, Dateinamen oder Notizinhalte erfasst.');
    // Prefer a positive YouTube observation over a later unrelated editor.
    // On a newly opened modal without YouTube, still retain the fresh DOM
    // evidence if no earlier positive recording exists.
    if (best.youtube.length || !this.lastModalCapture?.hasYoutube) {
      this.lastModalCapture = {text:lines.join('\n'),hasYoutube:best.youtube.length>0};
    }
    return true;
  }
  diagnosticReport() {
    const settings = this.getSettings();
    const fmt = r => r ? `${Math.round(r.width)}×${Math.round(r.height)} @ ${Math.round(r.left)},${Math.round(r.top)}` : '-';
    const label = el => {
      if (!el || !el.tagName) return '-';
      const classes = [...(el.classList || [])]
        .filter(v => /^[a-zA-Z0-9_-]{1,45}$/.test(v)).slice(0,5);
      return el.tagName.toLowerCase() + (classes.length ? '.' + classes.join('.') : '');
    };
    const lines = [
      'PKM Suite · YouTube-Diagnose',
      `Modus: ${lmsYoutubeSizingMode(settings.youtubeWidthMode)}, feste Breite: ${lmsYoutubeSizingWidth(settings.youtubeFixedWidth)} px`,
      `Root-Klassen: fluid=${document.documentElement.classList.contains('lms-youtube-size-fluid')}, fixed=${document.documentElement.classList.contains('lms-youtube-size-fixed')}`,
      `Sizing-Controller aktiv: ${this.active}, erkannte/angepasste Frames: ${this.frames.size}`,
      `iframe-Elemente gesamt: ${document.querySelectorAll('iframe').length}`,
      `YouTube-iframes gesamt: ${[...document.querySelectorAll('iframe')].filter(f=>LmsYoutubeSizingController.recognition(f)).length}`,
      'Hinweis: keine URLs, Video-IDs, Dateinamen oder Notizinhalte im Bericht.'
    ];
    for (const [i,frame] of [...document.querySelectorAll('iframe')].entries()) {
      if (!LmsYoutubeSizingController.recognition(frame)) continue;
      const viewport=LmsYoutubeSizingController.viewport(frame);
      const parent=frame.parentElement;
      const rect=frame.getBoundingClientRect();
      const style=getComputedStyle(frame);
      const chain=[];
      for(let cur=frame,n=0;cur&&n<7;cur=cur.parentElement,n++) chain.push(label(cur));
      lines.push(`\nYouTube-iframe ${i+1}:`);
      lines.push(`  Kontext: ${LmsYoutubeSizingController.frameScope(frame)}; Zuordnung: ${LmsYoutubeSizingController.recognition(frame)}; src-Typ: ${LmsYoutubeSizingController.iframeOriginKind(frame)}`);
      lines.push(`  iframe: ${fmt(rect)}, computed: ${style.width}/${style.height}, CSS inline: ${frame.style.getPropertyValue('width') || '-'} (${frame.style.getPropertyPriority('width') || 'normal'})`);
      lines.push(`  Elternteil: ${label(parent)} ${fmt(parent?.getBoundingClientRect())}, overflow=${parent ? getComputedStyle(parent).overflow : '-'}`);
      lines.push(`  Viewport: ${label(viewport)} ${fmt(viewport?.getBoundingClientRect())}, freie Breite=${LmsYoutubeSizingController.availableWidth(frame,viewport)} px`);
      lines.push(`  DOM-Hierarchie: ${chain.join(' > ')}`);
    }
    if (![...document.querySelectorAll('iframe')].some(f=>LmsYoutubeSizingController.recognition(f)))
      lines.push('Keine YouTube-iframe-Elemente im aktuellen DOM gefunden.');
    lines.push('\n--- AUFNAHME WÄHREND GEÖFFNETEM NOTIZMODAL ---');
    lines.push(this.lastModalCapture?.text ||
      'Noch keine Aufnahme. Notiz mit Video im Notizfenster öffnen und wieder schließen; danach Diagnose anzeigen.');
    return lines.join('\n');
  }
  destroy() {this.stop();this.resizeObserver?.disconnect();this.resizeObserver=null;}
}

class LmsYoutubeDiagnosticModal extends Modal {
  constructor(app,controller) {super(app);this.controller=controller;}
  onOpen() {
    this.setTitle(uiText("ui.youtube-diagnostics-2"));
    this.contentEl.empty();
    this.contentEl.createEl('p', {text:
      uiText("ui.the-suite-captures-technical-information-while-the")});
    const textarea=this.contentEl.createEl('textarea', {
      attr:{readonly:'',spellcheck:'false','aria-label':uiText('editor.youtubeDiagnosticReport')}
    });
    textarea.value=this.controller?.diagnosticReport() || 'Kein aktiver Größen-Controller';
    textarea.style.width='100%';
    textarea.style.minHeight='280px';
    textarea.style.fontFamily='monospace';
    new Setting(this.contentEl)
      .addButton(button=>button.setButtonText(uiText("ui.copy-report")).setCta().onClick(async()=>{
        try {await navigator.clipboard.writeText(textarea.value);new Notice(uiText("ui.youtube-diagnostics-copied"));}
        catch (_) {textarea.focus();textarea.select();new Notice(uiText("ui.select-the-text-and-copy-it-with"));}
      }))
      .addButton(button=>button.setButtonText(uiText("dialog.close")).onClick(()=>this.close()));
  }
  onClose() {this.contentEl.empty();}
}

class LineMarginSelector extends Plugin {
  // 0.19.109: stable CSS is bundled in styles.css and is only scoped by
  // an infrequently changed root class (load/settings/unload), not by
  // DOM mutations during CodeMirror selection or hover processing.
  syncCompactBlankLinesStyle() {
    const root = document.documentElement;
    const enabled = this.settings?.compactBlankLinesEnabled === true;
    const className = 'lms-compact-blank-lines-enabled';
    // Avoid writing the class attribute when nothing has changed.
    if (enabled && !root.classList.contains(className)) root.classList.add(className);
    else if (!enabled && root.classList.contains(className)) root.classList.remove(className);
  }

  applySettings() {
    document.documentElement.style.setProperty("--lms-gap", `${this.settings.gap}px`);
    document.documentElement.style.setProperty("--lms-width", `${this.settings.width}px`);
    document.documentElement.style.setProperty("--lms-min-width-vw", String(this.settings.minWidthVw));
    document.documentElement.style.setProperty("--lms-color", this.settings.color);
    // Unannotated grids use their pre-upgrade column count. New and edited
    // grids carry an explicit local metadata value that overrides this root.
    const columns = Math.max(1, Math.min(8, Math.round(Number(this.settings.gridLegacyColumns) || LEGACY_GRID_COLUMNS)));
    document.documentElement.style.setProperty("--lms-grid-columns", String(columns));
    // Pure presentation: keep native YouTube embeds and portable Markdown.
    // Changing sizes never reparses a note or replaces a playing iframe.
    const youtubeMode = lmsYoutubeSizingMode(this.settings.youtubeWidthMode);
    document.documentElement.classList.toggle('lms-youtube-size-fixed', youtubeMode === 'fixed');
    document.documentElement.classList.toggle('lms-youtube-size-fluid', youtubeMode === 'fluid');
    document.documentElement.style.setProperty('--lms-youtube-fixed-width',
      `${lmsYoutubeSizingWidth(this.settings.youtubeFixedWidth)}px`);
    this.youtubeSizing?.refresh();
    for(const lightbox of this.lightboxes||[])lightbox.applyViewOptions();
    this.syncCompactBlankLinesStyle();
    document.dispatchEvent(new Event("lms-settings-changed"));
  }

  async setLightboxOption(key,value){
    changeLightbox(null,key,value);
    const operation=(this.lightboxSaveQueue||Promise.resolve()).catch(()=>{}).then(async()=>{
      const before=this.settings.lightbox,next=changeLightbox(before,key,value);
      if(this.suiteAssertCurrent)await this.suiteAssertCurrent();
      this.settings.lightbox=next;
      try{await this.saveData(this.settings);}catch(error){if(this.settings.lightbox===next){if(before===undefined)delete this.settings.lightbox;else this.settings.lightbox=before;}throw error;}
      lmsPluginSettings=this.settings;for(const lightbox of this.lightboxes||[])lightbox.applyViewOptions();
    });this.lightboxSaveQueue=operation.catch(()=>{});return operation;
  }
  async onload() {
    const stored = await this.loadData() || {};
    this.settings = Object.assign({ gap: DEFAULT_GAP, width: DEFAULT_WIDTH, minWidthVw: DEFAULT_MIN_WIDTH_VW, color: DEFAULT_COLOR, autoScroll: DEFAULT_AUTO_SCROLL, scrollZone: DEFAULT_SCROLL_ZONE, scrollSpeed: DEFAULT_SCROLL_SPEED, finalNewline: DEFAULT_FINAL_NEWLINE, gridColumns: DEFAULT_GRID_COLUMNS, compactBlankLinesEnabled: true,
      youtubeWidthMode: DEFAULT_YOUTUBE_WIDTH_MODE, youtubeFixedWidth: DEFAULT_YOUTUBE_FIXED_WIDTH,
      youtubePosterEnabled: DEFAULT_YOUTUBE_POSTER_ENABLED }, stored);
    // Vorhandene data.json benötigt keine Migration: 10 % ist der neue Default.
    this.settings.minWidthVw = Number.isFinite(Number(this.settings.minWidthVw))
      ? Math.max(5, Math.min(30, Number(this.settings.minWidthVw))) : DEFAULT_MIN_WIDTH_VW;
    // One-time transition to the newly requested default. After migration,
    // turning the option off in Settings remains a persistent user choice.
    if (!stored.finalNewlineDefault273) {
      this.settings.finalNewline = true;
      this.settings.finalNewlineDefault273 = true;
      await this.saveData(this.settings);
    }
    // v0.19.17: existing unannotated grids retain their previous global
    // column count. Only newly created grids default to two columns.
    if (lmsGridUpgradeDefaultSettings(this.settings, stored)) {
      await this.saveData(this.settings);
    }
    this.settings.compactBlankLinesEnabled = this.settings.compactBlankLinesEnabled !== false;
    this.settings.youtubeWidthMode = lmsYoutubeSizingMode(this.settings.youtubeWidthMode);
    this.settings.youtubeFixedWidth = lmsYoutubeSizingWidth(this.settings.youtubeFixedWidth);
    this.settings.youtubePosterEnabled = this.settings.youtubePosterEnabled !== false;
    lmsPluginSettings = this.settings;
    this.exclusiveAssetOwnership = exclusiveInstall(this);
    lmsPluginInstance = this;
    this.applySettings();
    this.register(()=>{for(const box of [...(this.lightboxes||[])])Modal.prototype.close.call(box);});
    this.youtubeSizing = new LmsYoutubeSizingController(() => this.settings);
    this.youtubeSizing.refresh();
    this.youtubePosters = new LmsYoutubePosterController(() => this.settings);
    this.youtubePosters.refresh();
    this.addCommand({
      id:'youtube-layout-diagnose', name:uiText("ui.show-diagnostics-for-youtube-embed-sizing"),
      callback:()=>new LmsYoutubeDiagnosticModal(this.app,this.youtubeSizing).open()
    });
    this.addCommand({
      id: 'indent-list-paragraphs',
      name: uiText('editor.indentListParagraphs'),
      editorCheckCallback: (checking, editor) => {
        const view = editor?.cm;
        const changes = lmsIndentSelectedListParagraphs(view);
        if (!changes.length) return false;
        if (!checking) view.dispatch({ changes, userEvent: 'input.lms-list-paragraph' });
        return true;
      }
    });
    this.addCommand({
      id: 'insert-list-paragraph',
      name: uiText('editor.insertListParagraph'),
      editorCheckCallback: (checking, editor) => lmsApplyListBreak(editor?.cm, checking)
    });
    lmsPluginApp = this.app;
    this.registerEditorExtension([lmsListParagraphKeymap, lmsListParagraphAlignment, ...editorExtension, lmsVtnWeblinkLiveExtension]);
    this.registerEvent(this.app.workspace.on('editor-menu', (menu,editor) => {
      lmsAddEditorListMenu(menu,editor);
      const view = editor?.cm;
      if (!view) return;
      const line = view.state.doc.lineAt(view.state.selection.main.to).number;
      lmsAddFileBlockInsertItem(menu,this.app,view,line,{section:'pkm-file-block'});
    }));
    this.registerEvent(this.app.workspace.on('editor-drop', (event,editor,info)=>
      lmsHandleExternalFileDrop(this.app,event,editor,info)));
    this.registerDomEvent(window,'pointerdown',lmsRenderedCalloutOrRuleClickGuard,true);
    this.registerDomEvent(window,'mousedown',lmsRenderedCalloutOrRuleClickGuard,true);
    this.registerDomEvent(window,'click',lmsRenderedCalloutOrRuleClickGuard,true);
    this.registerDomEvent(window,'pointerdown',lmsGridBlankClickGuard,true);
    this.registerDomEvent(window,'mousedown',lmsGridBlankClickGuard,true);
    this.registerDomEvent(window,'click',lmsGridBlankClickGuard,true);
    // Capture the still-open VN modal on its closing click or Escape key,
    // BEFORE Obsidian removes it. Works even in native-size mode.
    this.registerDomEvent(window,'pointerdown',() => this.youtubeSizing?.captureModalSnapshot(),true);
    this.registerDomEvent(window,'keydown',event => {
      if (event.key === 'Escape') this.youtubeSizing?.captureModalSnapshot();
    },true);
    this.registerDomEvent(window,'pointerdown',lmsYoutubeBlankClickGuard,true);
    this.registerDomEvent(window,'mousedown',lmsYoutubeBlankClickGuard,true);
    this.registerDomEvent(window,'click',lmsYoutubeBlankClickGuard,true);
    this.registerDomEvent(window,'dblclick',lmsYoutubeBlankClickGuard,true);
    this.registerDomEvent(document,'pointerdown',lmsPdfBlankMouseDown,true);
    this.registerDomEvent(document,'mousedown',lmsPdfBlankMouseDown,true);
    this.registerDomEvent(window,'pointerdown',lmsFileCardPointerDown,true);
    this.registerDomEvent(window,'mousedown',lmsFileCardPointerDown,true);
    this.registerDomEvent(window,'click',event=>lmsFileCardClick(this.app,event),true);
    this.registerDomEvent(window,'contextmenu',lmsFileCardContextMenu,true);
    // Listen during capture because native media events do not bubble.
    // Restrict updates to rendered audio embedded in Obsidian notes (also VN modal).
    for (const type of ['loadedmetadata', 'durationchange', 'timeupdate',
                        'seeking', 'seeked', 'emptied', 'play', 'pause']) {
      this.registerDomEvent(document, type, lmsAudioUpdateSeekIndicator, true);
    }
    this.registerMarkdownPostProcessor(element => lmsStyleRenderedGrids(element));
    this.pdfWidthsDisposed=false;
    this.registerMarkdownPostProcessor((element,context)=>lmsInstallPdfWidths(element,context,this));
    this.registerMarkdownPostProcessor(element => lmsAudioRefreshRendered(element));
    this.registerMarkdownPostProcessor(element => {
      lmsDecorateWebCards(element);
      lmsWebMobileLayout(element);
    });
    this.registerDomEvent(document,'click',event=>{
      if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      const card=event.target?.closest?.('.callout[data-callout="lms-web"]');
      const cardLink=lmsRenderedWebCardLink(card);
      if (cardLink) {
        const control=event.target.closest('a,button');
        if (control && control !== cardLink) return;
        if (event.target.closest('.image-embed, .internal-embed')) return;
      } else if(document.body.classList.contains('is-mobile')){
        lmsMobileWeblinkClick(this.app,event);return;
      }
      const link=cardLink || event.target?.closest?.('.lms-vtn-weblink-open-link');
      if(!link||!this.suiteOpenWeblinkAddress?.(link.getAttribute('href'),cardLink?'modal':undefined))return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },true);
    this.registerEvent(this.app.workspace.on('file-menu',(menu,file,source)=>{
      if(source!=='link-context-menu'||!(file instanceof TFile)||file.extension.toLowerCase()!=='pdf')return;
      menu.addItem(item=>item.setTitle(uiText("ui.download-embedded-pdf")).setIcon('download')
        .onClick(()=>lmsDownloadResolvedAttachment(this.app,file)));
    }));
    this.registerMarkdownPostProcessor((element,context)=>lmsInstallReadingCoverMenu(this.app,element,context,this));
    // A purely local, idempotent reading-view enhancement (no file reads).
    this.registerMarkdownPostProcessor(element => {
      if (element instanceof Element && (element.matches('.callout[data-callout="info"]') || element.querySelector('.callout[data-callout="info"]'))) {
        lmsFormatVtnWeblinkCallouts(element);
      }
    });
    this.registerMarkdownPostProcessor(async (element,context)=>{
      if(!element.querySelector('table')) return;
      const file=this.app.vault.getAbstractFileByPath(context.sourcePath);
      if(!(file instanceof TFile) || file.extension!=='md') return;
      try {
        const source=await this.app.vault.cachedRead(file);
        if(element.isConnected) lmsTableFormatRendered(element,source);
      } catch(_) { /* native table rendering remains unaffected */ }
    });
    this.addSettingTab(new LineMarginSettingTab(this.app, this));
    this.addCommand({
      id: 'show-note-info',
      name: uiText("ui.note-information"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return false;
        if (!checking) new LmsNoteInformationModal(this.app, file.path).open();
        return true;
      }
    });
    this.addCommand({
      id: 'manage-note-tags',
      name: uiText("ui.edit-note-tags"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) new LmsNoteTagsModal(this.app, file).open();
        return true;
      }
    });

    // Separate from block selection, asset handling and image/lightbox logic.
    this.goToTop = new LmsNoteGoToTop(this);
    this.app.workspace.onLayoutReady(() => {
      if (this.goToTop && !this.goToTop.disposed) this.goToTop.start();
      lmsAudioRefreshRendered(document);
      lmsWebMobileLayout(document);
    });
  }

  onunload() {
    this.pdfWidthsDisposed=true;
    for(const child of this.pdfWidthChildren||[])child.unload();
    this.pdfWidthChildren?.clear();
    this.readingCoverDisposed=true;
    for(const child of this.readingCoverMenus||[])child.unload();
    this.readingCoverMenus?.clear();
    document.querySelectorAll('.lms-web-mobile-image-origin').forEach(origin => {
      const image = origin.previousElementSibling?.querySelector('.lms-web-mobile-image');
      if (image) { image.classList.remove('lms-web-mobile-image'); origin.prepend(image); }
      origin.classList.remove('lms-web-mobile-image-origin');
    });
    this.youtubePosters?.destroy();
    this.youtubePosters = null;
    this.youtubeSizing?.destroy();
    this.youtubeSizing = null;
    document.querySelectorAll('.lms-audio-labeled').forEach(embed => {
      Array.from(embed.children).forEach(child => {
        if (child.classList?.contains('lms-audio-title')) child.remove();
      });
      embed.classList.remove('lms-audio-labeled');
    });
    document.querySelectorAll('audio.lms-audio-seek-indicator').forEach(audio => {
      audio.classList.remove('lms-audio-seek-indicator');
      audio.style.removeProperty('--lms-audio-seek-ratio');
    });
    this.goToTop?.destroy();
    this.goToTop = null;
    // Remove the only optional CSS scope on unload; the bundled stylesheet
    // remains inert until explicitly enabled by this plugin instance.
    if (document.documentElement.classList.contains('lms-compact-blank-lines-enabled')) {
      document.documentElement.classList.remove('lms-compact-blank-lines-enabled');
    }
    document.documentElement.style.removeProperty("--lms-grid-columns");
    document.documentElement.style.removeProperty('--lms-youtube-fixed-width');
    document.documentElement.classList.remove('lms-youtube-size-fixed', 'lms-youtube-size-fluid');
    if (lmsPluginApp === this.app) lmsPluginApp = null;
    if (lmsPluginInstance === this) lmsPluginInstance = null;
  }
}

LineMarginSelector.__test={lmsReadingGridSource,lmsRenameImageFromInformation,lmsGridImageTrashPreview,LmsGridRemoveImageModal,LmsImageInformationModal,lmsGridAction,lmsGridItems,lmsGridDomImageIndex,lmsGridDomImageNodes,lmsAddImageCoverMenuItem,LmsNoteImageLightbox,normalizeLightbox,lightboxGeometry,lightboxBackground};
module.exports = LineMarginSelector;
