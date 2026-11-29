'use strict';
// Two alternating complete snapshots per installation. Unchanged cells keep
// their original version; deletions remain tombstones for offline peers.
const {canonical,units,assemble,hash}=require('./shared-state.cjs');
const copy=v=>JSON.parse(JSON.stringify(v)),same=(a,b)=>canonical(a)===canonical(b);
const compare=(a,b)=>a.time-b.time||a.author.localeCompare(b.author);
const present=cells=>assemble(new Map([...cells].filter(([,c])=>c.exists).map(([k,c])=>[k,c.value])));
const incomplete=()=>Error('PKM-Einstellungen noch unvollständig übertragen. Bitte die Synchronisation abschließen.');
class CurrentState{
 constructor(history){this.h=history;this.s=history.s;this.dir=this.s.base+'/current-state';this.marker=this.dir+'/format.json';}
 async available(){return await this.s.adapter.exists(this.marker);}
 async decode(path){const value=JSON.parse(await this.s.adapter.read(path));if(!value||await hash(value.payload)!==value.checksum)throw incomplete();return{...value.payload,id:value.checksum};}
 cells(payload){
  if(payload.format!==3||!Array.isArray(payload.cells)||payload.legacyArchives!==undefined&&(!Array.isArray(payload.legacyArchives)||payload.legacyArchives.some(id=>!/^[0-9a-f]{64}$/.test(id))||new Set(payload.legacyArchives).size!==payload.legacyArchives.length))throw incomplete();const cells=new Map();
  for(const entry of payload.cells){
   if(!Array.isArray(entry)||entry.length!==2)throw incomplete();const [key,cell]=entry;let path;try{path=JSON.parse(key);}catch{throw incomplete();}
   if(!Array.isArray(path)||!['field','entity','order'].includes(path[0])||path.length<2||path.length>20||path.some(p=>typeof p!=='string')||cells.has(key)||!cell||typeof cell.exists!=='boolean'||!Object.hasOwn(cell,'value')||!Number.isSafeInteger(cell.time)||cell.time<0||typeof cell.author!=='string'||!cell.author)throw incomplete();cells.set(key,cell);
  }
  this.h.validate(present(cells));return cells;
 }
 async write(path,payload){
  const a=this.s.adapter,text=canonical({payload,checksum:await hash(payload)}),existed=await a.exists(path);
  try{await a.write(path,text);if(await a.read(path)!==text)throw Error('Einstellungsstand konnte nicht vollständig geprüft werden. Die Vorgängerkopie bleibt erhalten.');}
  catch(error){const after=await a.exists(path)?await a.read(path):null;if(after===text)return text;if(!existed&&typeof after==='string'&&text.startsWith(after)&&await a.read(path)===after)await a.remove(path);throw error;}
  return text;
 }
 async checkLegacy(paths,baseline,cells,archives,preview=false){
  const report=await require('./legacy-settings.cjs').inspectLegacy(this,paths,baseline,cells,archives);this.legacyReport=report;
  if(!preview&&(report.differences.length||report.issues.length)){const error=Error('Zusätzliche ältere PKM-Einstellungen müssen einmalig geprüft werden. Öffne „Ältere Einstellungen prüfen“, um die Unterschiede anzusehen und den Abgleich abzuschließen.');error.code='PKM_LEGACY_REVIEW';throw error;}
  return report;
 }
 async cleanupSettled(){
  let removed=0;for(const [path,text]of Object.entries(this.latest?.legacyReport?.settled||{})){try{if(await this.s.adapter.exists(path)&&await this.s.adapter.read(path)===text){await this.s.adapter.remove(path);removed++;}}catch{/* The verified decision remains effective; retry cleanup at the next check. */}}
  return removed;
 }
 async read({legacyPreview=false}={}){
  const h=this.h,a=this.s.adapter;let marker,baseline;try{marker=JSON.parse(await a.read(this.marker));if(marker.format!==3||marker.kind!=='pkm-current-settings'||!/^[0-9a-f]{64}$/.test(marker.baseline))throw incomplete();if(h.local.currentBaseline&&h.local.currentBaseline!==marker.baseline)throw incomplete();baseline=await this.decode(this.dir+'/baseline-'+marker.baseline+'.json');if(baseline.id!==marker.baseline||baseline.kind!=='baseline'||!Array.isArray(baseline.legacyIds)||baseline.legacyIds.some(id=>!/^[0-9a-f]{64}$/.test(id)))throw incomplete();}catch{throw incomplete();}
  const legacy=await a.exists(h.dir)?(await a.list(h.dir)).files:[];
  const baselineCells=this.cells(baseline),records=new Map(),paths=(await a.list(this.dir)).files.filter(p=>/^device-[0-9a-f]{32}-[01]\.json$/.test(p.slice(this.dir.length+1))),actors=new Set(paths.map(p=>p.slice(this.dir.length+8,-7)));
  for(const p of paths){try{const r=await this.decode(p),filename=p.slice(this.dir.length+1);if(r.kind!=='snapshot'||!Number.isSafeInteger(r.sequence)||r.sequence<1||!/^device-[0-9a-f]{32}-[01]\.json$/.test(filename)||filename!=='device-'+r.actor+'-'+r.sequence%2+'.json')throw incomplete();r.map=this.cells(r);const prior=records.get(r.actor);if(!prior||r.sequence>prior.sequence)records.set(r.actor,r);else if(r.sequence===prior.sequence&&r.id!==prior.id)throw incomplete();}catch{/* The other slot can still be complete; observed generations below cannot roll back. */}}
  if(actors.size&&records.size<actors.size)throw incomplete();
  for(const [actor,sequence]of Object.entries(h.local.currentKnown||{}))if(!records.has(actor)||records.get(actor).sequence<sequence)throw incomplete();
  const cells=new Map(baselineCells),states=[{id:baseline.id,state:present(baselineCells)}];
  for(const r of [...records.values()].sort((a,b)=>a.actor.localeCompare(b.actor))){states.push({id:r.id,state:present(r.map)});for(const [key,cell]of r.map){const prior=cells.get(key);if(!prior||compare(cell,prior)>0)cells.set(key,cell);else if(compare(cell,prior)===0&&!same(cell,prior))throw incomplete();}}
  let root=present(cells),conflicts=[];try{this.h.validate(root);if(states.some(v=>v.state.modules['category-manager']?.identityMode==='names-v1')&&root.modules['category-manager']?.identityMode!=='names-v1')throw Error('Das Namensmodell darf nicht ersetzt werden.');}catch(e){root=states[0].state;const options=[];for(const v of states)if(!options.some(o=>same(o.value,v.state)))options.push({exists:true,value:v.state});conflicts=[{key:'$root',label:'Diese Einstellungen passen strukturell nicht zusammen: '+e.message,options}];}
  const archives=[...new Set([...(baseline.legacyArchives||[]),...[...records.values()].flatMap(r=>r.legacyArchives||[])])].sort();
  this.latest={cells,records,baseline,archives,legacyCount:legacy.filter(p=>/\/state-[0-9a-f]{64}\.json$/.test(p)&&baseline.legacyIds.includes(p.slice(-69,-5))).length};
  try{this.latest.legacyReport=await this.checkLegacy(legacy,baseline,cells,archives,legacyPreview);}catch(error){if(!conflicts.length)error.readingRoot=copy(root);throw error;}
  h.local.currentBaseline=marker.baseline;h.local.currentKnown=Object.fromEntries([...records].map(([actor,r])=>[actor,r.sequence]));await h.saveLocal();const heads=states.map(v=>v.id).sort();return{root:copy(root),base:copy(states[0].state),heads,token:heads.join(':'),conflicts,states:states.map(copy)};
 }
 async append(state,review,decided=[],settlement=null){
  const current=await this.read({legacyPreview:settlement!==null});if(current.token!==review.token||settlement&&!same(this.latest.legacyReport.files,settlement.files))throw Error('PKM-Einstellungen seit der Vorschau verändert. Bitte erneut prüfen.');
  if(current.states.some(v=>v.state.modules['category-manager']?.identityMode==='names-v1')&&state.modules['category-manager']?.identityMode!=='names-v1')throw Error('Das Namensmodell darf nicht ersetzt werden.');
  const h=this.h,previous=units(current.root),after=units(state),cells=new Map(this.latest.cells),allKeys=new Set([...previous.keys(),...after.keys(),...decided]);
  if(!h.local.currentActor){h.local.currentActor=Array.from(crypto.getRandomValues(new Uint8Array(16))).map(x=>x.toString(16).padStart(2,'0')).join('');await h.saveLocal();}
  const actor=h.local.currentActor,time=Math.max(Number(h.options.now?.()??Date.now()),...Array.from(cells.values(),c=>c.time+1));if(!Number.isSafeInteger(time)||time<1)throw Error('Ungültiger Bearbeitungszeitpunkt.');
  for(const key of allKeys){const was=previous.has(key)?{exists:true,value:previous.get(key)}:{exists:false,value:null},next=after.has(key)?{exists:true,value:after.get(key)}:{exists:false,value:null};if(!same(was,next)||decided.includes(key))cells.set(key,{...next,time,author:actor});}
  const sequence=Math.max(this.latest.records.get(actor)?.sequence||0,h.local.currentKnown?.[actor]||0)+1,payload={format:3,kind:'snapshot',actor,sequence,cells:[...cells].sort(([a],[b])=>a.localeCompare(b))};
  const archives=[...new Set([...this.latest.archives,...(settlement?.archives||[])])].sort();if(archives.length)payload.legacyArchives=archives;
  await this.write(this.dir+'/device-'+actor+'-'+sequence%2+'.json',payload);h.local.currentKnown[actor]=sequence;await h.saveLocal();const result=await this.read();h.accepted=result;h.lastReview=result;return result.root;
 }
}
module.exports={CurrentState,present};
