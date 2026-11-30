'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const {validateRoot,IDS,clone}=require('./storage.cjs');
const {hash}=require('./shared-state.cjs');
const {translate}=require('./localization.cjs');
const mode=root=>root?.modules?.[IDS[0]]?.identityMode||'legacy';
const summary=root=>({mode:mode(root),categories:root?.modules?.[IDS[0]]?.categories?.length||0,collections:root?.modules?.[IDS[3]]?.containers?.filter(x=>x.kind==='collection').length||0});
class SettingsBackups{
 constructor(storage){this.storage=storage;this.dir=storage.configDir+'/pkm-suite-backups';}
 async create(){
  const s=this.storage,job=async()=>{
   s.assertWritable();await s.checkDisk();const root=clone(validateRoot(s.snapshotForBackup?.()||s.data,s.validators));
   if(!await s.adapter.exists(this.dir))await s.adapter.mkdir(this.dir);
   const createdAt=new Date().toISOString(),path=this.dir+'/settings-'+Date.now()+'-'+Math.random().toString(36).slice(2)+'.json';
   const text=JSON.stringify({schemaVersion:1,kind:'suite-settings-backup',createdAt,root},null,2);
   if(await s.adapter.exists(path))throw Error(uiText("ui.backup-name-already-exists-no-file-overwritten"));
   await s.adapter.write(path,text);if(await s.adapter.read(path)!==text)throw Error(uiText("ui.the-hiring-assurance-could-not-be-fully-checked"));
   return{path,createdAt};
  };
  const pending=s.queue.catch(()=>{}).then(job);s.queue=pending;return pending;
 }
 async list(){
  const s=this.storage;if(!await s.adapter.exists(this.dir))return[];const result=[];
  for(const path of (await s.adapter.list(this.dir)).files.filter(p=>/^(?:settings-\d+-[a-z0-9]+|(?:history-before|legacy-settings|backend-before|repair-before)-[0-9a-f]{64})\.json$/.test(p.slice(this.dir.length+1))).sort().reverse()){
   try{const value=JSON.parse(await s.adapter.read(path));if(value.schemaVersion!==1||!['suite-settings-backup','suite-history-before-compaction','suite-legacy-resolution','suite-backend-migration','suite-settings-repair'].includes(value.kind)||value.kind==='suite-settings-backup'&&typeof value.createdAt!=='string')continue;if(['suite-legacy-resolution','suite-backend-migration','suite-settings-repair'].includes(value.kind)&&await hash(value)!==path.slice(-69,-5))continue;validateRoot(value.root,s.validators);result.push({root:value.root,source:path,date:value.createdAt||''});}catch{/* A partial or foreign file is never offered as a settings backup. */}
  }
  return result;
 }
}
class NameRecovery{
 constructor(storage,{settings=false,locale='de'}={}){this.storage=storage;this.settings=settings;this.locale=locale;this.previews=new WeakMap();}
 async preview(){
  const s=this.storage,beforeRaw=await s.readDisk();let incoming=null;try{incoming=validateRoot(JSON.parse(beforeRaw),s.validators);}catch{}
  const roots=[],seen=new Set();
  const add=(root,source,date='')=>{try{validateRoot(root,s.validators);}catch{return;}if(mode(root)!=='names-v1'&&(!this.settings||mode(s.data)==='names-v1'))return;const text=JSON.stringify(root);if(seen.has(text))return;seen.add(text);roots.push({root:clone(root),source,date});};
  if(this.settings)for(const backup of await new SettingsBackups(s).list())add(backup.root,backup.source,backup.date);
  else add(s.data,uiText("ui.still-loaded-on-this-device"));
  if(typeof s.adapter.list==='function'){
   const listing=await s.adapter.list(s.base);
   for(const path of listing.files.filter(p=>p.startsWith(s.base+'/')&&/^sync-conflict-\d+-[a-z0-9]+\.json$/.test(p.slice(s.base.length+1))).sort().reverse()){
    try{const backup=JSON.parse(await s.adapter.read(path));if(backup.kind==='suite-sync-conflict')add(backup.loaded,path,backup.createdAt||'');}catch{}
   }
  }
  const result={loadedMode:mode(s.data),incomingMode:incoming?mode(incoming):'invalid',candidates:roots.map((x,i)=>({key:'candidate-'+i,source:x.source,date:x.date,...summary(x.root)}))};
  this.previews.set(result,{signature:JSON.stringify(result),beforeRaw,roots});return result;
 }
 async apply(preview,key){
  const s=this.storage,t=(key,values)=>translate(this.locale,key,values),job=async()=>{
   const proof=this.previews.get(preview);if(!proof||proof.signature!==JSON.stringify(preview))throw Error(t('restore.stalePreview'));
   const index=preview.candidates.findIndex(x=>x.key===key);if(index<0)throw Error(t('restore.invalidChoice'));
   if(s.locked)throw Error(t('restore.updateInProgress'));
   const guard=async()=>{if(await s.readDisk()!==proof.beforeRaw)throw Error(t('restore.staleFile'));};
   await guard();const root=clone(proof.roots[index].root);validateRoot(root,s.validators);if(mode(root)!=='names-v1'&&(!this.settings||mode(s.data)==='names-v1'))throw Error(t('restore.idModelBlocked'));
   const backup=s.base+'/names-recovery-'+Date.now()+'-'+Math.random().toString(36).slice(2)+'.json',backupText=JSON.stringify({schemaVersion:1,kind:'suite-names-recovery',createdAt:new Date().toISOString(),source:proof.roots[index].source,beforeRaw:proof.beforeRaw,loaded:s.data,restored:root},null,2);
   if(await s.adapter.exists(backup))throw Error(t('restore.backupExists'));await s.adapter.write(backup,backupText);if(await s.adapter.read(backup)!==backupText)throw Error(t('restore.backupUnverified'));
   await guard();if(s.restoreSettings){await s.restoreSettings(root,proof.beforeRaw);this.previews.delete(preview);return{backup};}if(s.shared?.active){await s.shared.restore(root,proof.beforeRaw);this.previews.delete(preview);return{backup};}const text=JSON.stringify(root,null,2);
   try{await s.adapter.write(s.path,text);if(await s.readDisk()!==text)throw Error(t('restore.writeUnverified'));}
   catch(error){const after=await s.readDisk();if(after!==proof.beforeRaw&&(after===text||(typeof after==='string'&&text.startsWith(after)))){if(await s.readDisk()===after){if(proof.beforeRaw===null)await s.adapter.remove(s.path);else await s.adapter.write(s.path,proof.beforeRaw);if(await s.readDisk()!==proof.beforeRaw)throw Error(t('restore.rollbackUnverified',{path:backup}));}}throw Error(t('restore.failedWithBackup',{detail:error.message,path:backup}));}
   // Keep ordinary module saves blocked until the host explicitly reloads.
   s.conflict={incomingRaw:text,backupPath:backup,backupError:null};this.previews.delete(preview);return{backup};
  };
  const pending=s.queue.catch(()=>{}).then(job);s.queue=pending;return pending;
 }
}
module.exports={NameRecovery,SettingsBackups,mode,summary};
