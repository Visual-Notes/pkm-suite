'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const nested=require('./nested-dialog.cjs');
const drag=require('./dialog-drag.cjs');
// Only suite-owned Modal instances receive the marker. Native Obsidian dialogs
// and media/editor windows keep their existing sizing and lifecycle.
const CLASSES=Object.freeze({
 compact:{labelKey:'ui.compact',maxWidthPx:720,descriptionKey:'ui.short-forms-confirmations-and-new-web-links'},
 selection:{labelKey:'ui.selection-and-filters',maxWidthPx:1200,descriptionKey:'ui.property-dialogs-property-filters-note-selection-new'},
 management:{labelKey:'ui.management',maxWidthPx:1600,descriptionKey:'ui.attachments-cleanup-bulk-editing-and-settings-sync'},
 wide:{labelKey:'ui.extra-wide',maxWidthPx:1800,descriptionKey:'ui.category-catalog-catalog-checks-and-catalog-backups'}
});
const LIMITS=Object.freeze({maxWidthPx:{min:400,max:3000,step:50},widthPercent:{min:50,max:96,step:1}});
function normalize(raw){return Object.fromEntries(Object.entries(CLASSES).map(([key,defaults])=>[key,Object.fromEntries(Object.entries(LIMITS).map(([field,limit])=>{const value=raw?.[key]?.[field],fallback=field==='maxWidthPx'?defaults.maxWidthPx:96;return[field,typeof value==='number'&&Number.isFinite(value)?Math.min(limit.max,Math.max(limit.min,value)):fallback]}))]));}
function change(raw,key,field,value){const limit=LIMITS[field];if(!Object.hasOwn(CLASSES,key)||!limit||typeof value!=='number'||!Number.isFinite(value)||value<limit.min||value>limit.max)throw Error(uiText("ui.invalidity-of-the-dialog"));const base=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{},entry=base[key]&&typeof base[key]==='object'&&!Array.isArray(base[key])?base[key]:{};return {...base,[key]:{...entry,[field]:value}};}
const SPECIAL=['lms-modal-editor-window','lms-image-lightbox-modal','ec-calendar-modal'];
const WIDE=['cmgr-catalog-modal','cmgr-audit-modal','cmgr-backup-modal','cmgr-bases-note-modal'];
const MANAGEMENT=['ovn-folder-scan-results','ovn-asset-inspection-modal','ovn-batch-physical-modal','ovn-notes-trash-modal','cmgr-bulk-modal','cmgr-rename-modal','cmgr-delete-modal','pkm-name-migration-modal','vtn-bookmark-import-modal','pkm-suite-sync-modal','pkm-shared-changes-modal','pkm-suite-legacy-resolution','pkm-suite-name-recovery','pkm-suite-current-migration','pkm-suite-compact-settings'];
const SELECTION=['ovn-copy-targets-modal','ovn-multi-property-modal','ovn-filter-modal','ovn-note-picker','ovn-create-note-modal','vtn-create-note-modal','ovn-query-fields-modal','ovn-properties-modal','ovn-missing-modal','ovn-trash-modal','ovn-property-exclusions-modal','ovn-folder-sources-modal','ovn-folder-scan-picker','ovn-physical-move-modal','ovn-cover-modal','vtn-pin-picker-modal','cmgr-move-modal','cmgr-note-editor-modal','lms-tags-modal','lms-web-modal','ec-event-edit-modal','ec-note-modal','ec-day-events-modal'];
function classify(el,fallback='compact'){const has=list=>list.some(c=>el?.classList?.contains(c));return has(SPECIAL)?null:has(WIDE)?'wide':has(MANAGEMENT)?'management':has(SELECTION)?'selection':fallback;}
function mark(el,fallback){if(!el?.dataset)return;const key=classify(el,fallback);if(!key)return;el.classList.add('pkm-suite-sized-dialog');el.dataset.pkmDialogSize=key;}
function wrapOpen(modal,fallback='compact',{onOpen=null}={}){const original=modal.open;modal.open=function(...args){const parent=nested.findParent(this),result=original.apply(this,args);this.modalEl?.classList.add('pkm-suite-modal');mark(this.modalEl,fallback);onOpen?.(this,parent);if(parent)nested.attach(this,parent);drag.attach(this);return result;};}
function variables(raw){return Object.entries(normalize(raw)).map(([key,v])=>['--pkm-dialog-'+key+'-width',`min(${v.maxWidthPx}px, ${v.widthPercent}vw)`]);}
module.exports={CLASSES,LIMITS,normalize,change,classify,mark,wrapOpen,variables};
