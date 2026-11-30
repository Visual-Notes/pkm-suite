'use strict';
const {hostUiText: uiText} = require("../localization.cjs");
const {canonical}=require('./store.cjs');
const copy=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const same=(a,b)=>canonical(a)===canonical(b);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

// Compatibility boundary for existing modules: cached full-module writes become
// explicit deltas. Function-based transactions still run against the fresh root.
class SettingsBridge {
 constructor({store,codec,initialSettings=null,onCommit=null}){
  if(!store||!codec||['units','assemble','split','compose'].some(key=>typeof codec[key]!=='function')||!codec.LOCAL)throw Error('Invalid bridge options');
  Object.assign(this,{store,codec,initialSettings:copy(initialSettings),onCommit});
  this.data=null;this.observed={};this.committedObserved={};this.queue=Promise.resolve();this.pending=0;this.epoch=0;this.closed=false;this.locked=false;this.conflict=null;this.cachedRead=false;this.callbackIssue=null;this.tokens={};this.closing=false;this.uiIssue=null;
 }
 _local(root){const result={};for(const [id,fields]of Object.entries(this.codec.LOCAL)){if(!object(root?.modules?.[id]))continue;const values={};for(const field of fields)if(Object.hasOwn(root.modules[id],field))values[field]=copy(root.modules[id][field]);result[id]=values;}return result;}
 _compose(){const root=this.store.getSettings();return root?this.codec.compose(root,{device:this.store.getUi().device||{}}):null;}
 async open(){
  if(this.closed)throw Error('Settings bridge is closed');
  if(this.initialSettings){const ui=this.store.getUi();ui.device||={};let changed=false;for(const [id,fields]of Object.entries(this._local(this.initialSettings))){const target=ui.device[id]||={};for(const [field,value]of Object.entries(fields))if(!Object.hasOwn(target,field)){target[field]=copy(value);changed=true;}}if(changed)try{await this.store.setUi(ui);}catch(error){this.uiIssue=error.message;}}
  this.data=this._compose();if(!this.data)throw Error('No verified settings available');
  this.acceptPresentation(this.data);return this;
 }
 acceptPresentation(root){
  if(this.pending)throw Error('Settings presentation must wait for queued writes');
  this.data=copy(root);this.observed=copy(root.modules);this.committedObserved=copy(root.modules);
 }
 readModule(id){if(!this.data||!Object.hasOwn(this.data.modules,id))throw Error('Unknown settings module');const value=copy(this.data.modules[id]);if(!this.pending){this.observed[id]=copy(value);this.committedObserved[id]=copy(value);}return value;}
 assertWritable(queued=false){if(this.closed||this.closing&&!queued)throw Error('Settings bridge is closed');if(this.locked)throw Error('Settings are locked during an update');if(!this.store.getSettings())throw Error('No verified settings available');if(this.store.status().readOnly)throw Error(uiText("ui.the-settings-file-is-still-being-transferred"));}
 async assertCurrent(){this.assertWritable();await this.store.refresh();return this.store.getSettings();}
 _job(fn){
  try{this.assertWritable();}catch(error){return Promise.reject(error);}
  const epoch=this.epoch;this.pending++;
  const result=this.queue.catch(()=>{}).then(async()=>{
   if(epoch!==this.epoch)throw Error('A previous settings save failed; retry the complete unsaved input');
   try{this.assertWritable(true);return await fn();}
   catch(error){this.epoch++;this.observed=copy(this.committedObserved);throw error;}
  }).finally(()=>{this.pending--;});
  this.queue=result;return result;
 }
 _committed(){
  try{const result=this.onCommit?.();result?.catch?.(error=>{this.callbackIssue=error.message;});}catch(error){this.callbackIssue=error.message;}
  return this.store.status();
 }
 writeModule(id,value){
  try{this.assertWritable();}catch(error){return Promise.reject(error);}
  if(!Object.hasOwn(this.data.modules,id)||!object(value))return Promise.reject(Error('Invalid module settings'));
  const saved=copy(value),before=copy(this.observed[id]??this.data.modules[id]);
  const priorRoot=copy(this.data),nextRoot=copy(this.data);priorRoot.modules[id]=before;nextRoot.modules[id]=saved;
  const oldMap=this.codec.units(this.codec.split(priorRoot,{device:{}})),newMap=this.codec.units(this.codec.split(nextRoot,{device:{}}));
  const changes=[];for(const key of new Set([...oldMap.keys(),...newMap.keys()]))if(oldMap.has(key)!==newMap.has(key)||!same(oldMap.get(key),newMap.get(key)))changes.push([key,newMap.has(key),copy(newMap.get(key))]);
  const oldLocal=this._local(priorRoot)[id]||{},newLocal=this._local(nextRoot)[id]||{};
  this.observed[id]=copy(saved);this.tokens[id]=(this.tokens[id]||0)+1;
  return this._job(async()=>{
   if(!same(oldLocal,newLocal)){const ui=this.store.getUi();ui.device||={};ui.device[id]=copy(newLocal);await this.store.setUi(ui);}
   await this.store.edit(draft=>{
    const map=this.codec.units(draft);for(const [key,exists,current]of changes){if(exists)map.set(key,copy(current));else map.delete(key);}
    const next=this.codec.assemble(map);for(const key of Object.keys(draft))delete draft[key];Object.assign(draft,next);
   });
   this.data.modules[id]=copy(saved);this.committedObserved[id]=copy(saved);return this._committed();
  });
 }
 enqueue(change){
  const tokens={...this.tokens};
  return this._job(async()=>{
   let changes=[];
   await this.store.edit(draft=>{
    const full=this.codec.compose(draft,{device:this.store.getUi().device||{}}),beforeLocal=this._local(full),before=this.codec.units(this.codec.split(full,{device:{}}));
    const result=change(full);if(result?.then){result.catch?.(()=>{});throw Error('Settings transaction must be synchronous');}
    if(!same(beforeLocal,this._local(full)))throw Error('Use module writes for local presentation changes');
    const shared=this.codec.split(full,{device:{}}),after=this.codec.units(shared);
    changes=[...new Set([...before.keys(),...after.keys()])].filter(key=>before.has(key)!==after.has(key)||!same(before.get(key),after.get(key)));
    for(const key of Object.keys(draft))delete draft[key];Object.assign(draft,shared);
   });
   // Keep the presentation model separate from values not yet delivered to UI.
   const map=this.codec.units(this.codec.split(this.data,{device:{}})),current=this.codec.units(this.store.getSettings()),touched=new Set();
   for(const key of changes){if(current.has(key))map.set(key,copy(current.get(key)));else map.delete(key);const path=JSON.parse(key);if(path[1]==='modules')touched.add(path[2]);}
   this.data=this.codec.compose(this.codec.assemble(map),{device:this.store.getUi().device||{}});
   for(const id of touched){const value=this.data.modules[id];this.committedObserved[id]=copy(value);if((this.tokens[id]||0)===(tokens[id]||0))this.observed[id]=copy(value);}
   return this._committed();
  });
 }
 async readDisk(){await this.store.refresh();return canonical(this.store.getSettings());}
 async checkDisk(){return this.readDisk();}
 snapshotForBackup(){return this._compose();}
 async archiveCurrent(raw,root){
  const {hash}=require('../shared-state.cjs'),a=this.adapter,dir=this.configDir+'/pkm-suite-backups';
  const archive={schemaVersion:1,kind:'suite-settings-repair',createdAt:new Date().toISOString(),root:copy(root),raw};
  const text=canonical(archive),path=dir+'/repair-before-'+await hash(archive)+'.json';if(!await a.exists(dir))await a.mkdir(dir);
  if(await a.exists(path)){if(await a.read(path)!==text)throw Error(uiText("ui.existing-safeguards-do-not-match"));}
  else{await a.write(path,text);if(await a.read(path)!==text)throw Error(uiText("ui.the-fuse-before-the-restoration-could-not-be-tested"));}
  return path;
 }
 async repairCurrent(){
  const snapshot=this.store.recoverySnapshot();if(!snapshot)throw Error(uiText("ui.no-verified-local-backup-available-please-select-a-settings"));
  const raw=await this.store.io.read(),archive=await this.archiveCurrent(raw,snapshot.payload.settings);
  await this.store.repair(raw,snapshot.checksum);this._committed();return{archive};
 }
 async restoreSettings(root,expectedRaw){
  if(await this.readDisk()!==expectedRaw)throw Error(uiText("ui.settings-changed-since-the-preview-please-check-again"));
  const raw=await this.store.io.read();await this.archiveCurrent(raw,this.snapshotForBackup());
  await this.store.restoreFromBackup(root,raw);return this._committed();
 }
 calendar(enabled){return this.enqueue(next=>{next.preferences.calendarEnabled=enabled===true;});}
 async flush(){await this.queue;}
 async close(){this.closing=true;await this.queue.catch(()=>{});this.closed=true;}
}
module.exports={SettingsBridge};
