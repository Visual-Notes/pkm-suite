'use strict';
// Content-addressed, append-only settings states. File times never choose a winner.
const clone=x=>JSON.parse(JSON.stringify(x)),has=(o,k)=>Object.hasOwn(o,k),isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const canonical=x=>JSON.stringify(x,(_k,v)=>isObject(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const same=(a,b)=>canonical(a)===canonical(b);
const LOCAL={'visual-navigator':['expanded','selectedId','navWidth','filesWidth','previewWidth','modalFilesWidth','modalNavWidth'],'vault-tree-navigator':['expandedPaths','pinnedExpanded','trashChronology']};
async function hash(value){if(!globalThis.crypto?.subtle)throw Error('Die sichere Prüfsummenfunktion ist nicht verfügbar. Einstellungen bleiben unverändert.');return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))).map(b=>b.toString(16).padStart(2,'0')).join('');}
const key=(type,path)=>JSON.stringify([type,...path]);
function split(root,local,capture=false){const shared=clone(root);for(const [id,fields]of Object.entries(LOCAL)){const m=shared.modules[id];if(!isObject(m))continue;for(const f of fields){if(capture&&has(m,f)){(local.device[id]||={})[f]=clone(m[f]);}delete m[f];}}return shared;}
function compose(root,local){const result=clone(root);for(const [id,fields]of Object.entries(LOCAL))if(isObject(result.modules[id]))for(const f of fields)if(has(local.device[id]||{},f))result.modules[id][f]=clone(local.device[id][f]);return result;}
function units(root){const result=new Map();function visit(value,path){const list=(path.length===3&&path[0]==='modules'&&((path[1]==='category-manager'&&path[2]==='categories')||(path[1]==='visual-navigator'&&path[2]==='containers')));if(list&&Array.isArray(value)){result.set(key('order',path),value.map(v=>v.id));for(const v of value)result.set(key('entity',[...path,v.id]),v);return;}if(isObject(value)&&Object.keys(value).length){for(const [k,v]of Object.entries(value))visit(v,[...path,k]);}else result.set(key('field',path),value);}visit(root,[]);return result;}
function put(root,path,value){let o=root;for(const p of path.slice(0,-1)){if(!has(o,p)||!isObject(o[p]))Object.defineProperty(o,p,{value:{},enumerable:true,writable:true,configurable:true});o=o[p];}Object.defineProperty(o,path.at(-1),{value:clone(value),enumerable:true,writable:true,configurable:true});}
function assemble(map){const root={},lists=new Map();for(const [encoded,value]of [...map].sort((a,b)=>JSON.parse(a[0]).length-JSON.parse(b[0]).length)){const [type,...path]=JSON.parse(encoded);if(type==='field')put(root,path,value);else{const loc=type==='entity'?path.slice(0,-1):path,k=JSON.stringify(loc);if(!lists.has(k))lists.set(k,{path:loc,order:[],items:new Map()});const l=lists.get(k);if(type==='order')l.order=value;else l.items.set(path.at(-1),value);}}for(const l of lists.values()){const order=[...new Set([...l.order,...[...l.items.keys()].sort()])];put(root,l.path,order.filter(id=>l.items.has(id)).map(id=>l.items.get(id)));}return root;}
const option=(map,k)=>map.has(k)?{exists:true,value:map.get(k)}:{exists:false,value:null};
function mergeRoots(base,states){const b=units(base),maps=states.map(units),keys=new Set([...b.keys(),...maps.flatMap(m=>[...m.keys()])]),merged=new Map(),conflicts=[];for(const k of keys){const before=option(b,k),changed=[];for(const m of maps){const v=option(m,k);if(!same(v,before)&&!changed.some(x=>same(x,v)))changed.push(v);}let chosen=changed[0]||before;if(changed.length>1){chosen=before;const [type,...path]=JSON.parse(k);const entity=type==='entity'?changed.find(v=>v.exists)?.value:null;conflicts.push({key:k,label:entity?.name?'Sammlung/Kategorie „'+entity.name+'“':type==='order'?'Reihenfolge':path.slice(1).join(' / '),labelKey:entity?.name?'shared.namedEntity':type==='order'?'shared.order':undefined,labelValues:entity?.name?{name:entity.name}:undefined,options:changed});}if(chosen.exists)merged.set(k,chosen.value);}return{root:assemble(merged),conflicts};}
class SharedHistory{
 constructor(storage,options,validate){this.s=storage;this.options=options;this.validate=validate;this.dir=storage.base+'/shared-state';this.marker=this.dir+'/format.json';this.local=clone(options.readLocal?.()||{format:2,known:[],device:{}});if(this.local.format!==2||!Array.isArray(this.local.known)||!isObject(this.local.device))throw Error('Lokaler PKM-Gerätestand ist ungültig. Keine Einstellungen ersetzt.');this.lastLocal=canonical(this.local);this.proofs=new WeakMap();this.cache=new Map();this.unitCache=new Map();this.accepted=null;this.compactProofs=new WeakMap();}
 async saveLocal(){const text=canonical(this.local);if(text===this.lastLocal)return;await this.options.writeLocal?.(clone(this.local));this.lastLocal=text;}
 async rememberVerified(review){
  if(review.conflicts.length||this.readingCopyUnavailable)return;const root=split(review.root,this.local),checksum=await hash(root),before=this.local.verifiedSettings;
  if(before?.checksum===checksum&&before?.baseline===(this.local.currentBaseline||null))return;
  this.local.verifiedSettings={root,checksum,baseline:this.local.currentBaseline||null};
  try{await this.saveLocal();}catch{if(before)this.local.verifiedSettings=before;else delete this.local.verifiedSettings;this.readingCopyUnavailable=true;}
 }
 async useReadingCopy(error){
  if(!this.options.allowCachedRead)return false;
  let root=error.readingRoot;const saved=this.local.verifiedSettings;
  if(!root){if(!saved||saved.baseline!==(this.local.currentBaseline||null)||await hash(saved.root)!==saved.checksum)return false;root=saved.root;}
  this.validate(root);if(error.readingRoot)await this.rememberVerified({root,conflicts:[]});this.s.data=compose(root,this.local);this.s.cachedRead=true;this.s.readOnlyReason=error.message;this.active=true;this.accepted=null;return true;
 }
 async ensureDir(p){if(await this.s.adapter.exists(p))return;const parent=p.slice(0,p.lastIndexOf('/'));if(parent)await this.ensureDir(parent);try{await this.s.adapter.mkdir(p);}catch(e){if(!await this.s.adapter.exists(p))throw e;}}
 async writeRecord(record){const id=await hash(record),path=this.dir+'/state-'+id+'.json',text=canonical(record);if(await this.s.adapter.exists(path)){const existing=await this.s.adapter.read(path);if(existing!==text)throw Error('Ein unveränderlicher PKM-Stand wurde verändert. Keine Datei überschrieben.');return id;}
  try{await this.s.adapter.write(path,text);if(await this.s.adapter.read(path)!==text)throw Error('PKM-Änderungsstand konnte nicht verifiziert werden.');}catch(error){const after=await this.s.adapter.exists(path)?await this.s.adapter.read(path):null;if(after===text)return id;if(typeof after==='string'&&text.startsWith(after)&&await this.s.adapter.read(path)===after)await this.s.adapter.remove(path);throw error;}return id;
 }
 async openExisting(){this.current ||= new (require('./current-state.cjs').CurrentState)(this);if(this.local.currentBaseline&&!await this.current.available())throw Error('Der kompakte PKM-Einstellungsstand fehlt noch. Bitte die Synchronisation abschließen.');if(await this.current.available()){this.active=true;const review=await this.read();this.accepted=review;this.s.data=compose(review.root,this.local);if(review.conflicts.length)await this.block(review);return true;}const exists=await this.s.adapter.exists(this.dir);if(!exists){if(this.local.known.length)throw Error('PKM-Änderungsstände fehlen. Bitte die Synchronisation abschließen; der alte Speicher wird nicht verwendet.');return false;}this.active=true;if(!this.local.known.length&&!Object.keys(this.local.device).length){try{const raw=await this.s.adapter.read(this.s.path),legacy=JSON.parse(raw);if(isObject(legacy.modules))split(legacy,this.local,true);}catch{/* Only local presentation is read here; legacy data is never the shared authority. */}}if(this.local.pendingBase){if(!await this.s.adapter.exists(this.marker)){const text=canonical({format:2,kind:'pkm-settings-history'});await this.s.adapter.write(this.marker,text);if(await this.s.adapter.read(this.marker)!==text)throw Error('PKM-Speicherkennung nicht verifiziert.');}const listing=await this.s.adapter.list(this.dir);if(!listing.files.some(p=>/state-[0-9a-f]{64}\.json$/.test(p)))await this.writeRecord({format:2,kind:'base',parents:[],state:this.local.pendingBase});}const review=await this.read();delete this.local.pendingBase;await this.saveLocal();this.accepted=review;this.s.data=compose(review.root,this.local);if(review.conflicts.length)await this.block(review);return true;}
 async initialize(root){this.local.pendingBase=split(root,this.local,true);await this.saveLocal();await this.ensureDir(this.dir);const text=canonical({format:2,kind:'pkm-settings-history'});if(await this.s.adapter.exists(this.marker)){if(await this.s.adapter.read(this.marker)!==text)throw Error('Unbekannter PKM-Änderungsspeicher.');}else{await this.s.adapter.write(this.marker,text);if(await this.s.adapter.read(this.marker)!==text)throw Error('PKM-Speicherkennung konnte nicht verifiziert werden.');}const state=split(root,this.local,true);this.validate(state);await this.writeRecord({format:2,kind:'base',parents:[],state});this.active=true;const r=await this.read();this.accepted=r;this.s.data=compose(r.root,this.local);delete this.local.pendingBase;await this.saveLocal();if(r.conflicts.length)await this.block(r);}
 async read(){const review=await this.readVerified();await this.rememberVerified(review);return review;}
 async readVerified(){
  this.current ||= new (require('./current-state.cjs').CurrentState)(this);if(this.local.currentBaseline&&!await this.current.available())throw Error('Der kompakte PKM-Einstellungsstand fehlt noch. Bitte die Synchronisation abschließen.');if(await this.current.available())return this.current.read();
  const a=this.s.adapter;if(!await a.exists(this.marker)||await a.read(this.marker)!==canonical({format:2,kind:'pkm-settings-history'}))throw Error('PKM-Synchronisation noch unvollständig: Speicherkennung fehlt oder ist beschädigt.');
  const listing=await a.list(this.dir),paths=listing.files.filter(p=>p.startsWith(this.dir+'/')&&/^state-[0-9a-f]{64}\.json$/.test(p.slice(this.dir.length+1))).sort(),records=new Map();
  const listedIds=paths.map(p=>p.slice(-69,-5));if(this.lastRead&&same(listedIds,this.lastRead.ids)){if(this.local.known.some(id=>!listedIds.includes(id)))throw Error('PKM-Änderungsstände fehlen.');return clone(this.lastRead.review);}
  for(const p of paths){
   const id=p.slice(-69,-5);let raw,record;try{const cached=this.cache.get(id);if(cached){raw=cached.raw;record=cached.record;}else{raw=await a.read(p);record=JSON.parse(raw);}}catch{throw Error('PKM-Synchronisation noch unvollständig: Änderungsstand nicht lesbar.');}
   if(record.format!==2||!['base','change'].includes(record.kind)||!Array.isArray(record.parents)||record.parents.some(x=>!/^[0-9a-f]{64}$/.test(x))||new Set(record.parents).size!==record.parents.length||record.kind==='base'&&record.parents.length||record.kind==='change'&&!record.parents.length||await hash(record)!==id)throw Error('PKM-Synchronisation noch unvollständig: Änderungsstand nicht verifiziert.');
   if(has(record,'editedAt')&&(!Number.isSafeInteger(record.editedAt)||record.editedAt<=0)||has(record,'editedKeys')&&(!Array.isArray(record.editedKeys)||record.editedKeys.some(k=>typeof k!=='string')||new Set(record.editedKeys).size!==record.editedKeys.length))throw Error('Ungültiger PKM-Bearbeitungszeitpunkt.');
   if(record.kind==='base'&&!has(record,'state')||record.kind==='change'&&!Array.isArray(record.changes)&&!has(record,'state'))throw Error('Unvollständiger PKM-Änderungsstand.');
   this.cache.set(id,{raw,record});records.set(id,record);
  }
  if(!records.size||this.local.known.some(id=>!records.has(id)))throw Error('PKM-Änderungsstände fehlen. Bitte Synchronisation abschließen; keine alten Einstellungen übernommen.');
  const heads=new Set(records.keys());for(const r of records.values())for(const p of r.parents){if(!records.has(p))throw Error('PKM-Synchronisation noch unvollständig: vorheriger Änderungsstand fehlt.');heads.delete(p);}
  const children=new Map(),remaining=new Map(),topo=[],ready=[];
  for(const [id,r]of records){remaining.set(id,r.parents.length);if(!r.parents.length)ready.push(id);for(const p of r.parents){if(!children.has(p))children.set(p,[]);children.get(p).push(id);}}
  for(let i=0;i<ready.length;i++){const id=ready[i];topo.push(id);for(const child of children.get(id)||[]){remaining.set(child,remaining.get(child)-1);if(!remaining.get(child))ready.push(child);}}
  if(topo.length!==records.size)throw Error('Ungültige PKM-Änderungsfolge.');
  const ancestry=id=>{const result=new Set(),todo=[id];while(todo.length){const next=todo.pop();if(result.has(next))continue;result.add(next);todo.push(...records.get(next).parents);}return result;};
  const mapOf=id=>{
   if(this.unitCache.has(id))return this.unitCache.get(id);
   const r=records.get(id);let map;
   if(Array.isArray(r.changes)){
    map=new Map(mapOf(r.parents[0]));
    for(const change of r.changes){
     if(!Array.isArray(change)||change.length!==2||typeof change[0]!=='string'||!isObject(change[1])||typeof change[1].exists!=='boolean')throw Error('Ungültige PKM-Änderung.');
     let path;try{path=JSON.parse(change[0]);}catch{throw Error('Ungültiger PKM-Änderungspfad.');}
     if(!Array.isArray(path)||!['field','entity','order'].includes(path[0])||path.length<2||path.length>20||path.some(x=>typeof x!=='string'))throw Error('Ungültiger PKM-Änderungspfad.');
     if(change[1].exists)map.set(change[0],change[1].value);else map.delete(change[0]);
    }
   }else map=units(r.state);
   const stateMode=map.get(key('field',['modules','category-manager','identityMode']));
   for(const p of r.parents)if(mapOf(p).get(key('field',['modules','category-manager','identityMode']))==='names-v1'&&stateMode!=='names-v1')throw Error('Ein alter ID-Stand darf das Namensmodell nicht ersetzen.');
   this.unitCache.set(id,map);return map;
  };
  for(const id of topo){const r=records.get(id);mapOf(id);if(Array.isArray(r.changes)&&!has(r,'state'))Object.defineProperty(r,'state',{get:()=>assemble(mapOf(id)),enumerable:false});}
  const lastWriter=(head,k)=>{
   const ancestors=ancestry(head),writers=[];
   for(const id of ancestors){const record=records.get(id),touched=Array.isArray(record.editedKeys)?record.editedKeys.includes(k):record.kind==='base'||(Array.isArray(record.changes)?record.changes.some(c=>c[0]===k):true);if(touched)writers.push(id);}
   const last=writers.filter(id=>!writers.some(other=>other!==id&&ancestry(other).has(id)));
   if(!last.length||last.some(id=>!Number.isSafeInteger(records.get(id).editedAt)||!Array.isArray(records.get(id).editedKeys)))return null;
   return last.map(id=>({id,time:records.get(id).editedAt})).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];
  };
  const ids=[...heads].sort();if(!ids.length)throw Error('Ungültige PKM-Änderungsfolge.');let root,conflicts=[],base;
  if(ids.length===1){root=records.get(ids[0]).state;base=root;}else{
   const sets=ids.map(ancestry),common=new Set([...sets[0]].filter(id=>sets.every(s=>s.has(id)))),lowest=[],dominated=new Set();for(const id of topo.slice().reverse())if(common.has(id)&&!dominated.has(id)){lowest.push(id);for(const p of ancestry(id))dominated.add(p);}
   base=lowest.length?records.get(lowest.sort()[0]).state:records.get(ids[0]).state;
   if(lowest.length!==1){root=base;conflicts=[{key:'$root',label:'Unterschiedliche Ausgangsstände',labelKey:'shared.differentBases',options:ids.map(id=>({exists:true,value:records.get(id).state}))}];}
   else {const merged=mergeRoots(base,ids.map(id=>records.get(id).state));root=merged.root;conflicts=merged.conflicts;
    if(this.options.latestWins&&conflicts.length){const map=units(root),unresolved=[];for(const conflict of conflicts){const choices=conflict.options.map(value=>{const authors=ids.filter(id=>same(option(mapOf(id),conflict.key),value)).map(id=>lastWriter(id,conflict.key));if(!authors.length||authors.some(a=>!a))return null;const author=authors.sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];return{...author,value};});if(choices.some(c=>!c)){unresolved.push(conflict);continue;}const chosen=choices.sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0].value;if(chosen.exists)map.set(conflict.key,chosen.value);else map.delete(conflict.key);}root=assemble(map);conflicts=unresolved;}
    try{this.validate(root);}catch(error){root=base;conflicts=[{key:'$root',label:'Diese Änderungen passen nicht zusammen: '+error.message,labelKey:'shared.incompatible',labelValues:{detail:error.message},options:ids.map(id=>({exists:true,value:records.get(id).state}))}];}}
  }
  const mergedUnits=units(root);this.latestWriters=new Map([...mergedUnits].map(([k])=>{const choices=ids.filter(id=>same(option(mapOf(id),k),option(mergedUnits,k))).map(id=>lastWriter(id,k)).filter(Boolean).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id));return[k,choices[0]||null];}));
  for(const id of ids)this.validate(records.get(id).state);this.validate(base);this.local.known=[...records.keys()].sort();await this.saveLocal();const result={root:clone(root),base:clone(base),heads:ids,token:ids.join(':'),conflicts,states:ids.map(id=>({id,state:clone(records.get(id).state)}))};this.lastRead={ids:listedIds,review:clone(result)};return result;
 }
 async block(review,pending=null){
  this.lastReview=review;const incomingRaw=JSON.stringify(compose(review.root,this.local));
  // Receiving a compatible update is not a conflict. Keep a runtime write
  // barrier until the host applies it, without generating another synced file.
  if(!review.conflicts.length&&pending===null){this.s.conflict||={incomingRaw,backupPath:null,backupError:null,compatible:true};this.s.conflict.incomingRaw=incomingRaw;this.s.conflict.shared=true;return;}
  const wasCompatible=this.s.conflict?.compatible;try{await this.s.blockExternal(incomingRaw,pending);}catch{}this.s.conflict.shared=true;this.s.conflict.compatible=false;
  if(wasCompatible)this.s.onConflict?.(this.s.conflict);
 }
 async check(pending=null){const r=await this.read();if(this.s.data&&!r.conflicts.length&&!this.s.conflict?.localPending&&!this.s.conflict?.backupError&&same(r.root,split(this.s.data,this.local))){this.accepted=r;this.lastReview=r;this.s.data=compose(r.root,this.local);this.s.cachedRead=false;this.s.readOnlyReason=null;this.s.conflict=null;this.s.conflictBackups.clear();await this.current?.cleanupSettled();return JSON.stringify(this.s.data);}if(this.s.conflict||!this.accepted||r.token!==this.accepted.token){await this.block(r,pending);throw Error(this.s.conflictMessage());}return JSON.stringify(compose(r.root,this.local));}
 async commit(next){const beforeLocal=canonical(this.local.device);let state=split(next,this.local,true);if(beforeLocal!==canonical(this.local.device))await this.saveLocal();this.validate(state);const old=split(this.s.data,this.local);if(same(old,state)){this.s.data=compose(old,this.local);return;}
  if(this.s.cachedRead)await this.check();const r=await this.read();if(!this.s.conflict&&!r.conflicts.length&&same(state,r.root)){this.accepted=r;this.s.data=compose(r.root,this.local);return;}if(this.s.conflict||r.token!==this.accepted?.token){await this.block(r,next);throw Error(this.s.conflictMessage());}state=await this.append(state,r)||state;this.s.data=compose(state,this.local);await this.rememberVerified({root:state,conflicts:[]});
 }
 async append(state,review,decided=[]){
  if(await this.current?.available())return this.current.append(state,review,decided);
  if(review.states.some(s=>s.state.modules['category-manager']?.identityMode==='names-v1')&&state.modules['category-manager']?.identityMode!=='names-v1')throw Error('Das Namensmodell kann nicht durch einen alten ID-Stand ersetzt werden.');
  const before=units(review.states.find(s=>s.id===review.heads[0]).state),after=units(state),changes=[];
  for(const k of new Set([...before.keys(),...after.keys()]))if(!same(option(before,k),option(after,k)))changes.push([k,option(after,k)]);
  const record={format:2,kind:'change',parents:review.heads,changes};if(this.options.timestampChanges!==false){const previous=units(review.root);record.editedAt=Math.max(Number(this.options.now?.()??Date.now()),...review.heads.map(id=>(this.cache.get(id)?.record.editedAt||0)+1));if(!Number.isSafeInteger(record.editedAt)||record.editedAt<=0)throw Error('Bearbeitungszeitpunkt konnte nicht gespeichert werden.');record.editedKeys=[...new Set([...new Set([...previous.keys(),...after.keys()])].filter(k=>!same(option(previous,k),option(after,k))).concat(decided))];}const id=await this.writeRecord(record),raw=canonical(record);
  this.unitCache.set(id,after);Object.defineProperty(record,'state',{get:()=>assemble(after),enumerable:false});this.cache.set(id,{raw,record});
  this.local.known=[...new Set([...this.local.known,id])].sort();await this.saveLocal();
  this.accepted={root:clone(state),base:clone(state),heads:[id],token:id,conflicts:[],states:[{id,state:clone(state)}]};
  this.lastRead={ids:this.local.known.slice(),review:clone(this.accepted)};
 }
 async writeNewVerified(path,text){
  const a=this.s.adapter;if(await a.exists(path)){if(await a.read(path)===text)return;throw Error('Vorhandene Sicherung oder Speicherkennung weicht ab. Keine Datei ersetzt.');}
  let error;try{await a.write(path,text);}catch(e){error=e;}
  const after=await a.exists(path)?await a.read(path):null;if(after===text)return;
  let partial=false;try{JSON.parse(after);}catch{partial=typeof after==='string'&&text.startsWith(after);}
  if(partial&&await a.read(path)===after)await a.remove(path);
  throw error||Error('Neue Sicherung oder Speicherkennung konnte nicht vollständig geprüft werden. Der bisherige Verlauf bleibt erhalten.');
 }
 async previewCompaction(){
  await this.s.assertCurrent();this.lastRead=null;
  if(this.s.locked||this.s.conflict)throw Error('Bitte zuerst den Einstellungsabgleich abschließen.');
  if(await this.current?.available()){const r=await this.read(),files=(await this.s.adapter.list(this.dir)).files.filter(p=>/\/state-[0-9a-f]{64}\.json$/.test(p)),preview={current:true,token:r.token,count:files.length};this.compactProofs.set(preview,{signature:canonical(preview)});return preview;}
  const r=await this.read();if(r.conflicts.length)throw Error('Bitte zuerst die unterschiedlichen Einstellungen klären.');
  const files={};for(const p of (await this.s.adapter.list(this.dir)).files)if(/\/state-[0-9a-f]{64}\.json$/.test(p)||p===this.marker)files[p]=await this.s.adapter.read(p);
  const preview={token:r.token,count:Object.keys(files).filter(p=>p!==this.marker).length};this.compactProofs.set(preview,{signature:canonical(preview),review:r,files,writers:this.latestWriters});return preview;
 }
 compact(preview){const job=this.s.queue.catch(()=>{}).then(()=>this.compactNow(preview));this.s.queue=job;return job;}
 async compactNow(preview){
  const proof=this.compactProofs.get(preview);if(!proof||proof.signature!==canonical(preview))throw Error('Ungültige Zusammenfassungs-Vorschau.');if(this.s.locked||this.s.conflict)throw Error('Einstellungsabgleich bitte zuerst abschließen.');
  if(preview.current)return this.cleanupLegacy(preview);
  const a=this.s.adapter,guard=async()=>{if((await this.read()).token!==proof.review.token)throw Error('PKM-Einstellungen seit der Vorschau verändert.');for(const [p,t]of Object.entries(proof.files))if(!await a.exists(p)||await a.read(p)!==t)throw Error('Einstellungsverlauf seit der Vorschau verändert.');};await guard();
  const archive={schemaVersion:1,kind:'suite-history-before-compaction',root:proof.review.root,files:proof.files},backupDir=this.s.configDir+'/pkm-suite-backups';await this.ensureDir(backupDir);const backup=backupDir+'/history-before-'+await hash(proof.files)+'.json',text=canonical(archive);await this.writeNewVerified(backup,text);await guard();
  const cells=[...units(proof.review.root)].map(([k,value])=>{const writer=proof.writers.get(k);return[k,{exists:true,value,time:writer?.time||0,author:writer?.id||'baseline'}];}).sort(([a],[b])=>a.localeCompare(b)),legacyIds=Object.keys(proof.files).filter(p=>p!==this.marker).map(p=>p.slice(-69,-5)).sort(),payload={format:3,kind:'baseline',legacyIds,cells,backup},id=await hash(payload);
  await this.ensureDir(this.current.dir);await this.current.write(this.current.dir+'/baseline-'+id+'.json',payload);await guard();const marker=canonical({format:3,kind:'pkm-current-settings',baseline:id});await this.writeNewVerified(this.current.marker,marker);const incoming=await this.read();if(!same(incoming.root,proof.review.root))throw Error('Zusammengefasster Einstellungsstand weicht ab.');
  this.accepted=incoming;this.s.data=compose(incoming.root,this.local);this.s.conflict=null;this.cache.clear();this.unitCache.clear();this.compactProofs.delete(preview);return this.cleanupLegacy({count:preview.count});
 }
 async cleanupLegacy(preview){
  await this.read();const a=this.s.adapter,b=this.current.latest.baseline;let backup;try{backup=JSON.parse(await a.read(b.backup));}catch{throw Error('Die Verlaufssicherung ist noch nicht vollständig übertragen. Alte Verlaufsdateien bleiben erhalten.');}if(backup.kind!=='suite-history-before-compaction'||!backup.files)throw Error('Ungültige Verlaufssicherung.');for(const id of b.legacyIds){const path=this.dir+'/state-'+id+'.json',raw=backup.files[path];if(typeof raw!=='string'||await hash(JSON.parse(raw))!==id)throw Error('Verlaufssicherung konnte nicht verifiziert werden.');}
  // Fence obsolete programs before deleting only exact, archived originals.
  const fence=canonical({format:3,kind:'pkm-settings-current'});await a.write(this.marker,fence);if(await a.read(this.marker)!==fence)throw Error('Der bisherige Speicher konnte noch nicht geschlossen werden.');let count=0;
  for(const id of b.legacyIds){const path=this.dir+'/state-'+id+'.json';if(!await a.exists(path))continue;if(await a.read(path)!==backup.files[path])throw Error('Alter Einstellungsstand verändert. Keine weitere Datei entfernt.');await a.remove(path);count++;}
  this.current.latest.legacyCount=0;return{backup:b.backup,count};
 }
 async incoming(){const r=await this.read();if(r.conflicts.length)throw Error('Widersprüchliche PKM-Änderungen bitte zuerst im Vergleich auflösen.');return JSON.stringify(compose(r.root,this.local));}
 async review(){const r=await this.read(),p={heads:r.heads,token:r.token,root:clone(r.root),conflicts:clone(r.conflicts),states:clone(r.states)};this.proofs.set(p,{signature:canonical(p),review:r});return p;}
 hasResolutionAfter(p,priorHeads){
  const proof=this.proofs.get(p);
  if(proof&&proof.signature===canonical(p)&&!p.conflicts.length&&this.current?.latest)return true;
  if(!proof||proof.signature!==canonical(p)||p.conflicts.length||p.heads.length!==1||!Array.isArray(priorHeads)||priorHeads.length<2)return false;
  const seen=new Set(),todo=[p.heads[0]];
  while(todo.length){const id=todo.pop();if(seen.has(id))continue;const record=this.cache.get(id)?.record;if(!record)return false;seen.add(id);todo.push(...record.parents);}
  return priorHeads.every(id=>seen.has(id));
 }
 resolve(p,choices={},wholeHead=null){const operation=this.s.queue.catch(()=>{}).then(()=>this.resolveNow(p,choices,wholeHead));this.s.queue=operation;return operation;}
 async resolveNow(p,choices={},wholeHead=null){if(this.s.locked)throw Error('Während des Suite-Updates werden keine Einstellungen gespeichert.');const proof=this.proofs.get(p);if(!proof||proof.signature!==canonical(p))throw Error('Die Vergleichsvorschau wurde verändert.');const r=await this.read();if(r.token!==p.token)throw Error('PKM-Einstellungen seit dem Vergleich verändert. Bitte erneut vergleichen.');let root;
  if(wholeHead){const state=r.states.find(s=>s.id===wholeHead);if(!state)throw Error('Ungültiger Einstellungsstand.');root=clone(state.state);}else{const map=units(r.root);for(const c of r.conflicts){if(!has(choices,c.key)||!Number.isInteger(choices[c.key])||!c.options[choices[c.key]])throw Error('Bitte jede widersprüchliche Änderung ausdrücklich auswählen.');const v=c.options[choices[c.key]];if(c.key==='$root'){root=clone(v.value);break;}if(v.exists)map.set(c.key,clone(v.value));else map.delete(c.key);}root||=assemble(map);}
  this.validate(root);root=await this.append(root,r,r.conflicts.flatMap(c=>c.key==='$root'?[...new Set([...units(root).keys(),...r.states.flatMap(s=>[...units(s.state).keys()])])]:[c.key]))||root;this.s.conflict=null;this.s.conflictBackups.clear();this.s.data=compose(root,this.local);this.proofs.delete(p);return clone(this.s.data);
 }
 async restore(root,expectedRaw){const r=await this.read();if(JSON.stringify(compose(r.root,this.local))!==expectedRaw)throw Error('PKM-Einstellungen seit der Vorschau verändert.');this.validate(root);let state=split(root,this.local,true);state=await this.append(state,r)||state;this.s.conflict={incomingRaw:JSON.stringify(compose(state,this.local)),backupPath:null,backupError:null,shared:true};}
}
module.exports={SharedHistory,canonical,units,assemble,mergeRoots,split,compose,hash,LOCAL};
