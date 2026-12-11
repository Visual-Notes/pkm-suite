'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const {attachmentFolder, attachmentFolderOrNull} = require('./attachment-location.cjs');
// Shared asset ownership service extracted from the Suite's VN/VTN/LMS sources.
// Ports retain native file identity and the acquiring module's Notice implementation.
// Per-app coordinator key, reference counting and all safety checks are unchanged.
module.exports = function assetOwnership({TFile,TFolder,Notice}) {
const EXCLUSIVE_ASSET_COORDINATOR_KEY = '__exclusiveNoteAssets_20261103_v1';
function exclusiveSafePath(path) {
  return typeof path === 'string' && !!path && !path.startsWith('/') &&
    !path.includes('\\') && !/[\0\r\n]/.test(path) &&
    path.split('/').every(part => !!part && part !== '.' && part !== '..' &&
      part !== '.trash' && part !== '.obsidian');
}
function exclusiveNormalize(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || /[\0\r\n]/.test(path)) return null;
  const parts = [];
  for (const part of path.replace(/^\/+/, '').split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  const candidate = parts.join('/');
  return exclusiveSafePath(candidate) ? candidate : null;
}
function exclusiveLinkValue(raw) {
  if (typeof raw !== 'string') return null;
  let path = raw.trim();
  if (!path || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(path)) return null;
  try { path = decodeURIComponent(path); } catch (_) { return null; }
  return path;
}
function exclusiveResolve(app, note, raw, syntax='wiki', includeDocuments=false, verifyPath=false) {
  const value=exclusiveLinkValue(raw);
  if(!value)return null;
  const parent=note.path.includes('/') ? note.path.slice(0,note.path.lastIndexOf('/')) : '';
  const vaultPath=exclusiveNormalize(value);
  const relativePath=value.startsWith('/') ? null :
    exclusiveNormalize((parent ? parent + '/' : '') + value);
  const attachmentDir=attachmentFolderOrNull(app,note.path);
  const localAssetPath=attachmentDir && !value.includes('/')
    ? exclusiveNormalize(attachmentDir + '/' + value) : null;
  // Markdown, HTML and CSS URLs are relative to the source note. Wiki links
  // generally use Obsidian's resolver or explicit vault paths.
  const relativeFirst=syntax!=='wiki' || value.startsWith('./') ||
    value.startsWith('../') || (parent && attachmentDir?.startsWith(parent+'/') &&
      value.startsWith(attachmentDir.slice(parent.length+1)+'/'));
  const order=relativeFirst ? [relativePath,vaultPath,localAssetPath] :
    [vaultPath,localAssetPath,relativePath];
  let file=null;
  // For wiki links, Obsidian's resolver is authoritative for shortest-path
  // links, *unless* the value is an explicitly relative path.
  if(syntax==='wiki' && !value.startsWith('./') && !value.startsWith('../') &&
      typeof app.metadataCache?.getFirstLinkpathDest==='function') {
    try {file=app.metadataCache.getFirstLinkpathDest(value,note.path);}catch(_){/* not indexed */}
  }
  if(!(file instanceof TFile))for(const path of order) {
    const candidate=path && app.vault.getAbstractFileByPath(path);
    if(candidate instanceof TFile){file=candidate;break;}
  }
  if(!(file instanceof TFile) && typeof app.metadataCache?.getFirstLinkpathDest==='function') {
    try {file=app.metadataCache.getFirstLinkpathDest(value,note.path);}catch(_){/* unresolved */}
  }
  if(!(file instanceof TFile) || !exclusiveSafePath(file.path) ||
      (!includeDocuments && /\.(?:md|base|canvas)$/i.test(file.name)))return null;
  if(verifyPath && value.includes('/') && file.path!==vaultPath && file.path!==relativePath)return null;
  return file;
}
function exclusivePathInNote(notePath, assetPath) {
  const a = notePath.split('/').slice(0,-1), b = assetPath.split('/');
  while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
  return [...a.map(()=>'..'), ...b].join('/');
}
function exclusiveEncoded(path) {
  return path.split('/').map(part => part === '..' ? '..' : encodeURIComponent(part).replace(/[!'()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
}
// Return source spans of the LINK TARGET, rather than replacing rendered blocks,
// aliases, titles, #subpaths, YAML property names or surrounding Markdown.
function exclusiveReferences(app, note, text, {includeDocuments=false, embedsOnly=false} = {}) {
  const references = [], used = new Set();
  const yaml = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/.exec(text);
  const fences = [];
  const lines = /[^\n]*(?:\n|$)/g;
  let line, inside = null;
  while ((line = lines.exec(text)) && line[0]) {
    const body = line[0].replace(/\r?\n$/, '');
    const fence = /^\s*(?:>\s*)?(`{3,}|~{3,})/.exec(body);
    if (inside) {
      fences.push([line.index, line.index + body.length]);
      if (fence && fence[1][0] === inside[0] && fence[1].length >= inside.length) inside = null;
    } else if (fence) { inside = fence[1]; fences.push([line.index, line.index + body.length]); }
  }
  const opaque = [...fences];
  const comments = /<!--[\s\S]*?-->/g;
  let region;
  while ((region=comments.exec(text))) opaque.push([region.index,region.index+region[0].length]);
  if (embedsOnly) {
    if (yaml) opaque.push([0,yaml[0].length]);
    const hidden = /%%[\s\S]*?%%/g;
    while ((region=hidden.exec(text))) opaque.push([region.index,region.index+region[0].length]);
  }
  const inline = /(?<!`)`(?!`)[^`\r\n]*`(?!`)/g;
  while ((region=inline.exec(text))) opaque.push([region.index,region.index+region[0].length]);
  const inCode = start => opaque.some(([a,b]) => start >= a && start < b);
  const add = (value, start, end, syntax) => {
    if (start < 0 || end > text.length || end <= start || inCode(start) || used.has(start)) return;
    const file = exclusiveResolve(app,note,value,syntax,includeDocuments,embedsOnly);
    if (!file) return;
    used.add(start);
    references.push({file, start, end, old:text.slice(start,end), syntax});
  };
  let match;
  const wiki = /!?\[\[([^\]\r\n]+)\]\]/g;
  while ((match=wiki.exec(text))) {
    if (embedsOnly && (!match[0].startsWith('!') || text[match.index-1] === '\\')) continue;
    const raw=match[1], target=raw.split(/[|#]/,1)[0];
    if (target) add(target,match.index+match[0].indexOf(raw),
      match.index+match[0].indexOf(raw)+target.length,'wiki');
  }
  const markdown = /!?\[[^\]\r\n]*\]\(\s*(<[^>\r\n]+>|[^\s)]+)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;
  while ((match=markdown.exec(text))) {
    if (embedsOnly && (!match[0].startsWith('!') || text[match.index-1] === '\\')) continue;
    const raw=match[1], angled=raw.startsWith('<');
    const body=angled?raw.slice(1,-1):raw, target=body.split('#',1)[0];
    const start=match.index+match[0].indexOf(raw)+(angled?1:0);
    if (target) add(target,start,start+target.length,'uri');
  }
  const html = /\b(?:src|href|poster|data)\s*=\s*(["'])([^"'\r\n]+)\1/gi;
  const mediaAttribute = index => {
    const tag = text.lastIndexOf('<', index);
    return tag > text.lastIndexOf('>', index) && /^<(?:img|audio|video|source|object|embed|iframe)\b/i.test(text.slice(tag, index));
  };
  while ((match=html.exec(text))) {
    if (embedsOnly && (/^href/i.test(match[0]) || !mediaAttribute(match.index))) continue;
    const target=match[2].split('#',1)[0];
    const start=match.index+match[0].lastIndexOf(match[2]);
    if (target) add(target,start,start+target.length,'uri');
  }
  // Reference-style Markdown links are not part of the inline-link regex.
  const referenceLabel = label => label.trim().replace(/\s+/g,' ').toLowerCase();
  const embedLabels = new Set();
  if (embedsOnly) {
    const referenceEmbeds = /!\[([^\]\r\n]+)\](?:\[([^\]\r\n]*)\]|(?![\[(]))/g;
    while ((match=referenceEmbeds.exec(text))) {
      if (!inCode(match.index) && text[match.index-1] !== '\\')
        embedLabels.add(referenceLabel(match[2] || match[1]));
    }
  }
  const definitions = /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(<[^>\r\n]+>|[^\s\r\n]+)/gm;
  while ((match=definitions.exec(text))) {
    if (embedsOnly && !embedLabels.has(referenceLabel(match[1]))) continue;
    const raw=match[2], angled=raw.startsWith('<');
    const target=(angled?raw.slice(1,-1):raw).split('#',1)[0];
    const start=match.index+match[0].lastIndexOf(raw)+(angled?1:0);
    if(target)add(target,start,start+target.length,'uri');
  }
  const cssUrls = /\burl\([ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^()\s\r\n]+))[ \t]*\)/gi;
  while (!embedsOnly && (match=cssUrls.exec(text))) {
    const raw=match[1]||match[2]||match[3];
    const target=raw.split('#',1)[0];
    const start=match.index+match[0].indexOf(raw);
    if(target)add(target,start,start+target.length,'uri');
  }
  // HTML responsive images can mention several files in one srcset attribute.
  const srcsets=/\bsrcset\s*=\s*(["'])([^"'\r\n]+)\1/gi;
  while ((match=srcsets.exec(text))) {
    if (embedsOnly && !mediaAttribute(match.index)) continue;
    const base=match.index+match[0].lastIndexOf(match[2]);
    const segments=match[2].split(',');
    let cursor=0;
    for(const segment of segments){
      const token=/^\s*(\S+)/.exec(segment);
      if(token){
        const raw=token[1], target=raw.split('#',1)[0];
        const start=base+cursor+segment.indexOf(raw);
        if(target)add(target,start,start+target.length,'uri');
      }
      cursor+=segment.length+1;
    }
  }
  if (yaml && !embedsOnly) {
    const offset=yaml[0].indexOf(yaml[1]);
    const property=/^([ \t]*(?:cover|image|thumbnail|banner|poster|audio|attachment|file)[ \t]*:[ \t]*["']?)([^"'\s#\r\n]+)(?:["']?)[ \t]*$/gmi;
    while ((match=property.exec(yaml[1]))) {
      const start=offset+match.index+match[1].length;
      add(match[2],start,start+match[2].length,'yaml');
    }
  }
  return references;
}
function exclusiveIndexAdd(index, path, files) {
  for (const asset of files) {
    if (!index.has(asset)) index.set(asset,new Set());
    index.get(asset).add(path);
  }
}
function exclusiveIndexRemove(index, path, files) {
  for (const asset of files || []) {
    const users=index.get(asset);
    if (!users) continue;
    users.delete(path);
    if (!users.size) index.delete(asset);
  }
}
function exclusiveOpenEditor(app, path, stored) {
  const leaves=app.workspace?.getLeavesOfType?.('markdown') || [];
  const views=leaves.map(leaf=>leaf?.view).filter(view=>view?.file?.path===path);
  if (!views.length) return {view:null};
  if (views.length !== 1) return {error:uiText("ui.note-is-open-in-several-editors")};
  const view=views[0];
  if (typeof view.editor?.getValue !== 'function' ||
      typeof view.editor?.replaceRange !== 'function' ||
      typeof view.editor?.offsetToPos !== 'function' ||
      typeof view.save !== 'function' ||
      view.editor.getValue()!==stored) return {error:uiText("ui.note-still-has-unstored-editor-changes")};
  return {view};
}
async function exclusiveTarget(app, note, source, allocated) {
  const folder=attachmentFolder(app,note.path);
  const basename=source.name.replace(/\.[^.]+$/,'');
  const ext=source.name.slice(basename.length);
  const noteSlug=note.basename.replace(/[^\p{L}\p{N}_-]+/gu,'-').slice(0,36) || 'Notiz';
  for (let count=1;count<=10000;count++) {
    const suffix=String(count).padStart(3,'0');
    const name=`${basename}--${noteSlug}-${suffix}${ext}`;
    const candidate=folder ? folder+'/'+name : name;
    if (!exclusiveSafePath(candidate)) throw new Error(uiText("ui.invalid-destination-path-2"));
    if (!allocated.has(candidate) && !app.vault.getAbstractFileByPath(candidate) &&
        !(await app.vault.adapter.exists(candidate))) {
      allocated.add(candidate);
      return {folder,path:candidate};
    }
  }
  throw new Error(uiText("ui.no-free-filename-for-asset-copy"));
}
function exclusiveCoordinator(app) {
  const store={app, refs:0, ready:false, disposed:false, index:new Map(),
    byNote:new Map(), queued:new Set(), failures:new Map(), queue:Promise.resolve(), timer:null, listeners:[]};
  const noteFile = path => {
    const f=app.vault.getAbstractFileByPath(path);
    return f instanceof TFile && f.extension?.toLowerCase()==='md' && exclusiveSafePath(f.path) ? f : null;
  };
  const refresh = (path, refs) => {
    exclusiveIndexRemove(store.index,path,store.byNote.get(path));
    const assets=new Set(refs.map(r=>r.file.path));
    store.byNote.set(path,assets);
    exclusiveIndexAdd(store.index,path,assets);
  };
  store.scan=async()=>{
    const nextIndex=new Map(), nextByNote=new Map();
    const notes=app.vault.getMarkdownFiles().filter(n=>exclusiveSafePath(n.path));
    const readErrors=[];
    for(let i=0;i<notes.length;i+=12) {
      const rows=await Promise.all(notes.slice(i,i+12).map(async note=>{
        try {
          const text=await app.vault.read(note);
          return {path:note.path, files:new Set(exclusiveReferences(app,note,text).map(r=>r.file.path))};
        } catch(error) {
          readErrors.push(note.path);
          console.warn('[Asset-Eigentum] Notiz konnte nicht erfasst werden:',note.path,error);
          return null;
        }
      }));
      for(const row of rows) if(row) {
        nextByNote.set(row.path,row.files);
        exclusiveIndexAdd(nextIndex,row.path,row.files);
      }
    }
    if(readErrors.length)throw new Error(uiText("ui.markdown-notes-could-not-be-read", [readErrors.length]));
    store.index=nextIndex;store.byNote=nextByNote;
    return [...nextIndex].filter(([,users])=>users.size>1);
  };
  store.repair=async(path)=>{
    const note=noteFile(path);
    if (!note) {exclusiveIndexRemove(store.index,path,store.byNote.get(path));store.byNote.delete(path);return 0;}
    const before=await app.vault.read(note);
    const refs=exclusiveReferences(app,note,before);
    const conflicts=new Map();
    for(const ref of refs) {
      const users=store.index.get(ref.file.path);
      if(users && [...users].some(other=>other!==path)) {
        if(!conflicts.has(ref.file.path)) conflicts.set(ref.file.path,[]);
        conflicts.get(ref.file.path).push(ref);
      }
    }
    if (!conflicts.size) { refresh(path,refs);store.failures.delete(path);return 0; }
    const editor=exclusiveOpenEditor(app,path,before);
    if(editor.error) throw new Error(editor.error);
    const allocated=new Set(), copies=[], replacements=[];
    for(const [sourcePath,links] of conflicts) {
      const file=app.vault.getAbstractFileByPath(sourcePath);
      if(!(file instanceof TFile) || file!==links[0].file)throw new Error(uiText("ui.source-attachment-no-longer-exists"));
      const dest=await exclusiveTarget(app,note,file,allocated);
      copies.push({source:file, sourcePath, ...dest});
      for(const link of links) replacements.push({...link,
        replacement:link.syntax==='wiki' ? dest.path :
          exclusiveEncoded(exclusivePathInNote(note.path,dest.path))});
    }
    // Revalidate every source span before creating ANY file.
    if(await app.vault.read(note)!==before || app.vault.getAbstractFileByPath(path)!==note)
      throw new Error(uiText("ui.note-has-changed-during-the-exam"));
    for(const edit of replacements)if(before.slice(edit.start,edit.end)!==edit.old)
      throw new Error(uiText("ui.linking-position-is-no-longer-current"));
    const final=replacements.sort((a,b)=>b.start-a.start)
      .reduce((value,edit)=>value.slice(0,edit.start)+edit.replacement+value.slice(edit.end),before);
    const created=[];
    try {
      for(const copy of copies) {
        if(app.vault.getAbstractFileByPath(copy.sourcePath)!==copy.source)
          throw new Error(uiText("ui.source-attachment-was-replaced-during-copying"));
        const content=await app.vault.readBinary(copy.source);
        if(!content?.byteLength)throw new Error(uiText("ui.appendix-could-not-be-read", [copy.sourcePath]));
        if (copy.folder) {
          const folder=app.vault.getAbstractFileByPath(copy.folder);
          if(!folder) {
            try { await app.vault.createFolder(copy.folder); } catch(error) {
              if(!(app.vault.getAbstractFileByPath(copy.folder) instanceof TFolder)) throw error;
            }
          } else if(!(folder instanceof TFolder)) throw new Error(uiText("ui.the-attachment-path-is-not-a-folder"));
        }
        if(app.vault.getAbstractFileByPath(copy.path) || await app.vault.adapter.exists(copy.path))
          throw new Error(uiText("ui.asset-target-file-now-available"));
        const written=await app.vault.createBinary(copy.path,content);
        created.push(written);
        const verified=await app.vault.readBinary(written);
        const originalBytes=new Uint8Array(content), copyBytes=new Uint8Array(verified);
        if(!(written instanceof TFile)||written.path!==copy.path ||
           copyBytes.length!==originalBytes.length || copyBytes.some((v,i)=>v!==originalBytes[i]))
          throw new Error(uiText("ui.asset-copy-could-not-be-checked-byte-accurately"));
      }
      if(editor.view) {
        const checked=exclusiveOpenEditor(app,path,before);
        if(checked.error || checked.view!==editor.view || await app.vault.read(note)!==before)
          throw new Error(uiText("ui.editor-was-changed-during-asset-copy"));
        for(const edit of replacements) {
          if(checked.view.editor.getValue().slice(edit.start,edit.end)!==edit.old)
            throw new Error(uiText("ui.editor-link-has-since-changed"));
          checked.view.editor.replaceRange(edit.replacement,
            checked.view.editor.offsetToPos(edit.start),checked.view.editor.offsetToPos(edit.end));
        }
        if(checked.view.editor.getValue()!==final)
          throw new Error(uiText("ui.editor-update-could-not-be-checked"));
        await checked.view.save();
        if(await app.vault.read(note)!==final)
          throw new Error(uiText("ui.asset-links-could-not-be-stored-verified"));
      } else {
        if(typeof app.vault.process!=='function') throw new Error(uiText("ui.vault-process-is-not-available"));
        await app.vault.process(note,current=>{
          if(current!==before)throw new Error(uiText("ui.note-was-changed-during-copy"));
          return final;
        });
      }
    } catch(error) {
      // A failed editor save can leave an unsaved document pointing to copies:
      // never delete created files unless BOTH persisted and live source still
      // equal the original. User content always wins over orphan prevention.
      const saved=await app.vault.read(note).catch(()=>null);
      const live=exclusiveOpenEditor(app,path,before);
      if(saved===before && !live.error) {
        for(const f of created.reverse()) {
          try {if(app.vault.getAbstractFileByPath(f.path)===f)await app.vault.delete(f);}catch(_){/* retain, never risk user data */}
        }
      }
      throw error;
    }
    refresh(path,exclusiveReferences(app,note,final));
    store.failures.delete(path);
    return copies.length;
  };
  store.process=async(path)=>{
    if(store.disposed)return;
    try {await store.repair(path);} catch(error) {
      const message=error?.message || String(error);
      if(store.failures.get(path)!==message) {
        store.failures.set(path,message);
        console.warn('[Asset-Eigentum] Automatische Kopie nicht möglich:',path,error);
        new Notice(uiText("ui.asset-ownership-check-under-overview", [path, message]),9000);
      }
    }
  };
  store.drain=async()=>{
    while(store.ready && !store.disposed && store.queued.size) {
      const path=store.queued.values().next().value;
      store.queued.delete(path);
      await store.process(path);
    }
  };
  store.enqueue=(path)=>{
    if(!path || !exclusiveSafePath(path) || store.disposed)return;
    store.queued.add(path);
    if(!store.ready || store.timer!==null)return;
    store.timer=setTimeout(()=>{
      store.timer=null;
      store.queue=store.queue.then(()=>store.drain()).catch(error=>console.error('[Asset-Eigentum]',error));
    },250);
  };
  store.audit=(repair=false)=>{
    // Manual audits/repairs and automatic event processing share one queue.
    if(store.timer!==null){clearTimeout(store.timer);store.timer=null;}
    const action=store.queue.then(async()=>{
      await store.initialScan;
      if(!store.ready)throw new Error(uiText("ui.initial-test-incomplete"));
      const duplicates=await store.scan();
      if(!repair)return {before:duplicates.length,links:duplicates.reduce((n,[,users])=>n+users.size,0),fixed:0,problems:[]};
      const changed=new Set(),problems=[];
      // Preserve the alphabetical first referencing note's physical asset.
      for(const [,users] of duplicates)for(const path of [...users].sort().slice(1))changed.add(path);
      let fixed=0;
      for(const path of [...changed].sort()) {
        try {fixed+=await store.repair(path);}catch(error){problems.push(`${path}: ${error.message}`);}
      }
      await store.scan();
      return {before:duplicates.length,remaining:[...store.index].filter(([,users])=>users.size>1).length,fixed,problems};
    });
    store.queue=action.then(()=>store.drain()).catch(error=>console.error('[Asset-Eigentum] Audit fehlgeschlagen:',error));
    return action;
  };
  const ref1=app.vault.on('modify',file=>{
    if(file instanceof TFile && file.extension?.toLowerCase()==='md')store.enqueue(file.path);
  });
  const ref2=app.vault.on('create',file=>{
    if(file instanceof TFile && file.extension?.toLowerCase()==='md')store.enqueue(file.path);
  });
  const ref3=app.vault.on('delete',file=>{
    if(file instanceof TFile && file.extension?.toLowerCase()==='md')store.enqueue(file.path);
  });
  const ref4=app.vault.on('rename',(file,oldPath)=>{
    const renamedFolder=file instanceof TFolder;
    // Obsidian's fileManager.renameFile and VTN folder moves preserve the
    // identity of the note: a moved note must NEVER look like a second owner.
    // Rebase all cached ownership keys synchronously, before delayed modify
    // events caused by Obsidian's automatic Markdown link updates arrive.
    const rebase=path => {
      if(path===oldPath)return file.path;
      if(renamedFolder && path.startsWith(oldPath+'/'))return file.path+path.slice(oldPath.length);
      return path;
    };
    const noteRows=[...store.byNote].map(([path,assets])=>[rebase(path),new Set([...assets].map(rebase))]);
    store.byNote=new Map(noteRows);
    const rebased=new Map();
    for(const [path,assets] of noteRows)exclusiveIndexAdd(rebased,path,assets);
    store.index=rebased;
    if(renamedFolder) {
      for(const path of store.byNote.keys())if(path===file.path || path.startsWith(file.path+'/'))store.enqueue(path);
    } else if(file instanceof TFile && file.extension?.toLowerCase()==='md')store.enqueue(file.path);
    // Any pending old-path processing must not try to restore an already
    // renamed note. Replace it with the new path before the queue runs.
    store.queued=new Set([...store.queued].map(rebase));
  });
  store.listeners=[ref1,ref2,ref3,ref4];
  store.initialScan=store.scan().then(duplicates=>{
    store.ready=true;
    if(duplicates.length)
      new Notice(uiText("ui.asset-ownership-found-existing-multiple-links", [duplicates.length]),9500);
    if(store.queued.size)store.enqueue([...store.queued][0]);
  }).catch(error=>{
    console.warn('[Asset-Eigentum] Initialprüfung fehlgeschlagen. Automatische Kopien deaktiviert.',error);
    new Notice(uiText("ui.asset-ownership-initial-check-failed-please-check-vault-and"),9000);
  });
  return store;
}
function exclusiveInstall(plugin) {
  const app=plugin.app;
  if(!app[EXCLUSIVE_ASSET_COORDINATOR_KEY])
    Object.defineProperty(app,EXCLUSIVE_ASSET_COORDINATOR_KEY,{value:exclusiveCoordinator(app),configurable:true});
  const store=app[EXCLUSIVE_ASSET_COORDINATOR_KEY];
  store.refs++;
  plugin.register(()=>{
    if(--store.refs>0)return;
    store.disposed=true;
    if(store.timer!==null)clearTimeout(store.timer);
    for(const ref of store.listeners)app.vault.offref(ref);
    if(app[EXCLUSIVE_ASSET_COORDINATOR_KEY]===store)delete app[EXCLUSIVE_ASSET_COORDINATOR_KEY];
  });
  return store;
}

return {exclusiveInstall,exclusiveReferences,exclusiveTarget,EXCLUSIVE_ASSET_COORDINATOR_KEY};
};
