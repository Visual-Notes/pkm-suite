'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const {canonical,units,assemble,hash,compose}=require('./shared-state.cjs');
const copy=v=>JSON.parse(JSON.stringify(v)),same=(a,b)=>canonical(a)===canonical(b),idPattern=/^[0-9a-f]{64}$/;
const compare=(a,b)=>a.time-b.time||a.author.localeCompare(b.author);
const option=(cells,key)=>{const c=cells.get(key);return c?{exists:c.exists,value:c.value}:{exists:false,value:null};};
const optionLabel=(key,current,options)=>{const [type,...path]=JSON.parse(key),value=[current,...options].find(v=>v.exists&&v.value?.name)?.value;return type==='entity'?(path[1]==='visual-navigator'?uiText("ui.collection-group"):uiText("ui.category-category"))+(value?.name||path.at(-1))+'“':type==='order'?'Reihenfolge: '+path.slice(1).join(' / '):path.slice(1).join(' / ');};
async function inspectLegacy(current,paths,baseline,cells,archives=[]){
 const h=current.h,a=current.s.adapter,known=new Set(baseline.legacyIds),report={files:{},settled:{},differences:[],issues:[]},covered=new Map();
 const late=paths.filter(p=>/\/state-[0-9a-f]{64}\.json$/.test(p)&&!known.has(p.slice(-69,-5)));
 if(!late.length&&!archives.length)return report;
 for(const id of archives){
  try{const archive=JSON.parse(await a.read(current.s.configDir+'/pkm-suite-backups/legacy-settings-'+id+'.json'));
   if(await hash(archive)!==id||archive.schemaVersion!==1||archive.kind!=='suite-legacy-resolution'||archive.baseline!==baseline.id||!archive.files||typeof archive.files!=='object'||Array.isArray(archive.files))continue;
   h.validate(archive.root);h.validate(archive.selected);
   for(const [path,text]of Object.entries(archive.files))if(path.startsWith(h.dir+'/')&&/^state-[0-9a-f]{64}\.json$/.test(path.slice(h.dir.length+1))&&typeof text==='string'){if(!covered.has(path))covered.set(path,new Set());covered.get(path).add(text);}
  }catch{/* A decision is effective only after its matching full archive arrives. */}
 }
 const pending={};for(const p of paths.filter(p=>/\/state-[0-9a-f]{64}\.json$/.test(p))){const raw=await a.read(p);report.files[p]=raw;if(covered.get(p)?.has(raw))report.settled[p]=raw;else if(late.includes(p))pending[p]=raw;}
 const settledKnown=new Set();for(const [path,texts]of covered)for(const text of texts){try{const r=JSON.parse(text),id=path.slice(-69,-5);if(r.format===2&&['base','change'].includes(r.kind)&&Array.isArray(r.parents)&&await hash(r)===id)settledKnown.add(id);}catch{}}
 const records=new Map(),ancestors=new Map(),writers=new Map();
 try{
  for(const [path,raw]of Object.entries(pending)){
   let r;try{r=JSON.parse(raw);}catch{throw Error(uiText("ui.an-additional-settings-file-is-not-readable-its-original"));}
   const id=path.slice(-69,-5);
   if(r.format!==2||!['base','change'].includes(r.kind)||!Array.isArray(r.parents)||r.parents.some(p=>!idPattern.test(p))||new Set(r.parents).size!==r.parents.length||r.kind==='base'&&r.parents.length||r.kind==='change'&&!r.parents.length||await hash(r)!==id)throw Error(uiText("ui.an-additional-settings-file-does-not-pass-the-completeness"));
   let changes;
   if(r.kind==='base'){h.validate(r.state);changes=[...units(r.state)].map(([k,value])=>[k,{exists:true,value}]);}
   else if(Array.isArray(r.changes))changes=r.changes;else throw Error(uiText("ui.an-additional-file-does-not-contain-any-auditable-changes"));
   const seen=new Set();for(const entry of changes){
    if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'||seen.has(entry[0]))throw Error(uiText("ui.an-additional-file-contains-invalid-setting-values"));seen.add(entry[0]);
    let key;try{key=JSON.parse(entry[0]);}catch{throw Error(uiText("ui.an-adjustment-path-is-invalid"));}const value=entry[1];
    if(!Array.isArray(key)||!['field','entity','order'].includes(key[0])||key.length<2||key.length>20||key.some(p=>typeof p!=='string')||!value||typeof value.exists!=='boolean'||value.exists&&!Object.hasOwn(value,'value'))throw Error(uiText("ui.a-setting-value-is-invalid"));
    if(!writers.has(entry[0]))writers.set(entry[0],[]);writers.get(entry[0]).push({id,value:{exists:value.exists,value:value.exists?value.value:null}});
   }
   if(Object.hasOwn(r,'editedAt')&&(!Number.isSafeInteger(r.editedAt)||r.editedAt<1)||Object.hasOwn(r,'editedKeys')&&(!Array.isArray(r.editedKeys)||r.editedKeys.some(k=>typeof k!=='string')||new Set(r.editedKeys).size!==r.editedKeys.length))throw Error(uiText("ui.an-additional-file-contains-an-invalid-processing-time"));
   records.set(id,r);
  }
  const visit=(id,visiting=new Set())=>{
   // A previously settled ancestor's bytes remain in a verified full archive.
   if(known.has(id))return new Set();if(ancestors.has(id))return ancestors.get(id);
   if(!records.has(id)){if(settledKnown.has(id))return new Set();throw Error(uiText("ui.a-predecessor-of-the-additional-recruitments-is-missing-so"));}
   if(visiting.has(id))throw Error(uiText("ui.the-additional-files-contain-an-invalid-change-sequence"));
   const next=new Set(visiting);next.add(id);const all=new Set([id]);for(const p of records.get(id).parents)for(const ancestor of visit(p,next))all.add(ancestor);ancestors.set(id,all);return all;
  };
  for(const id of records.keys())visit(id);
  for(const [key,edits]of writers){
   const last=edits.filter(edit=>!edits.some(other=>other.id!==edit.id&&ancestors.get(other.id).has(edit.id))),value=option(cells,key),options=[];
   for(const edit of last){const r=records.get(edit.id),cell=cells.get(key);if(same(edit.value,value)||cell&&Number.isSafeInteger(r.editedAt)&&r.editedKeys?.includes(key)&&compare({time:r.editedAt,author:edit.id},cell)<0)continue;if(!options.some(o=>same(o,edit.value)))options.push(edit.value);}
   if(options.length)report.differences.push({key,label:optionLabel(key,value,options),current:value,options});
  }
 }catch(error){report.differences=[];report.issues.push(error.message);}
 return report;
}
class LegacyResolution{
 constructor(storage){this.s=storage;this.current=storage.shared.current;this.proofs=new WeakMap();}
 async preview(){
  const r=await this.current.read({legacyPreview:true});if(r.conflicts.length)throw Error(uiText("ui.please-first-clarify-the-structural-conflict-of-current-attitudes"));
  const report=this.current.latest.legacyReport,p={root:copy(r.root),differences:copy(report.differences),issues:copy(report.issues),count:Object.keys(report.files).length};
  this.proofs.set(p,{signature:canonical(p),r,files:copy(report.files),baseline:this.current.latest.baseline.id});return p;
 }
 apply(preview,choices={}){const job=this.s.queue.catch(()=>{}).then(()=>this.applyNow(preview,choices));this.s.queue=job;return job;}
 async applyNow(preview,choices){
  if(this.s.locked)throw Error(uiText("ui.during-the-update-no-settings-matching-is-possible"));const proof=this.proofs.get(preview);
  if(!proof||proof.signature!==canonical(preview))throw Error(uiText("ui.the-preview-is-invalid-or-has-been-modified"));
  const guard=async()=>{const now=await this.current.read({legacyPreview:true});if(now.conflicts.length||now.token!==proof.r.token||this.current.latest.baseline.id!==proof.baseline||!same(this.current.latest.legacyReport.files,proof.files))throw Error(uiText("ui.since-the-preview-more-settings-have-arrived-so-please"));return now;};
  await guard();if(!preview.count)throw Error(uiText("ui.there-are-no-additional-files-anymore"));
  const map=units(preview.root),allowed=new Set(preview.differences.map(c=>c.key));for(const key of Object.keys(choices))if(!allowed.has(key))throw Error(uiText("ui.unknown-choice"));
  for(const c of preview.differences){if(!Object.hasOwn(choices,c.key))continue;const index=choices[c.key];if(!Number.isInteger(index)||!c.options[index])throw Error(uiText("ui.invalid-selection"));const value=c.options[index];if(value.exists)map.set(c.key,copy(value.value));else map.delete(c.key);}
  const selected=assemble(map);this.current.h.validate(selected);if(preview.root.modules['category-manager']?.identityMode==='names-v1'&&selected.modules['category-manager']?.identityMode!=='names-v1')throw Error(uiText("ui.the-name-model-must-not-be-replaced"));
  const archive={schemaVersion:1,kind:'suite-legacy-resolution',baseline:proof.baseline,createdAt:new Date().toISOString(),root:copy(preview.root),selected:copy(selected),files:proof.files},id=await hash(archive),dir=this.s.configDir+'/pkm-suite-backups',path=dir+'/legacy-settings-'+id+'.json';
  await this.current.h.ensureDir(dir);await this.current.h.writeNewVerified(path,canonical(archive));const r=await guard();
  const result=await this.current.append(selected,r,preview.differences.map(c=>c.key),{archives:[id],files:proof.files});this.s.data=compose(result,this.current.h.local);this.s.cachedRead=false;this.s.readOnlyReason=null;this.s.conflict=null;this.s.conflictBackups.clear();await this.current.h.rememberVerified({root:result,conflicts:[]});this.proofs.delete(preview);
  let removed=0;const retained=[];for(const [original,text]of Object.entries(proof.files)){try{if(!await this.s.adapter.exists(original))continue;if(await this.s.adapter.read(original)!==text){retained.push(original);continue;}await this.s.adapter.remove(original);if(await this.s.adapter.exists(original))retained.push(original);else removed++;}catch{retained.push(original);}}
  return{archive:path,removed,retained};
 }
}
module.exports={inspectLegacy,LegacyResolution};
