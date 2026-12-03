'use strict';
const { attachmentFolder: vnVtnAssetFolder, isNoteLocalAttachment: vnVtnOwnedMoveSource } = require('../attachment-location.cjs');
const { normalizeTag, tagsFromProperty } = require('../note-tags.cjs');

/* Category Manager 0.2.50 – eigenständiges Obsidian-Plugin, ohne Laufzeit-Abhängigkeiten zu VN/LMS. */
const { getAllTags, getLanguage, Plugin, Modal, Menu, PluginSettingTab, Setting, Notice, MarkdownView, BasesView, RenderContext, TFile, TFolder, parseYaml, setIcon } = require('obsidian');
const uiText = require('../localization.cjs').createUiTranslator(getLanguage);

// Obsidian converts aria-label into a large black hover tooltip. Retain a
// screen-reader accessible name via aria-labelledby instead, without triggering
// that visual tooltip. The visually hidden span is local to this control/region.
// This does not affect the compact native title tooltips of CAT/SUB values.
let cmgrAccessibleLabelCounter = 0;
function setCmgrAccessibleName(element, name) {
  // Visible text is already the accessible name of a button/table cell. No
  // extra nodes are needed for the thousands of rows in large Bases tables.
  element.setAttribute('data-cmgr-accessible-name', String(name));
  const tag = element.tagName?.toUpperCase();
  if ((tag === 'BUTTON' || tag === 'TD') && element.textContent?.trim() && !element.matches('.cmgr-catalog-rename,.cmgr-catalog-remove')) return element;
  const voidElement = ['INPUT', 'SELECT', 'TEXTAREA', 'IMG'].includes(tag);
  const parent = voidElement ? (element.parentElement || element.parent || element) : element;
  const id = 'cmgr-accessible-name-' + (++cmgrAccessibleLabelCounter);
  const label = parent.createEl('span', { cls: 'cmgr-sr-only', text: String(name) });
  label.setAttribute('id', id);
  element.setAttribute('aria-labelledby', id);
  return element;
}

const PROPERTY_CAT = 'CAT';
const PROPERTY_SUB = 'SUB';
const PROPERTY_CAT_IDS = 'CM_CAT_IDS';
const PROPERTY_SUB_IDS = 'CM_SUB_IDS';
const CATALOG_SCHEMA = 1;
const CMGR_BACKUP_DIR = '.obsidian/category-manager-backups';
const CMGR_ID_BACKUP_RE = /^identity-migration-\d{8}T\d{6}-\d{3}(?:-\d+)?\.json$/;
const CMGR_BACKUP_FILE_RE = /^category-manager-(?:manual|automatic|pre-restore)-\d{8}T\d{6}-\d{3}(?:-\d+)?\.json$/;
const BASES_VIEW_TYPE = 'category-manager-table';
const { SELECTION_LAYOUT: BASES_SELECTION_TABLE_TYPE } = require('../starter-base.cjs');
const BASES_PAGE_SIZE = 100; // Standardwert für bestehende Views
const BASES_PAGE_SIZES = Object.freeze([50, 100, 200, 500, 1000]);
function validBasesPageSize(value) {
  const size = Number(value);
  return BASES_PAGE_SIZES.includes(size) ? size : BASES_PAGE_SIZE;
}
// Vier aktuelle Inhaltsspalten in sichtbarer Reihenfolge: Notiz, Ordner, CAT, SUB.
// Alte Ansichten speichern cmgrColumnWidths (3, 4 oder 5 Einträge). Die neue
// Einstellung cmgrColumnWidthsV2 ist eindeutig vierteilig und verhindert
// eine Verwechslung der historischen Vier-Spalten-Reihenfolge.
// Zeilennummer 4 %, Checkbox 4 %, Aktionen 9 %, Inhalt 83 %.
const BASES_COLUMN_DEFAULTS = Object.freeze([28.6, 22.9, 18.3, 17.2]);
const BASES_DISPLAY_COLUMN_INDICES = Object.freeze([0, 1, 2, 3]);
const BASES_COLUMN_MINIMUMS = Object.freeze([14, 12, 10, 10]);
const BASES_CONTENT_DISPLAY_PERCENT = 83;
const BASES_CONTENT_STORED_PERCENT = 87;
function displayedBasesColumnWidth(value) {
  return (value * BASES_CONTENT_DISPLAY_PERCENT / BASES_CONTENT_STORED_PERCENT).toFixed(2) + '%';
}
const BASES_SORT_COLUMNS = Object.freeze(['none', 'note', 'folder', 'cat', 'sub']);
const BASES_SORT_DIRECTIONS = Object.freeze(['asc', 'desc']);
function validBasesSortColumn(value) { return BASES_SORT_COLUMNS.includes(value) ? value : 'none'; }
function validBasesSortDirection(value) { return BASES_SORT_DIRECTIONS.includes(value) ? value : 'asc'; }
function validBasesFolderSort(value) { return ['none','asc','desc'].includes(value) ? value : 'none'; }
function parseBasesWidths(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch (_) { return null; } }
  return value;
}
function validBasesColumnWidths(value) {
  const widths = parseBasesWidths(value);
  if (!Array.isArray(widths) || widths.length !== 4 ||
      !widths.every((n,i) => typeof n === 'number' && Number.isFinite(n) && n >= BASES_COLUMN_MINIMUMS[i]) ||
      Math.abs(widths.reduce((sum,n) => sum+n, 0) - BASES_CONTENT_STORED_PERCENT) > 0.11) {
    return [...BASES_COLUMN_DEFAULTS];
  }
  return widths.slice();
}
function migrateLegacyBasesColumnWidths(value) {
  const widths = parseBasesWidths(value);
  if (!Array.isArray(widths) || !widths.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return [...BASES_COLUMN_DEFAULTS];
  }
  let visible;
  if (widths.length === 5 && widths.every((n,i)=>n >= [14,8,10,10,12][i]) &&
      Math.abs(widths.reduce((a,b)=>a+b,0)-87) <= 0.11) {
    // Frühere gespeicherte Reihenfolge: Notiz, (entfernte Spalte), CAT, SUB, Ordner.
    visible = [widths[0], widths[4], widths[2], widths[3]];
  } else if (widths.length === 4 && widths.every((n,i)=>n >= [16,10,11,15][i]) &&
             Math.abs(widths.reduce((a,b)=>a+b,0)-87) <= 0.11) {
    // 0.2.9: Notiz, CAT, SUB, Ordner.
    visible = [widths[0], widths[3], widths[1], widths[2]];
  } else if (widths.length === 3 && widths.every((n,i)=>n >= [18,12,15][i]) &&
             Math.abs(widths.reduce((a,b)=>a+b,0)-87) <= 0.11) {
    // 0.2.7: Notiz, CAT, SUB; Ordner erhielt später 24 %.
    visible = [widths[0]*63/87, 24, widths[1]*63/87, widths[2]*63/87];
  } else return [...BASES_COLUMN_DEFAULTS];
  const total = visible.reduce((a,b)=>a+b,0);
  const result = visible.slice(0,3).map(n => Math.round(n*87/total*10)/10);
  result.push(Math.round((87-result.reduce((a,b)=>a+b,0))*10)/10);
  return validBasesColumnWidths(result);
}
function readBasesColumnWidths(config) {
  const v2 = config?.get?.('cmgrColumnWidthsV2');
  return v2 == null ? migrateLegacyBasesColumnWidths(config?.get?.('cmgrColumnWidths')) : validBasesColumnWidths(v2);
}
function resizedBasesColumnWidths(before, boundary, deltaPercentage, minimums = BASES_COLUMN_MINIMUMS) {
  if (![0,1,2].includes(boundary) || !Number.isFinite(deltaPercentage)) return before.slice();
  const updated = before.slice();
  const lower = minimums[boundary]-before[boundary];
  const upper = before[boundary+1]-minimums[boundary+1];
  const delta = Math.round(Math.max(lower,Math.min(upper,deltaPercentage))*10)/10;
  updated[boundary] = Math.round((before[boundary]+delta)*10)/10;
  updated[boundary+1] = Math.round((before[boundary+1]-delta)*10)/10;
  return updated;
}
function resizedBasesDisplayedColumnWidths(stored, boundary, deltaPercentage) {
  return resizedBasesColumnWidths(stored, boundary, deltaPercentage);
}

// Weder zusätzliche Markdown-Property noch ein gecachter Index: der tatsächlich
// aktuelle vault-relative Pfad ist bei jedem Render die einzige Datenquelle.
function currentFolder(file) {
  const path = typeof file?.path === 'string' ? file.path : '';
  const at = path.lastIndexOf('/');
  return at < 0 ? '/' : path.slice(0, at);
}
function destFilePath(folder, file) {
  const name = typeof file?.name === 'string' ? file.name : String(file?.path || '').split('/').pop();
  return (folder === '/' ? '' : folder + '/') + name;
}
function existingMoveFolders(vault) {
  const roots = vault.getAllFolders?.() || vault.getAllLoadedFiles?.().filter(item => Array.isArray(item.children)) || [];
  return [...new Set(['/', ...roots.filter(item => item && typeof item.path === 'string' && Array.isArray(item.children)).map(item => item.path || '/')])]
    .sort((a,b) => a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b, 'de', {sensitivity:'base'}));
}
function getMoveFolder(vault, path) {
  const folder = path === '/' ? vault.getRoot?.() : vault.getAbstractFileByPath?.(path);
  return folder && Array.isArray(folder.children) ? folder : null;
}
function planFolderMoves(app, files, folder, allFiles = false) {
  if (!getMoveFolder(app.vault, folder)) throw new Error(uiText("ui.the-destination-folder-no-longer-exists-please-select-an"));
  const unique = [...new Map(files.map(file => [file.path, file])).values()];
  const targets = new Map();
  for (const file of unique) {
    const target = destFilePath(folder, file);
    targets.set(target, (targets.get(target) || 0) + (target === file.path ? 0 : 1));
  }
  return unique.map(file => {
    const from = file.path;
    const to = destFilePath(folder, file);
    let status = 'ready', reason = '';
    if (app.vault.getAbstractFileByPath(from) !== file || !(allFiles ? isVaultFile(file) : isMarkdownFile(file))) {
      status = 'skip'; reason = uiText("ui.file-is-no-longer-available-on-its-original-path");
    } else if (to === from) { status = 'same'; reason = uiText("ui.already-in-the-destination-folder"); }
    else if (targets.get(to) > 1) { status = 'skip'; reason = uiText(allFiles ? "bases.moveNameConflict" : "ui.several-selected-notes-have-the-same-destination-filename"); }
    else if (app.vault.getAbstractFileByPath(to)) { status = 'skip'; reason = uiText("ui.at-the-target-there-is-already-a-file-with"); }
    return {file, from, to, status, reason};
  });
}
const sortDe = (a, b) => a.localeCompare(b, 'de', { sensitivity: 'base' });
const keyOf = (s) => String(s).trim().toLocaleLowerCase('de');
const clone = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const makeId = () => 'cm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const blankCatalog = () => ({ schemaVersion: CATALOG_SCHEMA, categories: [] });

function labelFromInput(input) {
  if (typeof input !== 'string') return '';
  const value = input.trim();
  // Property values remain plain strings; protect against invisibles/control characters.
  if (!value || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) return '';
  return value;
}
function readValues(fm, prop) {
  const matchingKeys = Object.keys(fm || {}).filter((k) => keyOf(k) === keyOf(prop));
  if (matchingKeys.length > 1) throw new Error(uiText("ui.duplicate-property-lettering-for") + prop + uiText("ui.please-clean-in-the-front-mat-first"));
  const raw = matchingKeys.length ? fm[matchingKeys[0]] : undefined;
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.every((value) => typeof value === 'string')) {
    throw new Error(prop + uiText("ui.contains-values-that-are-not-strings-no-change-made"));
  }
  return list.slice();
}
// Tabellenbeschriftung und EIN kompakter nativer Tooltip aus denselben
// vollständigen Property-Werten. Zeilenumbrüche machen Mehrfachwerte auch
// bei schmalen Spalten im Tooltip einzeln lesbar. Keine aria-label-Attribute
// an diesen Buttons: Obsidian legt daraus zusätzlich einen großen schwarzen
// Tooltip über den nativen title-Tooltip.
function categoryCellPresentation(frontmatter, property) {
  try {
    const values = readValues(frontmatter, property);
    return { label: values.join(' · ') || '—', tooltip: values.join('\n') || '—', invalid: false };
  } catch (_) {
    return { label: uiText("ui.invalid-property"), tooltip: uiText("ui.invalid-property"), invalid: true };
  }
}
function writeProperty(fm, property, items) {
  const matchingKey = Object.keys(fm).find((k) => keyOf(k) === keyOf(property));
  fm[matchingKey || property] = [...items];
}
function assertCatalog(catalog) {
  if (!catalog || catalog.schemaVersion !== CATALOG_SCHEMA || !Array.isArray(catalog.categories)) {
    throw new Error(uiText("ui.unsupported-or-damaged-catalog-format-the-data-json-has"));
  }
  const cats = new Set();
  const ids = new Set();
  const allSubs = new Map();
  const unassigned = catalog.unassignedSubs || [];
  if (!Array.isArray(unassigned)) throw new Error(uiText("ui.invalid-list-of-unallocated-subcategories"));
  if(catalog.identityMode!==undefined && !['ids-v1','names-v1'].includes(catalog.identityMode)) throw new Error(uiText("ui.unknown-id-mode-in-the-catalog"));
  for (const cat of catalog.categories) {
    if (!cat || typeof cat.id !== 'string' || !labelFromInput(cat.name) || !Array.isArray(cat.subs)) {
      throw new Error(uiText("ui.invalid-category-entry-in-the-catalog"));
    }
    if (!cat.id.trim() || ids.has(cat.id)) throw new Error(uiText("ui.double-or-empty-catalog-id-for-cat") + cat.name);
    ids.add(cat.id);
    const catKey = keyOf(cat.name);
    if (cats.has(catKey)) throw new Error(uiText("ui.duplicate-main-category") + cat.name);
    cats.add(catKey);
    const namesInCat=new Set();
    for (const sub of cat.subs) {
      if (!sub || typeof sub.id !== 'string' || !labelFromInput(sub.name)) {
        throw new Error(uiText("ui.invalid-subcategory-in") + cat.name);
      }
      if (!sub.id.trim() || ids.has(sub.id)) throw new Error(uiText("ui.double-or-empty-catalog-id-for-sub") + sub.name);
      ids.add(sub.id);
      const subKey = keyOf(sub.name);
      if(namesInCat.has(subKey))throw new Error('SUB-Wert in derselben CAT mehrfach: '+sub.name+' ('+cat.name+').');
      namesInCat.add(subKey);
      if (allSubs.has(subKey) && catalog.identityMode!=='ids-v1') {
        throw new Error('SUB-Wert mehrfach zugeordnet: ' + sub.name + ' (' + allSubs.get(subKey) + ' / ' + cat.name + ').');
      }
      allSubs.set(subKey, cat.name);
    }
  }
  const unassignedNames = new Set();
  for (const sub of unassigned) {
    if (!sub || typeof sub.id !== 'string' || !sub.id.trim() ||
        !labelFromInput(sub.name)) throw new Error(uiText("ui.invalid-subcategory-without-cat"));
    if (ids.has(sub.id)) throw new Error(uiText("ui.duplicate-catalog-id-for-sub-without-cat") + sub.name);
    ids.add(sub.id);
    const name = keyOf(sub.name);
    if (unassignedNames.has(name) || allSubs.has(name))
      throw new Error(uiText("ui.subcategory-without-cat-is-already-present-in-the-catalog") + sub.name);
    unassignedNames.add(name);
  }
}
function getCategory(catalog, name) {
  return catalog.categories.find((item) => keyOf(item.name) === keyOf(name)) || null;
}
function getSubOwner(catalog, name) {
  const needle = keyOf(name);
  const matches=catalog.categories.filter(cat=>cat.subs.some(sub=>keyOf(sub.name)===needle));
  return matches.length===1?matches[0]:null;
}
function cmgrFindSubById(catalog,id) {
  if(catalog.identityMode==='names-v1'){const sub=(catalog.unassignedSubs||[]).find(s=>s.id===id||keyOf(s.name)===keyOf(id));if(sub)return{cat:{id:null,name:uiText("ui.more-sub-values"),subs:catalog.unassignedSubs},sub};}
  for(const cat of catalog.categories)for(const sub of cat.subs)if(sub.id===id||(catalog.identityMode==='names-v1'&&keyOf(sub.name)===keyOf(id)))return {cat,sub};
  return null;
}
function cmgrIdentityFromSelectedIds(catalog,catNames,subIds) {
  if(catalog.identityMode==='names-v1'){const cats=catNames.map(name=>getCategory(catalog,name)||{name,id:'name-cat:'+keyOf(name)}),all=NAME_MODEL.allSubs(catalog),subs=subIds.map(id=>all.find(sub=>sub.id===id)),warnings=subs.some(sub=>!sub)?[uiText("ui.sub-selection-no-longer-exists")]:[];return{nameBased:true,status:warnings.length?'blocked':'ready',warnings,cats,subs:subs.filter(Boolean)};}
  const cats=catNames.map(name=>getCategory(catalog,name));
  const warnings=[];
  if(new Set(catNames.map(keyOf)).size!==catNames.length)warnings.push(uiText("ui.cat-selection-contains-duplicate-values"));
  for(let i=0;i<cats.length;i++)if(!cats[i])warnings.push(uiText("ui.cat-not-in-the-catalog")+catNames[i]);
  const active=new Set(cats.filter(Boolean).map(c=>c.id));
  const subs=[];
  const known=new Set();
  for(const id of subIds) {
    const ref=cmgrFindSubById(catalog,id);
    if(!ref)warnings.push(uiText("ui.sub-id-not-in-the-catalog")+id);
    else if(catalog.identityMode!=='names-v1'&&!active.has(ref.cat.id))warnings.push('SUB „'+ref.sub.name+uiText("ui.belongs-to-cat-2")+ref.cat.name+uiText("ui.which-is-not-selected"));
    else if(known.has(id))warnings.push(uiText("ui.sub-id-selected-twice")+id);
    else {subs.push({id:ref.sub.id,name:ref.sub.name,categoryId:ref.cat.id,categoryName:ref.cat.name});known.add(id);}
  }
  return {nameBased:catalog.identityMode==='names-v1',status:warnings.length?'blocked':'ready',warnings,cats:cats.filter(Boolean).map(c=>({id:c.id,name:c.name})),subs};
}
function cmgrSubDisplay(catalog,id,includeOwner=false) {
  const hit=cmgrFindSubById(catalog,id);
  return hit?hit.sub.name+(includeOwner?' · '+hit.cat.name:''):id;
}
function addCat(catalog, rawName) {
  const name = labelFromInput(rawName);
  if (!name) throw new Error(uiText("ui.please-enter-a-valid-category-name-with-maximum-160"));
  if (getCategory(catalog, name)) throw new Error(uiText("ui.this-main-category-already-exists"));
  const added = { id: makeId(), name, subs: [] };
  catalog.categories.push(added);
  return added;
}
function addSub(catalog, rawCat, rawSub) {
  const name = labelFromInput(rawSub);
  if (!name) throw new Error(uiText("ui.please-enter-a-valid-subcategory-name-with-a-maximum"));
  const cat = getCategory(catalog, rawCat);
  if (!cat) throw new Error(uiText("ui.main-category-not-found-in-the-catalog") + rawCat);
  const priorInCat=cat.subs.some(s=>keyOf(s.name)===keyOf(name));
  if(priorInCat)throw new Error(uiText("ui.this-subcategory-already-exists-in")+cat.name+'“.');
  // Ein bereits automatisch erfasster Name behält bei seiner späteren
  // ausdrücklichen CAT-Zuordnung seine ID – keine zweite Identität erzeugen.
  const alreadyRegistered=(catalog.unassignedSubs||[]).find(sub=>keyOf(sub.name)===keyOf(name));
  if(alreadyRegistered){
    const assigned=cmgrAssignUnassignedSub(catalog,alreadyRegistered.id,cat.id);
    return catalog.categories.find(item=>item.id===cat.id).subs.find(sub=>sub.id===assigned.id);
  }
  const prior = catalog.identityMode==='ids-v1'?null:getSubOwner(catalog, name);
  if (prior) throw new Error('„' + name + uiText("ui.is-already") + prior.name + uiText("ui.sub-designations-must-be-unique"));
  const added = { id: makeId(), name };
  cat.subs.push(added);
  return added;
}
// Zuordnung einer registrierten SUB ohne CAT. Die vorhandene ID bleibt erhalten.
function cmgrAssignUnassignedSub(catalog, id, categoryId) {
  assertCatalog(catalog);
  const sub=(catalog.unassignedSubs||[]).find(item=>item.id===id);
  const cat=catalog.categories.find(item=>item.id===categoryId);
  if(!sub)throw new Error(uiText("ui.subcategory-without-cat-not-found"));
  if(!cat)throw new Error(uiText("ui.please-select-an-existing-main-category"));
  if(cat.subs.some(item=>keyOf(item.name)===keyOf(sub.name)))
    throw new Error(uiText("ui.this-subcategory-already-exists-in")+cat.name+'“.');
  const next=clone(catalog);
  next.unassignedSubs=next.unassignedSubs.filter(item=>item.id!==id);
  next.categories.find(item=>item.id===categoryId).subs.push({id:sub.id,name:sub.name});
  assertCatalog(next);
  catalog.unassignedSubs=next.unassignedSubs;
  catalog.categories=next.categories;
  return {id:sub.id,name:sub.name,categoryId:cat.id,categoryName:cat.name};
}
function getOrphans(catalog, cats, subs) {
  if(catalog.identityMode==='names-v1')return [];
  const active = new Set(cats.map(keyOf));
  return subs.filter((nameOrId) => {
    const byId=cmgrFindSubById(catalog,nameOrId);
    const owner=byId?.cat || getSubOwner(catalog,nameOrId);
    return !owner || !active.has(keyOf(owner.name));
  });
}

// Stabile Katalog-IDs und sichtbare CAT/SUB-Namen werden in derselben Reihenfolge
// gespeichert. Die Namen sind bewusst nicht der Primärschlüssel. Bei manuellen
// Änderungen der nativen Properties niemals eine mehrdeutige ID erraten.
function cmgrIdentityState(catalog, frontmatter) {
  if(catalog?.identityMode==='names-v1')return {...NAME_MODEL.state(catalog,frontmatter),nameBased:true};
  const cats=readValues(frontmatter, PROPERTY_CAT);
  const subs=readValues(frontmatter, PROPERTY_SUB);
  const hasCatIds=Object.keys(frontmatter||{}).some(k=>keyOf(k)===keyOf(PROPERTY_CAT_IDS));
  const hasSubIds=Object.keys(frontmatter||{}).some(k=>keyOf(k)===keyOf(PROPERTY_SUB_IDS));
  const catIds=readValues(frontmatter, PROPERTY_CAT_IDS);
  const subIds=readValues(frontmatter, PROPERTY_SUB_IDS);
  const warnings=[];
  const activeCats=[];
  const seenCatNames=new Set();
  const seenCatIds=new Set();
  for(const name of cats) {
    const cat=getCategory(catalog,name);
    if(!cat) warnings.push(uiText("ui.cat-not-in-the-catalog")+name);
    if(seenCatNames.has(keyOf(name))) warnings.push(uiText("ui.cat-double-in-note")+name);
    seenCatNames.add(keyOf(name));
    if(cat) { activeCats.push(cat);seenCatIds.add(cat.id); }
  }
  if(hasCatIds!==hasSubIds) warnings.push(uiText("ui.technical-id-properties-are-only-partially-available"));
  const linked=hasCatIds && hasSubIds;
  const resolvedCats=[];
  if(linked && catIds.length!==cats.length) warnings.push(uiText("ui.cat-cm-cat-ids-have-different-list-lengths"));
  for(let i=0;i<cats.length;i++) {
    const cat=activeCats.find(c=>keyOf(c.name)===keyOf(cats[i]));
    if(cat && linked && catIds[i]!==cat.id) warnings.push(uiText("ui.cat-id-does-not-match-the-visible-value")+cats[i]);
    if(cat) resolvedCats.push({id:cat.id,name:cat.name});
  }
  if(linked && subIds.length!==subs.length) warnings.push(uiText("ui.sub-cm-sub-ids-have-different-list-lengths"));
  const resolvedSubs=[];
  const seenSubIds=new Set();
  for(let i=0;i<subs.length;i++) {
    const name=subs[i];
    let matches=activeCats.flatMap(cat=>cat.subs
      .filter(sub=>keyOf(sub.name)===keyOf(name))
      .map(sub=>({id:sub.id,categoryId:cat.id,name:sub.name,categoryName:cat.name})));
    if(linked) {
      matches=matches.filter(item=>item.id===subIds[i]);
      if(matches.length!==1) warnings.push(uiText("ui.sub-id-does-not-match-cat-and-visible-name")+name);
    } else if(matches.length!==1) {
      warnings.push(matches.length?uiText('catalog.ambiguousSub', {name}):uiText("ui.sub-has-no-unambiguous-cat")+name);
    }
    if(matches.length===1) {
      const value=matches[0];
      if(seenSubIds.has(value.id)) warnings.push(uiText("ui.subcategory-id-in-note-double")+value.id);
      seenSubIds.add(value.id);
      resolvedSubs.push(value);
    }
  }
  if(linked && new Set(catIds).size!==catIds.length) warnings.push(uiText("ui.cat-id-used-several-times-in-the-note"));
  if(linked && new Set(subIds).size!==subIds.length) warnings.push(uiText("ui.sub-id-used-several-times-in-the-note"));
  if(warnings.length) return {status:'blocked',warnings,cats:resolvedCats,subs:resolvedSubs,linked};
  if(!cats.length && !subs.length && !linked) return {status:'empty',warnings:[],cats:[],subs:[],linked:false};
  return {status:linked?'linked':'ready',warnings:[],cats:resolvedCats,subs:resolvedSubs,linked};
}
// Read-only selection proposal. Names remain visible Markdown values. Only a
// matching local ID may disambiguate equal SUB names; foreign/stale IDs never
// select another label. Strict identity checks remain the write verification.
function cmgrIdentitySelection(catalog,fm) {
  const strict=cmgrIdentityState(catalog,fm);
  if(strict.status!=='blocked')return {...strict,needsRepair:false,storedWarnings:[]};
  const catNames=readValues(fm,PROPERTY_CAT),subNames=readValues(fm,PROPERTY_SUB);
  const hints=new Set(readValues(fm,PROPERTY_SUB_IDS));
  const warnings=[],cats=[],subs=[];
  const seenCats=new Set();
  for(const name of catNames){
    const cat=getCategory(catalog,name);
    if(!cat)warnings.push(uiText("ui.cat-not-in-the-catalog")+name);
    else if(seenCats.has(cat.id))warnings.push(uiText("ui.cat-double-in-note")+name);
    else{cats.push({id:cat.id,name:cat.name});seenCats.add(cat.id);}
  }
  const groups=new Map();
  for(const name of subNames){const key=keyOf(name);if(!groups.has(key))groups.set(key,{name,count:0});groups.get(key).count++;}
  const resolved=new Map();
  for(const [key,group]of groups){
    const candidates=catalog.categories.filter(cat=>seenCats.has(cat.id)).flatMap(cat=>cat.subs.filter(sub=>keyOf(sub.name)===key).map(sub=>({id:sub.id,name:sub.name,categoryId:cat.id,categoryName:cat.name})));
    const hinted=candidates.filter(sub=>hints.has(sub.id));
    const chosen=candidates.length===group.count?candidates:hinted.length===group.count?hinted:[];
    if(chosen.length!==group.count)warnings.push(candidates.length?uiText('catalog.ambiguousOrDuplicateSub', {name: group.name}):uiText("ui.sub-has-no-matching-cat")+group.name);
    else resolved.set(key,chosen.slice());
  }
  // Preserve the visible order, including two equal labels with distinct IDs.
  for(const name of subNames){const items=resolved.get(keyOf(name));if(items?.length)subs.push(items.shift());}
  return {status:warnings.length?'blocked':'ready',warnings,cats,subs,linked:strict.linked,
    needsRepair:true,storedWarnings:strict.warnings};
}

function cmgrManagedSnapshot(fm) {
  return JSON.stringify(Object.entries(fm).filter(([key])=>[PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS].some(p=>keyOf(p)===keyOf(key))));
}
function cmgrNormalizePropertyEdit(catalog,before,after,plugin=null) {
  if(plugin?._nameMigrationRunning&&cmgrManagedSnapshot(before)!==cmgrManagedSnapshot(after))throw Error(uiText("ui.please-wait-for-the-current-name-change"));
  if(catalog?.identityMode==='names-v1'){if(cmgrManagedSnapshot(before)===cmgrManagedSnapshot(after))return;readValues(after,PROPERTY_CAT);readValues(after,PROPERTY_SUB);NAME_MODEL.dropIds(after);return;}
  if(cmgrManagedSnapshot(before)===cmgrManagedSnapshot(after))return;
  const selected=cmgrIdentitySelection(catalog,after);
  if(selected.status==='blocked')throw new Error(uiText("ui.cat-sub-not-clear")+selected.warnings.join('; ')+uiText("ui.please-select-the-assignment-in-the-cat-sub-dialog"));
  if(selected.cats.length||selected.subs.length||cmgrPropertyExists(after,PROPERTY_CAT_IDS)||cmgrPropertyExists(after,PROPERTY_SUB_IDS))cmgrWriteIdentityProperties(after,selected);
}
// Native Properties writes through MarkdownView.saveFrontmatter, bypassing
// FileManager.processFrontMatter. Bind the actual per-view owner method, never
// a global MarkdownView prototype. Validate before buffer mutation or save.
function cmgrGuardMetadataViews(plugin) {
  if(!plugin._metadataWriters){
    plugin._metadataWriters=new Map();
    plugin.register(()=>{for(const [view,record]of plugin._metadataWriters){if(view.saveFrontmatter===record.guard){if(record.own)view.saveFrontmatter=record.previous;else delete view.saveFrontmatter;}}plugin._metadataWriters.clear();});
  }
  for(const [view,record]of plugin._metadataWriters)if(view._loaded===false){if(view.saveFrontmatter===record.guard){if(record.own)view.saveFrontmatter=record.previous;else delete view.saveFrontmatter;}plugin._metadataWriters.delete(view);}
  plugin.app.workspace.iterateAllLeaves?.(leaf=>{
    const view=leaf.view;
    if(!view?.metadataEditor||typeof view.saveFrontmatter!=='function'||typeof view.getViewData!=='function'||plugin._metadataWriters.has(view))return;
    const previous=view.saveFrontmatter,own=Object.hasOwn(view,'saveFrontmatter');
    function guard(fm,...args){
      if(plugin._isUnloaded||!plugin.catalog)return previous.call(this,fm,...args);
      let before,next;
      const failed=error=>{
        if(before){
          this.metadataEditor.synchronize(before);
          // The native chip handler may render its optimistic draft again
          // after saveFrontmatter returns. Reset that display after its event,
          // but never replace a subsequent valid editor-buffer change.
          setTimeout(()=>{
            if(plugin._isUnloaded||this._loaded===false)return;
            try{if(cmgrManagedSnapshot(extractRawFrontmatter(this.getViewData()))!==cmgrManagedSnapshot(before))return;
              this.metadataEditor.synchronize(before);
              for(const line of this.metadataEditor.rendered||[])if([PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS].some(key=>keyOf(key)===keyOf(line.entry?.key)))line.renderProperty?.(line.entry,true);
            }catch(_){/* A closed or superseded editor is no longer ours. */}
          },0);
        }
        notifyError(error);return;
      };
      try{before=extractRawFrontmatter(this.getViewData());next=clone(fm);}catch(error){return failed(error);}
      const managed=cmgrManagedSnapshot(before)!==cmgrManagedSnapshot(next);
      const write=()=>{try{
        if(managed){plugin.suiteAssertWritable?.();if(cmgrManagedSnapshot(extractRawFrontmatter(this.getViewData()))!==cmgrManagedSnapshot(before))throw new Error(uiText("ui.properties-have-since-been-changed-please-make-the-selection"));}
        cmgrNormalizePropertyEdit(plugin.catalog,before,next,plugin);
        return previous.call(this,next,...args);
      }catch(error){return failed(error);}};
      return managed&&plugin.suiteAssertCurrent?plugin.suiteAssertCurrent().then(write,failed):write();
    }
    plugin._metadataWriters.set(view,{previous,guard,own});view.saveFrontmatter=guard;
  });
}

// Scope the guard to this module's lifetime. The native frontmatter callback
// and ID normalization share one atomic Obsidian write. Ordinary properties,
// note bodies, Source mode and other plugins' unrelated writes stay untouched.
function cmgrInstallFrontmatterGuard(plugin) {
  const manager=plugin.app.fileManager,previous=manager?.processFrontMatter;
  if(typeof previous!=='function')return;
  let active=true;
  async function guarded(file,callback,...args){
    if(!active||!plugin.catalog)return previous.call(this,file,callback,...args);
    // Check before the native atomic callback. Unrelated properties may still
    // be saved after a sync pause; managed CAT/SUB changes cannot use stale IDs.
    if(plugin.suiteAssertCurrent)try{await plugin.suiteAssertCurrent();}catch(error){if(!plugin.suiteSyncBlocked)throw error;}
    return previous.call(this,file,fm=>{
      const before=clone(fm);
      const result=callback(fm);
      try {if(cmgrManagedSnapshot(before)!==cmgrManagedSnapshot(fm))plugin.suiteAssertWritable?.();cmgrNormalizePropertyEdit(plugin.catalog,before,fm,plugin);} catch(error){notifyError(error);throw error;}
      return result;
    },...args);
  }
  plugin._nativeFrontmatterWriter=async(file,callback)=>{await plugin.suiteAssertCurrent?.();return previous.call(manager,file,callback);};
  manager.processFrontMatter=guarded;
  plugin.register(()=>{plugin._nativeFrontmatterWriter=null;active=false;if(manager.processFrontMatter===guarded)manager.processFrontMatter=previous;});
}

function cmgrIdentityForValues(catalog, cats, subs) {
  return cmgrIdentityState(catalog,{[PROPERTY_CAT]:cats,[PROPERTY_SUB]:subs});
}
// Read-only category filter contract. CM remains the catalogue/identity owner.
function cmgrValidFilterRef(ref, sub = false) {
  return !!ref && typeof ref.id === 'string' && ref.id.length > 0 && ref.id.length <= 180 &&
    typeof ref.name === 'string' && !!labelFromInput(ref.name) &&
    (!sub || (typeof ref.cat === 'string' && !!labelFromInput(ref.cat))) &&
    !/[\r\n\x00-\x1f]/.test(ref.id);
}
function cmgrResolveCategoryFilters(catalog, input) {
  if(catalog?.identityMode==='names-v1')return NAME_MODEL.filters(catalog,input);
  const filters = clone(Array.isArray(input) ? input : []);
  if (!catalog) return filters;
  for (const rule of filters) {
    const field = keyOf(rule.property);
    if (!['cat','sub'].includes(field)) continue;
    rule.property = field === 'cat' ? PROPERTY_CAT : PROPERTY_SUB;
    if (rule.operator && !['contains','not_contains'].includes(rule.operator)) continue;
    if (field !== 'cat') continue;
    const refs = new Map((rule.cmCatRefs || []).filter(r=>cmgrValidFilterRef(r)).map(ref=>{
      const cat = catalog.categories.find(c=>c.id===ref.id);
      return [ref.id,{id:ref.id,name:cat?.name || ref.name}];
    }));
    const oldNames = new Set((rule.cmCatRefs || []).filter(r=>cmgrValidFilterRef(r)).map(r=>keyOf(r.name)));
    const unknown = [];
    for (const name of rule.values || []) {
      if (oldNames.has(keyOf(name))) continue;
      const cat = getCategory(catalog,name);
      if (cat) refs.set(cat.id,{id:cat.id,name:cat.name});
      else unknown.push(name);
    }
    rule.values = [...new Set([...refs.values()].map(r=>r.name).concat(unknown))];
    if (refs.size) rule.cmCatRefs = [...refs.values()];
  }
  const catIds = new Set(filters.filter(r=>r.property===PROPERTY_CAT && (!r.operator || r.operator==='contains'))
    .flatMap(r=>(r.cmCatRefs || []).map(ref=>ref.id)));
  for (const rule of filters) if (rule.property===PROPERTY_SUB && (!rule.operator || ['contains','not_contains'].includes(rule.operator))) {
    const refs = new Map((rule.cmSubRefs || []).filter(r=>cmgrValidFilterRef(r,true)).map(ref=>{
      const hit = cmgrFindSubById(catalog,ref.id);
      return [ref.id,hit ? {id:ref.id,name:hit.sub.name,cat:hit.cat.name} : {...ref}];
    }));
    const unknown = [];
    for (const name of rule.values || []) {
      const matches = catalog.categories.filter(cat=>catIds.has(cat.id)).flatMap(cat=>cat.subs
        .filter(sub=>keyOf(sub.name)===keyOf(name)).map(sub=>({id:sub.id,name:sub.name,cat:cat.name})));
      if (matches.length===1) refs.set(matches[0].id,matches[0]);
      else unknown.push(name); // Never guess a legacy SUB's owner.
    }
    rule.values=unknown;
    if (refs.size) rule.cmSubRefs=[...refs.values()];
  }
  return filters;
}
function cmgrCategoryFilterMatches(catalog, frontmatter, rule) {
  if(catalog?.identityMode==='names-v1')return NAME_MODEL.matches(frontmatter,rule);
  const field = keyOf(rule?.property), property = field==='cat' ? PROPERTY_CAT : field==='sub' ? PROPERTY_SUB : null;
  if (!catalog || !property) return false;
  const fm = frontmatter && typeof frontmatter==='object' ? frontmatter : {};
  try {
    const values = readValues(fm,property), exists = cmgrPropertyExists(fm,property);
    const op = rule.operator || 'contains';
    if (op==='exists') return exists;
    if (op==='missing') return !exists;
    if (op==='empty') return exists && !values.length;
    if (!['contains','not_contains'].includes(op)) return false;
    if (!exists) return op==='not_contains' && rule.includeMissing===true;
    const state = cmgrIdentityState(catalog,fm);
    if (state.status==='blocked') return false;
    const refs = property===PROPERTY_CAT ? (rule.cmCatRefs || []) : (rule.cmSubRefs || []);
    if (!Array.isArray(refs) || refs.some(ref=>!cmgrValidFilterRef(ref,property===PROPERTY_SUB))) return false;
    const assigned = property===PROPERTY_CAT ? state.cats : state.subs;
    const referencedNames = new Set(refs.map(ref=>keyOf(ref.name)));
    const byId = refs.some(ref=>assigned.some(value=>value.id===ref.id));
    const legacy = (rule.values || []).filter(name=>!referencedNames.has(keyOf(name)));
    const byName = legacy.some(name=>assigned.some(value=>keyOf(value.name)===keyOf(name)));
    const matches = byId || byName;
    return op==='not_contains' ? !matches : matches;
  } catch (_) { return false; } // Invalid YAML types/duplicate keys never match.
}
function cmgrNotifyCatalogChanged(plugin) {
  try { plugin.app.workspace?.trigger?.('category-manager:catalog-changed',{revision:plugin.revision}); }
  catch (error) { console.warn('[Category Manager] Katalogbenachrichtigung:',error); }
}

function cmgrWriteIdentityProperties(fm, result) {
  if(result.nameBased){NAME_MODEL.dropIds(fm);return;}
  if(!['ready','linked','empty'].includes(result.status)) throw new Error('Mehrdeutige CAT/SUB-ID-Zuordnung: '+result.warnings.join('; '));
  writeProperty(fm, PROPERTY_CAT_IDS,result.cats.map(c=>c.id));
  writeProperty(fm, PROPERTY_SUB_IDS,result.subs.map(s=>s.id));
}
function cmgrPropertyExists(fm,key) {
  return Object.keys(fm||{}).some(k=>keyOf(k)===keyOf(key));
}
function cmgrRestoreIdentityProperties(fm, original, key) {
  const matching=Object.keys(fm).filter(k=>keyOf(k)===keyOf(key));
  for(const k of matching) delete fm[k];
  const oldKey=Object.keys(original).find(k=>keyOf(k)===keyOf(key));
  if(oldKey) fm[oldKey]=clone(original[oldKey]);
}

// Backups enthalten exakt das Obsidian-CM-Datenformat (schemaVersion + categories).
// Sie liegen außerhalb des Plugin-Installationsordners und werden durch ein
// Plugin-Update weder geändert noch gelöscht. Keine Notizen werden verändert.
function cmgrBackupFileName(kind, date = new Date()) {
  if (!['manual','automatic','pre-restore'].includes(kind)) throw new Error(uiText("ui.invalid-backup-type"));
  const stamp = new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '');
  const millisecond = String(new Date(date).getUTCMilliseconds()).padStart(3, '0');
  return `category-manager-${kind}-${stamp}-${millisecond}.json`;
}
function cmgrValidateBackupName(name) {
  if (typeof name !== 'string' || !CMGR_BACKUP_FILE_RE.test(name)) throw new Error(uiText("ui.invalid-backup-file-name"));
  return name;
}
function cmgrCatalogSummary(catalog) {
  assertCatalog(catalog);
  return { cats: catalog.categories.length, subs: catalog.categories.reduce((n,c) => n + c.subs.length, 0) + (catalog.unassignedSubs||[]).length };
}
async function cmgrEnsureBackupDirectory(adapter) {
  if (!await adapter.exists(CMGR_BACKUP_DIR)) await adapter.mkdir(CMGR_BACKUP_DIR);
}
async function cmgrWriteVerifiedBackup(adapter, catalog, kind, date = new Date()) {
  assertCatalog(catalog);
  await cmgrEnsureBackupDirectory(adapter);
  const data = JSON.stringify(catalog, null, 2) + '\n';
  const baseName = cmgrBackupFileName(kind, date);
  let path;
  for (let i = 0; i < 100; i++) {
    const name = i ? baseName.replace(/\.json$/, '-' + i + '.json') : baseName;
    const candidate = CMGR_BACKUP_DIR + '/' + name;
    if (!await adapter.exists(candidate)) { path = candidate; break; }
  }
  if (!path) throw new Error(uiText("ui.no-free-filename-for-a-new-catalog-backup"));
  await adapter.write(path, data);
  if (await adapter.read(path) !== data) throw new Error(uiText("ui.backup-could-not-be-verified-after-writing") + path);
  return path;
}
async function cmgrListBackups(adapter) {
  if (!await adapter.exists(CMGR_BACKUP_DIR)) return [];
  const result = await adapter.list(CMGR_BACKUP_DIR);
  return (result.files || []).filter(path => CMGR_BACKUP_FILE_RE.test(path.split('/').pop())).sort().reverse();
}
async function cmgrReadBackup(adapter, fileName) {
  const name = cmgrValidateBackupName(fileName);
  const raw = await adapter.read(CMGR_BACKUP_DIR + '/' + name);
  let data;
  try { data = JSON.parse(raw); }
  catch (_) { throw new Error(uiText("ui.backup-is-not-a-valid-json")); }
  assertCatalog(data);
  return data;
}
// Reiner Lese-Scan: Voraussetzung für eine spätere eindeutige Migration.
// Bei Mehrfach-CAT wird nicht geraten; nur exakt eine passende SUB-ID ist eindeutig.
function cmgrAuditNoteIdentity(catalog, frontmatter) {
  assertCatalog(catalog);
  const result=cmgrIdentityState(catalog,frontmatter);
  return {...result,status:result.status==='linked'?'ready':result.status};
}
async function cmgrScanIdentity(app, catalog) {
  const report = { total: 0, relevant: 0, ready: 0, linked: 0, blocked: 0, skipped: 0, problems: [] };
  for (const file of app.vault.getMarkdownFiles()) {
    report.total++;
    try {
      const fm = extractRawFrontmatter(await app.vault.cachedRead(file));
      const result = cmgrAuditNoteIdentity(catalog,fm);
      if (result.status === 'empty') { report.skipped++; continue; }
      report.relevant++;
      if (result.status === 'blocked') { report.blocked++; report.problems.push({ path:file.path, warnings:result.warnings }); }
      else { report.ready++; if(result.linked) report.linked++; }
    } catch (error) {
      report.blocked++; report.relevant++;
      report.problems.push({ path:file.path, warnings:[error?.message || String(error)] });
    }
  }
  return report;
}
// Ein älterer Katalog darf keine bereits in Notizen gespeicherten IDs zu
// anderen Werten umdeuten. Dieser Schutz betrifft nur die Wiederherstellung;
// der Löschvorgang erfolgt dagegen als bestätigte Transaktion für Notizen und Katalog.
async function cmgrAssertBackupCompatibleWithNotes(app, incoming) {
  if(typeof app.vault.getMarkdownFiles!=='function')return;
  for(const file of app.vault.getMarkdownFiles()) {
    const fm=extractRawFrontmatter(await app.vault.read(file));
    if(!cmgrPropertyExists(fm,PROPERTY_CAT_IDS)&&!cmgrPropertyExists(fm,PROPERTY_SUB_IDS))continue;
    const state=cmgrIdentityState(incoming,fm);
    if(state.status!=='linked')throw new Error(uiText("ui.restore-would-be-the-id-assignment-of-the-note")+file.path+uiText("ui.invalidate")+state.warnings.join('; '));
  }
}

// Missing catalog values are discovered without changing note content. In ID
// mode, each explicit single-CAT context owns its own SUB identity. A multi-CAT
// import never guesses an owner from unrelated notes' overlapping categories.
// Diese Vorprüfung schreibt weder Katalog noch Markdown-Dateien.
async function cmgrPlanAutoCatalogImport(app,catalog) {
  assertCatalog(catalog);
  const categories=new Map();
  const subs=new Map();
  const catalogCats=new Set(catalog.categories.map(cat=>keyOf(cat.name)));
  const catalogSubs=new Set(catalog.categories.flatMap(cat=>cat.subs.map(sub=>keyOf(sub.name))));
  let examined=0,invalid=0;
  const sourceFiles=new Map();
  for(const file of app.vault.getMarkdownFiles().slice().sort((a,b)=>sortDe(a.path,b.path))) {
    examined++;
    let fm,raw,cats,values;
    try{
      raw=await app.vault.read(file);
      fm=extractRawFrontmatter(raw);
      cats=readValues(fm,PROPERTY_CAT);
      values=readValues(fm,PROPERTY_SUB);
    }catch(_){invalid++;continue;}
    const knownCats=new Map();
    for(const name of cats){
      const clean=labelFromInput(name);
      if(!clean)continue;
      const key=keyOf(clean);
      knownCats.set(key,clean);
      if(!catalogCats.has(key)&&!categories.has(key))categories.set(key,{name:clean,path:file.path});
    }
    const group=[...knownCats.keys()];
    for(const name of values){
      const clean=labelFromInput(name);
      if(!clean)continue;
      const contextual=catalog.identityMode==='ids-v1'&&group.length===1;
      if(contextual?catalog.categories.some(cat=>keyOf(cat.name)===group[0]&&cat.subs.some(sub=>keyOf(sub.name)===keyOf(clean))):catalogSubs.has(keyOf(clean)))continue;
      const key=contextual?group[0]+'\u0000'+keyOf(clean):keyOf(clean);
      if(!subs.has(key))subs.set(key,{name:clean,contextual,intersection:null,paths:new Set(),occurrences:0});
      const record=subs.get(key);
      const context=new Set(group);
      record.intersection=record.intersection===null?context:new Set([...record.intersection].filter(k=>context.has(k)));
      record.paths.add(file.path);
      record.occurrences++;
    }
    if(knownCats.size||values.length)sourceFiles.set(file.path,{file,raw});
  }
  const next=clone(catalog);
  const addedCats=[];
  for(const entry of [...categories.values()].sort((a,b)=>sortDe(a.name,b.name))){
    if(!getCategory(next,entry.name)){
      const created=addCat(next,entry.name);
      addedCats.push({id:created.id,name:created.name});
    }
  }
  const addedSubs=[],registeredUnassigned=[],unresolved=[],assigned=[];
  if (!Array.isArray(next.unassignedSubs)) next.unassignedSubs=[];
  for(const record of [...subs.values()].sort((a,b)=>sortDe(a.name,b.name))){
    const candidates=[...(record.intersection||[])];
    const owner=candidates.length===1&&(catalog.identityMode!=='ids-v1'||record.contextual)?getCategory(next,candidates[0]):null;
    const oldUnassigned=next.unassignedSubs.find(sub=>keyOf(sub.name)===keyOf(record.name));
    if(owner){
      if(oldUnassigned){
        // Wird eine zuvor offene Zuordnung später eindeutig, bleibt die SUB-ID gleich.
        if(owner.subs.some(sub=>keyOf(sub.name)===keyOf(oldUnassigned.name)))
          throw new Error(uiText("ui.subcategory-already-available-under-cat")+oldUnassigned.name);
        next.unassignedSubs=next.unassignedSubs.filter(sub=>sub.id!==oldUnassigned.id);
        owner.subs.push({id:oldUnassigned.id,name:oldUnassigned.name});
        assigned.push({id:oldUnassigned.id,name:oldUnassigned.name,categoryId:owner.id,categoryName:owner.name});
      } else {
        const created=addSub(next,owner.name,record.name);
        addedSubs.push({id:created.id,name:created.name,categoryId:owner.id,categoryName:owner.name,occurrences:record.occurrences});
      }
    } else {
      if(!oldUnassigned&&!next.categories.some(cat=>cat.subs.some(sub=>keyOf(sub.name)===keyOf(record.name)))){
        const entry={id:makeId(),name:record.name};
        next.unassignedSubs.push(entry);
        registeredUnassigned.push({...entry,occurrences:record.occurrences});
      }
      unresolved.push({name:record.name,occurrences:record.occurrences,paths:[...record.paths],reason:uiText("ui.sub-registered-and-awaiting-assignment-to-a-cat")});
    }
  }
  assertCatalog(next);
  return {examined,invalid,cats:addedCats,subs:addedSubs,registeredUnassigned,assigned,unresolved,
    next,catalogFingerprint:JSON.stringify(catalog),sourceFiles:[...sourceFiles.values()]};
}
async function cmgrApplyAutoCatalogImport(plugin,plan,expectedRevision) {
  await plugin.suiteAssertCurrent?.();
  if(plugin.revision!==expectedRevision||JSON.stringify(plugin.catalog)!==plan.catalogFingerprint)
    throw new Error(uiText("ui.catalog-changed-since-the-preliminary-examination"));
  if(!plan.cats.length&&!plan.subs.length&&!plan.registeredUnassigned.length&&!plan.assigned.length)
    return {cats:0,subs:0,unassigned:0,assigned:0,unresolved:plan.unresolved.length};
  // Die Notizen auch IM serialisierten saveCatalog-Vorgang noch einmal
  // kontrollieren. Damit wird kein veralteter Katalogentwurf übernommen.
  const verifySources=async()=>{
    for(const item of plan.sourceFiles){
      if(plugin.app.vault.getAbstractFileByPath(item.file.path)!==item.file ||
         await plugin.app.vault.read(item.file)!==item.raw)
        throw new Error(uiText("ui.notes-changed-since-the-preliminary-check")+item.file.path);
    }
  };
  assertCatalog(plan.next);
  // saveCatalog erstellt das verifizierte automatische JSON-Backup und
  // serialisiert Katalogänderungen / schützt vor Revisionskonflikten.
  await plugin.saveCatalog(plan.next,expectedRevision,verifySources);
  return {cats:plan.cats.length,subs:plan.subs.length,unassigned:plan.registeredUnassigned.length,
    assigned:plan.assigned.length,unresolved:plan.unresolved.length};
}
// Ein einzelner Bedienvorgang: fehlende Werte zunächst nach Sicherung in
// den Katalog übernehmen, anschließend alle jetzt eindeutigen Notizen migrieren.
// Bei Fehlern bleibt der neu gesicherte Katalog erhalten und die Migration
// kann wiederholt werden; Notizen schreibt die Migration transaktional.
async function cmgrImportAndMigrate(plugin,expectedRevision,planOverride=null) {
  if(plugin.catalog?.identityMode==='names-v1')throw Error(uiText("ui.the-name-model-does-not-require-an-id-migration"));
  const incoming=planOverride||await cmgrPlanAutoCatalogImport(plugin.app,plugin.catalog);
  const imported=await cmgrApplyAutoCatalogImport(plugin,incoming,expectedRevision);
  const revision=plugin.revision;
  const plan=await cmgrPlanIdentityMigration(plugin.app,plugin.catalog,{repair:true});
  const migration=plan.ready.length?await cmgrApplyIdentityMigration(plugin,plan,revision):null;
  let enabled={};
  if(plugin.catalog.identityMode!=='ids-v1')enabled=await cmgrEnableIdMode(plugin,revision);
  return {importedCats:imported.cats,importedSubs:imported.subs,
    importedUnassigned:imported.unassigned,assigned:imported.assigned,
    migrated:migration?.changed||0,unresolved:plan.blocked.length,
    notesBackup:migration?.notesBackup||null,catalogBackup:migration?.catalogBackup||null,
    ...enabled};
}

// Die ID-Migration ist explizit, vorab geprüft und sichert jede zu ändernde
// Markdown-Notiz vollständig. Bereits migrierte, korrekt verknüpfte Notizen
// werden nie erneut geschrieben. Mehrdeutige Notizen bleiben unverändert.
async function cmgrEnableIdMode(plugin,expectedRevision) {
  if(plugin.catalog?.identityMode==='names-v1')throw Error(uiText("ui.the-name-model-remains-active-technical-ids-are-not"));
  const job=async()=>{
    await plugin.suiteAssertCurrent?.();
    if(!plugin.catalog||plugin.revision!==expectedRevision)throw new Error(uiText("ui.the-catalog-has-changed-since-the-preview"));
    if(plugin.catalog.identityMode==='ids-v1')return {already:true};
    const plan=await cmgrPlanIdentityMigration(plugin.app,plugin.catalog);
    if(plan.ready.length)throw new Error(uiText("ui.first-of-all")+plan.ready.length+uiText("ui.migrate-uniquely-recognizable-notes-automatically"));
    const next=clone(plugin.catalog);next.identityMode='ids-v1';assertCatalog(next);
    await cmgrWriteVerifiedBackup(plugin.app.vault.adapter,plugin.catalog,'automatic');
    await plugin.saveData(clone(next));plugin.catalog=next;plugin.revision++;cmgrNotifyCatalogChanged(plugin);
    return {enabled:true,linked:plan.linked,unresolved:plan.blocked.length};
  };
  const pending=plugin._saving.then(job);plugin._saving=pending.catch(()=>{});return pending;
}

// One explicit action: migrate every uniquely resolved note with full backups,
// then enable ID-based catalog operations even if unrelated notes remain unassigned.
// Unresolved notes are never changed or silently matched to the wrong CAT.
async function cmgrActivateIdentityMode(plugin,expectedRevision) {
  if(plugin.catalog?.identityMode==='names-v1')throw Error(uiText("ui.the-name-model-remains-active-technical-ids-are-not"));
  if(plugin.revision!==expectedRevision)throw new Error(uiText("ui.the-catalog-has-changed-since-the-preview"));
  if(plugin.catalog.identityMode==='ids-v1')return {already:true,migrated:0,unresolved:0};
  return cmgrImportAndMigrate(plugin,expectedRevision);
}

async function cmgrPlanIdentityMigration(app,catalog,{repair=false,paths=null}={}) {
  assertCatalog(catalog);
  const plan={total:0,empty:0,linked:0,ready:[],blocked:[],catalogFingerprint:JSON.stringify(catalog)};
  for(const file of app.vault.getMarkdownFiles().slice().sort((a,b)=>sortDe(a.path,b.path))) {
    if(paths&&!paths.has(file.path))continue;
    plan.total++;
    try {
      const raw=await app.vault.read(file);
      const fm=extractRawFrontmatter(raw);
      const strict=cmgrIdentityState(catalog,fm);
      const result=repair?cmgrIdentitySelection(catalog,fm):strict;
      if(result.status==='empty')plan.empty++;
      else if(result.status==='linked')plan.linked++;
      else if(result.status==='blocked')plan.blocked.push({path:file.path,warnings:result.warnings});
      else plan.ready.push({path:file.path,file,raw,repair:strict.status==='blocked',warnings:strict.warnings,catIds:result.cats.map(c=>c.id),subIds:result.subs.map(s=>s.id)});
    } catch(error) {plan.blocked.push({path:file.path,warnings:[error?.message||String(error)]});}
  }
  return plan;
}
function cmgrMigrationBackupName(date=new Date()) {
  const stamp=new Date(date).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'');
  return 'identity-migration-'+stamp+'-'+String(new Date(date).getUTCMilliseconds()).padStart(3,'0')+'.json';
}
async function cmgrCreateMigrationBackup(adapter,plan, date=new Date()) {
  await cmgrEnsureBackupDirectory(adapter);
  const payload=JSON.stringify({schemaVersion:1,createdAt:new Date(date).toISOString(),
    kind:'complete-markdown-pre-migration',
    entries:plan.ready.map(item=>({path:item.path,raw:item.raw}))},null,2)+'\n';
  const base=cmgrMigrationBackupName(date);
  let path=null;
  for(let i=0;i<100;i++){
    const name=i?base.replace(/\.json$/,'-'+i+'.json'):base;
    const candidate=CMGR_BACKUP_DIR+'/'+name;
    if(!await adapter.exists(candidate)){path=candidate;break;}
  }
  if(!path)throw new Error(uiText("ui.no-free-file-name-for-the-note-backup"));
  await adapter.write(path,payload);
  if(await adapter.read(path)!==payload)throw new Error(uiText("ui.note-backup-could-not-be-verified"));
  return path;
}
async function cmgrApplyIdentityMigration(plugin,plan,expectedRevision) {
  if(plugin.catalog?.identityMode==='names-v1')throw Error(uiText("ui.in-the-name-model-no-ids-are-written-in"));
  const job=async()=>{
    await plugin.suiteAssertCurrent?.();
    if(!plugin.catalog||plugin.revision!==expectedRevision||JSON.stringify(plugin.catalog)!==plan.catalogFingerprint)
      throw new Error(uiText("ui.the-catalog-has-changed-since-the-migration-preview"));
    if(plugin.cmgrUpdateInstalling||plugin.cmgrUpdateRestartRequired)throw new Error(uiText("ui.do-not-migrate-during-a-plugin-update"));
    if(!plan.ready.length)throw new Error(uiText("ui.no-clearly-identifiable-notes-on-migration-were-found"));
    // Vollständige Vorprüfung VOR dem ersten Schreibzugriff.
    for(const item of plan.ready){
      if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file||await plugin.app.vault.read(item.file)!==item.raw)
        throw new Error(uiText("ui.note-changed-since-preview")+item.path);
      const current=item.repair?cmgrIdentitySelection(plugin.catalog,extractRawFrontmatter(item.raw)):cmgrIdentityState(plugin.catalog,extractRawFrontmatter(item.raw));
      if(current.status!=='ready'||!same(current.cats.map(c=>c.id),item.catIds)||!same(current.subs.map(s=>s.id),item.subIds))
        throw new Error(uiText("ui.id-assignment-since-the-preview-no-longer-clear")+item.path);
    }
    // Zusätzliche Katalog-Sicherung UND lesbare vollständige Markdown-Sicherung.
    const catalogBackup=await cmgrWriteVerifiedBackup(plugin.app.vault.adapter,plugin.catalog,'manual');
    const notesBackup=await cmgrCreateMigrationBackup(plugin.app.vault.adapter,plan);
    const committed=[];
    try {
      for(const item of plan.ready) {
        await plugin.suiteAssertCurrent?.();
        if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file||await plugin.app.vault.read(item.file)!==item.raw)
          throw new Error(uiText("ui.note-changed-during-migration")+item.path);
        // Registrieren VOR Schreibversuch: auch partiell geschriebene Dateien absichern.
        const progress={file:item.file,path:item.path,raw:item.raw,after:null,expected:null};committed.push(progress);
        await plugin.app.fileManager.processFrontMatter(item.file,fm=>{
          const now=item.repair?cmgrIdentitySelection(plugin.catalog,fm):cmgrIdentityState(plugin.catalog,fm);
          if(now.status!=='ready'||!same(now.cats.map(c=>c.id),item.catIds)||!same(now.subs.map(s=>s.id),item.subIds))
            throw new Error(uiText("ui.note-properties-changed-at-the-same-time")+item.path);
          cmgrWriteIdentityProperties(fm,now);progress.expected=clone(fm);
        });
        progress.after=await plugin.app.vault.read(item.file);
        const result=cmgrIdentityState(plugin.catalog,extractRawFrontmatter(progress.after));
        if(result.status!=='linked'||!same(result.cats.map(c=>c.id),item.catIds)||!same(result.subs.map(s=>s.id),item.subIds))
          throw new Error(uiText("ui.checking-the-written-ids-failed")+item.path);
      }
      return {changed:committed.length,blocked:plan.blocked.length,notesBackup,catalogBackup};
    } catch(error) {
      const failures=[];
      for(const item of committed.reverse()) {
        try {
          if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file)throw new Error(uiText("ui.note-postponed"));
          const current=await plugin.app.vault.read(item.file);
          // Keine fremden Änderungen zurückschreiben.
          if(item.after!==null && current!==item.after)throw new Error(uiText("ui.note-changed-after-cm-migration"));
          const body=text=>text.replace(/^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/,'');
          if(current!==item.raw&&body(current)!==body(item.raw))throw new Error(uiText("ui.note-content-changed-in-parallel-original-in-backup"));
          if(item.after===null && current!==item.raw){
            if(!item.expected||!same(extractRawFrontmatter(current),item.expected))throw new Error(uiText("ui.unknown-part-write-state-original-in-backup-current-file"));
          }
          if(current!==item.raw)await plugin.app.vault.modify(item.file,item.raw);
          if(await plugin.app.vault.read(item.file)!==item.raw)throw new Error(uiText("ui.backlog-not-verified"));
        } catch(e){failures.push(item.path+': '+(e?.message||e));}
      }
      throw new Error('ID-Migration abgebrochen. '+(failures.length
        ?uiText("ui.recovery-income-return")+failures.slice(0,8).join('; ')+'). '
        :uiText("ui.reset-previous-changes"))+
        uiText("ui.backup-of-the-original-files")+notesBackup+'. Ursache: '+(error?.message||error));
    }
  };
  const pending=plugin._saving.then(job);
  plugin._saving=pending.catch(()=>{});
  return pending;
}

async function cmgrCopyId(id) {
  if (globalThis.navigator?.clipboard?.writeText) {
    await globalThis.navigator.clipboard.writeText(id);
    return;
  }
  throw new Error(uiText("ui.intermediate-storage-not-available"));
}

function createButton(parent, text, callback, options = {}) {
  const btn = parent.createEl('button', { text, cls: 'cmgr-button' + (options.primary ? ' mod-cta' : '') });
  if (options.cls) for (const token of options.cls.split(/\s+/).filter(Boolean)) btn.addClass(token);
  btn.type = 'button';
  btn.disabled = Boolean(options.disabled);
  btn.addEventListener('click', () => void callback());
  return btn;
}
function notifyError(error) {
  new Notice(uiText("ui.category-manager") + (error instanceof Error ? error.message : String(error)), 9000);
}
function getActiveFile(app) {
  // Nur die aktuell fokussierte Markdown-Notiz, keine zufällige zuletzt geöffnete Datei.
  // Die globale Befehlspalette darf den Fokus besitzen. Die zuletzt aktive
  // Datei liefert Workspace#getActiveFile, ohne die Aktion auszublenden.
  const file = app.workspace.getActiveFile?.();
  if (file && file.extension === 'md') return file;
  const view = app.workspace.getActiveViewOfType?.(MarkdownView);
  return view && view.file?.extension === 'md' ? view.file : null;
}

class CategoryManagerPlugin extends Plugin {
  async onload() {
    this.revision = 0;
    this._saving = Promise.resolve();
    this._propertiesObserver = null;
    this._modalDiscoveryObserver = null;
    this._observedPropertyScopes = [];
    this._observedModalHosts = [];
    this._mountScheduled = false;
    this.cmgrUpdateInstalling = false;
    this.cmgrUpdateRestartRequired = false;
    this._isUnloaded = false;
    this._catalogDiscoveryPaths = new Set();
    this._catalogVaultEpoch = 0;
    this._catalogSyncedEpoch = -1;
    this._catalogSyncedRevision = -1;
    this._catalogSyncPromise = null;
    this._catalogDiscoveryTimer = null;
    this.register(() => {
      this._isUnloaded = true;
      this._discoveryNotice?.hide?.();
      this._catalogModal?.close();
      if (this._catalogDiscoveryTimer) clearTimeout(this._catalogDiscoveryTimer);
    });
    const loaded = await this.loadData();
    this.catalog = loaded == null ? {...blankCatalog(),identityMode:'names-v1'} : loaded;
    try { assertCatalog(this.catalog); }
    catch (error) {
      this.catalog = null;
      notifyError(error);
      // Bei fehlerhafter data.json weder ein leeres Ersatzdokument speichern noch Notizen bearbeiten.
    }

    if(this.catalog)cmgrInstallFrontmatterGuard(this);

    this.addCommand({
      id: 'edit-note-categories', name: uiText("ui.edit-categories-current-note"),
      // Keine checkCallback: andernfalls verschwindet der Befehl, sobald
      // beispielsweise die Eigenschaftenleiste oder die Befehlspalette fokussiert ist.
      callback: () => {
        const file = getActiveFile(this.app);
        if (!file) { new Notice(uiText("ui.open-a-markdown-note-first")); return; }
        void this.openEditor(file);
      }
    });
    this.addCommand({
      id: 'manage-category-catalog', name: uiText("ui.manage-category-catalog"),
      callback: () => this.openCatalog()
    });
    this.addCommand({
      id: 'import-existing-categories', name: uiText("ui.import-cat-sub-from-existing-notes"),
      callback: () => void this.openImport()
    });
    this.addCommand({ id: 'backup-category-catalog', name: uiText("ui.back-up-category-catalog"), callback: () => void this.backupWithNotice() });
    this.addCommand({ id: 'restore-category-catalog', name: uiText("ui.restore-category-catalog"), callback: () => new CmgrBackupRestoreModal(this.app, this).open() });
    this.addCommand({ id: 'audit-category-identities', name: uiText("ui.check-cat-sub-mappings-for-ambiguity-read"), callback: () => new CmgrIdentityAuditModal(this.app, this).open() });
    this.addCommand({ id: 'migrate-category-identities', name: uiText("ui.check-and-repair-cat-sub-with-full"), callback: () => new CmgrMigrationModal(this.app, this).open() });
    this.addCommand({ id: 'enable-category-ids', name: uiText("ui.allow-the-same-sub-name-under-different"), callback: () => new CmgrEnableIdModeModal(this.app, this).open() });
    // Kein redundanter Ribbon-Eintrag: der Katalog ist direkt aus VTN erreichbar.
    this.addSettingTab(new CategorySettings(this.app, this));

    // Offizielle Bases-Ansichtsregistrierung: Filter/Sortierung stammen aus
    // BasesQueryResult; keine DOM-Manipulation der eingebauten Tabellenansicht.
    if (typeof this.registerBasesView === 'function' && typeof BasesView === 'function') {
      const pageOptions = () => [{
        type: 'dropdown',
        displayName: uiText("ui.notes-per-page"),
        key: 'cmgrPageSize',
        default: String(BASES_PAGE_SIZE),
        options: Object.fromEntries(BASES_PAGE_SIZES.map(size => [String(size), String(size)]))
      }];
      this.registerBasesView(BASES_VIEW_TYPE, {
        name: uiText("ui.cat-sub-categorization"), icon: 'tags',
        factory: (controller, containerEl) => new CmgrBasesTableView(controller, containerEl, this),
        options: pageOptions
      });
      this.registerBasesView(BASES_SELECTION_TABLE_TYPE, {
        name: uiText("bases.selectionTable"), icon: 'table',
        factory: (controller, containerEl) => new CmgrBasesTableView(controller, containerEl, this, true),
        options: () => [
          {...pageOptions()[0], displayName: uiText("bases.rowsPerPage")},
          {type:'toggle', key:'cmgrOpenFilesInModal', displayName:uiText("bases.openFilesInModal"), default:true}
        ]
      });
    }


    // Ein einziger dezenter Direktzugriff pro Eigenschaftenbereich (CAT vor SUB).
    // Öffnet denselben separaten Modal-Editor wie die Befehlspalette.
    // Native Eingabefelder und native Vorschlagslisten bleiben unangetastet.
    if (this.app.workspace.onLayoutReady) {
      this.app.workspace.onLayoutReady(() => {
        if (this._isUnloaded) return;
        this.initInlineProperties();
        if(this.catalog){for(const file of this.app.vault.getMarkdownFiles())this._catalogDiscoveryPaths.add(file.path);void this.refreshDiscoveredValues().catch(notifyError);}
      });
    } else {
      this.initInlineProperties();
    }
    // Im nativen Eigenschaften-Editor neu eingetragene CAT/SUB-Werte ebenfalls
    // erkennen. Der häufige Fall (bereits bekannter Name) liest nur die
    // geänderte Notiz; einen vollständigen Vault-Scan gibt es nur bei neuen Werten.
    if (typeof this.app.vault.on === 'function') {
      const invalidate=(file,oldPath)=>{if(file?.extension==='md' || Array.isArray(file?.children) || (typeof oldPath==='string' && /\.md$/i.test(oldPath)))this._catalogVaultEpoch++;};
      for(const event of ['modify','create','delete','rename'])this.registerEvent(this.app.vault.on(event,invalidate));
      const scheduleDiscovery = file => {
        if (this._isUnloaded || this.suiteSyncBlocked || !this.catalog || file?.extension !== 'md') return;
        this._catalogDiscoveryPaths.add(file.path);
        if (this._catalogDiscoveryTimer) clearTimeout(this._catalogDiscoveryTimer);
        this._catalogDiscoveryTimer=setTimeout(() => {
          this._catalogDiscoveryTimer=null;
          void this.refreshDiscoveredValues().catch(error=>console.warn('[Category Manager] Katalogabgleich:',error));
        },1200);
      };
      this.registerEvent(this.app.vault.on('modify', scheduleDiscovery));
      this.registerEvent(this.app.vault.on('create', scheduleDiscovery));
    }
    if (this.app.workspace.on) {
      this.registerEvent(this.app.workspace.on('layout-change', () => this.scheduleInlineMount()));
      this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.scheduleInlineMount()));
      this.registerEvent(this.app.workspace.on('file-open', () => this.scheduleInlineMount()));
    }


    // Optionales, versioniertes API für VN/VTN/LMS. CM allein prüft die
    // gültige CAT-/SUB-Hierarchie; andere Plugins bleiben eigenständig.
    this.api = Object.freeze({
      version: 2,
      managedProperties: Object.freeze([PROPERTY_CAT, PROPERTY_SUB]),
      categoryFilterVersion: 1,
      propertyBatchVersion: 1,
      createPropertyBatch: async input=>{const session=new CmgrPropertyBatch(this,cmgrResolveApiFiles(this.app,input));await session.load();return session;},
      resolveCategoryFilters: filters => cmgrResolveCategoryFilters(this.catalog,filters),
      matchesCategoryFilter: (frontmatter,filter) => cmgrCategoryFilterMatches(this.catalog,frontmatter,filter),
      getCatalog: () => this.catalog ? cmgrEffectiveNameCatalog(this) : null,
      createCategoryDraft: () => ({catalog:clone(this.catalog),initial:clone(this.catalog),revision:this.revision}),
      categoryDraftCatalog: draft => {const shadow=Object.create(this);shadow.catalog=draft.catalog;return cmgrEffectiveNameCatalog(shadow);},
      addCategoryDraftValue: (draft,key,raw,cats) => cmgrAddDraftValue(draft.catalog,key,raw,cats),
      saveCategoryDraft: async draft => {
        if(same(draft.catalog,draft.initial))return;
        await this.saveCatalog(draft.catalog,draft.revision);
        draft.revision=this.revision;draft.initial=clone(draft.catalog);
      },
      groupSubsForSelection: (catalog,cats,subs,all)=>cmgrNameSubGroups(catalog,cats,subs,all),
      getSubcategories: (catNames) => this.catalog ? this.catalog.categories
        .filter((c) => Array.isArray(catNames) && catNames.some((name) => keyOf(name) === keyOf(c.name)))
        .flatMap((c) => c.subs.map((s) => ({ category: c.name, categoryId:c.id, id:s.id, name: s.name }))) : [],
      openForFile: (file) => this.openEditor(file),
      supportsEmptyProperties: true,
      openForFiles: (files, options) => this.openForFiles(files, options),
      openCatalog: () => this.openCatalog()
    });
    cmgrNotifyCatalogChanged(this);
    this.register(() => { this.api = null; cmgrNotifyCatalogChanged(this); });
  }
  // Workspace tabs and the native editor hosted inside the VN modal are both
  // supported. VN moves a registered Markdown leaf into an Obsidian Modal,
  // outside workspace.containerEl; querying only the workspace misses it.
  inlinePropertyScopes() {
    const workspaceRoot = this.app.workspace?.containerEl;
    if (!workspaceRoot) return [];
    const result = [workspaceRoot];
    const doc = workspaceRoot.ownerDocument;
    for (const modal of doc?.querySelectorAll?.('.lms-modal-editor-window') || []) {
      if (modal.isConnected && !workspaceRoot.contains(modal)) result.push(modal);
    }
    return result;
  }
  observeInlinePropertyScopes() {
    if (!this._propertiesObserver) return;
    const scopes = this.inlinePropertyScopes();
    if (scopes.length === this._observedPropertyScopes.length &&
        scopes.every((scope, index) => scope === this._observedPropertyScopes[index])) return;
    this._propertiesObserver.disconnect();
    for (const scope of scopes) {
      this._propertiesObserver.observe(scope, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['data-property-key']
      });
    }
    this._observedPropertyScopes = scopes;
  }
  observeInlineModalHosts() {
    if (!this._modalDiscoveryObserver) return;
    const workspaceRoot = this.app.workspace?.containerEl;
    const doc = workspaceRoot?.ownerDocument;
    const parents = [doc?.body, workspaceRoot?.closest?.('.app-container'),
      ...(doc?.querySelectorAll?.('.modal-container') || [])]
      .filter((el, index, list) => el && list.indexOf(el) === index);
    if (parents.length === this._observedModalHosts.length &&
        parents.every((el, index) => el === this._observedModalHosts[index])) return;
    this._modalDiscoveryObserver.disconnect();
    for (const parent of parents) this._modalDiscoveryObserver.observe(parent, { childList: true });
    this._observedModalHosts = parents;
  }
  // Observe relevant native property changes, not CodeMirror text churn.
  initInlineProperties() {
    const workspaceRoot = this.app.workspace?.containerEl;
    if (this._propertiesObserver || !workspaceRoot || typeof MutationObserver === 'undefined') {
      this.mountInlineProperties();
      return;
    }
    this._propertiesObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes' && record.target?.matches?.('.metadata-property')) {
          this.scheduleInlineMount();
          return;
        }
        // Obsidian can rebuild a metadata list after editing CAT, removing the
        // CM trigger *without* changing or replacing any .metadata-property row.
        // The previous observer silently ignored this host-only removal.
        for (const node of record.removedNodes || []) {
          if (node.nodeType === 1 && node.matches?.('.cmgr-inline-trigger-host[data-cmgr-single-shortcut]')) {
            this.scheduleInlineMount();
            return;
          }
        }
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node.nodeType !== 1 || node.classList?.contains('cmgr-inline-panel') ||
              node.matches?.('.cmgr-inline-trigger-host[data-cmgr-single-shortcut]')) continue;
          if (node.matches?.('.metadata-property, .metadata-properties, .metadata-container, .metadata-properties-heading') ||
              node.querySelector?.('.metadata-property')) {
            this.scheduleInlineMount();
            return;
          }
        }
      }
    });
    this.observeInlinePropertyScopes();

    // Modal windows normally enter/leave the document as top-level siblings of
    // the workspace. Only watch direct child additions of the modal hosts;
    // never attach a document-wide subtree observer to every editor keystroke.
    this._modalDiscoveryObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node.nodeType !== 1) continue;
          if (node.matches?.('.modal-container, .lms-modal-editor-window') ||
              node.querySelector?.('.lms-modal-editor-window')) {
            this.scheduleInlineMount();
            return;
          }
        }
      }
    });
    this.observeInlineModalHosts();
    this.register(() => {
      this._propertiesObserver?.disconnect();
      this._propertiesObserver = null;
      this._modalDiscoveryObserver?.disconnect();
      this._modalDiscoveryObserver = null;
      for (const scope of this.inlinePropertyScopes()) {
        for (const host of scope.querySelectorAll('.cmgr-inline-trigger-host[data-cmgr-single-shortcut]')) host.remove();
        for (const group of scope.querySelectorAll('.cmgr-has-inline-trigger, .cmgr-inline-heading')) {
          group.classList.remove('cmgr-has-inline-trigger', 'cmgr-inline-heading');
        }
      }
      this._observedPropertyScopes = [];
      this._observedModalHosts = [];
    });
    this.mountInlineProperties();
  }
  scheduleInlineMount() {
    if (this._mountScheduled) return;
    this._mountScheduled = true;
    Promise.resolve().then(() => {
      this._mountScheduled = false;
      this.mountInlineProperties();
    });
  }
  mountInlineProperties() {
    if (this._isUnloaded) return;
    if(this.catalog)cmgrGuardMetadataViews(this);
    const root = this.app.workspace?.containerEl;
    if (!root || !this.catalog) return;
    this.observeInlinePropertyScopes();
    this.observeInlineModalHosts();
    const scopes = this.inlinePropertyScopes();

    // Keep exactly one CAT/SUB shortcut per note properties group. CAT wins
    // when present; SUB is the fallback for notes without a CAT property.
    // Group by the native property list, never by the whole workspace: several
    // split panes may display the same note independently.
    const groups = new Map();
    for (const row of scopes.flatMap((scope) => Array.from(scope.querySelectorAll('.metadata-property[data-property-key]')))) {
      const key = keyOf(row.getAttribute('data-property-key'));
      if (key !== 'cat' && key !== 'sub') continue;
      if (!row.closest('.markdown-source-view, .markdown-preview-view, .markdown-reading-view')) continue;
      const group = row.closest('.metadata-properties') || row.closest('.metadata-container') ||
        row.closest('.markdown-source-view, .markdown-preview-view, .markdown-reading-view');
      if (!group) continue;
      if (!groups.has(group)) groups.set(group, { cat: null, sub: null });
      const entry = groups.get(group);
      if (!entry[key]) entry[key] = row;
    }

    const keep = new Set();
    for (const [group, entry] of groups) {
      const target = entry.cat || entry.sub;
      if (!target) continue;

      const heading = group.closest('.lms-modal-editor-window')
        ? group.closest('.metadata-container')?.querySelector(':scope > .metadata-properties-heading')
        : null;
      const placement = heading || group;
      group.classList.toggle('cmgr-has-inline-trigger', !heading);
      let host = placement.querySelector(':scope > .cmgr-inline-trigger-host[data-cmgr-single-shortcut]');
      if (!host) {
        host = target.ownerDocument.createElement('div');
        host.className = 'cmgr-inline-trigger-host';
        host.dataset.cmgrSingleShortcut = 'true';
      }

      let btn = host.querySelector(':scope > .cmgr-inline-trigger');
      if (!btn) {
        btn = target.ownerDocument.createElement('button');
        btn.type = 'button';
        btn.className = 'cmgr-inline-trigger';
        btn.dataset.cmgrSingleShortcut = 'true';
        const assignCategories = uiText("ui.assign-categories");
        btn.textContent = heading ? assignCategories : 'CAT/SUB';
        setCmgrAccessibleName(btn, heading ? assignCategories : uiText("ui.processing-categories-and-subcategories"));
        if (heading) btn.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        });
        btn.addEventListener('mousedown', (event) => event.stopPropagation());
        btn.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const file = this.fileForPropertyGroup(group) || (target ? this.fileForPropertyRow(target) : null);
          if (!file) {
            new Notice(uiText("ui.category-picker-could-not-identify-the-associated"));
            return;
          }
          void this.openEditor(file);
        });
        host.appendChild(btn);
      }

      if (heading) {
        if (host.parentElement !== heading) heading.appendChild(host);
        heading.classList.add('cmgr-inline-heading');
        keep.add(host);
        keep.add(btn);
        continue;
      }
      if (host.parentElement !== group) {
        const addButton = group.querySelector(':scope > .metadata-add-button, :scope > .metadata-property-add-button, :scope > .metadata-add-button-container');
        if (addButton) group.insertBefore(host, addButton);
        else group.appendChild(host);
      }

      // Place the standalone button into a dedicated CSS grid column.
      // The row span covers CAT and SUB, so CSS vertically centres the
      // button against both rows without viewport/offset measurements.
      // Non-category property rows stay entirely in the left column.
      const directChildren = Array.from(group.children).filter((child) => child !== host);
      const rowNumbers = [entry.cat, entry.sub]
        .filter(Boolean)
        .map((row) => directChildren.indexOf(row))
        .filter((index) => index >= 0);
      if (rowNumbers.length) {
        const startRow = Math.min(...rowNumbers) + 1;
        const endRowExclusive = Math.max(...rowNumbers) + 2;
        host.style.gridRow = `${startRow} / ${endRowExclusive}`;
        host.style.top = '';
      } else {
        host.style.gridRow = '';
      }
      keep.add(host);
      keep.add(btn);
    }
    // Remove leftovers on renamed properties and from groups that disappeared.
    // CM never touches Obsidian's own property controls.
    for (const scope of scopes) {
      for (const host of scope.querySelectorAll('.cmgr-inline-trigger-host[data-cmgr-single-shortcut]')) {
        if (!keep.has(host)) host.remove();
      }
      for (const heading of scope.querySelectorAll('.metadata-properties-heading.cmgr-inline-heading')) {
        if (!heading.querySelector(':scope > .cmgr-inline-trigger-host')) heading.classList.remove('cmgr-inline-heading');
      }
      for (const btn of scope.querySelectorAll('.cmgr-inline-trigger[data-cmgr-single-shortcut]')) {
        if (!keep.has(btn)) btn.remove();
      }
      for (const group of scope.querySelectorAll('.metadata-properties.cmgr-has-inline-trigger, .metadata-container.cmgr-has-inline-trigger')) {
        if (!groups.has(group)) group.classList.remove('cmgr-has-inline-trigger');
      }
    }
  }
  fileForPropertyGroup(group) {
    if (!group) return null;
    const rows = group.querySelectorAll('.metadata-property[data-property-key]');
    for (const row of rows) {
      const file = this.fileForPropertyRow(row);
      if (file) return file;
    }
    return null;
  }
  fileForPropertyRow(row) {
    let result = null;
    this.app.workspace.iterateAllLeaves?.((leaf) => {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file && view.containerEl?.contains(row)) {
        result = view.file;
      }
    });
    // Bei fehlender Leaf-Zuordnung nicht in irgendeine andere Notiz schreiben.
    return result;
  }
  async backupWithNotice() {
    try {
      const path = await this.saveBackup('manual');
      new Notice(uiText("ui.catalogue-secured") + path, 10000);
    } catch (error) { notifyError(error); }
  }
  async saveBackup(kind = 'manual') {
    if (!this.catalog) throw new Error(uiText("ui.catalog-is-not-available-backup-is-not-created"));
    return cmgrWriteVerifiedBackup(this.app.vault.adapter, this.catalog, kind);
  }
  async listBackups() {
    return cmgrListBackups(this.app.vault.adapter);
  }
  async loadBackupForPreview(fileName) {
    return cmgrReadBackup(this.app.vault.adapter, fileName);
  }
  async restoreBackup(fileName, expectedRevision) {
    const job = async () => {
      await this.suiteAssertCurrent?.();
      if (this.cmgrUpdateInstalling || this.cmgrUpdateRestartRequired) throw new Error(uiText("ui.no-recovery-during-the-update"));
      if (!this.catalog || this.revision !== expectedRevision) throw new Error(uiText("ui.the-catalog-has-since-been-changed"));
      const next = await this.loadBackupForPreview(fileName);
      if(this.catalog.identityMode==='names-v1'&&next.identityMode!=='names-v1')throw Error(uiText("ui.this-backup-is-part-of-the-previous-id-model"));
      await cmgrAssertBackupCompatibleWithNotes(this.app,next);
      await cmgrWriteVerifiedBackup(this.app.vault.adapter, this.catalog, 'pre-restore');
      await this.saveData(clone(next));
      this.catalog = clone(next);
      this.revision += 1;
      cmgrNotifyCatalogChanged(this);
      return cmgrCatalogSummary(next);
    };
    const pending = this._saving.then(job);
    this._saving = pending.catch(() => {});
    return pending;
  }
  async saveCatalog(next, expectedRevision, beforeWrite = null, notify = true) {
    // Schreiboperationen serialisieren, um parallele Dialoge ohne stille Überschreibungen zu behandeln.
    const job = async () => {
      await this.suiteAssertCurrent?.();
      if (this.cmgrUpdateInstalling || this.cmgrUpdateRestartRequired) throw new Error(uiText("ui.do-not-make-any-changes-to-the-catalog-during"));
      if (!this.catalog) throw new Error(uiText("ui.the-catalog-is-not-available"));
      if (this.revision !== expectedRevision) throw new Error(uiText("ui.the-catalog-has-since-been-changed-2"));
      assertCatalog(next);
      if (beforeWrite) await beforeWrite();
      if (!same(next, this.catalog)) await cmgrWriteVerifiedBackup(this.app.vault.adapter, this.catalog, 'automatic');
      await this.saveData(clone(next));
      this.catalog = clone(next);
      this.revision += 1;
      if (notify) cmgrNotifyCatalogChanged(this);
    };
    const pending = this._saving.then(job);
    this._saving = pending.catch(() => {});
    return pending;
  }
  async openEditor(file, options = {}) {
    if (!this.catalog) { new Notice(uiText("ui.the-catalog-is-unavailable-check-data-json")); return; }
    if (!file || file.extension !== 'md' || this.app.vault.getAbstractFileByPath(file.path) !== file) {
      new Notice(uiText("ui.choose-an-existing-markdown-note")); return;
    }
    try {
      // Native property edits may still be queued in an editor buffer when
      // CAT/SUB is clicked immediately. Flush that note before taking the
      // guarded snapshot, including the native editor inside the VN modal.
      const pending=[];this.app.workspace?.iterateAllLeaves?.(leaf=>{const view=leaf.view;if(view instanceof MarkdownView&&view.file===file&&(view.dirty||view.savePromise))pending.push(view);});
      if(pending.length>1)throw new Error(uiText("ui.multiple-unsave-views-of-the-same-note-please-save"));
      if(pending.length)await pending[0].save();
      const content = await this.app.vault.read(file);
      const fm = extractRawFrontmatter(content);
      const cats = readValues(fm, PROPERTY_CAT);
      const subs = readValues(fm, PROPERTY_SUB);
      const identity=cmgrIdentityState(this.catalog,fm);
      new NoteEditor(this.app, this, file, cats, subs, {...options,identity,selection:cmgrIdentitySelection(this.catalog,fm),
        originalRaw:content,initialCatIds:readValues(fm,PROPERTY_CAT_IDS),initialSubIds:readValues(fm,PROPERTY_SUB_IDS)}).open();
    } catch (error) { notifyError(error); }
  }
  // API v2 – Momentaufnahme der von VN übergebenen Notizen.
  // Die gesamte Anfrage ablehnen, falls auch nur ein Pfad ungültig ist.
  // CM verwendet seinen bestehenden sicheren Mehrfachdialog.
  async openForFiles(input, options = {}) {
    if (!this.catalog) { new Notice(uiText("ui.the-catalog-is-unavailable-check-data-json")); return false; }
    let files;
    try { files = cmgrResolveApiFiles(this.app, input); }
    catch (error) { new Notice(uiText("ui.categorization-not-open") + error.message); return false; }
    if (files.length === 1 && !options?.ensureFields) { await this.openEditor(files[0]); return true; }
    new CmgrBulkModal(this.app, this, files, options).open();
    return true;
  }
  async refreshDiscoveredValues() {
    if(this.catalog?.identityMode==='names-v1'){this._catalogDiscoveryPaths.clear();this._identityIssues?.clear();this._discoveryNotice?.hide?.();return;}
    if(!this.catalog||this._isUnloaded||this.suiteSyncBlocked)return;
    await this.suiteAssertCurrent?.();
    const paths=new Set(this._catalogDiscoveryPaths);this._catalogDiscoveryPaths.clear();
    if(!paths.size)return;
    // A vault event cannot tell a local import from a sync download. Passive
    // discovery must never rewrite incoming notes or allocate competing IDs.
    const catalog=this.catalog,revision=this.revision;
    const plan=await cmgrPlanIdentityMigration(this.app,catalog,{repair:true,paths});
    if(this._isUnloaded||this.suiteSyncBlocked)return;
    if(this.catalog!==catalog||this.revision!==revision){if(this.catalog?.identityMode!=='names-v1')for(const path of paths)this._catalogDiscoveryPaths.add(path);return;}
    this._identityIssues ||= new Map();
    for(const path of paths)if(!plan.blocked.some(item=>item.path===path)&&!plan.ready.some(item=>item.path===path))this._identityIssues.delete(path);
    for(const item of plan.ready)this._identityIssues.set(item.path,uiText("ui.ids-can-be-supplemented-or-corrected-after-an-examination"));
    for(const item of plan.blocked)this._identityIssues.set(item.path,item.warnings.join('; '));
    // Startup and synchronized note receipt are passive. Keep findings for
    // explicit inspection; never prompt the user to migrate IDs from a scan.
    this._discoveryNotice?.hide?.();
  }
  async syncCatalogFromVault() {
    if(!this.catalog || this._isUnloaded || this.suiteSyncBlocked)return null;
    await this.suiteAssertCurrent?.();
    if(this._catalogSyncPromise)return this._catalogSyncPromise;
    const epoch=this._catalogVaultEpoch||0;
    if(this._catalogSyncedEpoch===epoch && this._catalogSyncedRevision===this.revision)return null;
    const run=async()=>{
      for(let attempt=0;attempt<3;attempt++){
        const revision=this.revision;
        const plan=await cmgrPlanAutoCatalogImport(this.app,this.catalog);
        if(this._isUnloaded)return null;
        try {
          const result=await cmgrApplyAutoCatalogImport(this,plan,revision);
          // Cache only a complete, current scan. A missing source or note
          // change keeps the next explicit reconciliation eligible to retry.
          const applied=(result.cats+result.subs+result.unassigned+result.assigned)>0;
          if(!plan.invalid && epoch===(this._catalogVaultEpoch||0) && this.revision===revision+(applied?1:0)){
            this._catalogSyncedEpoch=epoch;this._catalogSyncedRevision=this.revision;
          }
          return result;
        }catch(error){if(attempt===2 || !/seit der Vorprüfung geändert/.test(error?.message||''))throw error;}
      }
    };
    const pending=run();this._catalogSyncPromise=pending;
    try{return await pending;}finally{if(this._catalogSyncPromise===pending)this._catalogSyncPromise=null;}
  }
  async openCatalog() {
    if (!this.catalog) { new Notice(uiText("ui.the-catalog-is-unavailable-check-data-json")); return; }
    if(this._catalogModal && !this._catalogModal.closed && this._catalogModal.modalEl?.isConnected)return;
    const modal=new CatalogModal(this.app,this);this._catalogModal=modal;
    modal.loading=true;modal.busy=true;modal.open();
    try {
      const result=await this.syncCatalogFromVault();
      if(result && (result.cats+result.subs+result.unassigned+result.assigned)>0)
        new Notice(uiText("ui.cat-sub-catalogue-compared")+result.cats+' CAT, '+result.subs+uiText("ui.sub-with-cat")+result.unassigned+uiText("ui.re-registered-sub-without-cat"));
    } catch(error) {if(!this._isUnloaded)notifyError(error);}
    finally {
      if(!this._isUnloaded && !modal.closed){modal.draft=clone(this.catalog);modal.baseRevision=this.revision;modal.loading=false;modal.busy=false;modal.render();}
    }
  }
  async openImport() {
    if (!this.catalog) { new Notice(uiText("ui.the-catalog-is-unavailable-check-data-json")); return; }
    try {
      const scan = await scanNotes(this.app);
      new ImportModal(this.app, this, scan).open();
    } catch (error) { notifyError(error); }
  }
}

// API-Eingaben ausschließlich in noch vorhandene Markdown-Dateien auflösen.
// Keine stillschweigende Abweichung auf aktive Notiz oder falsche Dateipfade.
function cmgrResolveApiFiles(app, input) {
  if (!Array.isArray(input) || !input.length) throw new Error(uiText("ui.please-select-at-least-one-note"));
  if (input.length > 5000) throw new Error(uiText("ui.too-many-notes-in-one-selection"));
  const seen = new Set();
  const files = [];
  for (const entry of input) {
    const path = typeof entry === 'string' ? entry : entry?.path;
    if (typeof path !== 'string' || !path || path.includes('\0')) throw new Error(uiText("ui.invalid-note-path"));
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md' || file.path !== path) {
      throw new Error(uiText("ui.no-markdown-note-2") + path);
    }
    if (!seen.has(file.path)) { seen.add(file.path); files.push(file); }
  }
  return files;
}

// Frontmatter sicher ohne Änderung lesen: Obsidian-eigener YAML-Parser, keine Regex zum Schreiben.
function extractRawFrontmatter(content) {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return {};
  const lines = content.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---' || lines[i] === '...') { end = i; break; }
  }
  if (end < 0) throw new Error(uiText("ui.frontmatter-block-detected-without-termination-no-change-made"));
  const yaml = lines.slice(1, end).join('\n');
  let fm;
  try { fm = parseYaml(yaml); }
  catch (error) { throw new Error(uiText("ui.yaml-could-not-be-read-please-check-front-matter")); }
  if (fm == null) return {};
  if (typeof fm !== 'object' || Array.isArray(fm)) throw new Error('Frontmatter muss ein YAML-Objekt sein.');
  return fm;
}

// Verschieben ohne Layout-Reads während der Bewegung: Mauskoordinaten und
// Dialoggeometrie werden ausschließlich beim Start der Geste gelesen.
function enableCmgrModalDrag(modalEl) {
  const header = modalEl.querySelector?.('.modal-header');
  const doc = modalEl.ownerDocument;
  const win = doc?.defaultView;
  if (!header || !doc || !win) return () => {};
  let x = 0, y = 0, drag = null;
  function stop() {
    drag = null;
    doc.removeEventListener('pointermove', move);
    doc.removeEventListener('pointerup', stop);
    doc.removeEventListener('pointercancel', stop);
  }
  function move(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.pointerX;
    const dy = event.clientY - drag.pointerY;
    const nx = Math.max(12 - drag.bounds.left, Math.min(win.innerWidth - 12 - drag.bounds.right, dx));
    // Bei kleinen Displays bleibt mindestens die Titelleiste erreichbar.
    const bottomLimit = drag.bounds.height <= win.innerHeight - 24
      ? win.innerHeight - 12 - drag.bounds.bottom
      : win.innerHeight - 56 - drag.bounds.top;
    const ny = Math.max(12 - drag.bounds.top, Math.min(bottomLimit, dy));
    x = drag.originX + nx;
    y = drag.originY + ny;
    // Individuelle translate-Eigenschaft erhält bestehende Obsidian-Transforms.
    modalEl.style.translate = x + 'px ' + y + 'px';
    if (event.cancelable) event.preventDefault();
  }
  function start(event) {
    if (event.button !== 0 || event.isPrimary === false) return;
    // Der Schließen-Button bleibt immer anklickbar.
    if (event.target?.closest?.('.modal-close-button, button, a, input, select')) return;
    const rect = modalEl.getBoundingClientRect();
    drag = { id: event.pointerId, pointerX: event.clientX, pointerY: event.clientY,
      originX: x, originY: y, bounds: rect };
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', stop);
    doc.addEventListener('pointercancel', stop);
  }
  header.addEventListener('pointerdown', start);
  return () => {
    stop();
    header.removeEventListener('pointerdown', start);
    modalEl.style.translate = '';
  };
}

// One category workspace: compact devices switch panes; the body alone scrolls.
function cmgrCategoryBody(modal, root) {
  modal.categoryPane ||= 'CAT';
  modal.categoryScroll ||= {CAT:0,SUB:0};
  modal.categoryTabId ||= 'cmgr-category-'+(++cmgrAccessibleLabelCounter);
  modal.modalEl.addClass('cmgr-category-workspace');
  modal.modalEl.dataset.categoryPane=modal.categoryPane;
  const tabs=root.createDiv({cls:'cmgr-category-tabs',attr:{role:'tablist','aria-label':uiText("ui.category-range")}});
  for(const key of ['CAT','SUB']){
    const button=createButton(tabs,key,()=>{
      modal.categoryPane=key;modal.render();
      modal.contentEl.querySelector('[role="tab"][data-category-pane="'+key+'"]')?.focus({preventScroll:true});
    });
    button.dataset.categoryPane=key;button.id=modal.categoryTabId+'-tab-'+key;button.setAttribute('aria-label',key==='CAT'?uiText("ui.categories-cat"):uiText("ui.subcategories-sub"));
    button.setAttribute('role','tab');button.setAttribute('aria-selected',String(key===modal.categoryPane));
    button.setAttribute('tabindex',key===modal.categoryPane?'0':'-1');
    button.setAttribute('aria-controls',modal.categoryTabId+'-panel-'+key);
    button.addEventListener('keydown',event=>{if(['ArrowRight','ArrowLeft'].includes(event.key)){event.preventDefault();modal.categoryPane=key==='CAT'?'SUB':'CAT';modal.render();modal.contentEl.querySelector('[role="tab"][data-category-pane="'+modal.categoryPane+'"]')?.focus({preventScroll:true});}});
  }
  const body=root.createDiv({cls:'cmgr-category-body'});body.dataset.categoryPane=modal.categoryPane;
  return body;
}
function cmgrCategoryScroller(modal, body) {
  const win = body.ownerDocument.defaultView;
  return modal.modalEl.classList.contains('cmgr-note-editor-modal') &&
    body.ownerDocument.body.classList.contains('is-mobile') &&
    win.matchMedia('(orientation: landscape)').matches ? modal.modalEl : body;
}
function cmgrRememberCategoryScroll(modal, root) {
  const body = root.querySelector('.cmgr-category-body');
  if (!body) return;
  modal.categoryScroll ||= {CAT:0,SUB:0};
  modal.categoryScroll[body.dataset.categoryPane || 'CAT'] = cmgrCategoryScroller(modal, body).scrollTop;
}
function cmgrFinishCategoryBody(modal, body) {
  for(const [key,selector]of [['CAT','.cmgr-cat-pane'],['SUB','.cmgr-sub-pane']]){
    const pane=body.querySelector(selector);if(pane){pane.id=modal.categoryTabId+'-panel-'+key;pane.setAttribute('role','tabpanel');pane.setAttribute('aria-labelledby',modal.categoryTabId+'-tab-'+key);}
  }
  const scroller = cmgrCategoryScroller(modal, body);
  const position = modal.categoryScroll?.[modal.categoryPane] || 0;
  if (scroller === body) body.scrollTop = position;
  // The dialog layout reparents the new controls before the next paint.
  else body.ownerDocument.defaultView.requestAnimationFrame(() => {
    if (body.isConnected && body.dataset.categoryPane === modal.categoryPane) scroller.scrollTop = position;
  });
}

function cmgrNameSubGroups(catalog,catNames,selectedSubs=[],showAll=false){
 const selectedCats=new Set(catNames.map(keyOf)),chosen=new Set(selectedSubs.map(keyOf));
 const groups=catalog.categories.filter(c=>showAll||selectedCats.has(keyOf(c.name))).map(c=>({...c,subs:c.subs.slice()}));
 const shown=new Set(groups.flatMap(c=>c.subs.map(s=>s.id)));
 const remaining=NAME_MODEL.allSubs(catalog).filter(s=>!shown.has(s.id)&&(showAll||chosen.has(keyOf(s.id))||chosen.has(keyOf(s.name))));
 if(remaining.length)groups.push({id:null,name:showAll?uiText("ui.more-sub-values"):uiText("ui.further-already-selected-sub-values"),subs:remaining});
 return groups;
}

function cmgrAddDraftValue(catalog,key,raw,catNames=[]) {
  const name=labelFromInput(raw);
  if(!name)throw Error(uiText("ui.please-enter-a-valid-name-with-maximum-160-characters"));
  if(key==='CAT')return addCat(catalog,name);
  if(key!=='SUB')throw Error(uiText("ui.unknown-category-type"));
  const cats=catNames.map(name=>getCategory(catalog,name)).filter(Boolean);
  if(catalog.identityMode==='names-v1') {
    if(NAME_MODEL.allSubs(catalog).some(sub=>keyOf(sub.name)===keyOf(name)))throw Error(uiText("ui.this-sub-value-already-exists"));
    if(cats.length===1)return addSub(catalog,cats[0].name,name);
    const sub={id:makeId(),name};(catalog.unassignedSubs||=[]).push(sub);return sub;
  }
  if(cats.length!==1)throw Error(uiText("ui.please-select-exactly-one-main-category-to-create-a"));
  return addSub(catalog,cats[0].name,name);
}

class NoteEditor extends Modal {
  constructor(app, plugin, file, cats, subs, options = {}) {
    super(app);
    this.onResolved=options.onResolved;
    this.fromBases = options.fromBases === true;
    this._stopDragging = null;
    this.plugin = plugin;
    this.file = file;
    this.originalRaw=options.originalRaw;
    const originalFm=extractRawFrontmatter(options.originalRaw||'');
    this.originalFieldPresence={CAT:cmgrPropertyExists(originalFm,PROPERTY_CAT),SUB:cmgrPropertyExists(originalFm,PROPERTY_SUB)};
    this.ensureFields=false;
    this.newCategoryDraft={};
    this.originalCats = cats;
    this.originalSubs = subs;
    this.identityMode = true; // Every suite note selection uses stable value IDs.
    this.originalIdentity=options.identity||cmgrIdentityForValues(plugin.catalog,cats,subs);
    this.originalLinked=this.originalIdentity.linked===true;
    this.initialCatIds=(options.initialCatIds || (this.originalLinked?this.originalIdentity.cats.map(c=>c.id):[])).slice();
    this.initialSubIds=(options.initialSubIds || (this.originalLinked?this.originalIdentity.subs.map(s=>s.id):[])).slice();
    const selection=options.selection||cmgrIdentitySelection(plugin.catalog,{CAT:cats,SUB:subs,...(options.initialCatIds?{CM_CAT_IDS:options.initialCatIds}:{}),...(options.initialSubIds?{CM_SUB_IDS:options.initialSubIds}:{})});
    this.originalSubIds=selection.subs.map(item=>item.id);
    this.cats = [...cats];
    // In the ID catalog mode, SUB selections are identified by ID, never by
    // their potentially duplicate displayed labels.
    this.subs = this.identityMode ? this.originalSubIds.slice() : [...subs];
    this.unresolvedSubs = this.identityMode && this.originalIdentity.status==='blocked'
      ? subs.filter(name=>!selection.subs.some(item=>keyOf(item.name)===keyOf(name))) : [];
    this.draft = plugin.catalog.identityMode==='names-v1'?cmgrEffectiveNameCatalog(plugin):clone(plugin.catalog);
    // Imported visible values are part of the initial display, not user edits.
    this.originalDraft = clone(this.draft);
    this.originalUnresolvedSubs = this.unresolvedSubs.slice();
    this.startRevision = plugin.revision;
    this.query = '';
    this.allowOrphans = false;
    this.busy = false;
  }
  onOpen() {
    this.modalEl.addClass('cmgr-modal');
    // Der Notizdialog erhält dieselbe explizite Breite wie der bestätigte Bases-Dialog.
    // Auch die Property-Buttons verwenden nun denselben Modal-Editor.
    this.modalEl.addClass('cmgr-note-editor-modal');
    if (this.fromBases) this.modalEl.addClass('cmgr-bases-note-modal');
    this.setTitle(uiText("ui.assign-categories"));
    if (this.fromBases) this._stopDragging = enableCmgrModalDrag(this.modalEl);
    this.render();
  }
  onClose() { this._stopDragging?.(); this._stopDragging = null; this.contentEl.empty(); }
  hasPendingChanges() {
    const values = input => [...new Set(input.map(keyOf))].sort();
    return !same(values(this.cats),values(this.originalCats)) ||
      !same(values(this.subs),values(this.originalSubIds)) ||
      !same(values(this.unresolvedSubs),values(this.originalUnresolvedSubs)) ||
      !same(this.draft,this.originalDraft) || this.originalIdentity.status==='blocked' || (this.draft.identityMode!=='names-v1'&&!this.originalLinked) || (this.ensureFields&&Object.values(this.originalFieldPresence).some(present=>!present));
  }
  render(keepSearchFocus = false) {
    const { contentEl } = this;
    // Die Aktionsleiste bleibt außerhalb des allein scrollbaren Inhalts.
    // Position im Inhaltsbereich bei Auswahl-/Statuswechseln erhalten.
    cmgrRememberCategoryScroll(this,contentEl);
    contentEl.empty();
    const body = cmgrCategoryBody(this,contentEl);body.addClass('cmgr-note-editor-body');
    body.setAttribute('role', 'region');
    setCmgrAccessibleName(body,  uiText("ui.cat-sub-categories-and-instructions"));
    body.setAttribute('tabindex', '0');
    const note=body.createDiv({cls:'cmgr-note-section'});
    note.createEl('strong',{cls:'cmgr-note-section-title',text:uiText("ui.note")});
    note.createDiv({cls:'cmgr-note',text:this.file.path});
    this.renderSelectionSummary(body);
    const columns = body.createDiv({ cls: 'cmgr-selector-columns' });
    const catPane = columns.createDiv({ cls: 'cmgr-selector-pane cmgr-cat-pane' });
    const subPane = columns.createDiv({ cls: 'cmgr-selector-pane cmgr-sub-pane' });

    const catHead = catPane.createDiv({ cls: 'cmgr-selector-head' });
    catHead.createEl('strong', { text: uiText("ui.categories-cat-2") });
    const catTools = catPane.createDiv({ cls: 'cmgr-pane-tools' });
    const catSearch = catTools.createEl('input', { type: 'search', cls: 'cmgr-filter', placeholder: uiText("ui.search-cat") });
    const catAdd = createButton(catTools, '', () => this.focusNewCategory('CAT'), { cls: 'cmgr-small-add' });
    setCmgrAccessibleName(catAdd, uiText("ui.creating-a-new-main-category"));
    catAdd.createSpan({ text: uiText("ui.new") }).setAttribute('aria-hidden', 'true');
    catSearch.value = this.catQuery || '';
    catSearch.addEventListener('input', () => {
      this.catQuery = catSearch.value;
      const list = catPane.querySelector('.cmgr-selector-list');
      if (list) for (const option of list.querySelectorAll('.cmgr-option')) {
        option.toggleClass('cmgr-hidden', !keyOf(option.getAttribute('data-label') || '').includes(keyOf(this.catQuery)));
      }
    });
    if(this.newCategoryOpen==='CAT')this.renderAddRow(catPane,'CAT',name=>this.addDraftValue('CAT',name));
    const catList = catPane.createDiv({ cls: 'cmgr-selector-list' });
    const cats = this.draft.categories.slice().sort((a,b) => {
      const ax = this.cats.some(n => keyOf(n) === keyOf(a.name));
      const bx = this.cats.some(n => keyOf(n) === keyOf(b.name));
      return ax === bx ? sortDe(a.name,b.name) : ax ? -1 : 1;
    });
    for (const cat of cats) {
      const selected = this.cats.some((name) => keyOf(name) === keyOf(cat.name));
      const button=catList.createEl('label',{cls:'cmgr-option'+(selected?' is-selected':'')});
      button.setAttribute('data-label',cat.name);
      const checkbox=button.createEl('input',{type:'checkbox'});checkbox.checked=selected;
      setCmgrAccessibleName(checkbox,'CAT: '+cat.name);button.createSpan({text:cat.name});
      checkbox.addEventListener('change',()=>{this.cats=checkbox.checked?[...this.cats,cat.name]:this.cats.filter(n=>keyOf(n)!==keyOf(cat.name));this.allowOrphans=false;this.render();[...this.contentEl.querySelectorAll('.cmgr-cat-pane input')].find(e=>e.getAttribute('aria-label')==='CAT: '+cat.name)?.focus({preventScroll:true});});
      if (this.catQuery && !keyOf(cat.name).includes(keyOf(this.catQuery))) button.addClass('cmgr-hidden');
    }
    for (const name of this.cats.filter(c => !getCategory(this.draft,c))) {
      const unknown = catList.createDiv({ cls: 'cmgr-existing-category' });
      const button = createButton(unknown, '✓ ' + name + uiText("ui.from-note"), () => {
        this.cats = this.cats.filter(c => keyOf(c) !== keyOf(name)); this.render();
      }, { cls: 'cmgr-option is-unknown' });
      button.setAttribute('data-label', name);
      createButton(unknown, uiText("ui.add-to-the-catalogue"), () => {
        try { addCat(this.draft, name); this.render(); }
        catch (error) { notifyError(error); }
      }, { cls: 'cmgr-add-button cmgr-existing-import' });
    }
    if (!cats.length && !this.cats.length) catList.createDiv({ cls: 'cmgr-hint', text: uiText("ui.no-categories-yet-select-new-to-add") });

    const subHead = subPane.createDiv({ cls: 'cmgr-selector-head' });
    subHead.createEl('strong', { text: uiText("ui.subcategories-sub-2") });
    const activeCats = this.cats.map(name => getCategory(this.draft,name)).filter(Boolean);
    if(this.draft.identityMode==='names-v1')createButton(subHead,this.showAllSubs?uiText("ui.associated-displays"):uiText("ui.show-all-of-them"),()=>{this.showAllSubs=!this.showAllSubs;this.render();},{cls:'cmgr-add-button'});
    const subTools = subPane.createDiv({ cls: 'cmgr-pane-tools' });
    const subSearch = subTools.createEl('input', { type: 'search', cls: 'cmgr-filter', placeholder: uiText("ui.search-sub") });
    const subAdd = createButton(subTools, '', () => this.focusNewCategory('SUB'), { cls: 'cmgr-small-add' });
    setCmgrAccessibleName(subAdd, uiText("ui.create-a-new-subcategory"));
    subAdd.createSpan({ text: uiText("ui.new") }).setAttribute('aria-hidden', 'true');
    subSearch.value = this.query;
    setCmgrAccessibleName(subSearch,  uiText("ui.search-subcategories"));
    subSearch.addEventListener('input', () => {
      const pos = subSearch.selectionStart;
      this.query = subSearch.value;
      this.render(true);
      const fresh = this.contentEl.querySelector('.cmgr-sub-pane .cmgr-filter');
      if (fresh) { fresh.focus(); if (pos != null) try { fresh.setSelectionRange(pos,pos); } catch (_) {} }
    });
    if (keepSearchFocus) subSearch.focus();
    if(this.newCategoryOpen==='SUB')this.renderAddRow(subPane,'SUB',name=>this.addDraftValue('SUB',name));
    const subList = subPane.createDiv({ cls: 'cmgr-selector-list' });
    // Nur die SUB-Werte der in dieser Notiz ausgewählten Hauptkategorien
    // anbieten. Die vollständige CAT/SUB-Übersicht bleibt im Katalogdialog.
    const visibleCats=(this.draft.identityMode==='names-v1'?cmgrNameSubGroups(this.draft,this.cats,this.subs,this.showAllSubs):activeCats).slice().sort((a,b)=>sortDe(a.name,b.name));
    const availableSubCount=visibleCats.reduce((total,cat)=>total+cat.subs.length,0);
    if (!visibleCats.length) {
      subList.createDiv({cls:'cmgr-hint cmgr-sub-filter-hint',text:uiText("ui.select-one-or-more-categories-under-cat")});
    }
    let visibleCount=0;
    for(const cat of visibleCats) {
      const catIsActive=this.cats.some(n=>keyOf(n)===keyOf(cat.name));
      const matchesCat=this.query&&keyOf(cat.name).includes(keyOf(this.query));
      const visible=cat.subs.filter(sub=>!this.query||matchesCat||keyOf(sub.name).includes(keyOf(this.query))).sort((a,b)=>{
        const ax=this.subs.some(n=>keyOf(n)===keyOf(this.identityMode?a.id:a.name));
        const bx=this.subs.some(n=>keyOf(n)===keyOf(this.identityMode?b.id:b.name));
        return ax===bx?sortDe(a.name,b.name):ax?-1:1;
      });
      if(this.query&&!visible.length)continue;
      visibleCount+=visible.length;
      const section=subList.createDiv({cls:'cmgr-sub-group'+(catIsActive?' is-active-cat':' is-other-cat')});
      const header=section.createDiv({cls:'cmgr-selector-head cmgr-subgroup-head'});
      header.createEl('strong',{text:cat.name+' ('+cat.subs.length+')'});
      for(const sub of visible) {
        const value=this.identityMode?sub.id:sub.name;
        const selected=this.subs.some(n=>keyOf(n)===keyOf(value));
        const button=section.createEl('label',{cls:'cmgr-option'+(selected?' is-selected':'')});
        const checkbox=button.createEl('input',{type:'checkbox'});checkbox.checked=selected;
        const label='SUB: '+sub.name+(this.draft.identityMode==='names-v1'?'':' — '+cat.name);
        setCmgrAccessibleName(checkbox,label);button.createSpan({text:sub.name});
        checkbox.addEventListener('change',()=>{
          this.subs=checkbox.checked?[...this.subs,value]:this.subs.filter(n=>keyOf(n)!==keyOf(value));
          if(this.identityMode&&checkbox.checked&&this.draft.identityMode!=='names-v1'){const index=this.unresolvedSubs.findIndex(name=>keyOf(name)===keyOf(sub.name));if(index>=0)this.unresolvedSubs.splice(index,1);}
          this.allowOrphans=false;this.render();[...this.contentEl.querySelectorAll('.cmgr-sub-pane input')].find(e=>e.getAttribute('aria-label')===label)?.focus({preventScroll:true});
        });
      }
      if(!visible.length&&!this.query)section.createDiv({cls:'cmgr-hint',text:uiText("ui.no-subcategories-yet")});
    }
    if(visibleCats.length&&!visibleCount&&this.query)subList.createDiv({cls:'cmgr-hint',text:uiText("ui.no-matching-subcategories-for-the-selected-categories")});
    if(visibleCats.length&&!availableSubCount)subList.createDiv({cls:'cmgr-hint',text:uiText("ui.the-selected-categories-have-no-subcategories-yet")});
    const orphans = this.draft.identityMode==='names-v1'?[]:getOrphans(this.draft, this.cats, this.subs);
    if(this.originalIdentity.status==='blocked'&&this.originalLinked){
      const idWarning=body.createDiv({cls:'cmgr-warning'});
      idWarning.createEl('strong',{text:uiText("ui.native-cat-sub-values-do-not-match")});
      idWarning.createDiv({text:uiText("ui.the-picker-shows-matches-based-on-the")});
    }
    if(this.unresolvedSubs.length){
      const alert=body.createDiv({cls:'cmgr-warning cmgr-unassigned'});
      alert.createEl('strong',{text:uiText("ui.existing-sub-values-with-ambiguous-assignments")});
      alert.createDiv({text:this.unresolvedSubs.join(' · ')+uiText("ui.please-select-the-appropriate-sub-entries-under")});
      createButton(alert,uiText("ui.reject-unclear-existing-values"),()=>{
        this.unresolvedSubs=[];this.render();
      });
    }
    if (orphans.length) {
      const warn = body.createDiv({ cls: 'cmgr-warning cmgr-unassigned' });
      warn.createEl('strong', { text: uiText("ui.sub-values-without-matching-cat") });
      warn.createDiv({ cls: 'cmgr-hint', text: uiText("ui.these-sub-values-are-selected-but-do") });
      const rows = warn.createDiv({ cls: 'cmgr-unassigned-list' });
      for (const sub of orphans) {
        const row = rows.createDiv({ cls: 'cmgr-unassigned-row' });
        const info = row.createDiv({ cls: 'cmgr-unassigned-info' });
        const subLabel=this.identityMode?cmgrSubDisplay(this.draft,sub,true):sub;
        info.createEl('strong', { text: subLabel });
        const fromNote = this.originalSubs.some(n => keyOf(n) === keyOf(subLabel));
        const owner = cmgrFindSubById(this.draft,sub)?.cat||getSubOwner(this.draft, sub);
        const source = fromNote ? uiText("ui.already-stored-in-this-note") : uiText("ui.selected-in-this-dialogue");
        info.createDiv({ cls: 'cmgr-hint', text: source + (owner
          ? uiText("ui.in-the-catalog-this-value-belongs-to") + owner.name + '“.'
          : uiText("ui.this-value-does-not-yet-have-a")) });
        const actions = row.createDiv({ cls: 'cmgr-unassigned-actions' });
        setCmgrAccessibleName(createButton(actions, uiText("ui.remove-from-sub"), () => {
          this.subs = this.subs.filter(n => keyOf(n) !== keyOf(sub));
          this.allowOrphans = false;
          this.render();
        }, { cls: 'cmgr-add-button cmgr-unassigned-remove' }), sub + uiText("ui.remove-from-sub-this-note"));
        if (!owner && activeCats.length === 1) {
          createButton(actions, uiText("ui.to") + activeCats[0].name + uiText("ui.assigned"), () => {
            try { addSub(this.draft, activeCats[0].name, sub); this.allowOrphans = false; this.render(); }
            catch (error) { notifyError(error); }
          }, { cls: 'cmgr-add-button' });
        }
      }
      const label = warn.createEl('label', { cls: 'cmgr-checkline' });
      const cb = label.createEl('input', { type: 'checkbox' });
      cb.checked = this.allowOrphans;
      cb.addEventListener('change', () => { this.allowOrphans = cb.checked; this.render(); });
      label.createSpan({ text: this.identityMode?uiText("ui.in-id-mode-a-missing-cat-assignment"):uiText("ui.despite-missing-cat-assignment-in-this-note") });
      if(this.identityMode){cb.checked=false;cb.disabled=true;}
    }
    const options=body.createDiv({cls:'cmgr-note-options-section'});options.createEl('strong',{cls:'cmgr-note-section-title',text:uiText("ui.more-options")});
    const ensure=options.createEl('label',{cls:'cmgr-checkline'}),check=ensure.createEl('input',{type:'checkbox'});check.checked=this.ensureFields;check.disabled=Object.values(this.originalFieldPresence).every(Boolean);
    ensure.createSpan({text:uiText("ui.create-missing-cat-sub-fields")});check.addEventListener('change',()=>{this.ensureFields=check.checked;this.render();this.contentEl.querySelector('.cmgr-note-options-section input')?.focus({preventScroll:true});});
    const reset=options.createDiv({cls:'cmgr-note-reset-row'});createButton(reset,uiText("ui.reset-changes"),()=>{this.cats=this.originalCats.slice();this.subs=this.originalSubIds.slice();this.unresolvedSubs=this.originalUnresolvedSubs.slice();this.draft=clone(this.originalDraft);this.ensureFields=false;this.newCategoryDraft={};this.newCategoryOpen=null;this.allowOrphans=false;this.render();},{disabled:!this.hasPendingChanges()||this.busy});
    cmgrFinishCategoryBody(this,body);
    // Der Footer ist bewusst Geschwister des Scrollbereichs, nicht Teil davon.
    const footer = contentEl.createDiv({ cls: 'cmgr-footer cmgr-note-editor-footer' });
    createButton(footer, uiText("calendar.cancel"), () => this.close());
    createButton(footer, this.busy ? uiText("ui.saving") : uiText("ui.apply"), () => void this.apply(), { primary: true, disabled: this.busy || !this.hasPendingChanges() || !!this.unresolvedSubs.length || (orphans.length > 0 && (this.identityMode || !this.allowOrphans)) });
  }
  renderSelectionSummary(parent) {
    // Nur Anzeige des aktuellen Entwurfs: kein Frontmatter-Schreibzugriff und
    // keine Ermittlung aus den globalen Property-Vorschlägen.
    const summary = parent.createDiv({ cls: 'cmgr-selection-summary' });
    const head = summary.createDiv({ cls: 'cmgr-selection-summary-head' });
    head.createEl('strong', { text: uiText("ui.current-selection") });
    head.createSpan({ cls: 'cmgr-hint cmgr-note-save-status', text: this.hasPendingChanges()?uiText("ui.there-are-changes"):uiText("ui.there-are-no-changes"), attr:{role:'status'} });
    const columns = summary.createDiv({ cls: 'cmgr-selection-summary-columns' });
    const unassigned = new Set(getOrphans(this.draft, this.cats, this.subs).map(keyOf));
    for (const { label, values, prop } of [
      { label: 'CAT', values: this.cats, prop: 'CAT' },
      { label: 'SUB', values: this.subs, prop: 'SUB' }
    ]) {
      const area = columns.createDiv({ cls: 'cmgr-selection-summary-pane' });
      area.createEl('strong', { text: label+':' });
      const items = area.createDiv({ cls: 'cmgr-selection-summary-items' });
      if (!values.length) {
        items.createSpan({ cls: 'cmgr-selection-empty', text: uiText("ui.no-values-selected") });
        continue;
      }
      for (const value of values) {
        const mismatch = prop === 'SUB' && unassigned.has(keyOf(value));
        const item = items.createSpan({ cls: 'cmgr-selection-value' + (mismatch ? ' cmgr-selection-unassigned' : '') });
        item.createSpan({ text: prop==='SUB'&&this.identityMode?cmgrSubDisplay(this.draft,value,this.cats.length>1):value });
        if (mismatch) item.createSpan({ cls: 'cmgr-selection-attention', text: uiText("ui.no-matching-cat") });
      }
    }
  }
  addDraftValue(key,name) {
    try {
      const value=cmgrAddDraftValue(this.draft,key,name,this.cats);
      if(key==='CAT')this.cats.push(value.name);else this.subs.push(value.id);
      delete this.newCategoryDraft[key];
      this.newCategoryOpen=null;this.render();
    }catch(error){notifyError(error);}
  }
  focusNewCategory(key) {
    this.newCategoryOpen=this.newCategoryOpen===key?null:key;this.render();
    const pane=this.contentEl.querySelector(key==='CAT'?'.cmgr-cat-pane':'.cmgr-sub-pane');
    const input=pane?.querySelector('.cmgr-add-row input');
    if(input){input.focus({preventScroll:true});queueMicrotask(()=>{if(input.isConnected)input.scrollIntoView({block:'center'});});}
  }
  renderAddRow(parent, key, onAdd) {
    const placeholder = uiText(key === PROPERTY_CAT ? 'ui.new-main-category' : 'ui.new-subcategory');
    const row = parent.createDiv({ cls: 'cmgr-add-row' });
    const input = row.createEl('input', { type: 'text', placeholder });
    input.maxLength = 160;input.value=this.newCategoryDraft[key]||'';input.addEventListener('input',()=>{this.newCategoryDraft[key]=input.value;});
    const submit = () => { if (input.value.trim()) void onAdd(input.value); };
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); submit(); } });
    createButton(row, uiText('ui.settling'), submit, { cls: 'cmgr-add-confirm' });
  }
  async apply() {
    if (this.busy) return;
    const orphans = this.draft.identityMode==='names-v1'?[]:getOrphans(this.draft, this.cats, this.subs);
    if (this.unresolvedSubs.length) {notifyError(new Error(uiText("ui.please-assign-or-explicitly-discard-existing-ambiguous-sub-values")));return;}
    if (orphans.length && (this.identityMode||!this.allowOrphans)) { notifyError(new Error(uiText("ui.please-check-unassigned-sub-values"))); return; }
    this.busy = true;
    this.render();
    try {
      if (this.plugin.revision !== this.startRevision) throw new Error(uiText("ui.catalog-has-been-changed-close-dialog-and-reopen-it"));
      if (this.app.vault.getAbstractFileByPath(this.file.path) !== this.file) throw new Error(uiText("ui.note-is-no-longer-available"));
      const changedCatalog = !same(this.draft, this.plugin.catalog);
      // Es ist sicherer, zuerst neue Katalogeinträge zu persistieren: ein ggf. scheiternder
      // Notiz-Schreibvorgang hinterlässt höchstens einen unbenutzten Katalogeintrag.
      if (changedCatalog) await this.plugin.saveCatalog(this.draft, this.startRevision);
      const targetIdentity=this.identityMode
        ?cmgrIdentityFromSelectedIds(this.draft,this.cats,this.subs)
        :cmgrIdentityForValues(this.draft,this.cats,this.subs);
      // Legacy mode still permits explicitly accepted orphan/unknown values.
      // Such notes intentionally remain name-only until a later manual fix;
      // never fabricate partial or ambiguous IDs.
      const legacyNameOnly=!this.identityMode&&!this.originalLinked&&
        targetIdentity.status==='blocked'&&(!orphans.length||this.allowOrphans);
      if(targetIdentity.status==='blocked'&&!legacyNameOnly)throw new Error(targetIdentity.warnings.join('; '));
      const newSubNames=this.identityMode?targetIdentity.subs.map(item=>item.name):this.subs;
      if(this.originalIdentity.status==='blocked'&&this.originalRaw){
        if(await this.app.vault.read(this.file)!==this.originalRaw)throw new Error(uiText("ui.note-changed-since-opening-please-reopen"));
        await cmgrCreateMigrationBackup(this.app.vault.adapter,{ready:[{path:this.file.path,raw:this.originalRaw}]});
      }
      if (!same(this.cats, this.originalCats) || !same(newSubNames, this.originalSubs) ||
          (this.identityMode && (!same(this.subs,this.originalSubIds)||!this.originalLinked||this.originalIdentity.status==='blocked')) ||
          (this.originalLinked && this.originalIdentity.status==='blocked') ||
          (this.ensureFields&&Object.values(this.originalFieldPresence).some(present=>!present))) {
        await this.app.fileManager.processFrontMatter(this.file, (fm) => {
          if(this.ensureFields&&['CAT','SUB'].some(key=>cmgrPropertyExists(fm,key)!==this.originalFieldPresence[key]))throw Error(uiText("ui.cat-sub-fields-have-been-changed-since-opening"));
          const latestCats = readValues(fm, PROPERTY_CAT);
          const latestSubs = readValues(fm, PROPERTY_SUB);
          if (!same(latestCats, this.originalCats) || !same(latestSubs, this.originalSubs) ||
              !same(readValues(fm,PROPERTY_CAT_IDS),this.initialCatIds) ||
              !same(readValues(fm,PROPERTY_SUB_IDS),this.initialSubIds)) {
            throw new Error(uiText("ui.cat-sub-or-the-stored-ids-have-been-changed"));
          }
          const originalIdentity=cmgrIdentityState(this.plugin.catalog,fm);
          // In a linked note native changes may have invalidated labels/IDs.
          // Do not override an unrelated ID silently. A deliberately chosen
          // replacement in this editor is allowed after the raw value guard.
          // Die bewusste Übernahme im CM-Dialog darf eine zuvor geänderte,
          // aber anhand der aktuellen CAT/SUB-Namen eindeutig rekonstruierbare
          // native Property-Eingabe korrigieren. Der gespeicherte Ausgangszustand
          // wird oben auf parallele Änderungen geprüft.
          writeProperty(fm, PROPERTY_CAT, this.cats);
          writeProperty(fm, PROPERTY_SUB, newSubNames);
          if(!legacyNameOnly)cmgrWriteIdentityProperties(fm,targetIdentity);
          else if(cmgrPropertyExists(fm,PROPERTY_CAT_IDS)||cmgrPropertyExists(fm,PROPERTY_SUB_IDS))
            throw new Error(uiText("ui.unclear-names-must-not-overwrite-existing-id-assignments"));
        });
      }
      new Notice(uiText("ui.categories-of") + this.file.basename + uiText("ui.accepted"));
      this.close();this.onResolved?.();
    } catch (error) { notifyError(error); this.busy = false; this.render(); }
  }
}

// Kataloglöschung ist eine einzige bestätigte Transaktion: Der Wert wird aus
// dem Katalog UND aus allen betroffenen Markdown-Notizen entfernt. Bei CAT
// werden auch deren SUBs entfernt. Vor dem ersten Schreibzugriff werden die
// vollständigen Originalnotizen und der Katalog in einer JSON-Datei gesichert.
function removedCatalogValues(before,after) {
  const presentCats=new Set(after.categories.map(c=>c.id));
  const presentSubs=new Set(after.categories.flatMap(c=>c.subs.map(s=>s.id)).concat(after.identityMode==='names-v1'?(after.unassignedSubs||[]).map(s=>s.id):[]));
  const removedCats=before.categories.filter(c=>!presentCats.has(c.id));
  const removedSubs=before.categories.flatMap(c=>c.subs.map(s=>({...s,cat:c}))).concat(before.identityMode==='names-v1'?(before.unassignedSubs||[]).map(s=>({...s,cat:{id:null,name:uiText("ui.more-sub-values")}})):[])
    .filter(s=>!presentSubs.has(s.id));
  return {
    cats:removedCats.map(c=>c.name),catIds:removedCats.map(c=>c.id),
    subs:removedSubs.map(s=>s.name),subIds:removedSubs.map(s=>s.id),
    idMode:before.identityMode==='ids-v1'
  };
}
async function checkCatalogDeletionUsage(app,names,catalog=null) {
  const references=[];
  if(!catalog)throw new Error(uiText("ui.catalog-for-targeted-deletion-testing-is-missing"));
  for(const file of app.vault.getMarkdownFiles()) {
    let edit;
    try {
      const fm=extractRawFrontmatter(await app.vault.read(file));
      // Nur die tatsächliche Ziel-CAT/SUB prüfen. Fremde, ungeklärte
      // Unterkategorien dürfen eine ausdrückliche CAT-Löschung nie sperren.
      edit=cmgrDeletionEdit(catalog,fm,names);
    }catch(error){throw new Error(uiText("ui.deletion-not-checked-note")+file.path+uiText("ui.could-not-be-safely-evaluated")+(error?.message||error));}
    if(!edit)continue;
    references.push({path:file.path,
      values:[...edit.removedCats,...edit.removedSubs],
      cats:edit.removedCats,catIds:edit.removedCatIds,
      subs:edit.removedSubs,subIds:edit.removedSubIds});
  }
  return references;
}
function deletionApprovalEntries(names,references) {
  const entries=new Map();
  const idMode=names.idMode===true&&Array.isArray(names.catIds)&&Array.isArray(names.subIds);
  if(idMode){
    for(const id of names.catIds)entries.set('CAT-ID:'+id,[]);
    for(const id of names.subIds)entries.set('SUB-ID:'+id,[]);
    for(const ref of references){
      for(const id of (ref.catIds||[])){const k='CAT-ID:'+id;if(entries.has(k))entries.get(k).push(ref.path);}
      for(const id of (ref.subIds||[])){const k='SUB-ID:'+id;if(entries.has(k))entries.get(k).push(ref.path);}
    }
  }else{
    for(const name of names.cats)entries.set('CAT:'+keyOf(name),[]);
    for(const name of names.subs)entries.set('SUB:'+keyOf(name),[]);
    for(const ref of references){
      for(const name of (ref.cats||[])){const k='CAT:'+keyOf(name);if(entries.has(k))entries.get(k).push(ref.path);}
      for(const name of (ref.subs||[])){const k='SUB:'+keyOf(name);if(entries.has(k))entries.get(k).push(ref.path);}
    }
  }
  for(const [key,paths] of entries)entries.set(key,JSON.stringify([...new Set(paths)].sort(sortDe)));
  return entries;
}
function deletionReportText(names, references) {
  const heading = [
    uiText("ui.categories-delete-value-from-catalogue-and-notes"),
    'CAT: ' + (names.cats.length ? names.cats.join(' · ') : '—'),
    'SUB: ' + (names.subs.length ? names.subs.join(' · ') : '—'),
    uiText("ui.concerned-notes") + references.length,
    uiText("ui.cat-sub-entries-and-the-associated-technical"),
    ''
  ];
  const lines = references.slice().sort((a,b) => sortDe(a.path,b.path)).map(ref => {
    const matched = [
      ...(ref.cats || []).map(v => 'CAT: ' + v),
      ...(ref.subs || []).map(v => 'SUB: ' + v)
    ];
    return ref.path + (matched.length ? '  [' + matched.join(' · ') + ']' : '');
  });
  return heading.concat(lines.length ? lines : [uiText("ui.no-affected-notes")]).join('\n');
}

// IDs sind die Löschschlüssel. Im Legacy-Modus sind CAT/SUB-Namen global
// eindeutig, daher sind noch nicht migrierte Notizen eindeutig auflösbar.
function cmgrCatalogAfterDeletion(catalog,names) {
  const next=clone(catalog);
  const catIds=new Set(names.catIds||[]),subIds=new Set(names.subIds||[]);
  const existingCatIds=new Set(catalog.categories.map(c=>c.id));
  const existingSubIds=new Set(catalog.categories.flatMap(c=>c.subs.map(s=>s.id)).concat(catalog.identityMode==='names-v1'?(catalog.unassignedSubs||[]).map(s=>s.id):[]));
  if([...catIds].some(id=>!existingCatIds.has(id))||[...subIds].some(id=>!existingSubIds.has(id)))
    throw new Error(uiText("ui.catalog-value-no-longer-exists-please-reopen"));
  // Beim Entfernen einer CAT sind ihre SUBs automatisch einbezogen.
  for(const cat of catalog.categories)if(catIds.has(cat.id))for(const sub of cat.subs){if(catalog.identityMode==='names-v1'){if(!subIds.has(sub.id))(next.unassignedSubs||=[]).push(clone(sub));}else subIds.add(sub.id);}
  next.categories=next.categories.filter(cat=>!catIds.has(cat.id));
  for(const cat of next.categories)cat.subs=cat.subs.filter(sub=>!subIds.has(sub.id));if(next.identityMode==='names-v1')next.unassignedSubs=(next.unassignedSubs||[]).filter(sub=>!subIds.has(sub.id));
  assertCatalog(next);
  return next;
}

// Reine Berechnung – keine Änderung an eingehendem Frontmatter. Die beiden
// technischen ID-Listen bleiben nach der Löschung in derselben Reihenfolge wie
// ihre lesbaren CAT- und SUB-Werte.
function cmgrDeletionEdit(catalog,fm,names) {
  if(catalog.identityMode==='names-v1'){const oldCats=readValues(fm,PROPERTY_CAT),oldSubs=readValues(fm,PROPERTY_SUB),cats=oldCats.filter(v=>!(names.cats||[]).some(n=>keyOf(n)===keyOf(v))),subs=oldSubs.filter(v=>!(names.subs||[]).some(n=>keyOf(n)===keyOf(v)));if(same(oldCats,cats)&&same(oldSubs,subs))return null;return{cats,subs,catIds:[],subIds:[],writeCatIds:false,writeSubIds:false,originalCats:oldCats,originalSubs:oldSubs,originalCatIds:[],originalSubIds:[],removedCats:oldCats.filter(v=>!cats.includes(v)),removedSubs:oldSubs.filter(v=>!subs.includes(v)),removedCatIds:[],removedSubIds:[],identityMode:false};}

  const targetCatIds=new Set(names.catIds||[]),targetSubIds=new Set(names.subIds||[]);
  const targetCatNames=new Set((names.cats||[]).map(keyOf));
  const targetSubNames=new Set((names.subs||[]).map(keyOf));
  const oldCats=readValues(fm,PROPERTY_CAT),oldSubs=readValues(fm,PROPERTY_SUB);
  const hasCatIds=cmgrPropertyExists(fm,PROPERTY_CAT_IDS);
  const hasSubIds=cmgrPropertyExists(fm,PROPERTY_SUB_IDS);
  const oldCatIds=hasCatIds?readValues(fm,PROPERTY_CAT_IDS):[];
  const oldSubIds=hasSubIds?readValues(fm,PROPERTY_SUB_IDS):[];
  const catIdsAligned=hasCatIds&&oldCatIds.length===oldCats.length;
  const subIdsAligned=hasSubIds&&oldSubIds.length===oldSubs.length;
  const keptCats=[],keptSubs=[],removedCats=[],removedSubs=[];
  const keptCatIds=[],keptSubIds=[],removedCatIds=[],removedSubIds=[];
  const allSubs=catalog.categories.flatMap(cat=>cat.subs.map(sub=>({cat,sub})));
  // CAT-Namen sind auch ohne technische IDs global eindeutig. Entfernt wird
  // die gewünschte CAT selbst dann, wenn eine UNABHÄNGIGE SUB unklar ist.
  for(let i=0;i<oldCats.length;i++){
    const value=oldCats[i],id=catIdsAligned?oldCatIds[i]:null;
    const remove=targetCatNames.has(keyOf(value))||(id&&targetCatIds.has(id));
    if(remove){
      removedCats.push(value);
      const byName=getCategory(catalog,value);
      const relevantId=(id&&targetCatIds.has(id))?id:
        (byName&&targetCatIds.has(byName.id)?byName.id:null);
      if(relevantId)removedCatIds.push(relevantId);
    }else keptCats.push(value);
    if(catIdsAligned&&!remove)keptCatIds.push(id);
  }
  if(hasCatIds&&!catIdsAligned)keptCatIds.push(...oldCatIds.filter(id=>!targetCatIds.has(id)));
  const activeCatNames=new Set(oldCats.map(keyOf));
  for(let i=0;i<oldSubs.length;i++){
    const value=oldSubs[i],id=subIdsAligned?oldSubIds[i]:null;
    let remove=!!(id&&targetSubIds.has(id));
    if(!remove&&!subIdsAligned&&targetSubNames.has(keyOf(value))){
      // Bei fehlenden/nicht passenden ID-Listen nur dann nach Namen löschen,
      // wenn der Wert im aktuellen CAT-Kontext eindeutig zu diesem Ziel gehört.
      // Gleichnamige SUB anderer CAT bleiben unberührt.
      const hits=allSubs.filter(({sub})=>keyOf(sub.name)===keyOf(value));
      const active=hits.filter(({cat})=>activeCatNames.has(keyOf(cat.name)));
      const unique=active.length===1?active[0]:(hits.length===1?hits[0]:null);
      remove=!!(unique&&targetSubIds.has(unique.sub.id));
    }
    if(remove){
      removedSubs.push(value);
      if(id&&targetSubIds.has(id))removedSubIds.push(id);
      else {
        const hits=allSubs.filter(({sub})=>keyOf(sub.name)===keyOf(value)&&targetSubIds.has(sub.id));
        if(hits.length===1)removedSubIds.push(hits[0].sub.id);
      }
    }else keptSubs.push(value);
    if(subIdsAligned&&!remove)keptSubIds.push(id);
  }
  if(hasSubIds&&!subIdsAligned)keptSubIds.push(...oldSubIds.filter(id=>!targetSubIds.has(id)));
  if(!removedCats.length&&!removedSubs.length &&
     keptCatIds.length===oldCatIds.length&&keptSubIds.length===oldSubIds.length)return null;
  // Keine IDs erzeugen oder eine andere, bereits ungültige Zuordnung erzwingen.
  // Nur vorhandene ID-Listen werden parallel zu ihren sichtbaren Werten bereinigt.
  return {cats:keptCats,subs:keptSubs,catIds:keptCatIds,subIds:keptSubIds,
    writeCatIds:hasCatIds,writeSubIds:hasSubIds,
    originalCats:oldCats,originalSubs:oldSubs,
    originalCatIds:oldCatIds,originalSubIds:oldSubIds,
    removedCats,removedSubs,
    removedCatIds:[...new Set(removedCatIds)],removedSubIds:[...new Set(removedSubIds)],
    identityMode:hasCatIds||hasSubIds};
}
async function cmgrOperationNotesBackup(adapter,oldCatalog,newCatalog,plan,operation,date=new Date()) {
  if(!['deletion','rename'].includes(operation))throw new Error(uiText("ui.unknown-backup-operation"));
  const label=operation==='rename'?'Umbenennungssicherung':uiText("ui.deletion-backup");
  await cmgrEnsureBackupDirectory(adapter);
  const timestamp=date.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'');
  const ms=String(date.getUTCMilliseconds()).padStart(3,'0');
  const base='catalog-'+operation+'-'+timestamp+'-'+ms;
  const payload=JSON.stringify({schemaVersion:1,kind:'category-'+operation+'-full-markdown',
    createdAt:date.toISOString(),catalogBefore:oldCatalog,catalogAfter:newCatalog,
    entries:plan.map(item=>({path:item.path,raw:item.raw}))},null,2)+'\n';
  let path=null;
  for(let i=0;i<100;i++){
    const target=CMGR_BACKUP_DIR+'/'+base+(i?'-'+i:'')+'.json';
    if(!await adapter.exists(target)){path=target;break;}
  }
  if(!path)throw new Error(uiText("ui.no-free-file-for")+label+'.');
  await adapter.write(path,payload);
  if(await adapter.read(path)!==payload)throw new Error(label+uiText("ui.could-not-be-verified")+path);
  return path;
}

async function cmgrDeletionNotesBackup(adapter,oldCatalog,newCatalog,plan,date=new Date()) {
  return cmgrOperationNotesBackup(adapter,oldCatalog,newCatalog,plan,'deletion',date);
}

// Eine Bestätigung -> erneute Vorprüfung, vollständiges Backup, Änderung aller
// betroffenen Notizen, schließlich Katalog. Bei Fehlschlag Rückabwicklung.
async function executeCatalogDeletion(plugin,names,expectedRevision,expectedReferences) {
  const job=async()=>{
    await plugin.suiteAssertCurrent?.();
    if(plugin.cmgrUpdateInstalling||plugin.cmgrUpdateRestartRequired)throw new Error(uiText("ui.do-not-delete-during-an-update"));
    if(plugin.revision!==expectedRevision)throw new Error(uiText("ui.catalog-now-changed-please-reopen-delete-dialog"));
    const before=plugin.catalog;
    const next=cmgrCatalogAfterDeletion(before,names);
    const latest=await checkCatalogDeletionUsage(plugin.app,names,before);
    const expected=deletionApprovalEntries(names,expectedReferences);
    const actual=deletionApprovalEntries(names,latest);
    if([...expected].some(([key,value])=>actual.get(key)!==value)||expected.size!==actual.size)
      throw new Error(uiText("ui.affected-notes-changed-since-the-confirmation-dialog-please-check"));
    const plan=[];
    for(const ref of latest){
      const file=plugin.app.vault.getAbstractFileByPath(ref.path);
      if(!file||file.extension!=='md')throw new Error(uiText("ui.note-no-longer-available")+ref.path);
      const raw=await plugin.app.vault.read(file);
      const edit=cmgrDeletionEdit(before,extractRawFrontmatter(raw),names);
      if(!edit)throw new Error(uiText("ui.deletion-assignment-now-changed")+ref.path);
      plan.push({path:ref.path,file,raw,edit});
    }
    // Sicherung auch bei null Notizen – für die Rekonstruktion des Katalogs.
    const backup=await cmgrDeletionNotesBackup(plugin.app.vault.adapter,before,next,plan);
    const committed=[];
    let catalogAttempted=false;
    try{
      for(const item of plan){
        if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file||
           await plugin.app.vault.read(item.file)!==item.raw)
          throw new Error(uiText("ui.note-changed-during-deletion")+item.path);
        const progress={...item,after:null};committed.push(progress);
        const write=plugin._nativeFrontmatterWriter||((file,callback)=>plugin.app.fileManager.processFrontMatter(file,callback));
        await write(item.file,fm=>{
          const current=cmgrDeletionEdit(before,fm,names);
          if(!current||!same(current,item.edit))throw new Error(uiText("ui.note-properties-simultaneously-modified")+item.path);
          writeProperty(fm,PROPERTY_CAT,item.edit.cats);
          writeProperty(fm,PROPERTY_SUB,item.edit.subs);
          if(item.edit.writeCatIds)writeProperty(fm,PROPERTY_CAT_IDS,item.edit.catIds);
          if(item.edit.writeSubIds)writeProperty(fm,PROPERTY_SUB_IDS,item.edit.subIds);
        });
        progress.after=await plugin.app.vault.read(item.file);
        const fm=extractRawFrontmatter(progress.after);
        if(!same(readValues(fm,PROPERTY_CAT),item.edit.cats)||!same(readValues(fm,PROPERTY_SUB),item.edit.subs))
          throw new Error(uiText("ui.write-check-of-cat-sub-values-failed")+item.path);
        if((item.edit.writeCatIds&&!same(readValues(fm,PROPERTY_CAT_IDS),item.edit.catIds))||
           (item.edit.writeSubIds&&!same(readValues(fm,PROPERTY_SUB_IDS),item.edit.subIds)))
          throw new Error(uiText("ui.write-check-of-the-targeted-removed-ids-failed")+item.path);
      }
      // Der separate JSON-Katalog erhält wie bisher zusätzlich ein Auto-Backup.
      await cmgrWriteVerifiedBackup(plugin.app.vault.adapter,before,'automatic');
      catalogAttempted=true;
      await plugin.saveData(clone(next));
      plugin.catalog=clone(next);plugin.revision++;cmgrNotifyCatalogChanged(plugin);
      return {changed:plan.length,backup};
    }catch(error){
      const failures=[];
      if(catalogAttempted) {
        try{await plugin.saveData(clone(before));plugin.catalog=clone(before);}
        catch(e){failures.push('data.json: '+(e?.message||e));}
      }
      for(const item of committed.reverse()){
        try{
          if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file)throw new Error(uiText("ui.note-postponed"));
          const current=await plugin.app.vault.read(item.file);
          if(item.after!==null&&current!==item.after)throw new Error(uiText("ui.since-cm-write-access-has-been-changed-by-others"));
          if(current!==item.raw)await plugin.app.vault.modify(item.file,item.raw);
          if(await plugin.app.vault.read(item.file)!==item.raw)throw new Error(uiText("ui.back-write-test-failed"));
        }catch(e){failures.push(item.path+': '+(e?.message||e));}
      }
      throw new Error(uiText("ui.cancellation-terminated")+(failures.length
        ?uiText("ui.recovery-income")+failures.slice(0,8).join('; ')+'. '
        :uiText("ui.restored-previous-changes"))+
        uiText("ui.safety")+backup+'. Ursache: '+(error?.message||error));
    }
  };
  const pending=plugin._saving.then(job);plugin._saving=pending.catch(()=>{});return pending;
}

// Globale CAT/SUB-Umbenennung mit expliziter Vorschau, Kollisionsschutz
// und bestmöglicher Rückabwicklung. Keine automatische Katalog-Umbenennung
// beim Tippen oder bei gewöhnlichem Katalog-Speichern.
function makeCatalogRename(catalog, property, oldName, newRaw) {
  const next=clone(catalog);
  const name=labelFromInput(newRaw);
  if(!name)throw new Error(uiText("ui.please-enter-a-valid-new-name"));
  if(property===PROPERTY_CAT){
    const cat=getCategory(next,oldName);
    if(!cat)throw new Error(uiText("ui.the-main-category-no-longer-exists"));
    if(keyOf(name)===keyOf(cat.name))throw new Error(uiText("ui.please-enter-another-name"));
    if(getCategory(next,name))throw new Error(uiText("ui.this-main-category-already-exists"));
    cat.name=name;
  }else if(property===PROPERTY_SUB){
    let hit=cmgrFindSubById(next,oldName);
    if(!hit){const owner=getSubOwner(next,oldName);const sub=owner?.subs.find(s=>keyOf(s.name)===keyOf(oldName));if(owner&&sub)hit={cat:owner,sub};}
    if(!hit)throw new Error(uiText("ui.subcategory-could-not-be-clearly-identified-please-use-id"));
    if(keyOf(name)===keyOf(hit.sub.name))throw new Error(uiText("ui.please-enter-another-name"));
    if(hit.cat.subs.some(s=>s.id!==hit.sub.id&&keyOf(s.name)===keyOf(name)))
      throw new Error(uiText("ui.this-subcategory-already-exists-within")+hit.cat.name+'“.');
    if(next.identityMode!=='ids-v1' && getSubOwner(next,name))throw new Error(uiText("ui.this-subcategory-already-exists"));
    hit.sub.name=name;
  }else throw new Error(uiText("ui.invalidity"));
  assertCatalog(next);
  return {name,next};
}
// Scope a rename before checking unrelated note identities. Hints are never
// used as write authorization: malformed/ambiguous candidate data is validated below.
function cmgrRenameHints(fm,property) {
  return Object.keys(fm||{}).filter(key=>keyOf(key)===keyOf(property)).flatMap(key=>{
    const raw=fm[key];return (Array.isArray(raw)?raw:[raw]).filter(value=>typeof value==='string');
  });
}
function cmgrSubRenameCandidate(catalog,fm,target) {
  const ids=cmgrRenameHints(fm,PROPERTY_SUB_IDS);
  if(ids.includes(target.sub.id))return true;
  const values=cmgrRenameHints(fm,PROPERTY_SUB),oldKey=keyOf(target.sub.name);
  if(!values.some(value=>keyOf(value)===oldKey))return false;
  let strictValues,strictIds;
  try{strictValues=readValues(fm,PROPERTY_SUB);strictIds=readValues(fm,PROPERTY_SUB_IDS);}
  catch{return true;}
  const aligned=strictValues.length===strictIds.length;
  const cats=cmgrRenameHints(fm,PROPERTY_CAT),catIds=cmgrRenameHints(fm,PROPERTY_CAT_IDS);
  const parentHint=target.cat && (cats.some(name=>keyOf(name)===keyOf(target.cat.name)) || catIds.includes(target.cat.id));
  const otherOwners=catalog.categories.filter(cat=>cat.id!==target.cat?.id && cat.subs.some(sub=>keyOf(sub.name)===oldKey));
  for(let i=0;i<strictValues.length;i++){
    if(keyOf(strictValues[i])!==oldKey)continue;
    const other=aligned?cmgrFindSubById(catalog,strictIds[i]):null;
    // An explicitly identified same-name SUB in another visible CAT is not
    // the selected SUB, even if that note has an independent CAT-ID warning.
    if(other && other.sub.id!==target.sub.id && keyOf(other.sub.name)===oldKey && other.cat && cats.some(name=>keyOf(name)===keyOf(other.cat.name)))continue;
    if(parentHint)return true;
    if(cats.length && cats.every(name=>getCategory(catalog,name)) && otherOwners.some(cat=>cats.some(name=>keyOf(name)===keyOf(cat.name))))continue;
    return true; // Orphaned/otherwise unresolved selected name must not be guessed.
  }
  return false;
}
async function scanCatalogRename(app,property,oldName,newName,catalog=null) {
  const matches=[];
  const mode=property===PROPERTY_SUB&&catalog?.identityMode==='ids-v1';
  const target=mode?cmgrFindSubById(catalog,oldName):null;
  if(mode&&!target)throw new Error(uiText("ui.subcategory-id-not-available"));
  for(const file of app.vault.getMarkdownFiles()){
    let raw,fm;
    try{raw=await app.vault.read(file);fm=extractRawFrontmatter(raw);}
    catch(error){throw new Error(uiText("ui.preliminary-test-aborted-at")+file.path+'“: '+(error?.message||error));}
    if(mode){
      if(!cmgrSubRenameCandidate(catalog,fm,target))continue;
      let state;
      try{state=cmgrIdentityState(catalog,fm);}
      catch(error){throw new Error(uiText("ui.unclear-assignment-of-the-selected-sub-in")+file.path+'“: '+(error?.message||error));}
      if(state.status==='blocked')throw new Error(uiText("ui.unclear-assignment-of-the-selected-sub-in")+file.path+uiText("ui.please-check-this-affected-note")+state.warnings.join('; '));
      if(state.subs.some(sub=>sub.id===target.sub.id))matches.push({file,path:file.path,raw});
    }else{
      // Legacy names are identities: a value already used elsewhere could
      // become associated with this category merely by changing the catalogue.
      let values;
      try{values=readValues(fm,property);}catch(error){throw new Error(uiText("ui.preliminary-test-aborted-at")+file.path+'“: '+(error?.message||error));}
      if(values.some(value=>keyOf(value)===keyOf(newName)))throw new Error(uiText("ui.the-new-value-is-already-in")+file.path+uiText("ui.existing-please-clean-up-first"));
      if(values.some(value=>keyOf(value)===keyOf(oldName)))matches.push({file,path:file.path,raw});
    }
  }
  return matches;
}
async function executeCatalogRename(plugin, property, oldName, newRaw, expectedRevision, expectedMatches) {
  if(plugin.catalog?.identityMode==='names-v1'){
    if(plugin.revision!==expectedRevision)throw Error(uiText("ui.the-catalog-has-changed-since-the-preview-2"));
    const {name}=makeCatalogRename(plugin.catalog,property,oldName,newRaw),catRenames={},renames={};
    if(property===PROPERTY_CAT){const cat=getCategory(plugin.catalog,oldName);catRenames[cat.id]=name;}else{const hit=cmgrFindSubById(plugin.catalog,oldName);renames[hit.sub.id]=name;}
    const plan=await NAME_MODEL.plan(plugin,renames,{},catRenames,true);
    if(expectedMatches){const expected=expectedMatches.map(x=>x.path).sort(),actual=plan.entries.filter(e=>e.changed).map(e=>e.path).sort();if(!same(expected,actual))throw Error(uiText("ui.affected-notes-have-changed-since-the-preview"));}
    return (await NAME_MODEL.apply(plugin,plan)).changed;
  }

  const job=async()=>{
    await plugin.suiteAssertCurrent?.();
    if(plugin.cmgrUpdateInstalling||plugin.cmgrUpdateRestartRequired)throw new Error(uiText("ui.do-not-rename-during-an-update"));
    if(plugin.revision!==expectedRevision)throw new Error(uiText("ui.catalog-now-changed-please-reopen-preview"));
    const {name,next}=makeCatalogRename(plugin.catalog,property,oldName,newRaw);
    const mode=property===PROPERTY_SUB&&plugin.catalog.identityMode==='ids-v1';
    const matches=await scanCatalogRename(plugin.app,property,oldName,name,plugin.catalog);
    if(matches.length!==expectedMatches.length||matches.some((m,i)=>m.path!==expectedMatches[i].path||m.raw!==expectedMatches[i].raw))
      throw new Error(uiText("ui.affected-notes-have-changed-since-the-preview-check-again"));
    await cmgrWriteVerifiedBackup(plugin.app.vault.adapter,plugin.catalog,'automatic');
    await cmgrOperationNotesBackup(plugin.app.vault.adapter,plugin.catalog,next,matches,'rename');
    const changed=[];
    try{
      for(const {file,path,raw} of matches){
        if(plugin.app.vault.getAbstractFileByPath(path)!==file||await plugin.app.vault.read(file)!==raw)
          throw new Error(uiText("ui.note-changed-during-the-process")+path);
        changed.push({file,path,raw});
        const write=plugin._nativeFrontmatterWriter||((file,callback)=>plugin.app.fileManager.processFrontMatter(file,callback));
        await write(file,fm=>{
          const values=readValues(fm,property);
          if(mode){
            const oldState=cmgrIdentityState(plugin.catalog,fm);
            if(!['linked','ready'].includes(oldState.status))throw new Error(uiText("ui.sub-id-not-assignable")+path);
            const ids=oldState.subs.map(s=>s.id);
            const at=ids.indexOf(oldName);
            if(at<0)throw new Error(uiText("ui.selected-sub-id-no-longer-in-note")+path);
            values[at]=name;
            writeProperty(fm,property,values);
            cmgrWriteIdentityProperties(fm,oldState);
          }else{
            if(!values.some(v=>keyOf(v)===keyOf(oldName))||values.some(v=>keyOf(v)===keyOf(name)))
              throw new Error(uiText("ui.property-has-changed")+path);
            writeProperty(fm,property,values.map(v=>keyOf(v)===keyOf(oldName)?name:v));
          }
        });
        const after=extractRawFrontmatter(await plugin.app.vault.read(file));
        if(mode){
          const result=cmgrIdentityState(next,after);
          if(result.status!=='linked'||!result.subs.some(s=>s.id===oldName&&keyOf(s.name)===keyOf(name)))
            throw new Error(uiText("ui.id-writing-check-failed")+path);
        }else{
          const result=readValues(after,property);
          if(result.some(v=>keyOf(v)===keyOf(oldName))||!result.some(v=>keyOf(v)===keyOf(name)))
            throw new Error(uiText("ui.write-test-failed")+path);
        }
      }
      await plugin.saveData(clone(next));plugin.catalog=clone(next);plugin.revision++;cmgrNotifyCatalogChanged(plugin);
      return matches.length;
    }catch(error){
      const failures=[];
      for(const item of changed.reverse()){
        try{
          if(plugin.app.vault.getAbstractFileByPath(item.path)!==item.file)throw new Error(uiText("ui.file-moved"));
          await plugin.app.vault.modify(item.file,item.raw);
          if(await plugin.app.vault.read(item.file)!==item.raw)throw new Error(uiText("ui.back-write-test-failed"));
        }catch(e){failures.push(item.path);console.error('[Category Manager] Rename rollback:',e);}
      }
      if(failures.length)throw new Error(uiText("ui.renaming-failed-recovery-income")+failures.slice(0,8).join(', ')+uiText("ui.check-vault-backup-cause")+(error?.message||error));
      throw new Error(uiText("ui.rename-cancelled-original-notes-restored")+(error?.message||error));
    }
  };
  const pending=plugin._saving.then(job);plugin._saving=pending.catch(()=>{});return pending;
}
class CatalogRenameModal extends Modal {
  constructor(app, plugin, property, name, callback) {
    super(app); this.plugin = plugin; this.property = property; this.oldName = name;
    this.oldDisplay=property===PROPERTY_SUB&&cmgrFindSubById(plugin.catalog,name)
      ?cmgrSubDisplay(plugin.catalog,name,true):name;
    this.revision = plugin.revision; this.callback = callback; this.preview = null; this.busy = false;
  }
  onOpen() {
    this.modalEl.addClass('cmgr-modal'); this.modalEl.addClass('cmgr-rename-modal');
    this.setTitle(this.property + uiText("ui.rename-value")); this.render();
  }
  onClose() { this.contentEl.empty(); }
  render() {
    const root = this.contentEl; root.empty();
    root.createEl('p', { text: uiText("ui.existing-value") + this.oldDisplay });
    root.createEl('p', { cls: 'cmgr-hint', text: uiText("ui.the-assignments-of-this-selected-value-are") + this.property + uiText("ui.property-and-the-central-catalogue-subcategories-are") });
    root.createEl('p', { cls: 'cmgr-hint', text: uiText("ui.the-affected-notes-get-a-new-modification") });
    const row = root.createDiv({ cls:'cmgr-rename-input' });
    const input = row.createEl('input', { type:'text', placeholder:uiText("ui.new-name") }); input.maxLength=160;
    input.value = this.newName || ''; input.disabled = this.busy;
    input.addEventListener('input', () => { this.newName=input.value; this.preview=null; status.textContent=''; execute.disabled=true; });
    const status = root.createEl('p', { cls:'cmgr-rename-status' });
    if (this.preview) status.textContent = this.preview.length + uiText("ui.affected-note-s") + this.preview.slice(0,3).map(x=>x.path).join(' · ') + (this.preview.length>3?' …':'');
    const footer = root.createDiv({ cls:'cmgr-footer' });
    createButton(footer,uiText("calendar.cancel"),()=>this.close(),{disabled:this.busy});
    const check = createButton(footer,uiText("ui.review-changes"),()=>void this.check(input.value,status,execute),{disabled:this.busy});
    const execute = createButton(footer,uiText("ui.rename"),()=>void this.apply(input.value,status),{primary:true,disabled:this.busy||!this.preview});
  }
  async check(raw,status,execute) {
    if (this.busy) return;
    this.busy=true; execute.disabled=true;
    try {
      if (this.plugin.revision !== this.revision) throw new Error(uiText("ui.catalog-now-changed-reopen-dialog"));
      const {name} = makeCatalogRename(this.plugin.catalog,this.property,this.oldName,raw);
      const matches=await scanCatalogRename(this.app,this.property,this.oldName,name,this.plugin.catalog);
      if (labelFromInput(raw) !== labelFromInput(this.newName ?? raw)) { this.preview=null; status.textContent=uiText("ui.the-name-changed-during-the-check-check"); return; }
      this.newName=name; this.previewName=name; this.preview=matches;
      status.textContent=matches.length+uiText("ui.note-s-affected")+matches.slice(0,3).map(x=>x.path).join(' · ')+(matches.length>3?' …':'');
    } catch(error) { this.preview=null; status.textContent=uiText("ui.test-failed")+(error?.message||error); }
    finally {this.busy=false;execute.disabled=!this.preview;}
  }
  async apply(raw,status) {
    if (this.busy || !this.preview || labelFromInput(raw) !== this.previewName) {
      new Notice(uiText("ui.the-new-name-changed-review-the-preview"));
      return;
    }
    this.busy=true;
    // Disable input and action controls during all I/O.
    for (const btn of this.contentEl.querySelectorAll('button')) btn.disabled=true;
    try {
      const n=await executeCatalogRename(this.plugin,this.property,this.oldName,raw,this.revision,this.preview);
      new Notice(this.property+uiText("ui.value-renamed")+n+uiText("ui.note-s-updated"));
      this.close(); this.callback?.(this.previewName);
    } catch(error) { this.busy=false; this.preview=null; this.render();const message=this.contentEl.querySelector('.cmgr-rename-status');if(message)message.textContent=uiText("ui.error")+(error?.message||error); }
  }
}

class CatalogDeleteModal extends Modal {
  constructor(app,title,description,names,references,onConfirm) {
    super(app);this.titleText=title;this.description=description;
    this.names=names;this.references=references;this.onConfirm=onConfirm;
  }
  onOpen(){
    this.modalEl.addClass('cmgr-modal');this.modalEl.addClass('cmgr-delete-modal');
    this.setTitle(this.titleText);
    const root=this.contentEl;
    root.createEl('p',{text:this.description});
    root.createEl('p',{cls:'cmgr-delete-summary',text:
      this.references.length+uiText("ui.the-value-and-its-associated-id-references")});
    if(this.references.length){
      const details=root.createEl('details',{cls:'cmgr-delete-details'});
      details.createEl('summary',{text:uiText("ui.showing-affected-notes")+this.references.length+')'});
      const report=details.createEl('textarea',{cls:'cmgr-delete-list'});
      report.value=deletionReportText(this.names,this.references);
      report.readOnly=true;report.spellcheck=false;
      setCmgrAccessibleName(report,uiText("ui.copyable-list-of-affected-notes"));
    }
    const footer=root.createDiv({cls:'cmgr-footer cmgr-delete-footer'});
    createButton(footer,uiText("calendar.cancel"),()=>this.close());
    createButton(footer,uiText("ui.delete-the-value-definitively"),()=>{
      this.close();void this.onConfirm();
    },{primary:true});
  }
  onClose(){this.contentEl.empty();}
}

class CmgrEnableIdModeModal extends Modal {
  constructor(app,plugin){super(app);this.plugin=plugin;this.startRevision=plugin.revision;this.busy=false;this.plan=null;}
  onOpen(){this.modalEl.addClass('cmgr-modal');this.setTitle(uiText("ui.allow-duplicate-sub-names"));void this.load();}
  onClose(){this.contentEl.empty();}
  async load(){
    this.contentEl.empty();this.contentEl.createDiv({cls:'cmgr-hint',text:uiText("ui.checking-cat-sub-id-mappings-in-all")});
    try{
      this.catalogPlan=await cmgrPlanAutoCatalogImport(this.app,this.plugin.catalog);
      this.plan=await cmgrPlanIdentityMigration(this.app,this.catalogPlan.next);
      this.startRevision=this.plugin.revision;
      this.render();
    }
    catch(e){notifyError(e);}
  }
  render(){
    const root=this.contentEl;root.empty();if(!this.plan)return;
    const p=this.plan,active=this.plugin.catalog.identityMode==='ids-v1';
    root.createDiv({text:uiText("ui.catalogue")+this.plugin.catalog.categories.length+uiText("ui.cat")+this.plugin.catalog.categories.reduce((n,c)=>n+c.subs.length,0)+uiText("ui.sub-all-catalog-values-already-have-unique")});
    root.createDiv({cls:'cmgr-hint',text:uiText("ui.automatically-track-from-notes")+this.catalogPlan.cats.length+uiText("ui.new-cat")+this.catalogPlan.subs.length+uiText("ui.new-sub-with-cat")+this.catalogPlan.registeredUnassigned.length+uiText("ui.new-sub-without-cat-already-registered-subcategories")});
    root.createDiv({cls:'cmgr-hint',text:uiText("ui.thereafter")+p.linked+uiText("ui.notes-already-with-ids")+p.ready.length+uiText("ui.automatically-assignable")+p.blocked.length+uiText("ui.currently-without-a-clear-allocation")+p.empty+uiText("ui.without-cat-sub")});
    if(this.catalogPlan.subs.length){
      root.createDiv({cls:'cmgr-hint',text:uiText("ui.new-sub")+this.catalogPlan.subs.slice(0,25).map(item=>item.categoryName+' → '+item.name).join(' · ')+(this.catalogPlan.subs.length>25?uiText("ui.more")+(this.catalogPlan.subs.length-25):'')});
    }
    root.createDiv({cls:'cmgr-hint',text:uiText("ui.this-assigns-ids-to-notes-with-clear")});
    if(p.blocked.length){
      const note=root.createDiv({cls:'cmgr-warning'});
      note.createEl('strong',{text:uiText("ui.note-2")+p.blocked.length+uiText("ui.note-s-remain-for-the-time-being")});
      note.createDiv({text:uiText("ui.these-notes-are-preserved-select-the-matching")});
      createButton(note,uiText("ui.copying-list"),()=>void cmgrCopyId(p.blocked.map(x=>x.path+' — '+x.warnings.join('; ')).join('\n')));
      createButton(note,uiText("ui.resolving-conflicts"),()=>{this.close();new CmgrMigrationModal(this.app,this.plugin).open();});
    }
    if(active)root.createDiv({cls:'cmgr-hint',text:uiText("ui.id-mode-is-already-enabled-new-notes")});
    const footer=root.createDiv({cls:'cmgr-footer'});
    createButton(footer,uiText("dialog.close"),()=>this.close());
    createButton(footer,this.busy?uiText("ui.takes-over"):(active?uiText("ui.update-catalog-and-note-ids"):uiText("ui.adopt-cat-sub-values-and-ids-automatically")),async()=>{
      this.busy=true;this.render();
      try{
        const result=await cmgrImportAndMigrate(this.plugin,this.startRevision,this.catalogPlan);
        new Notice((active?uiText("ui.id-mode-updated"):uiText("ui.id-mode-activated"))+
          result.importedCats+' CAT, '+result.importedSubs+uiText("ui.sub-with-cat-and")+result.importedUnassigned+uiText("ui.sub-registered-without-cat")+
          result.migrated+uiText("ui.notes-supplemented-with-ids")+result.unresolved+uiText("ui.for-now-it-remains-unexplained"),10000);
        this.close();
      }catch(e){notifyError(e);this.busy=false;void this.load();}
    },{primary:true,disabled:this.busy||(active&&!p.ready.length&&!this.catalogPlan.cats.length&&!this.catalogPlan.subs.length&&!this.catalogPlan.registeredUnassigned.length&&!this.catalogPlan.assigned.length)});
  }
}

class CmgrMigrationModal extends Modal {
  constructor(app,plugin){super(app);this.plugin=plugin;this.plan=null;this.startRevision=plugin.revision;this.busy=false;}
  onOpen(){this.modalEl.addClass('cmgr-modal');this.modalEl.addClass('cmgr-audit-modal');this.setTitle(uiText("ui.check-and-repair-cat-sub"));void this.load();}
  onClose(){this.contentEl.empty();}
  async load(){
    this.contentEl.empty();this.contentEl.createDiv({cls:'cmgr-hint',text:uiText("ui.checking-notes-for-the-preview-no-changes")});
    try{this.plan=await cmgrPlanIdentityMigration(this.app,this.plugin.catalog,{repair:true});this.startRevision=this.plugin.revision;this.render();}
    catch(e){this.contentEl.empty();notifyError(e);}
  }
  render(){
    const root=this.contentEl;root.empty();if(!this.plan)return;
    const p=this.plan;
    root.createDiv({cls:'cmgr-hint',text:uiText("ui.total-notes")+p.total+uiText("ui.already-with-ids")+p.linked+uiText("ui.complementable-repairable")+p.ready.length+uiText("ui.problematic")+p.blocked.length+uiText("ui.without-cat-sub-2")+p.empty});
    root.createDiv({cls:'cmgr-hint',text:uiText("ui.cat-sub-are-the-visible-names-cm")});
    if(p.blocked.length){
      const warning=root.createDiv({cls:'cmgr-warning'});
      warning.createEl('strong',{text:uiText("ui.these-notes-are-preserved-because-their-category")});
      const last=Math.max(0,Math.ceil(p.blocked.length/20)-1);this.problemPage=Math.min(this.problemPage||0,last);
      for(const item of p.blocked.slice(this.problemPage*20,(this.problemPage+1)*20)){const row=warning.createDiv({cls:'cmgr-repair-row'});row.createDiv({text:item.path+' — '+item.warnings.join('; ')});createButton(row,uiText("ui.processing-the-assignment"),()=>void this.editProblem(item.path),{disabled:this.busy});createButton(row,uiText("ui.open-source-text"),()=>void this.openSource(item.path),{disabled:this.busy});}
      if(last){const pager=warning.createDiv({cls:'cmgr-repair-pager'});createButton(pager,uiText("ui.previous-page"),()=>{this.problemPage--;this.render();},{disabled:this.busy||this.problemPage===0});pager.createSpan({text:uiText("ui.side")+(this.problemPage+1)+uiText("ui.from")+(last+1)});createButton(pager,uiText("ui.next-page"),()=>{this.problemPage++;this.render();},{disabled:this.busy||this.problemPage===last});}
      createButton(warning,uiText("ui.copy-report"),async()=>{
        const report=p.blocked.map(x=>x.path+' — '+x.warnings.join('; ')).join('\n');
        try{await cmgrCopyId(report);new Notice(uiText("ui.report-copied-to-clipboard"));}catch(e){notifyError(e);}
      });
    }
    if(p.ready.length){const box=root.createEl('details',{cls:'cmgr-repair-preview'});box.createEl('summary',{text:p.ready.filter(item=>item.repair).length+uiText("ui.id-corrections")+p.ready.filter(item=>!item.repair).length+uiText("ui.supplements-preview")});for(const item of p.ready){const fm=extractRawFrontmatter(item.raw);box.createDiv({text:item.path+' — CAT: '+readValues(fm,PROPERTY_CAT).join(' · ')+'; SUB: '+readValues(fm,PROPERTY_SUB).join(' · ')+uiText("ui.cat-ids")+JSON.stringify(readValues(fm,PROPERTY_CAT_IDS))+' → '+JSON.stringify(item.catIds)+uiText("ui.sub-ids")+JSON.stringify(readValues(fm,PROPERTY_SUB_IDS))+' → '+JSON.stringify(item.subIds)});}}
    const footer=root.createDiv({cls:'cmgr-footer'});
    createButton(footer,uiText("calendar.cancel"),()=>this.close(),{disabled:this.busy});
    createButton(footer,uiText("sync.retry"),()=>void this.load(),{disabled:this.busy});
    createButton(footer,this.busy?uiText("ui.migrating"):uiText("ui.complete-correct-unique-ids-with-backup"),()=>void this.migrate(),{primary:true,disabled:this.busy||!p.ready.length});
  }
  async openSource(path){const file=this.app.vault.getAbstractFileByPath(path);if(!file)return;const leaf=this.app.workspace.getLeaf('tab');await leaf.openFile(file);await leaf.view.setState({...leaf.view.getState(),mode:'source',source:true},{});this.close();await this.app.workspace.revealLeaf(leaf);}
  async editProblem(path){
    const file=this.app.vault.getAbstractFileByPath(path);if(!file)return;
    await this.plugin.openEditor(file,{onResolved:()=>void this.load()});
  }
  async migrate(){
    if(this.busy||!this.plan?.ready.length)return;
    this.busy=true;this.render();
    try{
      const result=await cmgrApplyIdentityMigration(this.plugin,this.plan,this.startRevision);
      new Notice(uiText("ui.cat-sub-ids-in")+result.changed+uiText("ui.notes-taken-originals")+result.notesBackup,12000);
      this.close();
    }catch(e){notifyError(e);this.busy=false;this.render();}
  }
}

class CmgrIdentityAuditModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin=plugin; this.report=null; }
  onOpen() { this.modalEl.addClass('cmgr-modal'); this.modalEl.addClass('cmgr-audit-modal'); this.setTitle(uiText("ui.preview-cat-sub-id-check")); void this.load(); }
  onClose() { this.contentEl.empty(); }
  async load() {
    this.contentEl.empty(); this.contentEl.createEl('p',{text:uiText("ui.reading-existing-markdown-notes")});
    try { this.report=await cmgrScanIdentity(this.app,clone(this.plugin.catalog)); this.render(); }
    catch(e){this.contentEl.empty();notifyError(e);}
  }
  render() {
    const root=this.contentEl;root.empty();
    const report=this.report;
    root.createEl('p',{text:uiText("ui.notes-checked-clear-matches-needs-review-without", {0: (report.total), 1: (report.ready), 2: (report.blocked), 3: (report.skipped)})});
    root.createEl('p',{cls:'cmgr-hint',text:uiText("ui.this-report-is-read-only-it-leaves")});
    const raw = [
      uiText("ui.categories-cat-sub-pre-examination"),
      uiText("ui.notes-7")+report.total, 'Eindeutig: '+report.ready,
      uiText("ui.to-be-checked")+report.blocked, '',
      ...report.problems.map(item=>item.path+' – '+item.warnings.join(' | '))
    ].join('\n');
    const box=root.createEl('textarea',{cls:'cmgr-audit-report'});box.readOnly=true;box.value=raw;box.spellcheck=false;
    const footer=root.createDiv({cls:'cmgr-footer'});
    createButton(footer,uiText("ui.adjustment-of-allocations"),()=>{this.close();new CmgrMigrationModal(this.app,this.plugin).open();});
    createButton(footer,uiText("ui.copy-report"),async()=>{try{await cmgrCopyId(raw);new Notice(uiText("ui.audit-report-copied"));}catch(e){notifyError(e);}});
    createButton(footer,uiText("dialog.close"),()=>this.close());
  }
}

class CmgrBackupRestoreModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.baseRevision = plugin.revision;
    this.files = [];
    this.selected = '';
    this.preview = null;
    this.busy = false;
  }
  onOpen() {
    this.modalEl.addClass('cmgr-modal');
    this.modalEl.addClass('cmgr-backup-modal');
    this.setTitle(uiText("ui.restore-category-catalog"));
    void this.refresh();
  }
  onClose() { this.contentEl.empty(); }
  async refresh() {
    try { this.files = await this.plugin.listBackups(); this.selected = this.files[0]?.split('/').pop() || ''; this.preview = this.selected ? await this.plugin.loadBackupForPreview(this.selected) : null; }
    catch (error) { notifyError(error); this.preview = null; }
    this.render();
  }
  render() {
    const root = this.contentEl;
    root.empty();
    root.createEl('p', { text: uiText("ui.fuses") + CMGR_BACKUP_DIR });
    root.createEl('p', { cls: 'cmgr-hint', text: uiText("ui.this-backup-replaces-only-the-category-catalog") });
    if (!this.files.length) { root.createDiv({ cls:'cmgr-warning', text:uiText("ui.no-category-catalog-backups-yet") }); createButton(root,uiText("dialog.close"),()=>this.close()); return; }
    const select = root.createEl('select', { cls: 'cmgr-backup-select' });
    for (const path of this.files) {
      const name = path.split('/').pop();
      const option = select.createEl('option',{text:name}); option.value=name;
    }
    select.value=this.selected;
    const info = root.createDiv({ cls:'cmgr-backup-summary' });
    const refreshPreview = () => {
      info.empty();
      if (!this.preview) { info.createDiv({ text: uiText("ui.could-not-read-the-backup") }); return; }
      const current = cmgrCatalogSummary(this.plugin.catalog);
      const incoming = cmgrCatalogSummary(this.preview);
      info.createDiv({ text: uiText("ui.current") + current.cats + uiText("ui.cat-2") + current.subs + ' SUB' });
      info.createDiv({ text: uiText("ui.safety") + incoming.cats + uiText("ui.cat-2") + incoming.subs + ' SUB' });
      info.createDiv({ cls:'cmgr-hint',text:uiText("ui.the-current-state-is-backed-up-automatically") });
    };
    refreshPreview();
    const confirmation = root.createEl('label', { cls:'cmgr-backup-confirm' });
    const checked = confirmation.createEl('input', { type:'checkbox' });
    confirmation.createSpan({ text:uiText("ui.replace-my-current-category-catalog-with-this") });
    const footer=root.createDiv({cls:'cmgr-footer'});
    createButton(footer,uiText("calendar.cancel"),()=>this.close());
    const action=createButton(footer,uiText("ui.restore"),()=>void this.restore(),{primary:true,disabled:true});
    checked.addEventListener('change',()=>{action.disabled=!checked.checked || this.busy || !this.preview;});
    select.addEventListener('change', async ()=>{
      this.selected=select.value; this.preview=null; checked.checked=false; action.disabled=true;
      const selected = this.selected;
      try { const found = await this.plugin.loadBackupForPreview(selected); if (selected === this.selected) this.preview = found; }
      catch(e){notifyError(e);} refreshPreview();
    });
  }
  async restore() {
    if (this.busy || !this.preview) return;
    this.busy=true;
    try {
      const counts = await this.plugin.restoreBackup(this.selected, this.baseRevision);
      new Notice(uiText("ui.catalog-restored") + counts.cats + ' CAT, ' + counts.subs + uiText("ui.sub-notes-have-not-been-changed"), 10000);
      this.close();
    } catch(error) { notifyError(error); this.busy=false; this.baseRevision=this.plugin.revision; this.render(); }
  }
}

function cmgrRenderId(row, id) {
  const wrap = row.createDiv({ cls: 'cmgr-id-wrapper' });
  const label = wrap.createSpan({ cls: 'cmgr-id-label', text: id });
  const button = createButton(wrap, uiText("ui.copy"), async () => {
    try { await cmgrCopyId(id); new Notice(uiText("ui.catalog-id-copied")); }
    catch (error) { notifyError(error); }
  }, { cls: 'cmgr-id-copy' });
  setCmgrAccessibleName(button, uiText('catalog.copyId', {id}));
}

// Read-only SUB usage from Obsidian's metadata cache; never mutate notes/catalog.
function cmgrCountSubNotes(app,catalog) {
  const counts=new Map(),seenFiles=new Set();let incomplete=false;
  for(const file of app.vault.getMarkdownFiles()){
    if(seenFiles.has(file.path))continue;seenFiles.add(file.path);
    const cache=app.metadataCache?.getFileCache?.(file);
    if(!cache){incomplete=true;continue;}
    try {
      let keys;
      if(catalog.identityMode==='names-v1')keys=readValues(cache.frontmatter||{},PROPERTY_SUB).map(keyOf);
      else{const state=cmgrIdentityState(catalog,cache.frontmatter||{});keys=state.subs.map(sub=>sub.id);if(state.status==='blocked')incomplete=true;}
      for(const key of new Set(keys))counts.set(key,(counts.get(key)||0)+1);
    }catch(_){incomplete=true;}
  }
  return {counts,incomplete};
}
function cmgrSetSubUsage(node,usage) {
  const count=usage.counts.get(node.getAttribute('data-sub-key'))||0;
  node.textContent=(usage.incomplete?'≥':'')+count;
  node.setAttribute('aria-label',(usage.incomplete?uiText("ui.at-least"):'')+count+uiText("ui.notes"));
  node.setAttribute('title',usage.incomplete?uiText("ui.at-least")+count+uiText("ui.metadata-is-still-missing-or-contains-unexplained"):count+uiText("ui.notes-with-this-sub"));
}
class CatalogModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.draft = clone(plugin.catalog);
    this.baseRevision = plugin.revision;
    this.search = '';
    this.subSearch = '';
    this.busy = false;
    this.editCat = false;
    this.editSubFor = null;
    this.selectedCatIds = new Set();this.showAllCatalogSubs=true; // Gesamtkatalog anzeigen
    this.closed = false;
    this.showIds = false;
    this.savedMessageKey='ui.no-unstored-catalogue-changes';
  }
  onOpen() {
    this.closed=false;this.usageEvents=[];
    this.modalEl.addClass('cmgr-modal');this.modalEl.addClass('cmgr-catalog-modal');this.setTitle(uiText("ui.manage-category-catalog"));this.render();
    const schedule=()=>{if(this.closed||this.usageTimer)return;this.usageTimer=setTimeout(()=>{this.usageTimer=null;if(!this.closed)this.refreshUsageCounts();},160);};
    for(const [emitter,event]of [[this.app.metadataCache,'changed'],[this.app.metadataCache,'resolved'],[this.app.vault,'delete'],[this.app.vault,'rename']]){
      if(typeof emitter?.on==='function')this.usageEvents.push([emitter,emitter.on(event,schedule)]);
    }
  }
  refreshUsageCounts(){const usage=cmgrCountSubNotes(this.app,this.draft);for(const node of this.contentEl.querySelectorAll('.cmgr-sub-note-count'))cmgrSetSubUsage(node,usage);}
  renderSubUsage(primary,sub,usage){
    const value=primary.createDiv({cls:'cmgr-catalog-sub cmgr-catalog-value cmgr-sub-with-count'});
    value.createSpan({cls:'cmgr-sub-note-name',text:sub.name});
    const count=value.createSpan({cls:'cmgr-sub-note-count'});count.setAttribute('data-sub-key',this.draft.identityMode==='names-v1'?keyOf(sub.name):sub.id);cmgrSetSubUsage(count,usage);
  }
  onClose() { this.closed=true;if(this.usageTimer)clearTimeout(this.usageTimer);this.usageTimer=null;for(const [emitter,ref]of this.usageEvents||[])emitter.offref?.(ref);this.usageEvents=[];if(this.plugin._catalogModal===this)this.plugin._catalogModal=null;this.contentEl.empty(); }
  render() {
    const root = this.contentEl;
    // Mehrfachauswahl darf die Scrollposition beider Kataloglisten nicht zurücksetzen.
    const oldCatScroll = root.querySelector('.cmgr-cat-pane .cmgr-selector-list')?.scrollTop || 0;
    const oldSubScroll = root.querySelector('.cmgr-sub-pane .cmgr-selector-list')?.scrollTop || 0;
    // Nach Rename/Delete verbliebene gültige IDs beibehalten.
    const knownCatIds = new Set(this.draft.categories.map(cat => cat.id));
    for (const id of this.selectedCatIds) if (!knownCatIds.has(id)) this.selectedCatIds.delete(id);
    cmgrRememberCategoryScroll(this,root);root.empty();
    const body=cmgrCategoryBody(this,root);
    const pendingSubs=this.draft.unassignedSubs||[];
    const subUsage=cmgrCountSubNotes(this.app,this.draft);
    const totalSubs = this.draft.categories.reduce((n, cat) => n + cat.subs.length, 0) + pendingSubs.length;
    body.createDiv({ cls: 'cmgr-hint cmgr-catalog-description', text: this.draft.categories.length + uiText("ui.main-categories") + totalSubs + uiText("ui.subcategories-rename-and-delete-update-catalog-and") });
    const advanced=body.createEl('details',{cls:'cmgr-catalog-advanced'});advanced.createEl('summary',{text:uiText("ui.catalog-actions")});const identityTools = advanced.createDiv({ cls: 'cmgr-identity-tools' });
    if(this.draft.identityMode!=='names-v1')createButton(identityTools, this.showIds ? uiText("ui.hide-ids") : uiText("ui.show-ids"), () => { this.showIds = !this.showIds; this.render(); });
    createButton(identityTools, uiText("ui.back-up-category-catalog"), () => void this.plugin.backupWithNotice(), { disabled: this.busy || !same(this.draft, this.plugin.catalog) });
    createButton(identityTools, uiText("ui.restore-category-catalogue"), () => new CmgrBackupRestoreModal(this.app, this.plugin).open(), { disabled: this.busy || !same(this.draft, this.plugin.catalog) });
    advanced.createDiv({cls:'cmgr-hint',text:uiText("ui.the-backup-contains-all-categories-subcategories-and")});
    if (this.showIds) identityTools.createSpan({cls:'cmgr-hint',text:uiText("ui.renaming-preserves-the-ids")});
    const columns = body.createDiv({ cls: 'cmgr-selector-columns cmgr-catalog-columns' });
    const left = columns.createDiv({ cls: 'cmgr-selector-pane cmgr-cat-pane' });
    const catHead = left.createDiv({ cls: 'cmgr-selector-head' });
    catHead.createEl('strong', { text: uiText("ui.categories-cat") });
    const catTools = left.createDiv({ cls: 'cmgr-pane-tools' });
    const search = catTools.createEl('input', { type: 'search', cls: 'cmgr-filter', placeholder: uiText("ui.search-cat") });
    search.value = this.search;
    search.addEventListener('input', () => {
      this.search = search.value;
      for (const row of left.querySelectorAll('.cmgr-catalog-entry')) {
        row.toggleClass('cmgr-hidden', !keyOf(row.getAttribute('data-label') || '').includes(keyOf(this.search)));
      }
    });
    setCmgrAccessibleName(createButton(catTools, uiText("ui.new"), () => { this.editCat = !this.editCat; this.render(); }, { cls: 'cmgr-add-button cmgr-small-add', disabled: this.busy }), uiText("ui.creating-a-new-main-category"));
    if (this.editCat) this.renderAdd(left, uiText('ui.new-main-category'), (name) => {
      addCat(this.draft, name);
      const newCat = getCategory(this.draft, labelFromInput(name));
      this.selectedCatIds = new Set(newCat ? [newCat.id] : []);this.showAllCatalogSubs=false;
      this.editCat = false;
      this.render();
    });
    const catList = left.createDiv({ cls: 'cmgr-selector-list' });
    for (const cat of this.draft.categories.slice().sort((a,b) => sortDe(a.name,b.name))) {
      const selected = this.selectedCatIds.has(cat.id);
      const row = catList.createDiv({ cls: 'cmgr-catalog-entry' });
      row.setAttribute('data-label', cat.name);
      if (this.search && !keyOf(cat.name).includes(keyOf(this.search))) row.addClass('cmgr-hidden');
      const primary = this.showIds ? row.createDiv({cls:'cmgr-catalog-main'}) : row;
      const choice = primary.createEl('label', { cls: 'cmgr-catalog-cat-choice' + (selected ? ' is-selected' : '') });
      const check = choice.createEl('input', { type: 'checkbox' });
      check.value = cat.id;
      check.checked = selected;
      check.disabled = this.busy;
      choice.createSpan({ text: cat.name + ' (' + cat.subs.length + ')' });
      check.addEventListener('change', () => {
        if (this.busy) return;
        this.showAllCatalogSubs=false;
        if (check.checked) this.selectedCatIds.add(cat.id);
        else this.selectedCatIds.delete(cat.id);
        this.editSubFor = null;
        this.subSearch = '';
        this.render();
      });
      if (this.showIds) cmgrRenderId(primary, cat.id);
      const rename = createButton(row, '', () => this.openRename(PROPERTY_CAT, cat.name), { cls: 'cmgr-catalog-rename', disabled: this.busy });
        setIcon(rename, 'pencil'); rename.createSpan({cls:'cmgr-action-label',text:uiText("ui.rename")});
      setCmgrAccessibleName(rename, uiText('catalog.renameCat', {name: cat.name}));
      const remove = createButton(row, '', () => void this.askRemoveCategory(cat.name), { cls: 'cmgr-catalog-remove', disabled: this.busy });
        setIcon(remove, 'trash-2'); remove.createSpan({cls:'cmgr-action-label',text:uiText("ui.delete")});
      setCmgrAccessibleName(remove,  uiText('catalog.deleteCat', {name: cat.name}));
    }
    if (!this.draft.categories.length) catList.createDiv({ cls: 'cmgr-hint', text: uiText("ui.no-categories-yet-select-new-to-add-2") });

    const right = columns.createDiv({ cls: 'cmgr-selector-pane cmgr-sub-pane' });
    const selectedCats = this.draft.categories.filter(cat => this.selectedCatIds.has(cat.id)).sort((a,b) => sortDe(a.name,b.name));
    const singleCat = selectedCats.length === 1 ? selectedCats[0] : null;
    const subHead = right.createDiv({ cls: 'cmgr-selector-head' });
    subHead.createEl('strong', { text: uiText("ui.subcategories-sub") });
    createButton(subHead,this.showAllCatalogSubs?uiText("ui.associated-displays"):uiText("ui.show-all-of-them"),()=>{this.showAllCatalogSubs=!this.showAllCatalogSubs;this.editSubFor=null;this.render();},{cls:'cmgr-catalog-all-subs',disabled:this.busy});
    const subTools = right.createDiv({ cls: 'cmgr-pane-tools' });
    const subSearch = subTools.createEl('input', { type: 'search', cls: 'cmgr-filter', placeholder: uiText("ui.search-sub") });
    subSearch.value = this.subSearch;
    subSearch.addEventListener('input', () => {
      this.subSearch = subSearch.value;
      for (const row of right.querySelectorAll('.cmgr-catalog-entry')) {
        row.toggleClass('cmgr-hidden', !keyOf(row.getAttribute('data-label') || '').includes(keyOf(this.subSearch)));
      }
    });
    setCmgrAccessibleName(createButton(subTools, uiText("ui.new"), () => {
      if (!singleCat) return;
      this.editSubFor = this.editSubFor === singleCat.name ? null : singleCat.name;
      this.render();
    }, { cls: 'cmgr-add-button cmgr-small-add', disabled: !singleCat || this.busy }), uiText("ui.create-a-new-subcategory-select-exactly-one"));
    if (singleCat && this.editSubFor === singleCat.name) this.renderAdd(right, uiText('ui.new-subcategory-for', { name: singleCat.name }), (name) => {
      addSub(this.draft, singleCat.name, name); this.editSubFor = null; this.render();
    });
    const sublist = right.createDiv({ cls: 'cmgr-selector-list' });
    if(!selectedCats.length)sublist.createDiv({cls:'cmgr-hint cmgr-catalog-all-hint',text:this.showAllCatalogSubs?uiText("ui.all-existing-subcategories"):uiText("ui.on-the-left-select-a-cat-to")});
    // Gesamtübersicht: SUB alphabetisch innerhalb ihrer übergeordneten CAT,
    // CAT-Gruppen ebenfalls alphabetisch. CAT-Auswahl filtert diese Gruppen.
    // Ohne CAT bleiben nicht zugeordnete, aber bereits mit ID registrierte SUB
    // als letzte Gruppe in derselben scrollbaren Liste sichtbar.
    const catalogGroups=this.showAllCatalogSubs?this.draft.categories.slice().sort((a,b)=>sortDe(a.name,b.name)):selectedCats;
    for (const groupCat of catalogGroups) {
      const section=sublist.createDiv({cls:'cmgr-sub-group'});
      section.createDiv({cls:'cmgr-catalog-context',text:groupCat.name+' · '+groupCat.subs.length+' SUB'});
      if(!groupCat.subs.length)section.createDiv({cls:'cmgr-hint',text:uiText("ui.no-subcategories-yet")});
      for(const sub of groupCat.subs.slice().sort((a,b)=>sortDe(a.name,b.name))){
        const row=section.createDiv({cls:'cmgr-catalog-entry'});
        row.setAttribute('data-label',sub.name+' '+groupCat.name);
        if(this.subSearch&&!keyOf(sub.name+' '+groupCat.name).includes(keyOf(this.subSearch)))row.addClass('cmgr-hidden');
        const primary=this.showIds?row.createDiv({cls:'cmgr-catalog-main'}):row;
        this.renderSubUsage(primary,sub,subUsage);
        if(this.showIds)cmgrRenderId(primary,sub.id);
        const rename=createButton(row,'',()=>this.openRename(PROPERTY_SUB,this.draft.identityMode==='ids-v1'?sub.id:sub.name),{cls:'cmgr-catalog-rename',disabled:this.busy});
        setIcon(rename, 'pencil'); rename.createSpan({cls:'cmgr-action-label',text:uiText("ui.rename")});
        setCmgrAccessibleName(rename,uiText('catalog.renameSub', {name: sub.name, cat: groupCat.name}));
        const remove=createButton(row,'',()=>void this.askRemoveSub(groupCat.name,sub.name),{cls:'cmgr-catalog-remove',disabled:this.busy});
        setIcon(remove, 'trash-2'); remove.createSpan({cls:'cmgr-action-label',text:uiText("ui.delete")});
        setCmgrAccessibleName(remove,uiText('catalog.deleteSub', {name: sub.name, cat: groupCat.name}));
      }
    }
    if (this.showAllCatalogSubs && pendingSubs.length) {
      const section=sublist.createDiv({cls:'cmgr-sub-group cmgr-unassigned-sub-group'});
      section.createDiv({cls:'cmgr-catalog-context',text:uiText("ui.without-cat")+pendingSubs.length+' SUB'});
      for(const sub of pendingSubs.slice().sort((a,b)=>sortDe(a.name,b.name))){
        const row=section.createDiv({cls:'cmgr-catalog-entry'});
        row.setAttribute('data-label',sub.name+uiText("ui.without-cat-2"));
        if(this.subSearch&&!keyOf(sub.name+uiText("ui.without-cat-2")).includes(keyOf(this.subSearch)))row.addClass('cmgr-hidden');
        const primary=this.showIds?row.createDiv({cls:'cmgr-catalog-main'}):row;
        this.renderSubUsage(primary,sub,subUsage);
        if(this.showIds)cmgrRenderId(primary,sub.id);
        // Noch keine Eltern-CAT vorhanden: Der Eintrag ist inventarisiert,
        // die spätere Zuordnung erfolgt über die CM-Bases-Verwaltung.
      }
    }
    // Listenscrollposition auch beim Selektieren weiterer CAT beibehalten.
    catList.scrollTop = oldCatScroll;
    sublist.scrollTop = oldSubScroll;
    body.createDiv({ cls: 'cmgr-hint cmgr-catalog-help', text: uiText("ui.deleting-also-removes-the-value-from-affected") });
    const dirty=!same(this.draft,this.plugin.catalog);
    const cleanMessage=uiText(document.body.classList.contains('is-mobile')&&this.savedMessageKey==='ui.no-unstored-catalogue-changes'
      ? 'ui.no-unstored-changes' : this.savedMessageKey);
    const saveState=this.loading?uiText("ui.syncing-catalog"):this.busy?uiText("ui.procedure-is-ongoing"):dirty?uiText("ui.unsaved-changes-please-click-save-catalogue"):cleanMessage;
    root.createDiv({cls:'cmgr-hint cmgr-catalog-save-status '+(dirty?'is-dirty':'is-saved'),text:saveState,attr:{role:'status'}});
    const footer = root.createDiv({ cls: 'cmgr-footer' });
    createButton(footer, dirty?uiText("calendar.cancel"):uiText("dialog.close"), () => this.close(), { disabled: this.busy && !this.loading });
    cmgrFinishCategoryBody(this,body);
    createButton(footer, this.loading ? uiText("ui.reconciliation-is-underway") : this.busy ? uiText("ui.saving") : uiText("ui.save-catalog"), () => void this.save(), { primary: true, disabled: this.busy||!dirty });
  }
  renderAdd(parent, placeholder, onAdd) {
    const row = parent.createDiv({ cls: 'cmgr-add-row' });
    const input = row.createEl('input', { type: 'text', placeholder }); input.maxLength = 160;
    const add = () => { try { onAdd(input.value); } catch (error) { notifyError(error); } };
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } });
    createButton(row, uiText("ui.settling"), add);
    input.focus();
  }
  openRename(property, oldName) {
    if (this.busy) return;
    if (this.baseRevision !== this.plugin.revision || !same(this.draft,this.plugin.catalog)) {
      new Notice(uiText("ui.save-any-pending-changes-with-save-catalog"));
      return;
    }
    new CatalogRenameModal(this.app,this.plugin,property,oldName,(newName)=>{
      if (this.closed) return;
      this.draft=clone(this.plugin.catalog);
      this.baseRevision=this.plugin.revision;
      this.savedMessageKey='catalog.renameSaved';
      this.render();
    }).open();
  }
  async askRemoveCategory(catName) {
    const cat=getCategory(this.draft,catName);
    if(!cat||this.busy)return;
    const names={cats:[cat.name],subs:this.plugin.catalog.identityMode==='names-v1'?[]:cat.subs.map(s=>s.name),catIds:[cat.id],
      subIds:this.plugin.catalog.identityMode==='names-v1'?[]:cat.subs.map(s=>s.id),idMode:this.plugin.catalog.identityMode==='ids-v1'};
    await this.askRemove(names,uiText("ui.delete-the-main-category"),
      this.plugin.catalog.identityMode==='names-v1'?'CAT „'+cat.name+uiText("ui.remove-from-catalog-and-notes-sub-values"):'Hauptkategorie „'+cat.name+'“ und ihre '+cat.subs.length+uiText("ui.remove-subcategory-s-from-the-catalogue-and"));
  }
  async askRemoveSub(catName,subName) {
    const cat=getCategory(this.draft,catName);
    const sub=cat?.subs.find(s=>keyOf(s.name)===keyOf(subName));
    if(!sub||this.busy)return;
    const names={cats:[],subs:[sub.name],catIds:[],subIds:[sub.id],
      idMode:this.plugin.catalog.identityMode==='ids-v1'};
    await this.askRemove(names,uiText("ui.delete-subcategory"),
      'Unterkategorie „'+sub.name+'“ aus „'+cat.name+uiText("ui.remove-in-the-catalogue-and-in-all"));
  }
  async askRemove(names,title,description){
    if(this.busy)return;
    if(this.baseRevision!==this.plugin.revision||!same(this.draft,this.plugin.catalog)){
      new Notice(uiText("ui.save-any-pending-changes-with-save-catalog"));return;
    }
    this.busy=true;this.render();
    try{
      const references=await checkCatalogDeletionUsage(this.app,names,this.plugin.catalog);
      if(this.closed)return;
      new CatalogDeleteModal(this.app,title,description,names,references,async()=>{
        if(this.closed)return;
        this.busy=true;this.render();
        try{
          const result=await executeCatalogDeletion(this.plugin,names,this.baseRevision,references);
          this.draft=clone(this.plugin.catalog);
          this.baseRevision=this.plugin.revision;
          this.editSubFor=null;
          this.savedMessageKey='catalog.deletionSaved';
          new Notice(uiText("ui.catalogue-value-and-properties-in")+result.changed+uiText("ui.deleted-note-s")+result.backup,10000);
        }catch(error){notifyError(error);}
        finally{this.busy=false;if(!this.closed)this.render();}
      }).open();
    }catch(error){notifyError(error);}
    finally{this.busy=false;if(!this.closed)this.render();}
  }
  async save(){
    if(this.busy)return;
    this.busy=true;this.render();
    try{
      if(this.baseRevision!==this.plugin.revision)throw new Error(uiText("ui.catalog-now-changed-reopen-dialog-2"));
      const removed=removedCatalogValues(this.plugin.catalog,this.draft);
      if(removed.catIds.length||removed.subIds.length)
        throw new Error(uiText("ui.please-perform-deletions-via-delete-to-update-affected-notes"));
      if(!same(this.plugin.catalog,this.draft))await this.plugin.saveCatalog(this.draft,this.baseRevision);
      // Der Katalogdialog bleibt geöffnet: Nach dem Speichern bildet der neue
      // Katalogstand die Basis für weitere Änderungen und spätere Saves.
      this.baseRevision=this.plugin.revision;
      this.draft=clone(this.plugin.catalog);
      this.busy=false;this.savedMessageKey='catalog.saved';
      new Notice(uiText("ui.category-catalog-saved"));
      if(!this.closed)this.render();
    }catch(error){notifyError(error);this.busy=false;if(!this.closed)this.render();}
  }
}

// Der Scan ist ausschließlich lesend. Ein CAT/SUB-Paar aus einer Mehrfach-CAT-Notiz
// beweist keine Zuordnung: nur Notizen mit genau einem CAT liefern eindeutige Evidenz.
async function scanNotes(app) {
  const files = app.vault.getMarkdownFiles();
  const categories = new Map();
  const subRecords = new Map();
  let cacheMissing = 0;
  let invalidValues = 0;
  for (const file of files) {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) { cacheMissing++; continue; }
    let cats, subs;
    try {
      cats = readValues(cache.frontmatter || {}, PROPERTY_CAT);
      subs = readValues(cache.frontmatter || {}, PROPERTY_SUB);
    } catch (_) { invalidValues++; continue; }
    for (const c of cats) if (labelFromInput(c) && !categories.has(keyOf(c))) categories.set(keyOf(c), c);
    const uniqCats = [...new Set(cats.filter(labelFromInput).map(keyOf))];
    for (const sub of subs) {
      if (!labelFromInput(sub)) continue;
      const k = keyOf(sub);
      if (!subRecords.has(k)) subRecords.set(k, { name: sub, singles: new Set(), multis: [], count: 0 });
      const record = subRecords.get(k);
      record.count++;
      if (uniqCats.length === 1) record.singles.add(uniqCats[0]);
      else if (uniqCats.length > 1) record.multis.push(uniqCats);
    }
  }
  const records = [...subRecords.values()].sort((a, b) => sortDe(a.name, b.name)).map((r) => {
    const single = [...r.singles];
    // Für einen Vorschlag muss die einzige durch Einzel-CAT-Notizen bestätigte
    // Kategorie in allen weiteren Mehrfach-CAT-Kontexten enthalten sein.
    const suggested = single.length === 1 && r.multis.every((context) => context.includes(single[0])) ? single[0] : null;
    const candidates = [...new Set([...single, ...r.multis.flat()])];
    return { name: r.name, count: r.count, suggested, candidates };
  });
  return { total: files.length, cacheMissing, invalidValues, categories: [...categories.values()], records };
}
class ImportModal extends Modal {
  constructor(app, plugin, scan) {
    super(app);
    this.plugin = plugin;
    this.scan = scan;
    this.baseRevision = plugin.revision;
    this.assigned = new Map();
    this.search = '';
    this.busy = false;
    for (const record of scan.records) {
      const already = getSubOwner(plugin.catalog, record.name);
      this.assigned.set(keyOf(record.name), already ? already.name : (record.suggested ? scan.categories.find((c) => keyOf(c) === record.suggested) || '' : ''));
    }
  }
  onOpen() { this.modalEl.addClass('cmgr-modal'); this.setTitle(uiText("ui.import-cat-sub-from-notes")); this.render(); }
  onClose() { this.contentEl.empty(); }
  render() {
    const root = this.contentEl;
    root.empty();
    root.createDiv({ cls: 'cmgr-hint', text: uiText("ui.reading-vault-scan") + this.scan.total + uiText("ui.notes-2") + this.scan.categories.length + uiText("ui.cat-values") + this.scan.records.length + uiText("ui.different-sub-values") });
    if (this.scan.cacheMissing || this.scan.invalidValues) {
      root.createDiv({ cls: 'cmgr-warning', text: this.scan.cacheMissing + uiText("ui.notes-with-no-available-metadata-cache") + this.scan.invalidValues + uiText("ui.notes-with-unsupported-cat-sub-values-omitted") });
    }
    root.createDiv({ cls: 'cmgr-hint', text: uiText("ui.suggestions-are-drawn-from-notes-with-exactly") });
    const input = root.createEl('input', { cls: 'cmgr-wide', type: 'search', placeholder: uiText("ui.search-sub-values") });
    input.value = this.search;
    input.addEventListener('input', () => {
      this.search = input.value;
      for (const row of root.querySelectorAll('.cmgr-import-row')) row.toggleClass('cmgr-hidden', !keyOf(row.getAttribute('data-name')).includes(keyOf(this.search)));
    });
    const container = root.createDiv({ cls: 'cmgr-import-list' });
    for (const item of this.scan.records) {
      const currentOwner = getSubOwner(this.plugin.catalog, item.name);
      const row = container.createDiv({ cls: 'cmgr-import-row' });
      row.setAttribute('data-name', item.name);
      if (this.search && !keyOf(item.name).includes(keyOf(this.search))) row.addClass('cmgr-hidden');
      const details = row.createDiv({ cls: 'cmgr-import-description' });
      details.createEl('strong', { text: item.name });
      details.createDiv({ cls: 'cmgr-hint', text: currentOwner ? uiText("ui.already-assigned") + currentOwner.name : (item.suggested ? uiText("ui.proposal-from-individual-cat-notes") : uiText("ui.testing-assignment")) + ' · ' + item.count + uiText("ui.occurrence") });
      const select = row.createEl('select');
      setCmgrAccessibleName(select,  uiText("ui.main-category-for") + item.name);
      select.createEl('option', { value: '', text: uiText("ui.skip") });
      for (const cat of this.scan.categories.slice().sort(sortDe)) select.createEl('option', { value: cat, text: cat });
      const selection = this.assigned.get(keyOf(item.name)) || '';
      select.value = selection;
      if (currentOwner) { select.disabled = true; }
      else select.addEventListener('change', () => this.assigned.set(keyOf(item.name), select.value));
    }
    if (!this.scan.records.length) container.createDiv({ cls: 'cmgr-hint', text: uiText("ui.no-sub-values-found") });
    const footer = root.createDiv({ cls: 'cmgr-footer' });
    createButton(footer, uiText("calendar.cancel"), () => this.close());
    createButton(footer, this.busy ? uiText("ui.takes-over") : uiText("ui.adopt-assignments-in-catalogue"), () => void this.apply(), { primary: true, disabled: this.busy });
  }
  async apply() {
    if (this.busy) return;
    this.busy = true; this.render();
    try {
      const next = clone(this.plugin.catalog);
      for (const cat of this.scan.categories) if (!getCategory(next, cat)) addCat(next, cat);
      let added = 0;
      for (const record of this.scan.records) {
        const owner = this.assigned.get(keyOf(record.name));
        if (!owner || (next.identityMode!=='ids-v1' && getSubOwner(next, record.name))) continue;
        const target=getCategory(next,owner);
        if(target?.subs.some(sub=>keyOf(sub.name)===keyOf(record.name)))continue;
        addSub(next, owner, record.name); added++;
      }
      if (!same(next, this.plugin.catalog)) await this.plugin.saveCatalog(next, this.baseRevision);
      new Notice(uiText("ui.catalogue-updated") + added + uiText("ui.sub-assignments-existing-notes-unchanged"));
      this.close();
    } catch (error) { notifyError(error); this.busy = false; this.render(); }
  }
}

// Eine Base liefert durch die offizielle API die bereits gefilterten und
// sortierten Dateien. Keine zweite globale Vault-Abfrage und kein DOM-Hook.
// Ohne Bases-API muss das Modul trotzdem laden. Die Registrierung in onload
// bleibt auf Hosts mit echter BasesView und registerBasesView beschränkt.
const CmgrBasesViewBase = typeof BasesView === 'function' ? BasesView : class {};
class CmgrTagPicker extends Modal {
  constructor(app, tags, save) {
    super(app);
    this.tags = tags;
    this.save = save;
    this.busy = false;
  }

  onOpen() {
    this.modalEl.addClass('cmgr-bases-tag-picker');
    this.setTitle(uiText("bases.addTag"));
    const form = this.contentEl.createEl('form');
    const label = form.createEl('label',{ cls:'cmgr-bases-tag-search' });
    label.createSpan({ text:uiText("bases.searchOrCreateTag") });
    const input = label.createEl('input',{type:'text', attr:{autocomplete:'off',spellcheck:'false'}});
    const matches = form.createDiv({cls:'cmgr-bases-tag-matches'});
    const error = form.createDiv({cls:'cmgr-warning',attr:{role:'status'}});
    const submit = form.createEl('button',{text:uiText("bases.addTag"),cls:'mod-cta',attr:{type:'submit'}});
    const render = () => {
      const query = keyOf(input.value.replace(/^\s*#/, ''));
      matches.empty();
      for (const tag of this.tags) {
        if (!keyOf(tag).includes(query)) continue;
        createButton(matches,tag,() => void apply(tag));
      }
      if (!matches.childElementCount) matches.createDiv({cls:'cmgr-hint',text:uiText("bases.noMatchingTags")});
      error.textContent = '';
      submit.disabled = !query;
    };
    const apply = async tag => {
      if (this.busy) return;
      if (!tag) {
        error.textContent = uiText("ui.invalid-tag-avoid-spaces-commas-and-empty");
        return;
      }
      this.busy = true;
      input.disabled = submit.disabled = true;
      try {
        await this.save(tag);
        this.close();
      } catch (err) {
        error.textContent = err?.message || String(err);
        this.busy = false;
        input.disabled = submit.disabled = false;
        input.focus();
      }
    };
    input.addEventListener('input',render);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const tag = normalizeTag(input.value);
      const existing = tag && this.tags.find(value => keyOf(value) === keyOf(tag));
      const valid = tag && /^[\p{L}\p{M}\p{N}_/-]+$/u.test(tag);
      void apply(existing || (valid ? tag : null));
    });
    render();
    input.focus();
  }

  onClose() { this.contentEl.empty(); }
}


class CmgrBasesTableView extends CmgrBasesViewBase {
  constructor(controller, containerEl, plugin, customColumns = false) {
    super(controller);
    this.type = customColumns ? BASES_SELECTION_TABLE_TYPE : BASES_VIEW_TYPE;
    this.customColumns = customColumns;
    this.plugin = plugin;
    this.host = containerEl.createDiv({ cls: 'cmgr-bases-view' });
    this.host.toggleClass('cmgr-bases-selection-table', customColumns);
    this.selectedPaths = new Set();
    this.page = 0;
    this.currentEntries = null;
    this.cellButtons = new Map();
    this.selectionCheckboxes = new Map();
    this.selectionAnchorPath = null;
    this.selectionFrame = null;
    this.selectionFrameUpdateVisible = false;
    this.dataUpdateFrame = null;
    this.selectionCountEl = null;
    this.clearSelectionButton = null;
    this.bulkEditButton = null;
    this.moveSelectionButton = null;
    this.deleteSelectionButton = null;
    this.pageSize = validBasesPageSize(this.config?.get?.('cmgrPageSize'));
    this.columnWidths = readBasesColumnWidths(this.config);
    this.widthCols = null;
    // Alte cmgrFolderSort-Option bleibt als Migrationsquelle erhalten.
    const legacySort = validBasesFolderSort(this.config?.get?.('cmgrFolderSort'));
    this.sortColumn = validBasesSortColumn(this.config?.get?.('cmgrSortColumn'));
    this.sortDirection = validBasesSortDirection(this.config?.get?.('cmgrSortDirection'));
    if (this.sortColumn === 'none' && legacySort !== 'none' && this.config?.get?.('cmgrSortColumn') !== 'type') {
      this.sortColumn = 'folder'; this.sortDirection = legacySort;
    }
    // Historische Sortierung nach der entfernten Spalte nicht wiederherstellen.
    if (this.config?.get?.('cmgrSortColumn') === 'type') {
      this.sortDirection = 'asc';
      try {
        void this.config?.set?.('cmgrSortColumn', 'none');
        void this.config?.set?.('cmgrSortDirection', 'asc');
        void this.config?.set?.('cmgrFolderSort', 'none');
      }
      catch (error) { console.warn('[Category Manager] Alte Sortierung nicht zurückgesetzt:', error); }
    }
    this.disposed = false;
    this.bulkMoving = false;
    this.fileOpenRequest = 0;
    if (customColumns) this.registerDomEvent(this.host.ownerDocument, 'click', event => {
      const active = this.activePropertyEditor;
      if (!active || active.cell.contains(event.target) || event.target.closest?.('.suggestion-container, .popover')) return;
      this.closePropertyEditor(active);
    });
  }
  updatePageSize() {
    const next = validBasesPageSize(this.config?.get?.('cmgrPageSize'));
    if (next === this.pageSize) return false;
    this.page = Math.floor(this.page * this.pageSize / next);
    this.pageSize = next;
    return true;
  }
  setPageSize(value) {
    const next = validBasesPageSize(value);
    if (next === this.pageSize) return;
    const firstVisible = this.page * this.pageSize;
    this.pageSize = next;
    this.page = Math.floor(firstVisible / next);
    // Diese Ansichtsoption gehört in die .base-Datei, nicht in den CAT/SUB-Katalog.
    if (typeof this.config?.set === 'function') {
      try { void this.config.set('cmgrPageSize', String(next)); }
      catch (error) { console.warn('[Category Manager] Seitengröße nicht gespeichert:', error); }
    }
    this.render(true);
  }
  updateColumnWidths() {
    const next = readBasesColumnWidths(this.config);
    if (same(next, this.columnWidths)) return false;
    this.columnWidths = next;
    return true;
  }
  applyColumnWidths() {
    if (!this.widthCols) return;
    for (let i = 0; i < 4; i++) {
      const width = displayedBasesColumnWidth(this.columnWidths[BASES_DISPLAY_COLUMN_INDICES[i]]);
      if (this.widthCols[i].style.width !== width) this.widthCols[i].style.width = width;
    }
  }
  setColumnWidths(widths) {
    const next = validBasesColumnWidths(widths);
    if (same(next, this.columnWidths)) return;
    this.columnWidths = next;
    // Keine Tabellen-Neuerstellung: nur vier COL-Breiten ändern.
    this.applyColumnWidths();
    if (typeof this.config?.set === 'function') {
      try { void this.config.set('cmgrColumnWidthsV2', JSON.stringify(next)); }
      catch (error) { console.warn('[Category Manager] Spaltenbreiten nicht gespeichert:', error); }
    }
    if (this.resetWidthsButton) this.resetWidthsButton.disabled = same(next, BASES_COLUMN_DEFAULTS);
  }
  addColumnResizeHandle(header, boundary, table) {
    const name = [uiText("ui.note-and-folders"), uiText("ui.folders-and-cat"), 'CAT und SUB'][boundary];
    const handle = header.createSpan({ cls: 'cmgr-bases-resize-handle' });
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    setCmgrAccessibleName(handle,  uiText('catalog.resizeColumns', {name}));
    handle.setAttribute('title', uiText("ui.drag-to-resize-the-column-or-use"));
    handle.tabIndex = 0;
    handle.addEventListener('keydown', (event) => {
      const step = event.key === 'ArrowRight' ? 2 : event.key === 'ArrowLeft' ? -2 : 0;
      if (!step) return;
      event.preventDefault();
      this.setColumnWidths(resizedBasesDisplayedColumnWidths(this.columnWidths, boundary, step));
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      // Nur eine Größenmessung zu Beginn; bei jeder Mausbewegung lediglich
      // ein compositorfähiges transform auf dem Griff, keine 1000-Row-Reflows.
      const width = table.getBoundingClientRect().width * BASES_CONTENT_DISPLAY_PERCENT / BASES_CONTENT_STORED_PERCENT;
      if (!width || !Number.isFinite(width)) return;
      const initial = this.columnWidths.slice();
      const startX = event.clientX;
      const id = event.pointerId;
      let proposed = initial;
      const move = (nextEvent) => {
        if (nextEvent.pointerId !== id) return;
        proposed = resizedBasesDisplayedColumnWidths(initial, boundary, (nextEvent.clientX - startX) / width * 100);
        const column = BASES_DISPLAY_COLUMN_INDICES[boundary];
        handle.style.transform = 'translateX(' + ((proposed[column] - initial[column]) / 100 * width) + 'px)';
      };
      const finish = (endEvent) => {
        if (endEvent.pointerId !== id) return;
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', finish);
        handle.removeEventListener('pointercancel', finish);
        handle.style.transform = '';
        handle.removeClass('cmgr-bases-dragging');
        try { handle.releasePointerCapture?.(id); } catch (_) {}
        if (endEvent.type === 'pointercancel') return;
        this.setColumnWidths(proposed);
      };
      handle.addClass('cmgr-bases-dragging');
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
      try { handle.setPointerCapture?.(id); } catch (_) {}
    });
  }
  setSort(column) {
    if (!BASES_SORT_COLUMNS.includes(column) || column==='none') return;
    if (this.sortColumn!==column) { this.sortColumn=column; this.sortDirection='asc'; }
    else if (this.sortDirection==='asc') this.sortDirection='desc';
    else { this.sortColumn='none'; this.sortDirection='asc'; }
    this.page=0;
    this.currentEntries=this.viewEntries();
    if (typeof this.config?.set==='function') {
      try {
        void this.config.set('cmgrSortColumn', this.sortColumn);
        void this.config.set('cmgrSortDirection', this.sortDirection);
        // Alte Ordnersortierung wird abgeschaltet, damit nach Reload kein Konflikt auftritt.
        void this.config.set('cmgrFolderSort', 'none');
      } catch(error) { console.warn('[Category Manager] Spaltensortierung nicht gespeichert:',error); }
    }
    this.render(true);
  }
  onunload() {
    this.disposed=true;
    if (this.selectionFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.selectionFrame);
    if (this.dataUpdateFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.dataUpdateFrame);
  }
  viewEntries() {
    const entries=this.entries();
    if (this.customColumns || this.sortColumn === 'none') return entries;
    const direction=this.sortDirection==='desc'?-1:1;
    const value=(entry)=>{
      const file=entry.file;
      const fm=this.plugin.app.metadataCache.getFileCache(file)?.frontmatter||{};
      switch(this.sortColumn) {
        case 'note': return file.basename;
        case 'cat': try {return readValues(fm,PROPERTY_CAT).join(' · ');} catch(_){return '';}
        case 'sub': try {return readValues(fm,PROPERTY_SUB).join(' · ');} catch(_){return '';}
        case 'folder': return currentFolder(file);
        default: return '';
      }
    };
    const collator=new Intl.Collator('de',{sensitivity:'base',numeric:true});
    return entries.map((entry,index)=>({entry,index,sortValue:value(entry)}))
      .sort((a,b)=>direction*collator.compare(a.sortValue,b.sortValue) || a.index-b.index)
      .map(item=>item.entry);
  }
  entries() {
    const result = this.customColumns && this.data?.groupedData?.length
      ? this.data.groupedData.flatMap(group => group.entries)
      : this.data?.data ?? [];
    const seen = new Set();
    return result.filter(entry => {
      const file = entry && entry.file;
      if (!file || (!this.customColumns && file.extension !== 'md') || seen.has(file.path)) return false;
      seen.add(file.path);
      return true;
    });
  }
  onDataUpdated() {
    if (this.bulkMoving || this.disposed) return;
    // Bases may emit several data updates in a single browser frame.
    // Coalesce them instead of rescanning and revalidating up to 1,000 rows
    // in a synchronous callback that competes with checkbox input.
    if (typeof requestAnimationFrame !== 'function') { this.applyDataUpdated(); return; }
    if (this.dataUpdateFrame !== null) return;
    this.dataUpdateFrame = requestAnimationFrame(() => {
      this.dataUpdateFrame = null;
      if (!this.disposed && !this.bulkMoving) this.applyDataUpdated();
    });
  }
  applyDataUpdated() {
    if (this.activePropertyEditor) {
      this.activePropertyEditor.refreshPending = true;
      return;
    }
    if (this.bulkMoving || this.disposed) return; // pro Dateibewegung keine komplette 1000-Zeilen-Tabelle neu erzeugen
    const configuredColumn=validBasesSortColumn(this.config?.get?.('cmgrSortColumn'));
    const configuredDirection=validBasesSortDirection(this.config?.get?.('cmgrSortDirection'));
    const legacy=validBasesFolderSort(this.config?.get?.('cmgrFolderSort'));
    const nextColumn=configuredColumn==='none' && legacy!=='none'?'folder':configuredColumn;
    const nextDirection=configuredColumn==='none' && legacy!=='none'?legacy:configuredDirection;
    const sortChanged=nextColumn!==this.sortColumn || nextDirection!==this.sortDirection;
    this.sortColumn=nextColumn;this.sortDirection=nextDirection;
    const entries = this.viewEntries();
    const pageSizeChanged = this.updatePageSize();
    const columnWidthsChanged = this.updateColumnWidths();
    const before = this.currentEntries;
    this.currentEntries = entries;
    const present = new Set(entries.map(e => e.file.path));
    let selectionChanged = false;
    for (const path of this.selectedPaths) {
      if (!present.has(path)) { this.selectedPaths.delete(path); selectionChanged = true; }
    }
    const beforePage = this.page;
    this.page = Math.min(this.page, Math.max(0, Math.ceil(entries.length / this.pageSize) - 1));
    // Häufigster Fall: CAT/SUB einer bestehenden Zeile verändert. Hier reicht
    // ein Update der Textwerte ohne Austausch des Scrollcontainers/Tabellen-DOMs.
    const unchangedOrder = before && before.length === entries.length &&
      before.every((old, i) => old.file.path === entries[i].file.path);
    if (!this.customColumns && !pageSizeChanged && !sortChanged && unchangedOrder && beforePage === this.page && !selectionChanged && this.updateVisibleValues()) {
      if (columnWidthsChanged) this.applyColumnWidths();
      return;
    }
    this.render();
  }
  updateVisibleValues() {
    if (!this.cellButtons || !this.host.querySelector('.cmgr-bases-scroll')) return false;
    const entries = this.currentEntries || this.viewEntries();
    const visible = entries.slice(this.page * this.pageSize, (this.page + 1) * this.pageSize);
    if (visible.length !== this.cellButtons.size) return false;
    for (const entry of visible) {
      const cells = this.cellButtons.get(entry.file.path);
      if (!cells) return false;
      const fm = this.plugin.app.metadataCache.getFileCache(entry.file)?.frontmatter || {};
      for (const key of [PROPERTY_CAT, PROPERTY_SUB]) {
        const { label, tooltip, invalid } = categoryCellPresentation(fm, key);
        if (cells[key].button.textContent !== label) cells[key].button.textContent = label;
        if (cells[key].button.getAttribute('title') !== tooltip) cells[key].button.setAttribute('title', tooltip);
        if (cells[key].cell.classList.contains('cmgr-bases-invalid') !== invalid) {
          cells[key].cell.toggleClass('cmgr-bases-invalid', invalid);
        }
      }
    }
    return true;
  }
  // Eine einzelne Checkbox darf NICHT den kompletten Tabellen-DOM mit bis zu
  // 1000 Zeilen neu erstellen. Selektion wird unmittelbar am vorhandenen DOM
  // aktualisiert; dadurch gehen weder Fokus noch Scrollposition verloren.
  updateSelectionControls(updateVisibleCheckboxes = false) {
    if (this.selectionCountEl) {
      const count = this.selectedPaths.size;
      const next = this.customColumns
        ? uiText("bases.selectedRows", {total: this.selectionTotal, count})
        : this.selectionTotal + uiText("ui.notes-3") + count + uiText("ui.selected");
      if (this.selectionCountEl.textContent !== next) this.selectionCountEl.textContent = next;
    }
    const any = this.selectedPaths.size > 0;
    const canEditNotes = any && (!this.customColumns ||
      [...this.selectedPaths].some(path => isMarkdownFile(this.plugin.app.vault.getFileByPath(path))));
    if (this.customColumns && this.bulkEditButton) this.bulkEditButton.title = uiText("bases.categoriesMarkdownOnly");
    if (this.clearSelectionButton) this.clearSelectionButton.disabled = !any;
    if (this.bulkEditButton) this.bulkEditButton.disabled = !canEditNotes || !this.plugin.catalog;
    if (this.moveSelectionButton) this.moveSelectionButton.disabled = !any;
    if (this.deleteSelectionButton) this.deleteSelectionButton.disabled = !any || typeof this.plugin.suiteTrashNotes !== 'function';
    if (updateVisibleCheckboxes) {
      for (const [path, checkbox] of this.selectionCheckboxes) {
        const selected = this.selectedPaths.has(path);
        if (checkbox.checked !== selected) checkbox.checked = selected;
      }
    }
  }
  scheduleSelectionControls(updateVisibleCheckboxes = false) {
    this.selectionFrameUpdateVisible ||= updateVisibleCheckboxes;
    if (typeof requestAnimationFrame !== 'function') {
      const syncVisible = this.selectionFrameUpdateVisible;
      this.selectionFrameUpdateVisible = false;
      this.updateSelectionControls(syncVisible);
      return;
    }
    if (this.selectionFrame !== null) return;
    this.selectionFrame = requestAnimationFrame(() => {
      this.selectionFrame = null;
      const syncVisible = this.selectionFrameUpdateVisible;
      this.selectionFrameUpdateVisible = false;
      if (!this.disposed) this.updateSelectionControls(syncVisible);
    });
  }
  toggleRowSelection(file, checked, shiftKey = false) {
    const entries = this.currentEntries || this.viewEntries();
    const toIndex = entries.findIndex(entry => entry.file.path === file.path);
    const fromIndex = shiftKey && this.selectionAnchorPath
      ? entries.findIndex(entry => entry.file.path === this.selectionAnchorPath) : -1;
    if (fromIndex >= 0 && toIndex >= 0) {
      const begin = Math.min(fromIndex, toIndex), end = Math.max(fromIndex, toIndex);
      for (let i=begin; i<=end; i++) {
        const path = entries[i].file.path;
        if (checked) this.selectedPaths.add(path);
        else this.selectedPaths.delete(path);
        const visible = this.selectionCheckboxes.get(path);
        if (visible && visible.checked !== checked) visible.checked = checked;
      }
    } else {
      if (checked) this.selectedPaths.add(file.path);
      else this.selectedPaths.delete(file.path);
    }
    // Shift-click retains the original anchor for repeated range changes.
    // Without an anchor, it behaves as an ordinary click.
    if (!shiftKey || fromIndex < 0) this.selectionAnchorPath = file.path;
    this.scheduleSelectionControls();
  }
  render(resetScroll = false) {
    const entries = this.currentEntries || this.viewEntries();
    const host = this.host;
    // host.empty() zerstört den Scrollcontainer. Alte Scrollposition vor dem
    // Austausch lesen und nach dem vollständigen DOM-Aufbau zurücksetzen.
    const previousScroll = host.querySelector('.cmgr-bases-scroll');
    const previousTop = !resetScroll && previousScroll ? previousScroll.scrollTop : 0;
    const previousLeft = !resetScroll && previousScroll ? previousScroll.scrollLeft : 0;
    const focusedResizeKey = host.ownerDocument.activeElement?.dataset?.cmgrResizeKey;
    host.empty();
    this.activePropertyEditor = null;
    this.cellButtons = new Map();
    this.selectionCheckboxes = new Map();
    this.selectionTotal = entries.length;
    const controls = host.createDiv({ cls: 'cmgr-bases-controls' });
    controls.createEl('strong', { text: this.customColumns ? uiText("bases.selectionTable") : uiText("ui.categorize-notes") });
    this.selectionCountEl = controls.createSpan({ cls: 'cmgr-bases-count' });
    const actions = controls.createDiv({ cls: 'cmgr-bases-actions' });
    const pageEntries = entries.slice(this.page * this.pageSize, (this.page + 1) * this.pageSize);
    createButton(actions, uiText("ui.select-everyone-on-this-page"), () => {
      for (const entry of pageEntries) this.selectedPaths.add(entry.file.path);
      this.scheduleSelectionControls(true);
    }, { disabled: !pageEntries.length });
    this.clearSelectionButton = createButton(actions, uiText("ui.clear-selection"), () => { this.selectedPaths.clear(); this.selectionAnchorPath = null; this.scheduleSelectionControls(true); }, { disabled: !this.selectedPaths.size });
    this.bulkEditButton = createButton(actions, uiText("ui.assign-categories"), () => {
      const files = entries.filter(entry => this.selectedPaths.has(entry.file.path)).map(entry => entry.file);
      const notes = files.filter(isMarkdownFile);
      if (notes.length) new CmgrBulkModal(this.plugin.app, this.plugin, notes).open();
    }, { disabled: !this.selectedPaths.size || !this.plugin.catalog });
    this.moveSelectionButton = createButton(actions, uiText("ui.move-to-folders"), () => {
      const files = entries.filter(entry => this.selectedPaths.has(entry.file.path)).map(entry => entry.file);
      if (files.length) {
        const allFiles = this.customColumns && files.some(file => !isMarkdownFile(file));
        new CmgrMoveModal(this.plugin.app, files, this, allFiles).open();
      }
    }, { disabled: !this.selectedPaths.size });
    this.deleteSelectionButton = createButton(actions, uiText(this.customColumns ? "bases.deleteFiles" : "ui.delete-notes"), () => {
      if(this.disposed)return;
      const paths=(this.currentEntries||this.viewEntries()).filter(entry=>this.selectedPaths.has(entry.file.path)).map(entry=>entry.file.path);
      if(!paths.length)return;
      try{this.plugin.suiteTrashNotes(paths,result=>{
        if(this.disposed)return;
        const removed=new Set([...result.deleted,...result.assets]);
        for(const path of removed)this.selectedPaths.delete(path);
        if(removed.has(this.selectionAnchorPath))this.selectionAnchorPath=null;
        this.currentEntries=(this.currentEntries||this.viewEntries()).filter(entry=>!removed.has(entry.file.path));
        this.page=Math.min(this.page,Math.max(0,Math.ceil(this.currentEntries.length/this.pageSize)-1));
        this.render();
      }, this.customColumns);}catch(error){notifyError(error);}
    }, { disabled: !this.selectedPaths.size || typeof this.plugin.suiteTrashNotes !== 'function' });
    const scroll = host.createDiv({ cls: 'cmgr-bases-scroll' });
    const table = scroll.createEl('table', { cls: 'cmgr-bases-table' });
    const columns = this.customColumns ? this.config.getOrder() : [];
    if (this.customColumns) this.renderPropertyHeaders(table, columns);
    else this.renderCategoryHeaders(table);
    const body = table.createEl('tbody');
    const groupStarts = new Map();
    if (this.customColumns) {
      const visiblePaths = new Set(pageEntries.map(entry => entry.file.path));
      for (const group of this.data?.groupedData ?? []) {
        if (!group.hasKey()) continue;
        const firstVisible = group.entries.find(entry => visiblePaths.has(entry.file.path));
        if (firstVisible) groupStarts.set(firstVisible.file.path, group.key);
      }
    }
    for (let i = 0; i < pageEntries.length; i++) {
      const entry = pageEntries[i];
      const file = entry.file;
      const group = groupStarts.get(file.path);
      if (group) {
        const heading = body.createEl('tr').createEl('th', { cls: 'cmgr-bases-group' });
        heading.colSpan = columns.length + 2;
        this.renderPropertyValue(heading, group);
      }
      const row = body.createEl('tr');
      const number = this.page * this.pageSize + i + 1;
      const numberCell = row.createEl('td', { cls: 'cmgr-bases-row-number', text: String(number) });
      setCmgrAccessibleName(numberCell,  uiText('catalog.rowNumber', {number}));
      const selectCell = row.createEl('td', { cls: 'cmgr-bases-select-cell' });
      const select = selectCell.createEl('input', { type: 'checkbox' });
      select.checked = this.selectedPaths.has(file.path);
      this.selectionCheckboxes.set(file.path, select);
      setCmgrAccessibleName(select, this.customColumns
        ? uiText("bases.selectFile", {name: file.basename})
        : uiText("ui.note-3") + file.basename + uiText("ui.selection"));
      let clickHadShift = false;
      select.addEventListener('click', event => { clickHadShift = Boolean(event.shiftKey); });
      select.addEventListener('change', event => {
        const useShift = clickHadShift || Boolean(event.shiftKey);
        clickHadShift = false;
        this.toggleRowSelection(file, select.checked, useShift);
      });
      if (this.customColumns) {
        row.dataset.cmgrPropertyPath = file.path;
        this.renderPropertyCells(row, entry, columns);
        continue;
      }
      this.renderFileLink(row.createEl('td'), file);
      const folderCell = row.createEl('td', { cls: 'cmgr-bases-folder', text: currentFolder(file) });
      folderCell.setAttribute('title', file.path);
      const metadata = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter || {};
      const cells = {};
      for (const key of [PROPERTY_CAT, PROPERTY_SUB]) {
        const cell = row.createEl('td');
        const { label, tooltip, invalid } = categoryCellPresentation(metadata, key);
        if (invalid) cell.addClass('cmgr-bases-invalid');
        const editValue = createButton(cell, label, () => void this.plugin.openEditor(file, { fromBases: true }), { cls: 'cmgr-bases-cell-button' });
        // Sichtbar einzeilig und ggf. mit Ellipse, bei Mouseover aber alle
        // CAT/SUB-Werte vollständig im *einen* kleinen title-Tooltip.
        // Ein aria-label würde in Obsidian einen zweiten großen Tooltip erzeugen.
        editValue.setAttribute('title', tooltip);
        cells[key] = { button: editValue, cell };
      }
      this.cellButtons.set(file.path, cells);
      const action = row.createEl('td');
      createButton(action, uiText("calendar.edit"), () => void this.plugin.openEditor(file, { fromBases: true }), { cls: 'cmgr-bases-edit' });
    }
    // Auch bei einem Base-Datenupdate nach einer Frontmatter-Bearbeitung.
    // ScrollTop/Left setzen keine Layoutmessung und benötigen keinen Timer.
    this.updateSelectionControls();
    if (!entries.length) host.createDiv({ cls: 'cmgr-hint', text: this.customColumns
      ? uiText("bases.noMatchingFiles") : uiText("ui.no-markdown-notes-match-the-current-base") });
    const pager = host.createDiv({ cls: 'cmgr-bases-pagination' });
    if (entries.length > this.pageSize) {
      createButton(pager, uiText("calendar.back"), () => { if (this.page) { this.page--; this.render(true); } }, { disabled: this.page === 0 });
      pager.createSpan({ text: uiText("ui.side") + (this.page + 1) + uiText("ui.from") + Math.ceil(entries.length / this.pageSize) });
      createButton(pager, this.customColumns ? uiText("ui.next-page") : uiText("ui.further-information"), () => { if ((this.page + 1) * this.pageSize < entries.length) { this.page++; this.render(true); } }, { disabled: (this.page + 1) * this.pageSize >= entries.length });
    }
    const label = pager.createEl('label', { cls: 'cmgr-bases-page-size' });
    const pageSizeLabel = this.customColumns ? uiText("bases.rowsPerPage") : uiText("ui.notes-per-page");
    label.createSpan({ text: pageSizeLabel });
    const selector = label.createEl('select');
    setCmgrAccessibleName(selector, pageSizeLabel);
    for (const size of BASES_PAGE_SIZES) {
      selector.createEl('option', { text: String(size), value: String(size) });
    }
    selector.value = String(this.pageSize);
    selector.addEventListener('change', () => this.setPageSize(selector.value));
    if (!this.customColumns) this.resetWidthsButton = createButton(pager, uiText("ui.reset-column-widths"), () => {
      this.setColumnWidths([...BASES_COLUMN_DEFAULTS]);
    }, { cls: 'cmgr-bases-reset-widths', disabled: same(this.columnWidths, BASES_COLUMN_DEFAULTS) });
    scroll.scrollTop = previousTop;
    scroll.scrollLeft = previousLeft;
    if (focusedResizeKey) this.propertyResizeHandles?.get(focusedResizeKey)?.focus({ preventScroll:true });
  }

  renderCategoryHeaders(table) {
    const group = table.createEl('colgroup');
    group.createEl('col', { cls: 'cmgr-bases-col-number' }).style.width = '4%';
    group.createEl('col', { cls: 'cmgr-bases-col-select' }).style.width = '4%';
    this.widthCols = Array.from({length:4},()=>group.createEl('col'));
    group.createEl('col', { cls: 'cmgr-bases-col-action' }).style.width = '9%';
    this.applyColumnWidths();
    const head = table.createEl('thead').createEl('tr');
    ['#', '', uiText("ui.note"), uiText("ui.folder"), 'CAT', 'SUB', ''].forEach((label,index)=>{
      const th=head.createEl('th');
      if (index===0) { th.addClass('cmgr-bases-row-number'); th.setAttribute('title',uiText("ui.row-number-in-the-filtered-and-sorted")); }
      if (index>=3 && index<=5) this.addColumnResizeHandle(head.children[index-1],index-3,table);
      const column={2:'note',3:'folder',4:'cat',5:'sub'}[index];
      if (!column) return;
      th.addClass('cmgr-bases-sort-header');
      const active=this.sortColumn===column;
      const direction=active?this.sortDirection:null;
      th.setAttribute('aria-sort',active?(direction==='asc'?'ascending':'descending'):'none');
      const button=createButton(th,label,()=>this.setSort(column),{cls:'cmgr-bases-sort cmgr-bases-sort-'+column+(active?' cmgr-bases-sort-active':'')});
      button.createSpan({cls:'cmgr-bases-sort-indicator',text:active?(direction==='asc'?'↑':'↓'):'↕'});
      button.setAttribute('title',uiText("ui.after")+label+uiText("ui.sort-ascending-descending-bases-order"));
      setCmgrAccessibleName(button, uiText(active ? (direction === 'asc' ? 'catalog.sortedAscending' : 'catalog.sortedDescending') : 'catalog.sortColumn', {label}));
      // Auch der kleine Innenabstand des TH ist anklickbar; Resize-Griffe
      // und der Button selbst lösen nie ein zweites Sortieren aus.
      th.addEventListener('click',event=>{
        if (event.target===th) this.setSort(column);
      });
    });
  }

  sortPropertyColumn(key) {
    if (typeof this.config.setSortProperty !== 'function') return;
    try {
      this.page = 0;
      this.selectionAnchorPath = null;
      this.config.setSortProperty(key, 'TOGGLE');
    } catch (error) { notifyError(error); }
  }

  movePropertyColumn(source, target, after) {
    const order = this.config.getOrder();
    if (typeof this.config.setOrder !== 'function' || source === target || !order.includes(source) || !order.includes(target)) return;
    const next = order.filter(key => key !== source);
    next.splice(next.indexOf(target) + Number(after), 0, source);
    if (same(order, next)) return;
    try { this.config.setOrder(next); }
    catch (error) { notifyError(error); }
  }

  renderPropertyHeaders(table, columns) {
    const widths = { ...this.config.get('cmgrPropertyWidths') };
    const colgroup = table.createEl('colgroup');
    for (let i = 0; i < 2; i++) colgroup.createEl('col').style.width = '3rem';
    const columnEls = new Map(columns.map(key => [key, colgroup.createEl('col')]));
    const widthFor = key => Object.hasOwn(widths,key) && Number.isFinite(widths[key])
      ? Math.min(1200, Math.max(80,widths[key]))
      : key === 'file.name' ? 260 : 175;
    const applyWidths = () => {
      let total = 0;
      for (const [key, col] of columnEls) {
        const width = widthFor(key);
        col.style.width = width + 'px';
        total += width;
      }
      table.style.width = 'calc(6rem + ' + total + 'px)';
    };
    applyWidths();
    this.propertyResizeHandles = new Map();
    const header = table.createEl('thead').createEl('tr');
    const number = header.createEl('th', { cls: 'cmgr-bases-row-number', text: '#' });
    number.setAttribute('title', uiText("ui.row-number-in-the-filtered-and-sorted"));
    header.createEl('th', { cls: 'cmgr-bases-select-cell' });
    const sort = this.config.getSort();
    let draggedKey = null;
    const clearDropTarget = () => {
      header.querySelector('.cmgr-bases-drop-before, .cmgr-bases-drop-after')
        ?.classList.remove('cmgr-bases-drop-before','cmgr-bases-drop-after');
    };
    for (const key of columns) {
      const label = this.config.getDisplayName(key);
      const direction = sort.find(item => item.property === key)?.direction;
      const th = header.createEl('th', { cls:'cmgr-bases-sort-header cmgr-bases-property-header' });
      if (sort[0]?.property === key) th.setAttribute('aria-sort', direction === 'ASC' ? 'ascending' : 'descending');
      const button = createButton(th, label, () => this.sortPropertyColumn(key), { cls:'cmgr-bases-sort' });
      const indicator = button.createSpan({ cls:'cmgr-bases-sort-indicator', text:direction === 'ASC' ? '↑' : direction === 'DESC' ? '↓' : '↕' });
      indicator.setAttribute('aria-hidden', 'true');
      setCmgrAccessibleName(button, uiText(direction === 'ASC' ? 'catalog.sortedAscending' : direction === 'DESC'
        ? 'catalog.sortedDescending' : 'catalog.sortColumn', {label}));
      button.title = uiText("bases.propertyHeaderHint", {label});
      th.draggable = typeof this.config.setOrder === 'function';
      th.addEventListener('dragstart', event => {
        if (!event.dataTransfer) return;
        event.dataTransfer.setData('text/plain', label);
        event.dataTransfer.effectAllowed = 'move';
        draggedKey = key;
      });
      const dropAfter = event => {
        const bounds = th.getBoundingClientRect();
        return event.clientX > bounds.left + bounds.width / 2;
      };
      th.addEventListener('dragover', event => {
        clearDropTarget();
        if (!draggedKey || draggedKey === key) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        th.classList.add(dropAfter(event) ? 'cmgr-bases-drop-after' : 'cmgr-bases-drop-before');
      });
      th.addEventListener('dragleave', event => {
        if (!th.contains(event.relatedTarget)) clearDropTarget();
      });
      th.addEventListener('drop', event => {
        if (!draggedKey) return;
        event.preventDefault();
        clearDropTarget();
        this.movePropertyColumn(draggedKey, key, dropAfter(event));
        draggedKey = null;
      });
      th.addEventListener('dragend', () => {
        draggedKey = null;
        clearDropTarget();
      });
      const handle = th.createSpan({ cls:'cmgr-bases-resize-handle', attr:{ role:'separator', 'aria-orientation':'vertical' } });
      handle.dataset.cmgrResizeKey = key;
      handle.tabIndex = 0;
      handle.title = uiText("ui.drag-to-resize-the-column-or-use");
      setCmgrAccessibleName(handle, uiText('catalog.resizeColumns', {name:label}));
      this.propertyResizeHandles.set(key, handle);
      const clamp = width => Math.max(80, Math.min(1200, Math.round(width)));
      const resize = width => {
        if (widthFor(key) === width) return;
        widths[key] = width;
        applyWidths();
        try { this.config.set('cmgrPropertyWidths', { ...widths }); }
        catch (error) { notifyError(error); }
      };
      handle.addEventListener('keydown', event => {
        if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        resize(clamp(widthFor(key) + (event.key === 'ArrowRight' ? 12 : -12)));
      });
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const start = event.clientX, initial = widthFor(key), pointer = event.pointerId;
        handle.setPointerCapture(pointer);
        handle.addClass('cmgr-bases-dragging');
        let proposed = initial;
        const move = next => {
          if (next.pointerId !== pointer) return;
          proposed = clamp(initial + next.clientX - start);
          handle.style.transform = 'translateX(' + (proposed - initial) + 'px)';
        };
        const finish = next => {
          if (next.pointerId !== pointer) return;
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('lostpointercapture', finish);
          handle.removeEventListener('pointerup', finish);
          handle.style.transform = '';
          handle.removeClass('cmgr-bases-dragging');
          if (next.type === 'pointerup') resize(proposed);
        };
        handle.addEventListener('lostpointercapture', finish);
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', finish);
      });
      handle.addEventListener('dragstart', event => event.preventDefault());
    }
  }

  renderFileLink(cell, file) {
    const link = cell.createEl('a', { text: file.basename, attr: { title: file.path } });
    if (this.customColumns) link.setAttribute('href', '#');
    link.addEventListener('click', event => {
      event.preventDefault();
      void this.openFileLink(file, event).catch(notifyError);
    });
  }

  async openFileLink(file, event) {
    const {app} = this.plugin;
    const newTab = this.customColumns && (event.metaKey || event.ctrlKey);
    const openModal = this.customColumns && !newTab && this.config.get('cmgrOpenFilesInModal') !== false;
    const request = ++this.fileOpenRequest;
    if (openModal) {
      const paths = isMarkdownFile(file)
        ? (this.currentEntries ?? this.viewEntries()).map(entry => entry.file).filter(isMarkdownFile).map(note => note.path)
        : null;
      const hostLeaf = this.host.closest('.workspace-leaf');
      let origin = null;
      app.workspace.iterateAllLeaves(leaf => { if (leaf.containerEl === hostLeaf) origin = leaf; });
      if (await this.plugin.suiteOpenBaseFileInModal?.(file,paths,origin)) return;
      if (this.disposed || request !== this.fileOpenRequest) return;
    }
    await app.workspace.openLinkText(file.path,'',newTab || openModal);
  }

  renderPropertyValue(cell, value) {
    if (value == null) return;
    if (typeof RenderContext === 'function') {
      try {
        value.renderTo(cell, new RenderContext());
        return;
      } catch (_) {
        cell.empty();
      }
    }
    cell.textContent = value.toString();
  }

  async openCategoryCell(cell, file, field) {
    try {
      const key = cell.dataset.cmgrPropertyKey;
      if (this.activePropertyEditor) await this.closePropertyEditor(this.activePropertyEditor);
      const catalog = this.plugin.catalog;
      if (!catalog) throw new Error(uiText("ui.categories-not-available"));
      const fm = extractRawFrontmatter(await this.app.vault.read(file));
      cell = this.currentPropertyCell(cell,file,key);
      if (!cell) return;
      const selected = readValues(fm,field);
      const cats = new Set(readValues(fm,PROPERTY_CAT).map(keyOf));
      const available = field === PROPERTY_CAT ? catalog.categories
        : catalog.categories.filter(cat => cats.has(keyOf(cat.name))).flatMap(cat => cat.subs);
      const choices = new Map([...selected,...available.map(item => item.name)].map(value => [keyOf(value),value]));
      const menu = new Menu();
      if (!choices.size) menu.addItem(item => item.setTitle(uiText("bases.noCategoryChoices")).setDisabled(true));
      for (const value of [...choices.values()].sort(sortDe)) {
        const checked = selected.some(item => keyOf(item) === keyOf(value));
        menu.addItem(item => item.setTitle(value).setChecked(checked).onClick(async () => {
          try {
            await this.app.fileManager.processFrontMatter(file, current => {
              const values = readValues(current,field);
              if (!same(values, selected)) throw new Error(uiText("bases.propertyChanged"));
              const change = modifyBulkValues(catalog,readValues(current,PROPERTY_CAT),readValues(current,PROPERTY_SUB),
                field,checked ? 'remove' : 'add',value);
              if (change.status === 'blocked') throw new Error(change.reason);
              if (change.status === 'changed') writeProperty(current,field,field === PROPERTY_CAT ? change.cats : change.subs);
            });
          } catch (error) { notifyError(error); }
        }));
      }
      const bounds = cell.getBoundingClientRect();
      menu.showAtPosition({ x:bounds.left, y:bounds.bottom, doc:cell.ownerDocument });
    } catch (error) { notifyError(error); }
  }

  currentPropertyCell(cell, file, key) {
    if (cell.isConnected) return cell;
    return this.host.querySelector(
      'tr[data-cmgr-property-path="' + CSS.escape(file.path) + '"] td[data-cmgr-property-key="' + CSS.escape(key) + '"]');
  }

  closePropertyEditor(active) {
    if (active.closing) return active.closing;
    // Native inputs commit text on blur. Let the blur listener enqueue its write first.
    const focused = active.cell.ownerDocument.activeElement;
    if (active.cell.contains(focused)) focused.blur();
    active.closing = active.writes.finally(() => {
      if (this.activePropertyEditor !== active) return;
      this.activePropertyEditor = null;
      if (active.refreshPending) this.applyDataUpdated();
      else if (active.cell.isConnected) this.renderPropertyCell(active.cell,active.entry,active.key);
    });
    return active.closing;
  }

  async editPropertyCell(cell, entry, key, field) {
    const previous = this.activePropertyEditor;
    if (previous?.cell === cell) return;
    if (previous) await this.closePropertyEditor(previous);
    const {file} = entry;
    if (this.disposed) return;
    try {
      const raw = extractRawFrontmatter(await this.app.vault.read(file));
      cell = this.currentPropertyCell(cell,file,key);
      if (!cell || this.activePropertyEditor) return;
      entry = this.currentEntries?.find(item => item.file === file) ?? entry;
      const findKey = fm => Object.keys(fm).find(name => keyOf(name) === keyOf(field)) ?? field;
      const property = findKey(raw);
      let expected = Object.hasOwn(raw,property) ? raw[property] : null;
      const widget = this.app.metadataTypeManager.getTypeInfo(field,expected).inferred;
      const active = { cell, entry, key, writes:Promise.resolve() };
      this.activePropertyEditor = active;
      cell.empty();
      cell.classList.remove('cmgr-bases-has-edit-button');
      const host = cell.createDiv({ cls:'metadata-property-value cmgr-bases-inline-property', attr:{'data-property-type':widget.type} });
      widget.render(host,expected == null ? expected : clone(expected),{
        app:this.app, key:field, sourcePath:file.path, hoverSource:'bases', blur:()=>{},
        onChange:value=>{
          const next = value == null || value === '' || Array.isArray(value) && !value.length ? null : clone(value);
          active.writes = active.writes.then(async () => {
            if (JSON.stringify(next ?? null) === JSON.stringify(expected ?? null)) return;
            if (this.app.vault.getFileByPath(file.path) !== file) throw new Error(uiText("ui.choose-an-existing-markdown-note"));
            await this.app.fileManager.processFrontMatter(file,fm=>{
              const property = findKey(fm);
              const current = Object.hasOwn(fm,property) ? fm[property] : null;
              if (JSON.stringify(current ?? null) !== JSON.stringify(expected ?? null))
                throw new Error(uiText("bases.propertyChanged"));
              Object.defineProperty(fm,property,{value:next,writable:true,enumerable:true,configurable:true});
            });
            expected = next;
          }).catch(error => {
            notifyError(error);
            this.closePropertyEditor(active);
          });
        }
      });
      const input = host.querySelector('input:not([type="checkbox"]), textarea, [contenteditable="true"]');
      (input || host.querySelector('button, input, [tabindex]'))?.focus({ preventScroll:true });
      host.addEventListener('keydown', event => {
        if (event.key === 'Tab') {
          setTimeout(() => {
            if (this.activePropertyEditor === active && !host.contains(host.ownerDocument.activeElement))
              void this.closePropertyEditor(active);
          });
          return;
        }
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        this.closePropertyEditor(active);
      });
    } catch (error) {
      if (this.activePropertyEditor?.cell === cell) this.closePropertyEditor(this.activePropertyEditor);
      notifyError(error);
    }
  }

  async updateTagCell(file, change) {
    if (this.app.vault.getFileByPath(file.path) !== file)
      throw new Error(uiText("ui.choose-an-existing-markdown-note"));
    await this.app.fileManager.processFrontMatter(file, fm => {
      const field = Object.keys(fm).find(name => keyOf(name) === 'tags') ?? 'tags';
      const current = tagsFromProperty(fm[field]);
      if (!current.valid) throw new Error(uiText("ui.the-existing-tags-property-has-an-unsupported"));
      const updated = change(current.tags);
      if (same(current.tags, updated)) return;
      if (updated.length) fm[field] = updated;
      else delete fm[field];
    });
  }

  async removeInlineTag(file, tag) {
    const { vault, metadataCache, workspace } = this.app;
    const assertCurrent = () => {
      if (vault.getFileByPath(file.path) !== file) throw new Error(uiText("ui.choose-an-existing-markdown-note"));
      workspace.iterateAllLeaves(leaf => {
        if (leaf.view instanceof MarkdownView && leaf.view.file === file && (leaf.view.dirty || leaf.view.savePromise))
          throw new Error(uiText("ui.unsaved-changes-please-save-first-and-try-again"));
      });
    };
    assertCurrent();
    const text = await vault.read(file);
    // Reparse the actual saved source. A displayed Bases row can outlive
    // the metadata cache entry that originally supplied the tag offsets.
    const parsed = await metadataCache.computeMetadataAsync(new TextEncoder().encode(text).buffer);
    if (!parsed) throw new Error(uiText("ui.the-note-changed-open-it-again"));
    const matches = (parsed.tags ?? []).filter(item => keyOf(item.tag.slice(1)) === keyOf(tag))
      .sort((a,b) => b.position.start.offset - a.position.start.offset);
    if (!matches.length) return;
    let updated = text;
    for (const {tag:token, position} of matches) {
      const start = position.start.offset, end = position.end.offset;
      if (text.slice(start,end) !== token) throw new Error(uiText("ui.the-note-changed-open-it-again"));
      updated = updated.slice(0,start) + updated.slice(end);
    }
    await vault.process(file, current => {
      assertCurrent();
      if (current !== text) throw new Error(uiText("ui.the-note-changed-open-it-again"));
      return updated;
    });
  }

  async openTagPicker(entry) {
    if (this.activePropertyEditor) await this.closePropertyEditor(this.activePropertyEditor);
    if (this.disposed) return;
    const {file} = entry;
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = cache?.frontmatter ?? {};
    const field = Object.keys(fm).find(name => keyOf(name) === 'tags') ?? 'tags';
    const assigned = new Set(tagsFromProperty(fm[field]).tags.map(keyOf));
    const known = new Map();
    for (const raw of Object.keys(this.app.metadataCache.getTags?.() ?? {})) {
      const tag = normalizeTag(raw);
      if (tag && !assigned.has(keyOf(tag))) known.set(keyOf(tag),tag);
    }
    const picker = new CmgrTagPicker(this.app,[...known.values()].sort(sortDe),async tag => {
      await this.updateTagCell(file, tags => tags.some(value => keyOf(value) === keyOf(tag)) ? tags : [...tags,tag]);
    });
    picker.open();
  }

  renderTagRemove(chip, tag, action, inline = false) {
    const label = uiText(inline ? "bases.removeInlineTag" : "bases.removeTag",{tag});
    const remove = chip.createEl('button',{ cls:'cmgr-bases-tag-button', attr:{type:'button', title:label} });
    setIcon(remove,'x');
    setCmgrAccessibleName(remove,label);
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        if (this.activePropertyEditor) await this.closePropertyEditor(this.activePropertyEditor);
        await action();
      } catch (error) { notifyError(error); }
      finally { remove.disabled = false; }
    });
  }

  renderTagCell(cell, entry, key) {
    const cache = this.app.metadataCache.getFileCache(entry.file);
    const fm = cache?.frontmatter ?? {};
    const field = Object.keys(fm).find(name => keyOf(name) === 'tags') ?? 'tags';
    const property = tagsFromProperty(fm[field]);
    if (!property.valid) {
      cell.title = uiText("ui.the-existing-tags-property-has-an-unsupported");
      this.renderPropertyValue(cell,entry.getValue(key));
      return;
    }
    const tags = cell.createDiv({ cls:'cmgr-bases-tag-list' });
    const textTags = new Set((cache?.tags ?? []).map(item => normalizeTag(item.tag)).filter(Boolean).map(keyOf));
    const assigned = new Set(property.tags.map(keyOf));
    for (const tag of property.tags) {
      const chip = tags.createSpan({ cls:'cmgr-bases-tag-chip' });
      chip.createSpan({ text:tag });
      this.renderTagRemove(chip,tag,() =>
        this.updateTagCell(entry.file,current => current.filter(value => keyOf(value) !== keyOf(tag))));
    }
    if (key === 'file.tags' && cache) {
      for (const raw of getAllTags(cache) ?? []) {
        const tag = normalizeTag(raw);
        if (!tag || assigned.has(keyOf(tag))) continue;
        assigned.add(keyOf(tag));
        const inline = textTags.has(keyOf(tag));
        const title = uiText(inline ? "bases.tagInNoteText" : "bases.tagOutsideProperty",{tag});
        const chip = tags.createSpan({ cls:'cmgr-bases-tag-chip cmgr-bases-tag-chip-reference', attr:{title}, text:tag });
        const icon = chip.createSpan({ cls:'cmgr-bases-tag-source', attr:{'aria-hidden':'true'} });
        setIcon(icon,inline ? 'text' : 'tag');
        if (inline) this.renderTagRemove(chip,tag,() => this.removeInlineTag(entry.file,tag),true);
      }
    }
    const label = uiText("bases.addTag");
    const add = tags.createEl('button',{ cls:'cmgr-bases-tag-button cmgr-bases-tag-add', attr:{type:'button', title:label} });
    setIcon(add,'plus');
    setCmgrAccessibleName(add,label);
    add.addEventListener('click', () => void this.openTagPicker(entry).catch(notifyError));
  }

  renderPropertyCell(cell, entry, key) {
    cell.empty();
    cell.classList.remove('cmgr-bases-has-edit-button');
    cell.dataset.cmgrPropertyKey = key;
    cell.removeAttribute('title');
    if ((key === 'file.tags' || keyOf(key) === 'note.tags') && isMarkdownFile(entry.file)) {
      this.renderTagCell(cell,entry,key);
      return;
    }
    if (key === 'file.name') { this.renderFileLink(cell,entry.file); return; }
    const field = key.startsWith('note.') ? key.slice(5) : null;
    const normalized = field?.toUpperCase();
    const category = normalized === PROPERTY_CAT || normalized === PROPERTY_SUB;
    if (!field || !isMarkdownFile(entry.file) || [PROPERTY_CAT_IDS,PROPERTY_SUB_IDS].includes(normalized) ||
        !category && typeof this.app.metadataTypeManager?.getTypeInfo !== 'function') {
      this.renderPropertyValue(cell,entry.getValue(key));
      return;
    }
    const display = cell.createDiv({ cls:'cmgr-bases-editable-value', attr:{role:'button',tabindex:'0'} });
    const label = uiText("bases.editProperty",{name:this.config.getDisplayName(key)});
    display.title = label;
    display.setAttribute('aria-label',label);
    this.renderPropertyValue(display,entry.getValue(key));
    if (!display.textContent?.trim() && !display.children.length) display.append('—');
    const activate = () => category ? this.openCategoryCell(cell,entry.file,normalized) : this.editPropertyCell(cell,entry,key,field);
    if (display.querySelector('a')) {
      cell.classList.add('cmgr-bases-has-edit-button');
      const edit = cell.createEl('button',{ cls:'cmgr-bases-edit-property', attr:{ type:'button', title:label } });
      setIcon(edit,'pencil');
      setCmgrAccessibleName(edit,label);
      edit.addEventListener('click', () => void activate());
    }
    display.addEventListener('click', event => { if (!event.target.closest('a')) void activate(); });
    display.addEventListener('keydown', event => {
      if (event.target !== display || !['Enter',' '].includes(event.key)) return;
      event.preventDefault();
      void activate();
    });
  }

  renderPropertyCells(row, entry, columns) {
    for (const key of columns) this.renderPropertyCell(row.createEl('td'),entry,key);
  }

}



// Eingebettete, eigenständige VTN-Assetprüfung (Policy 1.0.2).
// Keine laufzeitliche Plugin-Abhängigkeit. Das unveränderte Sicherheitsverfahren
// zur Referenzprüfung, Linkposition, SHA-256-Verifikation und Aufräumkontrolle
// wird hier zusammen mit den CM-spezifischen Batch-Vorprüfungen verwendet.
function isMarkdownFile(file) { return file instanceof TFile && file.extension.toLowerCase() === 'md'; }
function isVaultFile(file) { return file instanceof TFile; }
function vtnMoveFoldedName(name) { return name.normalize('NFC').toLocaleLowerCase('en-US'); }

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
      if (kind !== 'link' || VTN_ASSET_EXTENSION.test(raw))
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
const VTN_CLEANUP_SAFE_EXTENSIONS = new Set([
  'png','jpg','jpeg','gif','svg','webp','bmp','avif','tif','tiff','heic','pdf',
  'mp3','wav','m4a','ogg','flac','mp4','mov','webm','zip'
]);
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
function vtnCleanupPossibleExtensionlessLink(text, file) {
  const basename=file?.basename;
  if (!basename || typeof text !== 'string') return false;
  const wanted=basename.normalize('NFC').toLocaleLowerCase();
  const tokens=/!?\[\[([^\]\r\n]+)\]\]|!?\[[^\]\r\n]*\]\((<[^>\r\n]*>|(?:\\.|[^()\s])+)/g;
  let match;
  while ((match=tokens.exec(text))) {
    const raw=vtnAssetLinkPath(match[1] || match[2].replace(/^<|>$/g,''));
    if (!raw) continue;
    if (raw.split('/').pop().normalize('NFC').toLocaleLowerCase() === wanted)
      return true;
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
        if (vtnCleanupTextIncludes(content,row.source.name) ||
            vtnCleanupTextIncludes(content,row.source.path) ||
            vtnCleanupPossibleExtensionlessLink(content,row.source))
          evidence.set(row.source.path,uiText("ui.possible-further-use-in", [doc.path]));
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
      if (!VTN_CLEANUP_SAFE_EXTENSIONS.has(extension) || path.split('/').includes('.obsidian') ||
          path.split('/').includes('.trash')) {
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



// CM-batch staging: Anhangskopien entstehen vor der Notizverschiebung.
// Im Erfolgsfall werden ausschließlich verifizierte, unbenutzte Originale
// durch dieselbe reversible VTN-Referenzprüfung in Obsidians Papierkorb gelegt.
async function cmgrPrepareSafeMove(app, file, to) {
  if (!isMarkdownFile(file) || app.vault.getAbstractFileByPath(file.path) !== file)
    throw new Error(uiText("ui.source-is-no-longer-a-valid-markdown-file"));
  if (!vtnAssetPathSafe(to) || !to.endsWith('.md')) throw new Error(uiText("ui.invalid-destination-path"));
  const oldPath = file.path;
  const oldStat = {size:file.stat?.size, mtime:file.stat?.mtime};
  const text = await app.vault.read(file);
  const guard = vtnAssetEditorGuard(app, oldPath, text);
  if (guard.issue) throw new Error(guard.issue);
  const recovery = vtnCaptureNoteAssets(app, file, text);
  const assetFolder = vnVtnAssetFolder(app, to);
  const vault = app.vault, adapter=vault.adapter;
  if (typeof adapter?.exists !== 'function' || typeof adapter?.list !== 'function' ||
      typeof vault.createBinary !== 'function' || typeof vault.readBinary !== 'function' ||
      typeof app.fileManager?.renameFile !== 'function')
    throw new Error(uiText("ui.a-required-obsidian-file-operation-is-not-available"));
  const folderObject = assetFolder ? vault.getAbstractFileByPath(assetFolder) : vault.getRoot();
  if (folderObject && !(folderObject instanceof TFolder)) throw new Error(uiText("ui.the-destination-path-for-attachments-is-not-a-folder"));
  // Hier werden keine ungesicherten Dateinamen auf gut Glück überschrieben.
  const physicalFolderExists = await adapter.exists(assetFolder || '/');
  if (!folderObject && physicalFolderExists) throw new Error(uiText("ui.unindexed-attachment-folder-at-destination-no-automatic-change"));
  const existing = folderObject ? await adapter.list(assetFolder || '/') : {files:[],folders:[]};
  if (!Array.isArray(existing.files) || !Array.isArray(existing.folders))
    throw new Error(uiText("ui.the-contents-of-the-destination-attachment-folder-cannot-be"));
  const taken = new Set([...existing.files,...existing.folders].map(p=>vtnMoveFoldedName(p.split('/').pop())));
  const rows=[], targets=new Map(), edits=[];
  const noteBase = to.split('/').pop().replace(/\.md$/i,'');
  for (const source of recovery.files) {
    if (vault.getAbstractFileByPath(source.path) !== source || !isVaultFile(source))
      throw new Error(uiText("ui.attachment-is-not-available-now")+source.path);
    if (!Number.isSafeInteger(source.stat?.size) || source.stat.size > VTN_ASSET_LIMIT)
      throw new Error(uiText("ui.attachment-too-large-or-size-unknown-max-64-mib")+source.path);
    let candidate = source.name;
    if (taken.has(vtnMoveFoldedName(candidate))) candidate = noteBase+'--'+candidate;
    const dot=candidate.lastIndexOf('.'), stem=dot>0?candidate.slice(0,dot):candidate, ext=dot>0?candidate.slice(dot):'';
    let next=2;
    while (taken.has(vtnMoveFoldedName(candidate))) candidate=stem+'-'+next++ + ext;
    const target=assetFolder ? assetFolder+'/'+candidate : candidate;
    if (!vtnAssetPathSafe(target) || target===source.path ||
        vault.getAbstractFileByPath(target) || await adapter.exists(target))
      throw new Error(uiText("ui.uncertain-attachment-destination-path")+target);
    taken.add(vtnMoveFoldedName(candidate));
    const bytes=await vault.readBinary(source);
    if (bytes.byteLength!==source.stat.size || vault.getAbstractFileByPath(source.path)!==source)
      throw new Error(uiText("ui.appendix-modified-during-test")+source.path);
    const digest=await vtnAssetSHA(bytes);
    targets.set(source.path,target);
    rows.push({source,target,copy:true,size:source.stat.size,mtime:source.stat.mtime,digest});
  }
  for (const record of recovery.records) {
    const path=targets.get(record.originalPath);
    const edit=vtnAssetTokenEdit(text,record.entry,to,path);
    if (!edit || edit.start!==record.start || edit.end!==record.end || edit.old!==record.token)
      throw new Error(uiText("ui.attachment-reference-cannot-be-reliably-described")+record.originalPath);
    edits.push(edit);
  }
  edits.sort((a,b)=>b.start-a.start);
  for(let i=1;i<edits.length;i++) if(edits[i].end>edits[i-1].start)
    throw new Error(uiText("ui.overlapping-attachment-references"));
  if (vault.getAbstractFileByPath(oldPath)!==file || file.stat?.mtime!==oldStat.mtime ||
      file.stat?.size!==oldStat.size || await vault.read(file)!==text)
    throw new Error(uiText("ui.the-source-file-has-been-changed-during-the-attachment"));
  return {file, oldPath, to, oldStat, text, guard, recovery, rows, edits, assetFolder};
}

async function cmgrCleanupStage(app, rows) {
  // Nur eigens für diese Operation erstellte Dateien, bei unveränderter SHA-256.
  // Bei Unsicherheit lieber die Kopie belassen als fremde Daten löschen.
  const retained=[];
  for (const row of rows) {
    try {
      const target=app.vault.getAbstractFileByPath(row.target);
      if (!(target instanceof TFile) || await vtnAssetSHA(await app.vault.readBinary(target))!==row.digest)
        throw new Error(uiText("ui.copy-altered-or-not-found"));
      await app.vault.trash(target,false);
    } catch(error) {retained.push(row.target+' ('+(error?.message||String(error))+')');}
  }
  return retained;
}

async function cmgrMoveNoteAndAssets(app, file, to) {
  const plan=await cmgrPrepareSafeMove(app,file,to); // komplette Vorprüfung VOR dem Move
  const vault=app.vault, adapter=vault.adapter;
  const staged=[];
  let renamed=false, rewritten=false;
  let failure=null;
  try {
    // Erneut den echten Verzeichnisinhalt prüfen, inklusive case-insensitive Namen.
    const toFolder = to.includes('/') ? to.slice(0,to.lastIndexOf('/')) : '/';
    const folderEntries = await adapter.list(toFolder);
    if (!Array.isArray(folderEntries?.files) || !Array.isArray(folderEntries?.folders) ||
        [...folderEntries.files,...folderEntries.folders].some(p=>vtnMoveFoldedName(p.split('/').pop())===vtnMoveFoldedName(file.name)))
      throw new Error(uiText("ui.the-target-filename-is-occupied-or-could-not-be"));
    if (vault.getAbstractFileByPath(to) || await adapter.exists(to))
      throw new Error(uiText("ui.at-the-destination-already-exists-a-note-of-the"));
    if (plan.rows.length && plan.assetFolder && !vault.getAbstractFileByPath(plan.assetFolder)) {
      if (await adapter.exists(plan.assetFolder)) throw new Error(uiText("ui.the-attachment-folder-has-now-been-occupied"));
      await vault.createFolder(plan.assetFolder);
    }
    for (const row of plan.rows) {
      if (vault.getAbstractFileByPath(row.source.path)!==row.source ||
          row.source.stat?.size!==row.size || row.source.stat?.mtime!==row.mtime ||
          await adapter.exists(row.target))
        throw new Error(uiText("ui.attachment-or-target-has-been-modified-since-testing")+row.source.path);
      // Nur einen Anhang gleichzeitig im Arbeitsspeicher halten, auch bei
      // bildreichen Notizen mit vielen sehr großen Originaldateien.
      const bytes=await vault.readBinary(row.source);
      if (bytes.byteLength!==row.size || await vtnAssetSHA(bytes)!==row.digest)
        throw new Error(uiText("ui.appendix-modified-since-sha-256-test")+row.source.path);
      const written=await vault.createBinary(row.target,bytes);
      staged.push(row);
      if (!isVaultFile(written) || written.path!==row.target ||
          await vtnAssetSHA(await vault.readBinary(written))!==row.digest)
        throw new Error(uiText("ui.the-attachment-copy-could-not-be-verified")+row.target);
    }
    if (vault.getAbstractFileByPath(plan.oldPath)!==file ||
        file.stat?.mtime!==plan.oldStat.mtime || file.stat?.size!==plan.oldStat.size ||
        await vault.read(file)!==plan.text || vtnAssetEditorGuard(app,plan.oldPath,plan.text).issue ||
        vault.getAbstractFileByPath(to) || await adapter.exists(to))
      throw new Error(uiText("ui.the-source-file-or-destination-changed-before-moving"));
    await app.fileManager.renameFile(file,to);
    renamed=true;
    if (vault.getAbstractFileByPath(to)!==file || await vault.read(file)!==plan.text)
      throw new Error(uiText("ui.the-moved-note-could-not-be-verified-unchanged"));
    const resultText=vtnAssetApplyEdits(plan.text,plan.edits);
    if (plan.edits.length) {
      const currentGuard=vtnAssetEditorGuard(app,to,plan.text);
      if (currentGuard.issue || (plan.guard.view && currentGuard.view !== plan.guard.view))
        throw new Error(currentGuard.issue || uiText("ui.the-open-editor-is-no-longer-clearly-assigned-after"));
      if (currentGuard.view) {
        const editor=currentGuard.view.editor;
        for (const edit of plan.edits) {
          if (editor.getValue().slice(edit.start,edit.end)!==edit.old)
            throw new Error(uiText("ui.editor-link-position-has-changed"));
          editor.replaceRange(edit.replacement,editor.offsetToPos(edit.start),editor.offsetToPos(edit.end));
        }
        if (editor.getValue()!==resultText) throw new Error(uiText("ui.editor-content-does-not-match-after-the-adjustment"));
        await currentGuard.view.save();
      } else {
        if (typeof vault.process !== 'function') throw new Error(uiText("ui.atomic-markdown-update-not-available"));
        await vault.process(file, current => {
          if (current!==plan.text) throw new Error(uiText("ui.markdown-has-changed-since-the-exam"));
          return vtnAssetApplyEdits(current,plan.edits);
        });
      }
    }
    if (await vault.read(file)!==resultText) throw new Error(uiText("ui.the-new-attachment-links-were-not-stored-correctly"));
    rewritten=true;
    const preview={note:file,text:plan.text,edits:plan.edits,
      rows:plan.rows,oldNotePath:plan.oldPath};
    const digests=new Map(plan.rows.map(row=>[row.source.path,row.digest]));
    const cleanup=await vtnCleanupOriginals(app,preview,digests);
    return {path:to,count:plan.rows.length,links:plan.edits.length,...cleanup};
  } catch(error) {failure=error;}
  // Bei Fehlern wird das Notiz-Original nach Möglichkeit rückverschoben.
  // Niemals werden ursprüngliche Anhänge gelöscht, solange nicht alles
  // (Notiz, Kopien, Links) erfolgreich verifiziert ist.
  let rollbackError=null;
  if (renamed && !rewritten) {
    try {
      if (vault.getAbstractFileByPath(to)!==file || vault.getAbstractFileByPath(plan.oldPath))
        throw new Error(uiText("ui.note-or-old-path-since-error-changed"));
      const value=await vault.read(file);
      if (value!==plan.text) {
        if (value!==vtnAssetApplyEdits(plan.text,plan.edits))
          throw new Error(uiText("ui.content-changed-during-the-error"));
        await vault.process(file,c=>{
          if(c!==value)throw new Error(uiText("ui.content-changed-again"));
          return plan.text;
        });
      }
      await app.fileManager.renameFile(file,plan.oldPath);
      if (vault.getAbstractFileByPath(plan.oldPath)!==file || await vault.read(file)!==plan.text)
        throw new Error(uiText("ui.return-not-verified"));
      renamed=false;
    } catch(error) {rollbackError=error;}
  }
  const leftovers=!renamed ? await cmgrCleanupStage(app,staged) : staged.map(row=>row.target);
  const message = failure?.message||String(failure);
  if (renamed) throw Object.assign(new Error(message+uiText("ui.critical-note-may-already-be-at-the-destination-copies")+(rollbackError?.message||'unklar')+uiText("ui.check-entry-before-further-batch-steps")), {code: 'PKM_MOVE_ROLLBACK_FAILED'});
  throw new Error(message+(leftovers.length?uiText("ui.backup-copies-remain")+leftovers.join(', '):'')+uiText("ui.original-note-and-attachments-received"));
}

// Sicherer Batch-Move mit existierenden Ordnern, sichtbarer Vorschau und
// Konfliktbehandlung ohne stillschweigendes Umbenennen/Überschreiben.
class CmgrMoveModal extends Modal {
  constructor(app, files, view, allFiles = false) {
    super(app);
    this.files = files.slice();
    this.view = view;
    this.allFiles = allFiles;
    this.destination = '';
    this.search = '';
    this.busy = false;
    this.done = false;
  }
  onOpen() {
    this.modalEl.addClass('cmgr-modal');
    this.modalEl.addClass('cmgr-move-modal');
    this.setTitle(uiText(this.allFiles ? "bases.moveFilesTitle" : "ui.move-notes-to-a-folder"));
    this.render();
  }
  onClose() { this.files = []; }
  render() {
    if (this.done) return;
    const root = this.contentEl;
    root.empty();
    root.createDiv({ cls:'cmgr-hint', text: this.allFiles ? uiText("bases.moveFilesHint", {count:this.files.length}) : this.files.length + uiText("ui.selected-markdown-notes-the-associated-attachments-are") });
    const folders = existingMoveFolders(this.app.vault);
    const label = root.createEl('label', { cls: 'cmgr-move-label' });
    label.createSpan({ text: uiText("ui.find-an-existing-destination-folder") });
    const search = label.createEl('input', {type:'text', placeholder:uiText("ui.filter-folder-names-or-paths")});
    search.value = this.search;
    setCmgrAccessibleName(search,  uiText("ui.search-for-destination-folders"));
    const pickerLabel = root.createEl('label', { cls:'cmgr-move-label' });
    pickerLabel.createSpan({ text:uiText("ui.destination-folder") });
    const select = pickerLabel.createEl('select');
    setCmgrAccessibleName(select, uiText("ui.select-destination-folders"));
    const updateOptions = () => {
      // Filtert nur das SELECT; Eingabefokus und Schreibcursor bleiben erhalten.
      select.empty();
      select.createEl('option', {value:'',text:uiText("ui.choose-destination-folder")});
      const terms = this.search.trim().toLocaleLowerCase('de');
      for (const folder of folders.filter(path => !terms || path.toLocaleLowerCase('de').includes(terms) || path === this.destination)) {
        select.createEl('option', {value:folder,text: folder === '/' ? uiText("ui.vault-root-folder") : folder});
      }
      select.value = this.destination;
    };
    updateOptions();
    search.addEventListener('input', () => { this.search = search.value; updateOptions(); });
    select.addEventListener('change', () => { this.destination = select.value; this.render(); });
    if (this.destination && !folders.includes(this.destination)) {
      root.createDiv({ cls:'cmgr-warning', text:uiText("ui.the-selected-destination-folder-is-no-longer") });
    }
    let plan = null;
    if (this.destination && folders.includes(this.destination)) {
      try { plan = planFolderMoves(this.app, this.files, this.destination, this.allFiles); }
      catch (error) { root.createDiv({cls:'cmgr-warning',text:error.message || String(error)}); }
    }
    if (plan) {
      const ready = plan.filter(item=>item.status==='ready').length;
      const same = plan.filter(item=>item.status==='same').length;
      const skip = plan.filter(item=>item.status==='skip').length;
      root.createDiv({cls:'cmgr-move-summary',text:ready+uiText("ui.slidable")+same+uiText("ui.already-at-the-goal")+skip+uiText("ui.skipped-due-to-conflicts-changes")});
      const list = root.createDiv({ cls:'cmgr-move-preview' });
      for (const item of plan.slice(0,80)) {
        const row = list.createDiv({cls:'cmgr-move-preview-row'});
        row.createSpan({cls: 'cmgr-move-status',text: item.status==='ready' ? uiText("ui.move") : item.status==='same' ? uiText("ui.unchanged") : uiText("ui.skipping")});
        row.createSpan({text: item.from+' → '+item.to+(item.reason ? ' ('+item.reason+')' : '')});
      }
      if (plan.length > 80) root.createDiv({cls:'cmgr-hint',text:(plan.length-80)+uiText("ui.all-files-are-checked-before-moving")});
    }
    const foot = root.createDiv({cls:'cmgr-footer'});
    createButton(foot,uiText("calendar.cancel"),()=>this.close(),{disabled:this.busy});
    createButton(foot,uiText("ui.move-2")+(plan?.filter(item=>item.status==='ready').length || 0)+')',()=>void this.apply(),{
      primary:true, disabled: this.busy || !plan?.some(item=>item.status==='ready')
    });
  }
  async apply() {
    if (this.busy || this.done || !this.destination) return;
    let plan;
    try { plan = planFolderMoves(this.app, this.files, this.destination, this.allFiles); }
    catch (error) { notifyError(error); this.render(); return; }
    if (!plan.some(item=>item.status==='ready')) { this.render(); return; }
    this.busy = true;
    if (this.view) this.view.bulkMoving = true;
    this.render();
    const failures=[];
    const moved=[];
    this.retainedDetails=[];
    this.assetCopied=0;
    this.assetTrashed=0;
    let skipped=plan.filter(item=>item.status!=='ready').length;
    try {
      for (const item of plan) {
        if (item.status !== 'ready') continue;
        try {
          if (!getMoveFolder(this.app.vault, this.destination)) throw new Error(uiText("ui.destination-folder-no-longer-exists"));
          if (this.app.vault.getAbstractFileByPath(item.from) !== item.file || item.file.path !== item.from) throw new Error(uiText("ui.source-file-has-since-been-changed"));
          if (this.app.vault.getAbstractFileByPath(item.to)) throw new Error(uiText("ui.at-the-target-there-is-now-a-file-with"));
          if (this.allFiles) {
            if (await this.app.vault.adapter.exists(item.to))
              throw new Error(uiText("ui.at-the-target-there-is-now-a-file-with"));
            if (this.app.vault.getFileByPath(item.from) !== item.file)
              throw new Error(uiText("ui.source-file-has-since-been-changed"));
            await this.app.fileManager.renameFile(item.file, item.to);
            if (this.app.vault.getFileByPath(item.to) !== item.file)
              throw new Error(uiText("bases.moveNotVerified", {path:item.to}));
            moved.push(item);
            continue;
          }
          const result = await cmgrMoveNoteAndAssets(this.app, item.file, item.to);
          moved.push(result);
          const retained = result.retained?.length || 0;
          const trashed = result.trashed?.length || 0;
          if (retained) this.retainedDetails.push(item.from+': '+result.retained.map(row=>row.path+' ('+row.reason+')').join(', '));
          this.assetCopied += result.count;
          this.assetTrashed += trashed;
        } catch (error) {
          failures.push(item.from+' → '+item.to+': '+(error.message || String(error)));
          if (error?.code === 'PKM_MOVE_ROLLBACK_FAILED') {
            failures.push(uiText("ui.the-further-shifts-were-stopped-after-the-critical-error"));
            break;
          }
        }
      }
    } finally {
      if (this.view) {
        this.view.bulkMoving = false;
        this.view.selectedPaths.clear();
        this.view.currentEntries = this.view.viewEntries();
        this.view.render();
      }
      this.busy = false;
    }
    this.done = true;
    this.contentEl.empty();
    this.contentEl.createEl('strong',{text:this.allFiles ? uiText("bases.filesMoved", {count:moved.length}) : moved.length+uiText("ui.notes-with-secure-asset-check-moved")});
    if (!this.allFiles) this.contentEl.createDiv({cls:'cmgr-hint',text:this.assetCopied+uiText("ui.attachment-copies-verified")+this.assetTrashed+uiText("ui.unused-originals-in-the-trash")+this.retainedDetails.length+uiText("ui.notes-with-retained-original-attachments")});
    this.contentEl.createDiv({cls:'cmgr-hint',text:skipped+uiText("ui.unchanged-skipped")+failures.length+uiText("ui.failed-during-the-shifting")});
    if (failures.length || this.retainedDetails.length) {
      const list = this.contentEl.createDiv({cls:'cmgr-move-preview'});
      for (const failure of failures.slice(0,80)) list.createDiv({text:uiText("ui.error")+failure});
      for (const detail of this.retainedDetails.slice(0,80)) list.createDiv({text:uiText("ui.maintain-for-safety")+detail});
    }
    createButton(this.contentEl,uiText("dialog.close"),()=>this.close());
    const movedMessage = this.allFiles ? uiText("bases.filesMoved", {count:moved.length})+' · ' : moved.length+uiText("ui.notes-postponed");
    new Notice('PKM Suite: '+movedMessage+(skipped+failures.length)+uiText("ui.skipped-failed"));
  }
}

function modifyBulkValues(catalog, currentCats, currentSubs, property, operation, value) {
  const initialCats = currentCats.slice();
  const initialSubs = currentSubs.slice();
  const old = property === PROPERTY_CAT ? initialCats : initialSubs;
  let changed;
  if (operation === 'add') changed = old.some(v => keyOf(v) === keyOf(value)) ? old : [...old, value];
  else if (operation === 'remove') changed = old.filter(v => keyOf(v) !== keyOf(value));
  else if (operation === 'replace') changed = [value];
  else throw new Error(uiText("ui.unknown-bulk-action"));
  const cats = property === PROPERTY_CAT ? changed : initialCats;
  const subs = property === PROPERTY_SUB ? changed : initialSubs;
  const orphans = getOrphans(catalog, cats, subs);
  if (orphans.length) return { status: 'blocked', reason: uiText("ui.sub-has-no-matching-cat-assignment") + orphans.join(', '), cats, subs };
  if (same(cats, initialCats) && same(subs, initialSubs)) return { status: 'unchanged', cats, subs };
  return { status: 'changed', cats, subs };
}

// Ein gemeinsamer Plan für CAT und SUB: beide Listen werden zunächst vollständig
// im Speicher berechnet, anschließend wird die fertige Kombination validiert.
// So kann CAT + SUB in EINEM Schritt ergänzt oder auch gemeinsam entfernt werden.
function applyBulkOperation(existing, operation, selected) {
  if (operation === 'keep' || operation === 'ensure') return existing.slice();
  const keys = new Set(selected.map(keyOf));
  if (operation === 'add') {
    const result = existing.slice();
    const known = new Set(existing.map(keyOf));
    for (const value of selected) if (!known.has(keyOf(value))) { result.push(value); known.add(keyOf(value)); }
    return result;
  }
  if (operation === 'remove') return existing.filter(value => !keys.has(keyOf(value)));
  if (operation === 'replace') return selected.slice();
  throw new Error(uiText("ui.unknown-action-for-multiple-processing"));
}
function validateBulkPlan(catalog, plan) {
  if (!catalog) throw new Error(uiText("ui.categories-not-available"));
  const validOperations = new Set(['keep','ensure','add','remove','replace']);
  let active = false;
  for (const key of [PROPERTY_CAT, PROPERTY_SUB]) {
    const part = plan[key];
    if (!part || !validOperations.has(part.operation) || !Array.isArray(part.values)) {
      throw new Error(uiText("ui.invalid-multiple-action-for") + key + '.');
    }
    if (part.operation === 'keep') continue;
    if (part.operation === 'ensure') {
      if (part.values.length) throw new Error(uiText("ui.empty-property-must-not-contain-a-value-selection"));
      active = true; continue;
    }
    if (!part.values.length) throw new Error(uiText("ui.please-for") + key + uiText("ui.select-at-least-one-value"));
    active = true;
    const used = new Set();
    for (const name of part.values) {
      const value = labelFromInput(name);
      if (!value || used.has(keyOf(value))) throw new Error(uiText("ui.invalid-or-duplicate-selection-for") + key + '.');
      used.add(keyOf(value));
      if (catalog.identityMode!=='names-v1'&&(key === PROPERTY_CAT ? !getCategory(catalog, value) :
          !(catalog.identityMode==='ids-v1' ? cmgrFindSubById(catalog,value) : getSubOwner(catalog,value)))) {
        throw new Error(uiText("ui.value-not-found-in-the-catalog") + value);
      }
    }
  }
  if (!active) throw new Error(uiText("ui.please-select-cat-sub-values-or-create-a-missing"));
}
function modifyBulkPlan(catalog, currentCats, currentSubs, plan, currentSubIds = null) {
  const cats = applyBulkOperation(currentCats, plan.CAT.operation, plan.CAT.values);
  if(catalog.identityMode==='ids-v1') {
    if(!Array.isArray(currentSubIds))throw new Error('ID-Modus erfordert eindeutige Ausgangs-SUB-IDs.');
    const subIds=applyBulkOperation(currentSubIds,plan.SUB.operation,plan.SUB.values);
    const result=cmgrIdentityFromSelectedIds(catalog,cats,subIds);
    if(result.status==='blocked')return {status:'blocked',reason:result.warnings.join('; '),cats,subs:currentSubs,subIds};
    const subs=result.subs.map(s=>s.name);
    const status=same(cats,currentCats)&&same(subIds,currentSubIds)&&same(subs,currentSubs)?'unchanged':'changed';
    return {status,cats,subs,subIds};
  }
  const subs = applyBulkOperation(currentSubs, plan.SUB.operation, plan.SUB.values);
  const orphans = getOrphans(catalog, cats, subs);
  if (orphans.length) return { status: 'blocked', reason: uiText("ui.sub-has-no-matching-cat-assignment") + orphans.join(', '), cats, subs };
  if (same(cats, currentCats) && same(subs, currentSubs)) return { status: 'unchanged', cats, subs };
  return { status: 'changed', cats, subs };
}

// Preserve presence, case, type and order of each managed property's values.
function cmgrBulkSnapshot(fm, property = null) {
  const names = property ? [keyOf(property)] : [PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS].map(keyOf);
  return Object.keys(fm).filter(key=>names.includes(keyOf(key))).sort().map(key=>[key,clone(fm[key])]);
}
function cmgrBulkPreviewSignature(checked, plan) {
  return JSON.stringify({plan,entries:checked.entries.map(item=>({path:item.file.path,raw:item.raw,after:item.after})),blocked:checked.blocked});
}

class CmgrBulkModal extends Modal {
  constructor(app, plugin, files, options = {}) {
    super(app);
    this.plugin = plugin;
    this.files = files.slice();
    this.catalogRevision = plugin.revision;
    // Katalog-Erweiterungen zunächst nur im Dialog-Entwurf; kein Schreiben vor expliziter Bestätigung.
    this.draft = clone(plugin.catalog);
    this.creating = { CAT: false, SUB: false };
    // Keine vorausgewählte Schreibaktion – besonders wichtig bei großen Mengen.
    this.plan = {
      CAT: { operation: 'keep', values: [] },
      SUB: { operation: 'keep', values: [] }
    };
    this.ensureEmpty = { CAT: false, SUB: false };
    for (const key of [PROPERTY_CAT, PROPERTY_SUB]) if (Array.isArray(options?.ensureFields) && options.ensureFields.includes(key)) {
      this.ensureEmpty[key] = true; this.plan[key].operation = 'ensure';
    }
    this.queries = { CAT: '', SUB: '' };
    this.preview = null;
    this.advanced = false;
    this.selectedModes = { CAT: 'add', SUB: 'add' };
    this.errorMessage = '';
    this.errorItems = [];
    this.busy = false;
  }
  onOpen() {
    this.modalEl.addClass('cmgr-modal');
    this.modalEl.addClass('cmgr-bulk-modal');
    this.setTitle(uiText("ui.categorize-multiple-notes"));
    this._stopDragging = enableCmgrModalDrag(this.modalEl);
    this.render();
  }
  close() { if (!this.busy) super.close(); }
  onClose() { this.closed=true; this._stopDragging?.(); this._stopDragging = null; this.contentEl.empty(); }
  hasValidPlan() {
    try { validateBulkPlan(this.draft, this.plan); return true; }
    catch (_) { return false; }
  }
  // Neue Katalogwerte bleiben bis zur bestätigten Batch-Speicherung nur im Entwurf.
  // Für neue SUB wird die gewählte Hauptkategorie im Batch mit ergänzt,
  // damit keine Notiz eine ungültige SUB/CAT-Kombination erhält.
  createNewValue(key, rawName, catName = '') {
    if (this.busy) throw new Error(uiText("ui.no-values-can-be-applied-during-the-test"));
    if (this.plugin.revision !== this.catalogRevision) throw new Error(uiText("ui.the-catalog-has-been-changed-in-the-meantime"));
    const part = this.plan[key];
    if (!part || part.operation === 'remove') throw new Error(uiText("ui.for-new-values-please-select-the-action-supplement-or"));
    if (key === PROPERTY_SUB && this.plan.CAT.operation === 'remove') {
      throw new Error(uiText("ui.new-sub-values-cannot-be-created-as-long-as"));
    }
    // Alles zunächst auf Kopien prüfen: eine fehlgeschlagene Eingabe ändert weder
    // den Katalog-Entwurf noch die bereits gewählte Batch-Aktion.
    const nextDraft = clone(this.draft);
    const nextPlan = clone(this.plan);
    const name = labelFromInput(rawName);
    if (key === PROPERTY_CAT) addCat(nextDraft, name);
    else if (key === PROPERTY_SUB) {
      var createdSub=addSub(nextDraft, catName, name);
      const cat = getCategory(nextDraft, catName);
      if (!cat) throw new Error(uiText("ui.please-select-a-main-category"));
      const catPlan = nextPlan.CAT;
      if (['keep','ensure'].includes(catPlan.operation)) catPlan.operation = 'add';
      if (!catPlan.values.some(v => keyOf(v) === keyOf(cat.name))) catPlan.values.push(cat.name);
    } else throw new Error(uiText("ui.unknown-property"));
    const selectedValue=key===PROPERTY_SUB&&nextDraft.identityMode==='ids-v1'?createdSub.id:name;
    if (['keep','ensure'].includes(nextPlan[key].operation)) nextPlan[key].operation = 'add';
    if (!nextPlan[key].values.some(v => keyOf(v) === keyOf(selectedValue))) nextPlan[key].values.push(selectedValue);
    validateBulkPlan(nextDraft, nextPlan);
    assertCatalog(nextDraft);
    this.draft = nextDraft;
    this.plan = nextPlan;
    this.preview = null;
    this.errorMessage = '';
    this.errorItems = [];
    this.creating[key] = false;
    this.queries[key] = '';
    this.render();
    return name;
  }
  renderNewValueRow(pane, key) {
    const form = pane.createDiv({ cls: 'cmgr-bulk-add-row' });
    let catSelect = null;
    if (key === PROPERTY_SUB) {
      const label = form.createEl('label', { cls: 'cmgr-bulk-add-owner' });
      label.createSpan({ text: uiText("ui.belongs-to-cat") });
      catSelect = label.createEl('select');
      setCmgrAccessibleName(catSelect, uiText("ui.main-category-of-the-new-subcategory"));
      const selected = new Set(this.plan.CAT.values.map(keyOf));
      const cats = this.draft.categories.filter(cat => selected.has(keyOf(cat.name)))
        .sort((a,b) => sortDe(a.name,b.name));
      for (const cat of cats) {
        const option = catSelect.createEl('option', { text: cat.name });
        option.value = cat.name;
      }
      if (cats.length) catSelect.value = cats[0].name;
      if (!cats.length) form.createDiv({ cls: 'cmgr-hint', text: uiText("ui.select-a-category-on-the-left-first") });
    }
    const valueRow = form.createDiv({ cls: 'cmgr-bulk-add-input-row' });
    const input = valueRow.createEl('input', { type: 'text', placeholder: key === PROPERTY_CAT ? uiText("ui.new-main-category") : uiText("ui.new-subcategory") });
    input.maxLength = 160;
    setCmgrAccessibleName(input, key === PROPERTY_CAT ? uiText("ui.name-of-the-new-main-category") : uiText("ui.name-of-the-new-subcategory"));
    const commit = () => {
      try { this.createNewValue(key, input.value, catSelect?.value || ''); }
      catch (error) { notifyError(error); input.focus(); }
    };
    const add = createButton(valueRow, uiText("ui.settling"), commit, { cls: 'cmgr-add-confirm', disabled: this.busy || (key === PROPERTY_SUB && !this.draft.categories.length) });
    createButton(valueRow, uiText("calendar.cancel"), () => { this.creating[key] = false; this.render(); }, { cls: 'cmgr-bulk-add-cancel' });
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); this.creating[key] = false; this.render(); }
      else if (event.key === 'Enter') { event.preventDefault(); if (!add.disabled) commit(); }
    });
    form.createDiv({ cls: 'cmgr-hint', text: key === PROPERTY_CAT
      ? uiText("ui.new-categories-are-only-transferred-to-the")
      : uiText("ui.the-subcategory-is-assigned-to-the-selected") });
    input.focus();
  }
  // Einfache Bedienoberfläche: Auswahl bedeutet standardmäßig Ergänzen.
  // Intern bleibt 'keep' für noch nicht berührte Eigenschaften bestehen.
  // Die Sonderaktionen Ersetzen/Entfernen sind optional in „Weitere Optionen“.
  updateSelection(key, name, checked) {
    const part = this.plan[key];
    part.values = checked
      ? [...part.values.filter(v => keyOf(v) !== keyOf(name)), name]
      : part.values.filter(v => keyOf(v) !== keyOf(name));
    if (!part.values.length) part.operation = this.ensureEmpty[key] ? 'ensure' : 'keep';
    else if (['keep','ensure'].includes(part.operation)) part.operation = this.selectedModes[key];
    if (key === PROPERTY_CAT && this.draft.identityMode!=='names-v1') {
      const chosen = new Set(this.plan.CAT.values.map(keyOf));
      const subPart = this.plan.SUB;
      subPart.values = subPart.values.filter(sub => {
        const owner = cmgrFindSubById(this.draft,sub)?.cat || getSubOwner(this.draft, sub);
        return owner && chosen.has(keyOf(owner.name));
      });
      if (!subPart.values.length) subPart.operation = this.ensureEmpty.SUB ? 'ensure' : 'keep';
      this.creating.SUB = false;
    }
    this.preview = null;
    this.errorMessage = '';
    this.errorItems = [];
    this.render();
  }
  render() {
    const root = this.contentEl;
    const positions = [...root.querySelectorAll('.cmgr-bulk-options')].map(el => el.scrollTop);
    root.empty();
    this.modalEl.toggleClass('cmgr-bulk-has-preview', Boolean(this.preview));
    if (this.preview) { this.renderPreview(root); return; }
    const body = root.createDiv({ cls: 'cmgr-bulk-body' });
    const exceptional = [PROPERTY_CAT,PROPERTY_SUB].filter(k=>this.plan[k].values.length && !['keep','add'].includes(this.plan[k].operation));
    body.createDiv({ cls: 'cmgr-hint cmgr-bulk-intro', text:
      this.files.length + uiText("ui.notes-selected") + (exceptional.length
        ? uiText("ui.special-action-active-for")+exceptional.map(k=>k+': '+this.plan[k].operation).join(', ')
        : uiText("ui.selected-categories-are-added-existing-values-are")) });
    const panes = body.createDiv({ cls: 'cmgr-bulk-panes cmgr-bulk-simple-panes' });
    const selectedCats = new Set(this.plan.CAT.values.map(keyOf));
    for (const [index, key] of [PROPERTY_CAT, PROPERTY_SUB].entries()) {
      const isSub = key === PROPERTY_SUB;
      const pane = panes.createDiv({ cls: 'cmgr-bulk-pane' });
      const header = pane.createDiv({ cls: 'cmgr-bulk-pane-head' });
      header.createEl('strong', { text: isSub ? uiText("ui.subcategory-sub") : uiText("ui.main-category-cat") });
      const controls = header.createDiv({ cls:'cmgr-bulk-head-actions' });
      const counter = controls.createSpan({cls:'cmgr-hint cmgr-bulk-selected-count',text:
        this.plan[key].values.length ? this.plan[key].values.length + uiText("ui.chosen") : ''});
      const addButton = createButton(controls, uiText("ui.new"), () => {
        this.creating[key] = !this.creating[key];
        this.render();
      }, { cls:'cmgr-add-button cmgr-small-add cmgr-bulk-new-button',
           disabled: this.busy || (isSub && !selectedCats.size) });
      setCmgrAccessibleName(addButton, isSub ? uiText("ui.create-a-new-subcategory") : uiText("ui.creating-a-new-main-category"));
      const emptyRow = pane.createEl('label', {cls:'cmgr-bulk-ensure'});
      const empty = emptyRow.createEl('input', {type:'checkbox'});
      empty.checked = !this.plan[key].values.length && this.ensureEmpty[key];
      empty.disabled = this.busy || this.plan[key].values.length > 0;
      emptyRow.createSpan({text:uiText("ui.create-missing-property-without-a-value")});
      empty.addEventListener('change',()=>{
        this.ensureEmpty[key] = empty.checked;
        if (!this.plan[key].values.length) this.plan[key].operation = empty.checked ? 'ensure' : 'keep';
        this.preview=null; this.errorMessage=''; this.errorItems=[]; this.render();
      });
      const search = pane.createEl('input', {type:'search', cls:'cmgr-bulk-search cmgr-bulk-search-full',
        placeholder: isSub ? uiText("ui.search-for-subcategories") : uiText("ui.search-for-main-categories")});
      setCmgrAccessibleName(search, isSub ? uiText("ui.search-subcategories") : uiText("ui.search-main-categories"));
      search.value = this.queries[key];
      if (this.creating[key]) this.renderNewValueRow(pane,key);
      const options = pane.createDiv({cls:'cmgr-bulk-options'});
      const categories = this.draft.categories.slice().sort((a,b)=>sortDe(a.name,b.name));
      const query = keyOf(this.queries[key]);
      const makeChoice = (parent, value, label=value) => {
        const row = parent.createEl('label', {cls:'cmgr-bulk-choice'});
        const checkbox = row.createEl('input', {type:'checkbox'});
        setCmgrAccessibleName(checkbox, key + ': ' + label);
        checkbox.checked = this.plan[key].values.some(v=>keyOf(v)===keyOf(value));
        checkbox.disabled = this.busy;
        row.classList.toggle('is-selected', checkbox.checked);
        row.classList.toggle('is-disabled', checkbox.disabled);
        row.createSpan({text:label});
        checkbox.addEventListener('change',()=>this.updateSelection(key,value,checkbox.checked));
      };
      if (isSub && !selectedCats.size && this.draft.identityMode!=='names-v1') {
        options.createDiv({ cls:'cmgr-bulk-empty', text:uiText("ui.select-a-category-on-the-left-first") });
      } else if (!isSub) {
        for (const cat of categories) makeChoice(options,cat.name);
        if (!categories.length) options.createDiv({cls:'cmgr-bulk-empty',text:uiText("ui.no-categories-yet")});
      } else {
        let count = 0;
        for (const cat of (this.draft.identityMode==='names-v1'?categories.concat((this.draft.unassignedSubs||[]).length?[{name:uiText("ui.more-sub-values"),subs:this.draft.unassignedSubs}]:[]):categories.filter(cat=>selectedCats.has(keyOf(cat.name))))) {
          const matches = cat.subs.slice().sort((a,b)=>sortDe(a.name,b.name));
          if (!matches.length) continue;
          if (selectedCats.size > 1) options.createEl('strong',{cls:'cmgr-bulk-sub-caption',text:cat.name});
          for (const sub of matches) {makeChoice(options,this.draft.identityMode==='ids-v1'?sub.id:sub.name,sub.name);count++;}
        }
        if (!count) options.createDiv({cls:'cmgr-bulk-empty', text:
          uiText("ui.no-sub-values-have-been-created-for")});
      }
      options.scrollTop = positions[index] || 0;
      const applyFilter = ()=>{
        this.queries[key] = search.value;
        // Filter direkt; kein erneuter Aufbau der gerenderten Auswahl beim Tippen.
        const filterText = keyOf(search.value);
        for (const el of options.querySelectorAll('.cmgr-bulk-choice')) {
          el.toggleClass('cmgr-hidden',!!filterText && !keyOf(el.textContent).includes(filterText));
        }
        for (const caption of options.querySelectorAll('.cmgr-bulk-sub-caption')) {
          let next=caption.nextElementSibling, visible=false;
          while(next && !next.classList.contains('cmgr-bulk-sub-caption')) {
            if(next.classList.contains('cmgr-bulk-choice') && !next.classList.contains('cmgr-hidden')) visible=true;
            next=next.nextElementSibling;
          }
          caption.toggleClass('cmgr-hidden',!visible);
        }
      };
      search.addEventListener('input',applyFilter);
      applyFilter();
      const selection = pane.createDiv({cls:'cmgr-bulk-picked-area'});
      selection.createSpan({cls:'cmgr-hint',text:uiText("ui.selected-2")});
      selection.createDiv({cls:'cmgr-bulk-picked', text:
        this.plan[key].values.length ? this.plan[key].values.map(v=>
          key===PROPERTY_SUB&&this.draft.identityMode==='ids-v1'?cmgrSubDisplay(this.draft,v,true):v).join(' · ') : '—'});
    }
    const advanced = body.createDiv({cls:'cmgr-bulk-advanced'});
    const toggle = createButton(advanced,this.advanced ? uiText("ui.hide-other-options") : uiText("ui.more-options"),()=>{
      this.advanced = !this.advanced;
      this.render();
    },{cls:'cmgr-bulk-advanced-toggle',disabled:this.busy});
    toggle.setAttribute('aria-expanded',String(this.advanced));
    if (this.advanced) {
      advanced.createDiv({cls:'cmgr-hint',text:uiText("ui.by-default-add-selected-values-you-can")});
      const operations=advanced.createDiv({cls:'cmgr-bulk-advanced-operations'});
      for (const key of [PROPERTY_CAT,PROPERTY_SUB]) {
        const label=operations.createEl('label');
        label.createSpan({text:key});
        const select=label.createEl('select');
        setCmgrAccessibleName(select,uiText("ui.action-for")+key);
        for (const [value,text] of [['add',uiText("ui.additional")],['replace',uiText("ui.replace")],['remove',uiText("ui.removal")]]) {
          const option=select.createEl('option',{text});option.value=value;
        }
        select.value=this.selectedModes[key];
        select.disabled=this.busy;
        select.addEventListener('change',()=>{
          this.selectedModes[key]=select.value;
          this.plan[key].operation=this.plan[key].values.length?select.value:(this.ensureEmpty[key]?'ensure':'keep');
          this.preview=null;
          this.errorMessage='';this.errorItems=[];
        });
      }
    }
    if (this.errorMessage) {
      const warning=body.createDiv({cls:'cmgr-warning cmgr-bulk-error'});
      warning.createEl('strong',{text:this.errorMessage});
      if (this.errorItems.length) {
        const errors=warning.createDiv({cls:'cmgr-bulk-error-details'});
        for (const entry of this.errorItems.slice(0,15)) errors.createDiv({text:entry});
        if (this.errorItems.length>15) errors.createDiv({text:uiText("ui.and")+(this.errorItems.length-15)+uiText("ui.other")});
      }
    }
    const footer=root.createDiv({cls:'cmgr-footer cmgr-bulk-footer cmgr-bulk-simple-footer'});
    footer.createSpan({cls:'cmgr-hint',text:uiText("ui.adding-preserves-existing-values-review-the-changes")});
    const actions=footer.createDiv({cls:'cmgr-bulk-footer-actions'});
    createButton(actions,uiText("calendar.cancel"),()=>this.close(),{disabled:this.busy});
    createButton(actions,this.busy?uiText("ui.tested"):uiText("ui.review-changes"),()=>void this.saveDirect(),{
      primary:true,disabled:this.busy || !this.hasValidPlan()});
  }
  renderPreview(root) {
    const p=this.preview, changed=p.entries.filter(item=>item.status==='changed');
    root.createEl('h3',{text:uiText("ui.review-changes")});
    root.createDiv({cls:'cmgr-hint',text:changed.length+uiText("ui.change-note-s")+(p.entries.length-changed.length)+uiText("ui.unchanged-2")+p.blocked.length+uiText("ui.skipped")});
    const list=root.createDiv({cls:'cmgr-bulk-preview-list'});
    for(const item of changed) {
      const row=list.createDiv({cls:'cmgr-bulk-preview-row'});
      row.createEl('strong',{text:item.file.path});
      for(const key of [PROPERTY_CAT,PROPERTY_SUB]) {
        if(!same(cmgrBulkSnapshot(item.originalFm,key),cmgrBulkSnapshot(item.nextFm,key)))
          row.createDiv({text:key+': '+(readValues(item.nextFm,key).join(' · ') || uiText("ui.without-value"))});
      }
    }
    if(p.blocked.length) {
      const skipped=root.createDiv({cls:'cmgr-warning'});
      skipped.createEl('strong',{text:uiText("ui.these-notes-will-be-preserved-as-they")});
      for(const reason of p.blocked) skipped.createDiv({text:reason});
    }
    if(this.errorMessage)root.createDiv({cls:'cmgr-warning',text:this.errorMessage});
    const footer=root.createDiv({cls:'cmgr-footer cmgr-bulk-footer-actions'});
    createButton(footer,uiText("calendar.back"),()=>{this.preview=null;this.errorMessage='';this.render();},{disabled:this.busy});
    createButton(footer,uiText("calendar.cancel"),()=>this.close(),{disabled:this.busy});
    createButton(footer,this.busy?uiText("ui.saving"):uiText("ui.making-changes"),()=>void this.saveDirect(true),{primary:true,disabled:this.busy||!changed.length});
  }
  // Read-only preview; invalid notes remain visible and are never repaired.
  async preflight(plan) {
    validateBulkPlan(this.draft,plan);
    if(this.plugin.revision!==this.catalogRevision)
      throw new Error(uiText("ui.the-catalog-of-categories-has-been-changed"));
    const entries=[],blocked=[];
    for(const file of this.files) {
      try {
        if(this.app.vault.getAbstractFileByPath(file.path)!==file)throw new Error(uiText("ui.note-no-longer-available-2"));
        const raw=await this.app.vault.read(file), fm=extractRawFrontmatter(raw);
        const currentCats=readValues(fm,PROPERTY_CAT),currentSubs=readValues(fm,PROPERTY_SUB);
        readValues(fm,PROPERTY_CAT_IDS);readValues(fm,PROPERTY_SUB_IDS);
        const identity=cmgrIdentityState(this.draft,fm);
        if(identity.status==='blocked')throw new Error(uiText("ui.cat-sub-assignment-not-clear")+identity.warnings.join('; '));
        const result=modifyBulkPlan(this.draft,currentCats,currentSubs,plan,identity.subs.map(s=>s.id));
        if(result.status==='blocked')throw new Error(result.reason);
        const nextFm=clone(fm);
        let valueWrite=false;
        for(const key of [PROPERTY_CAT,PROPERTY_SUB]) {
          const part=plan[key],before=key===PROPERTY_CAT?currentCats:currentSubs,after=key===PROPERTY_CAT?result.cats:result.subs;
          if(part.operation==='ensure') {
            if(!cmgrPropertyExists(fm,key))writeProperty(nextFm,key,[]);
          } else if(part.operation!=='keep' && (!same(before,after) ||
             (!cmgrPropertyExists(fm,key) && ['add','replace'].includes(part.operation)))) {
            writeProperty(nextFm,key,after);valueWrite=true;
          }
        }
        // Empty-field creation alone neither migrates nor fabricates identity fields.
        if(valueWrite) {
          const nextIdentity=this.draft.identityMode==='ids-v1'
            ?cmgrIdentityFromSelectedIds(this.draft,result.cats,result.subIds||[])
            :cmgrIdentityForValues(this.draft,result.cats,result.subs);
          if(nextIdentity.status==='blocked')throw new Error(nextIdentity.warnings.join('; '));
          cmgrWriteIdentityProperties(nextFm,nextIdentity);
        }
        const before=cmgrBulkSnapshot(fm),after=cmgrBulkSnapshot(nextFm);
        entries.push({file,raw,originalFm:fm,nextFm,before,after,status:same(before,after)?'unchanged':'changed'});
      }catch(error){blocked.push(file.path+': '+(error.message||String(error)));}
    }
    return {entries,blocked};
  }
  async saveDirect(confirmed=false) {
    if(this.busy)return;
    this.busy=true;this.errorMessage='';this.errorItems=[];this.render();
    let catalogSaved=false,committed=[];
    const oldCatalog=clone(this.plugin.catalog),plan=clone(this.plan);
    try {
      await this.plugin.suiteAssertCurrent?.();
      const checked=await this.preflight(plan);
      if(!confirmed || !this.preview) {
        this.preview={...checked,signature:cmgrBulkPreviewSignature(checked,plan),draft:clone(this.draft)};
        return;
      }
      if(!same(this.preview.draft,this.draft) || this.preview.signature!==cmgrBulkPreviewSignature(checked,plan) ||
         checked.entries.some(item=>this.preview.entries.find(old=>old.file.path===item.file.path)?.file!==item.file)) {
        this.preview=null;
        throw new Error(uiText("ui.notes-or-selections-have-been-changed-after-the-preview"));
      }
      const changed=checked.entries.filter(item=>item.status==='changed');
      if(!changed.length)return;
      if(!same(this.draft,this.plugin.catalog)) {
        await this.plugin.saveCatalog(this.draft,this.catalogRevision,null,false);
        catalogSaved=true;this.catalogRevision=this.plugin.revision;
      }
      for(const item of changed) {
        if(this.app.vault.getAbstractFileByPath(item.file.path)!==item.file)throw new Error(uiText("ui.note-no-longer-available-3")+item.file.path);
        committed.push(item);
        const write=this.plugin._nativeFrontmatterWriter||((file,callback)=>this.app.fileManager.processFrontMatter(file,callback));
        await write(item.file,fm=>{
          if(this.plugin.revision!==this.catalogRevision)throw new Error(uiText("ui.catalog-changed-during-storage"));
          if(!same(cmgrBulkSnapshot(fm),item.before))throw new Error(uiText("ui.properties-changed-in-the-meantime")+item.file.path);
          for(const key of [PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS])
            cmgrRestoreIdentityProperties(fm,item.nextFm,key);
        });
      }
      if(catalogSaved)cmgrNotifyCatalogChanged(this.plugin);
      new Notice('PKM Suite: '+committed.length+uiText("ui.note-s-updated")+
        (checked.blocked.length?' '+checked.blocked.length+uiText("ui.skipped-as-advertised"):''));
      this.busy=false;this.close();
    }catch(error) {
      const rollbackFailures=[];
      for(const item of committed.reverse()) {
        try {
          if(this.app.vault.getAbstractFileByPath(item.file.path)!==item.file)throw new Error(uiText("ui.note-moved-or-deleted"));
          const restore=this.plugin._nativeFrontmatterWriter||((file,callback)=>this.app.fileManager.processFrontMatter(file,callback));
          await restore(item.file,fm=>{
            const live=cmgrBulkSnapshot(fm);
            if(same(live,item.before))return;
            if(!same(live,item.after))throw new Error(uiText("ui.changed-again-since-writing-not-overwritten"));
            for(const key of [PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS])
              cmgrRestoreIdentityProperties(fm,item.originalFm,key);
          });
        }catch(rollbackError){rollbackFailures.push(item.file.path+': '+(rollbackError.message||String(rollbackError)));}
      }
      if(catalogSaved && !rollbackFailures.length) {
        try {
          if(this.plugin.revision!==this.catalogRevision)throw new Error(uiText("ui.the-catalog-has-changed"));
          await this.plugin.saveCatalog(oldCatalog,this.catalogRevision,null,false);this.catalogRevision=this.plugin.revision;
        }catch(rollbackError){rollbackFailures.push(uiText("ui.catalogue")+(rollbackError.message||String(rollbackError)));}
      }
      if(catalogSaved)cmgrNotifyCatalogChanged(this.plugin);
      this.preview=null;
      this.errorMessage=uiText("ui.not-stored")+(error.message||String(error))+
        (rollbackFailures.length?uiText("ui.attention-rewinding-is-not-complete"):committed.length?uiText("ui.already-written-properties-have-been-reset"):'');
      this.errorItems=rollbackFailures;
    }finally{this.busy=false;if(!this.closed)this.render();}
  }

}

// Shared property-dialog service. All category decisions stay in CM; VN only
// renders the selection and supplies its existing ordinary-property planner.
class CmgrPropertyBatch {
  constructor(plugin,files){
    this.plugin=plugin;this.app=plugin.app;this.catalogRevision=plugin.revision;
    this.catalog=plugin.catalog.identityMode==='names-v1'?cmgrEffectiveNameCatalog(plugin):clone(plugin.catalog);assertCatalog(this.catalog);
    this.catalogFingerprint=JSON.stringify(plugin.catalog);
    this.records=files.map(file=>({file,path:file.path}));this.operations={CAT:new Map(),SUB:new Map()};this.emptyFields={CAT:false,SUB:false};this.previews=new WeakMap();
  }
  assertRevision(){if(this.plugin.revision!==this.catalogRevision||JSON.stringify(this.plugin.catalog)!==this.catalogFingerprint)throw new Error(uiText("ui.the-category-catalog-has-been-changed-please-reopen-the"));}
  async read(record){
    if(this.app.vault.getAbstractFileByPath(record.path)!==record.file)throw new Error(uiText("ui.note-moved-replaced-or-no-longer-exists"));
    const raw=await this.app.vault.read(record.file);let dirty=false;
    const inspect=leaf=>{const view=leaf?.view;if(view?.file===record.file&&(view.dirty||view.savePromise||(typeof view.getViewData==='function'&&view.getViewData()!==raw)))dirty=true;};
    if(this.app.workspace?.iterateAllLeaves)this.app.workspace.iterateAllLeaves(inspect);
    else for(const leaf of this.app.workspace?.getLeavesOfType?.('markdown')||[])inspect(leaf);
    if(dirty)throw new Error(uiText("ui.unsaved-note-please-save-to-the-editor-first"));
    const fm=extractRawFrontmatter(raw),identity=cmgrIdentityState(this.catalog,fm);
    if(identity.status==='blocked')throw new Error('CAT/SUB-Zuordnung unklar: '+identity.warnings.join('; '));
    return{...record,raw,fm,identity};
  }
  async load(){
    this.assertRevision();this.states=[];
    for(const record of this.records)try{this.states.push(await this.read(record));}catch(error){this.states.push({...record,error:error.message});}
  }
  create(key,raw){this.assertRevision();if(this.catalog.identityMode!=='names-v1'||!['CAT','SUB'].includes(key))throw Error(uiText("ui.new-values-are-available-here-in-the-name-model"));const name=labelFromInput(raw);if(!name)throw Error(uiText("ui.please-enter-a-valid-name"));let value=key==='CAT'?getCategory(this.catalog,name):NAME_MODEL.allSubs(this.catalog).find(sub=>keyOf(sub.name)===keyOf(name));if(!value){value={id:(key==='CAT'?'name-cat:':'name-sub:')+keyOf(name),name,...(key==='CAT'?{subs:[]}:{})};if(key==='CAT')this.catalog.categories.push(value);else(this.catalog.unassignedSubs||=[]).push(value);}this.set(key,value.id,true);return value;}
  token(){return JSON.stringify([this.catalogRevision,this.catalog.identityMode==='names-v1'?this.catalog:null,this.emptyFields,...['CAT','SUB'].map(key=>[...this.operations[key]].sort((a,b)=>a[0].localeCompare(b[0])))]);}
  hasChanges(){return this.operations.CAT.size+this.operations.SUB.size>0||this.emptyFields.CAT||this.emptyFields.SUB;}
  reset(){this.operations.CAT.clear();this.operations.SUB.clear();this.emptyFields={CAT:false,SUB:false};}
  ensure(key,enabled=true){this.assertRevision();if(!['CAT','SUB'].includes(key)||typeof enabled!=='boolean')throw new Error(uiText("ui.invalid-empty-property"));this.emptyFields[key]=enabled;}
  find(key,id){return key==='CAT'?this.catalog.categories.find(cat=>cat.id===id):key==='SUB'?(this.catalog.identityMode==='names-v1'?NAME_MODEL.allSubs(this.catalog).find(s=>s.id===id):cmgrFindSubById(this.catalog,id)?.sub):null;}
  set(key,id,checked){
    this.assertRevision();if(!this.find(key,id)||typeof checked!=='boolean')throw new Error(uiText("ui.invalid-category-selection"));
    const count=this.states.filter(state=>!state.error&&state.identity[key==='CAT'?'cats':'subs'].some(value=>value.id===id)).length;
    if((checked&&count===this.records.length)||(!checked&&count===0))this.operations[key].delete(id);else this.operations[key].set(id,checked);
    if(this.catalog.identityMode!=='names-v1'&&key==='CAT'&&!checked)for(const [subId,add]of this.operations.SUB)if(add&&cmgrFindSubById(this.catalog,subId)?.cat.id===id)this.operations.SUB.delete(subId);
    if(this.catalog.identityMode!=='names-v1'&&key==='SUB'&&checked){const owner=cmgrFindSubById(this.catalog,id).cat;if(this.operations.CAT.get(owner.id)===false)this.operations.CAT.delete(owner.id);}
  }
  next(state){
    if(this.catalog.identityMode==='names-v1'){const next=clone(state.fm);if(!this.hasChanges())return next;for(const [key,field]of [['CAT','cats'],['SUB','subs']]){let values=state.identity[field].filter(v=>this.operations[key].get(v.id)!==false).map(v=>v.name);for(const [id,add]of this.operations[key])if(add){const value=this.find(key,id);if(value&&!values.some(n=>keyOf(n)===keyOf(value.name)))values.push(value.name);}if(!same(values,readValues(state.fm,key))||(this.emptyFields[key]&&!cmgrPropertyExists(next,key)))writeProperty(next,key,values);}NAME_MODEL.dropIds(next);return next;}
    const next=clone(state.fm);if(!this.hasChanges())return next;
    const oldCats=readValues(state.fm,PROPERTY_CAT),oldSubs=readValues(state.fm,PROPERTY_SUB);
    const cats=state.identity.cats.map((cat,i)=>({...cat,name:oldCats[i]})).filter(cat=>this.operations.CAT.get(cat.id)!==false);
    const subs=state.identity.subs.map((sub,i)=>({...sub,name:oldSubs[i]})).filter(sub=>this.operations.SUB.get(sub.id)!==false&&this.operations.CAT.get(sub.categoryId)!==false);
    for(const [id,add]of this.operations.CAT)if(add&&!cats.some(cat=>cat.id===id))cats.push(this.catalog.categories.find(cat=>cat.id===id));
    for(const [id,add]of this.operations.SUB)if(add){const {cat,sub}=cmgrFindSubById(this.catalog,id);if(!cats.some(value=>value.id===cat.id))cats.push(cat);if(!subs.some(value=>value.id===id))subs.push(sub);}
    const names=cats.map(cat=>cat.name),labels=subs.map(sub=>sub.name),resolved=cmgrIdentityFromSelectedIds(this.catalog,names,subs.map(sub=>sub.id));
    if(resolved.status==='blocked')throw new Error(resolved.warnings.join('; '));
    if(!same(names,oldCats)||!same(labels,oldSubs)||!same(subs.map(sub=>sub.id),state.identity.subs.map(sub=>sub.id))){
      writeProperty(next,PROPERTY_CAT,names);writeProperty(next,PROPERTY_SUB,labels);cmgrWriteIdentityProperties(next,resolved);
    }
    for(const key of ['CAT','SUB'])if(this.emptyFields[key]&&!cmgrPropertyExists(next,key))writeProperty(next,key,[]);
    return next;
  }
  snapshot(){
    const original={CAT:new Map(),SUB:new Map()},projected={CAT:new Map(),SUB:new Map()},blocked=[];
    for(const state of this.states){if(state.error){blocked.push({path:state.path,reason:state.error});continue;}
      const after=cmgrIdentityState(this.catalog,this.next(state));
      for(const [key,field]of [['CAT','cats'],['SUB','subs']]){for(const value of state.identity[field])original[key].set(value.id,(original[key].get(value.id)||0)+1);for(const value of after[field])projected[key].set(value.id,(projected[key].get(value.id)||0)+1);}
    }
    const row=(key,value,owner=null)=>({id:value.id,name:value.name,count:original[key].get(value.id)||0,projected:projected[key].get(value.id)||0,action:this.operations[key].has(value.id)?this.operations[key].get(value.id):null,...(owner?{categoryId:owner.id,categoryName:owner.name}:{})});
    const cats=this.catalog.categories.slice().sort((a,b)=>sortDe(a.name,b.name));
    return{total:this.records.length,blocked,emptyFields:{...this.emptyFields},CAT:cats.map(cat=>row('CAT',cat)),SUB:cats.flatMap(cat=>cat.subs.slice().sort((a,b)=>sortDe(a.name,b.name)).map(sub=>row('SUB',sub,cat))).concat(this.catalog.identityMode==='names-v1'?(this.catalog.unassignedSubs||[]).map(sub=>row('SUB',sub,{id:null,name:uiText("ui.more-sub-values")})):[]),nameBased:this.catalog.identityMode==='names-v1'};
  }
  signature(preview){return JSON.stringify({token:preview.token,additional:preview.additional,entries:preview.entries.map(item=>[item.path,item.raw,item.nextFm]),rows:preview.rows});}
  async preview(additional=null){
    this.assertRevision();await this.plugin.suiteAssertCurrent?.();const entries=[],rows=[];
    for(const record of this.records){try{
      const state=await this.read(record),nextFm=this.next(state),changes=[];
      for(const field of [PROPERTY_CAT,PROPERTY_SUB]){const before=readValues(state.fm,field),after=readValues(nextFm,field);if(!same(cmgrBulkSnapshot(state.fm,field),cmgrBulkSnapshot(nextFm,field)))changes.push({field,before:{exists:cmgrPropertyExists(state.fm,field),kind:'text-list',values:before},afterExists:true,after});}
      const extras=additional?.plan?.(clone(nextFm))||[];
      if(!Array.isArray(extras))throw new Error(uiText("ui.invalid-further-property-change"));
      for(const action of extras){
        if(typeof action.field!=='string'||[PROPERTY_CAT,PROPERTY_SUB,PROPERTY_CAT_IDS,PROPERTY_SUB_IDS].some(key=>keyOf(key)===keyOf(action.field)))throw new Error(uiText("ui.cat-sub-and-ids-may-only-be-changed-via"));
        if(action.afterExists){if(!Array.isArray(action.after)||action.after.some(value=>typeof value!=='string'))throw new Error(uiText("ui.invalid-property-value"));Object.defineProperty(nextFm,action.field,{value:[...action.after],enumerable:true,writable:true,configurable:true});}else delete nextFm[action.field];changes.push(clone(action));
      }
      const status=same(state.fm,nextFm)?'unchanged':'changed';entries.push({...state,nextFm,status});rows.push({path:record.path,status:status==='changed'?'change':'unchanged',changes});
    }catch(error){rows.push({path:record.path,status:'skipped',message:error.message});}}
    this.assertRevision();const preview={entries,rows,token:this.token(),additional:additional?.signature||''};this.previews.set(preview,this.signature(preview));return preview;
  }
  async apply(preview,additional=null){
    const job=async()=>{
      this.assertRevision();await this.plugin.suiteAssertCurrent?.();
      const known=this.previews.get(preview);if(!known||known!==this.signature(preview))throw new Error(uiText("ui.the-preview-is-no-longer-valid"));
      const fresh=await this.preview(additional);
      if(this.signature(fresh)!==known)throw new Error(uiText("ui.notes-or-selections-since-the-preview-changed"));
      const changed=fresh.entries.filter(item=>item.status==='changed'),committed=[];
      const skipped=fresh.rows.filter(row=>row.status==='skipped');
      const result={changed:0,unchanged:fresh.entries.length-changed.length,skipped:skipped.length,errors:skipped.map(row=>row.path+': '+row.message)};
      if(!changed.length)return result;
      await cmgrWriteVerifiedBackup(this.app.vault.adapter,this.catalog,'manual');
      result.notesBackup=await cmgrCreateMigrationBackup(this.app.vault.adapter,{ready:changed});
      const patch=(fm,before,after)=>{for(const key of new Set([...Object.keys(before),...Object.keys(after)]))if(Object.hasOwn(before,key)!==Object.hasOwn(after,key)||!same(before[key]??null,after[key]??null)){if(Object.hasOwn(after,key))Object.defineProperty(fm,key,{value:clone(after[key]),enumerable:true,writable:true,configurable:true});else delete fm[key];}};
      const write=(file,callback)=>this.plugin._nativeFrontmatterWriter?this.plugin._nativeFrontmatterWriter(file,callback):this.app.fileManager.processFrontMatter(file,callback);
      try{
        for(const item of changed){
          this.assertRevision();await this.plugin.suiteAssertCurrent?.();
          if(this.app.vault.getAbstractFileByPath(item.path)!==item.file||await this.app.vault.read(item.file)!==item.raw)throw new Error(uiText("ui.note-changed-during-saving")+item.path);
          committed.push(item);
          await write(item.file,fm=>{this.assertRevision();if(!same(fm,item.fm))throw new Error(uiText("ui.properties-simultaneously-changed")+item.path);patch(fm,item.fm,item.nextFm);});
          if(!same(extractRawFrontmatter(await this.app.vault.read(item.file)),item.nextFm))throw new Error(uiText("ui.memory-check-failed")+item.path);
          result.changed++;
        }
      }catch(error){
        const failures=[];
        for(const item of committed.reverse())try{
          this.assertRevision();if(this.app.vault.getAbstractFileByPath(item.path)!==item.file)throw new Error(uiText("ui.note-postponed"));await this.plugin.suiteAssertCurrent?.();
          await write(item.file,fm=>{if(same(fm,item.fm))return;if(!same(fm,item.nextFm))throw new Error(uiText("ui.foreign-properties-are-retained"));patch(fm,item.nextFm,item.fm);});
        }catch(rollback){failures.push(item.path+': '+rollback.message);}
        throw new Error((failures.length?uiText("ui.reversal-incomplete")+failures.join('; '):uiText("ui.reset-previous-changes-2"))+' Ursache: '+error.message+uiText("ui.originals-backed-up")+result.notesBackup);
      }
      this.reset();await this.load();return result;
    };
    const pending=(this.plugin._saving||Promise.resolve()).then(job);this.plugin._saving=pending.catch(()=>{});return pending;
  }
}

class CmgrNameMigrationModal extends Modal {
 constructor(app,plugin){super(app);this.plugin=plugin;this.renames={};this.choices={};this.filterChoices={};this.plan=null;this.busy=false;this.generation=0;}
 onOpen(){this.modalEl.addClass('cmgr-modal');this.modalEl.addClass('pkm-name-migration-modal');this.setTitle(uiText("ui.switch-cat-sub-to-readable-names"));this.check();}
 close(){if(this.busy){new Notice(uiText("ui.wait-for-the-current-operation-to-finish"));return;}super.close();}
 onClose(){this.generation++;this.contentEl.empty();}
 invalidate(){this.plan=null;this.render();}
 render(){
  const root=this.contentEl;root.empty();
  root.createEl('p',{text:uiText("ui.this-keeps-cat-sub-names-and-removes")});
  const p=this.plan;
  if(p){
   root.createEl('p',{cls:'pkm-name-preview-summary',text:p.entries.filter(e=>e.changed).length+uiText("ui.change-notes")+p.entries.filter(e=>!e.changed).length+uiText("ui.unchanged-2")+p.blocked.length+uiText("ui.open-points")});
   if(p.blocked.length){
    const issues=root.createDiv({cls:'pkm-name-issues'});issues.createEl('h4',{text:uiText("ui.a-choice-is-required")});
    for(const item of p.blocked){
     const row=issues.createDiv({cls:'cmgr-warning pkm-name-issue'});row.createEl('strong',{text:item.kind==='filter'?uiText("ui.collection")+item.path:item.path});row.createDiv({text:item.reason});
     if(item.kind==='filter'){
      row.createDiv({text:uiText("ui.affected-sub-filter")+item.names.join(' · ')+' ('+({contains:uiText("ui.contains"),not_contains:uiText("ui.does-not-contain"),exists:'vorhanden',missing:'fehlt',empty:'leer'}[item.operator]||item.operator)+')'});
      row.createEl('p',{text:uiText("ui.you-can-change-this-filter-only-notes")});
      const select=row.createEl('select');select.setAttribute('aria-label',uiText("ui.correct-sub-filters")+item.path);select.disabled=this.busy;
      select.createEl('option',{text:uiText("ui.choose-an-option"),value:''});
      if(item.keepNamesAllowed)select.createEl('option',{text:uiText("ui.keep-visible-sub-names"),value:'keep'});
      select.createEl('option',{text:uiText("ui.remove-this-sub-filter"),value:'remove'});
      for(const sub of p.rows)select.createEl('option',{text:uiText("ui.replace-sub-filters-with")+sub.target,value:'replace:'+sub.id});
      select.onchange=()=>{if(!select.value)return;this.filterChoices[item.filterKey]=select.value.startsWith('replace:')?{action:'replace',id:select.value.slice(8)}:{action:select.value};this.check();};
     }else if(item.fm){
      let values=[];try{values=readValues(item.fm,'SUB');}catch{}
      values.forEach((name,index)=>{const options=p.rows.filter(s=>keyOf(s.name)===keyOf(name));if(options.length<2)return;const select=row.createEl('select');select.setAttribute('aria-label',item.path+' · '+name+uiText("ui.assignments"));select.disabled=this.busy;select.createEl('option',{text:uiText("ui.previous-cat-for")+name+uiText("ui.selection"),value:''});for(const option of options)select.createEl('option',{text:option.categoryName+' → '+option.target,value:option.id});select.value=this.choices[item.path]?.[index]||'';select.onchange=()=>{(this.choices[item.path]||={})[index]=select.value;this.check();};});
     }
    }
   }
   for(const item of p.filterResolutions||[]){const row=root.createDiv({cls:'pkm-name-filter-resolution'});row.createDiv({text:item.path+' — '+item.description});createButton(row,uiText("ui.amendment-of-the-decision"),()=>{delete this.filterChoices[item.filterKey];this.check();},{disabled:this.busy});}
  }
  const rows=NAME_MODEL.options(this.plugin.catalog,this.renames).filter(r=>r.duplicate||this.renames[r.id]!==undefined);
  if(rows.length){
   const details=root.createEl('details',{cls:'pkm-name-duplicates'});details.createEl('summary',{text:rows.length+uiText("ui.sub-values-of-the-same-name-receive")});
   for(const row of rows){const label=details.createEl('label',{cls:'pkm-name-rename'});label.createSpan({text:row.name+uiText("ui.so-far-under")+row.categoryName});const input=label.createEl('input',{type:'text',value:row.target});input.value=row.target;input.maxLength=160;input.setAttribute('aria-label',uiText("ui.new-sub-name-for")+row.name+uiText("ui.underground")+row.categoryName);input.disabled=this.busy;input.onchange=()=>{this.renames[row.id]=input.value;this.check();};}
  }
  if(p){
   const details=root.createEl('details',{cls:'pkm-name-note-details'});details.createEl('summary',{text:uiText("ui.show-technical-changes-per-note-optional")});
   details.ontoggle=()=>{if(!details.open||details.querySelector('.pkm-name-preview-list'))return;const list=details.createDiv({cls:'pkm-name-preview-list'});for(const e of p.entries.filter(e=>e.changed)){const row=list.createDiv();row.createEl('strong',{text:e.path});row.createDiv({text:'CAT: '+readValues(e.nextFm,'CAT').join(' · ')+' · SUB: '+readValues(e.nextFm,'SUB').join(' · ')+uiText("ui.remove-technical-id-fields")});}};
  }
  this.status=root.createEl('p',{cls:'pkm-name-status'});this.status.setAttribute('role','status');if(this.error)this.status.textContent=this.error;else if(this.busy)this.status.textContent=uiText("ui.checking-notes-and-collection-filters");
  const actions=root.createDiv({cls:'cmgr-footer'});createButton(actions,uiText("dialog.close"),()=>this.close(),{disabled:this.busy});createButton(actions,this.busy?uiText("ui.please-wait"):p?uiText("sync.retry"):uiText("ui.create-a-preview"),()=>this.check(),{disabled:this.busy});
  if(p&&!p.blocked.length){const label=root.createEl('label',{cls:'pkm-name-confirm'}),check=label.createEl('input',{type:'checkbox'});check.disabled=this.busy;label.createSpan({text:uiText("ui.every-device-is-on-0-1-12")});root.insertBefore(label,actions);const apply=createButton(actions,uiText("ui.switch-to-name-with-fuses"),()=>this.apply(),{primary:true,disabled:true});check.onchange=()=>{apply.disabled=this.busy||!check.checked;};}
 }
 async check(){if(this.busy)return;this.busy=true;this.error='';this.render();const generation=++this.generation;try{const p=await cmgrPlanNameMigration(this.plugin,this.renames,this.choices,{},false,this.filterChoices);if(generation===this.generation)this.plan=p;}catch(error){this.plan=null;this.error=error.message;}finally{this.busy=false;this.render();}}
 async apply(){if(this.busy||!this.plan||this.plan.blocked.length)return;this.busy=true;this.error='';this.render();const previousProgress=this.plugin._nameMigrationProgress;this.plugin._nameMigrationProgress=({done,total,phase})=>{this.status.textContent=phase+': '+done+uiText("ui.from")+total+uiText("ui.notes-4");};try{const result=await cmgrApplyNameMigration(this.plugin,this.plan);this.busy=false;this.contentEl.empty();this.contentEl.createEl('h3',{text:uiText("ui.name-based-model-enabled")});this.contentEl.createEl('p',{text:result.changed+uiText("ui.notes-switched-cat-and-sub-and-collection")});this.contentEl.createEl('p',{cls:'cmgr-hint',text:uiText("ui.original-collateral")+result.backup+' · '+result.configBackup});createButton(this.contentEl,uiText("dialog.close"),()=>this.close());new Notice(uiText("ui.cat-sub-name-based-model-enabled-original"));}catch(error){this.busy=false;this.error=error.message;this.plan=null;this.render();}finally{this.plugin._nameMigrationProgress=previousProgress;}}
}

class CategorySettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const root = this.containerEl;
    root.empty();
    root.createEl('h3', { text: uiText("ui.categories-and-subcategories") });
    root.createEl('p', { cls: 'setting-item-description', text: uiText("ui.cat-contains-categories-and-sub-contains-their") });
    const cats = this.plugin.catalog?.categories || [];
    const count = cats.reduce((n,c) => n + c.subs.length, 0);
    new Setting(root)
      .setName(uiText("ui.edit-catalog"))
      .setDesc(cats.length + uiText("ui.main-categories-2") + count + uiText("ui.subcategories-create-rename-or-delete-values-from"))
      .addButton(btn => btn.setButtonText(uiText("ui.open-catalog")).onClick(() => this.plugin.openCatalog()));
    const names=this.plugin.catalog?.identityMode==='names-v1';
    if(!names)new Setting(root).setName(uiText("ui.switch-to-the-name-based-model")).setDesc(uiText("ui.preview-unique-sub-names-notes-and-collection")).addButton(btn=>btn.setButtonText(uiText("ui.prepare-migration")).onClick(()=>new CmgrNameMigrationModal(this.app,this.plugin).open()));
    if(!names)new Setting(root).setName(uiText("ui.check-existing-cat-sub-assignments")).setDesc(uiText("ui.review-the-previous-id-based-model-you")).addButton(btn=>btn.setButtonText(uiText("ui.check-and-repair")).onClick(()=>new CmgrMigrationModal(this.app,this.plugin).open()));
    root.createEl('h3', { text: uiText("ui.back-up-and-restore-the-category-catalog") });
    root.createEl('p', { cls: 'setting-item-description', text: uiText("ui.each-catalog-change-automatically-generates-a-backup") + CMGR_BACKUP_DIR + uiText("ui.stored") });
    new Setting(root)
      .setName(uiText("ui.back-up-catalog-now"))
      .setDesc(uiText("ui.back-up-all-categories-subcategories-and-assignments"))
      .addButton(btn => btn.setButtonText(uiText("ui.back-up-category-catalog")).onClick(() => void this.plugin.backupWithNotice()));
    new Setting(root)
      .setName(uiText("ui.restore-catalog"))
      .setDesc(uiText("ui.choose-a-backup-and-review-it-confirm"))
      .addButton(btn => btn.setButtonText(uiText("ui.restore-2")).onClick(() => new CmgrBackupRestoreModal(this.app, this.plugin).open()));
    if(!names)new Setting(root).setName(uiText("ui.manage-the-previous-id-based-model")).setDesc(uiText("ui.applies-to-the-previous-mode-only-the")).addButton(btn=>btn.setButtonText(uiText("ui.update-values-and-ids")).onClick(()=>new CmgrEnableIdModeModal(this.app,this.plugin).open()));
    root.createEl('p', { cls: 'setting-item-description', text: uiText("ui.the-catalog-is-part-of-the-shared") });
  }
}

const NAME_MODEL=require('../name-model.cjs').create({clone,keyOf,readValues,writeProperty,extractRawFrontmatter,makeId,labelFromInput,same,assertCatalog,cmgrCreateMigrationBackup,cmgrWriteVerifiedBackup,cmgrEnsureBackupDirectory,CMGR_BACKUP_DIR,cmgrNotifyCatalogChanged});
function cmgrEffectiveNameCatalog(plugin){
 const catalog=clone(plugin.catalog);if(catalog.identityMode!=='names-v1')return catalog;
 for(const file of plugin.app.vault.getMarkdownFiles()){const fm=plugin.app.metadataCache?.getFileCache?.(file)?.frontmatter;if(!fm)continue;try{for(const name of readValues(fm,PROPERTY_CAT))if(!getCategory(catalog,name))catalog.categories.push({id:'name-cat:'+keyOf(name),name,subs:[]});for(const name of readValues(fm,PROPERTY_SUB))if(!NAME_MODEL.allSubs(catalog).some(sub=>keyOf(sub.name)===keyOf(name)))(catalog.unassignedSubs||=[]).push({id:'name-sub:'+keyOf(name),name});}catch{/* invalid Markdown is reported by its editor/migration */}}
 return catalog;
}
const cmgrPlanNameMigration=(...args)=>NAME_MODEL.plan(...args),cmgrApplyNameMigration=(...args)=>NAME_MODEL.apply(...args);
module.exports = CategoryManagerPlugin;
module.exports.default = CategoryManagerPlugin; // Obsidian lädt Plugins über den Default-Export.
// Testbare, unveränderliche Hilfsfunktionen; nicht Teil der öffentlichen Plugin-API.
module.exports.__test = { cmgrCountSubNotes, cmgrNameSubGroups, CmgrNameMigrationModal, NAME_MODEL, cmgrEffectiveNameCatalog, cmgrPlanNameMigration, cmgrApplyNameMigration, CmgrPropertyBatch, cmgrGuardMetadataViews, cmgrInstallFrontmatterGuard, cmgrIdentitySelection, cmgrResolveCategoryFilters, cmgrCategoryFilterMatches, cmgrNotifyCatalogChanged, cmgrBulkSnapshot, cmgrBulkPreviewSignature, cmgrAssignUnassignedSub, cmgrPlanAutoCatalogImport, cmgrApplyAutoCatalogImport, cmgrImportAndMigrate, cmgrCatalogAfterDeletion, cmgrDeletionEdit, cmgrDeletionNotesBackup, executeCatalogDeletion, cmgrActivateIdentityMode, cmgrFindSubById, cmgrIdentityFromSelectedIds, cmgrEnableIdMode, cmgrAssertBackupCompatibleWithNotes, cmgrIdentityState, cmgrIdentityForValues, cmgrWriteIdentityProperties, cmgrRestoreIdentityProperties, cmgrPlanIdentityMigration, cmgrMigrationBackupName, cmgrCreateMigrationBackup, cmgrApplyIdentityMigration, CmgrMigrationModal,  cmgrAuditNoteIdentity, cmgrScanIdentity, CmgrIdentityAuditModal, CmgrBackupRestoreModal, cmgrBackupFileName, cmgrValidateBackupName, cmgrCatalogSummary, cmgrWriteVerifiedBackup, cmgrListBackups, cmgrReadBackup, cmgrResolveApiFiles, CatalogDeleteModal, CatalogModal, deletionApprovalEntries, deletionReportText, makeCatalogRename, scanCatalogRename, executeCatalogRename, CatalogRenameModal, NoteEditor, cmgrPrepareSafeMove, cmgrMoveNoteAndAssets, cmgrCleanupStage, vtnCaptureNoteAssets, vtnAssetApplyEdits, vtnAssetTokenEdit, vtnCleanupOriginals, validBasesSortColumn, validBasesSortDirection, CmgrMoveModal, currentFolder, destFilePath, existingMoveFolders, planFolderMoves, validBasesColumnWidths, migrateLegacyBasesColumnWidths, readBasesColumnWidths, resizedBasesColumnWidths, resizedBasesDisplayedColumnWidths, BASES_DISPLAY_COLUMN_INDICES, CmgrBasesTableView, CmgrBulkModal, modifyBulkValues, modifyBulkPlan, validateBulkPlan, BASES_VIEW_TYPE, BASES_PAGE_SIZE, BASES_PAGE_SIZES, validBasesPageSize, blankCatalog, labelFromInput, readValues, writeProperty, assertCatalog, getCategory, getSubOwner, addCat, addSub, getOrphans, extractRawFrontmatter, scanNotes, removedCatalogValues, checkCatalogDeletionUsage };
