'use strict';
const {SharedHistory,split}=require('./shared-state.cjs');
const sharedDefaults=require('./shared-defaults.cjs');
const IDS=['category-manager','line-margin-selector','vault-tree-navigator','visual-navigator','event-calendar'];
const clone=value=>JSON.parse(JSON.stringify(value));
// Formatting changes are harmless; array order and every stored value matter.
const fingerprint=value=>JSON.stringify(value,(_key,item)=>object(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
function object(value){return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function validateRoot(value,validators={}){
 if(!object(value)||value.schemaVersion!==1||!object(value.modules)||!object(value.preferences)||typeof value.preferences.calendarEnabled!=='boolean'||!object(value.migration))throw Error('Unbekanntes oder beschädigtes PKM-Speicherformat. Originaldatei bleibt erhalten.');
 sharedDefaults.validate(value.preferences.sharedDefaults);
 for(const id of IDS){if(!Object.hasOwn(value.modules,id))throw Error('Fehlender Modulbereich: '+id);if(value.modules[id]!==null){if(!object(value.modules[id]))throw Error('Ungültige Modulkonfiguration: '+id);validators[id]?.(value.modules[id]);}}
 return value;
}
class SuiteStorage{
 constructor(adapter,configDir,pluginDir,validators={},options={}){this.adapter=adapter;this.configDir=configDir;this.base=pluginDir;this.path=pluginDir+'/data.json';this.validators=validators;this.queue=Promise.resolve();this.data=null;this.conflict=null;this.conflictBackups=new Map();this.backupFailures=[];if(options.sharedHistory)this.shared=new SharedHistory(this,options,value=>validateRoot(value,this.validators));}
 async open({requireExisting=false}={}){
  if(this.shared){try{if(await this.shared.openExisting())return{imported:false,sources:this.data.migration.sources||[]};}catch(error){if(this.data||!await this.shared.useReadingCopy(error))throw error;return{imported:false,cached:true,sources:this.data.migration.sources||[]};}}
  if(await this.adapter.exists(this.path)){const text=await this.adapter.read(this.path);let parsed;try{parsed=JSON.parse(text);}catch{throw Error('PKM data.json ist beschädigt. Keine leere Ersatzkonfiguration gespeichert. Sicherung und Original bleiben erhalten.');}this.data=clone(validateRoot(parsed,this.validators));if(this.shared)await this.shared.initialize(this.data);return{imported:false,sources:this.data.migration.sources||[]};}
  if(requireExisting||await this.adapter.exists(this.base+'/data.previous.json'))throw Error('Die PKM-Einstellungen fehlen. Die Suite wurde zum Schutz deiner Daten nicht neu eingerichtet. Bitte die Synchronisation abschließen oder die Sicherung prüfen.');
  const modules={},sources=[],originals={};
  for(const id of IDS){const path=this.configDir+'/plugins/'+id+'/data.json';modules[id]=null;if(!await this.adapter.exists(path))continue;const text=await this.adapter.read(path);let parsed;try{parsed=JSON.parse(text);}catch{throw Error('Bestehende Einstellungen nicht lesbar: '+id+'. Keine Übernahme durchgeführt.');}if(!object(parsed))throw Error('Bestehende Einstellungen ungültig: '+id);this.validators[id]?.(parsed);modules[id]=clone(parsed);originals[id]=text;sources.push({id,path,characters:text.length});}
  const next={schemaVersion:1,modules,preferences:{calendarEnabled:!sources.length||modules['event-calendar']!==null,...(!sources.length?{sharedDefaults:{template:sharedDefaults.STANDARD_TEMPLATE_PATH}}:{})},migration:{createdAt:new Date().toISOString(),sources,backupPath:null}};
  validateRoot(next,this.validators);
  if(sources.length){const backup=this.base+'/legacy-import-backup.json',text=JSON.stringify({schemaVersion:1,originals},null,2);if(await this.adapter.exists(backup)){if(await this.adapter.read(backup)!==text)throw Error('Vorhandene Übernahmesicherung weicht ab. Keine Datei überschrieben.');}else{await this.adapter.write(backup,text);if(await this.adapter.read(backup)!==text)throw Error('Übernahmesicherung konnte nicht geprüft werden.');}next.migration.backupPath=backup;}
  await this.commit(next);if(this.shared)await this.shared.initialize(this.data);return{imported:true,sources};
 }
 assertWritable(){
  if(this.cachedRead)throw Error('Die gemeinsamen PKM-Einstellungen können noch nicht gespeichert werden. '+this.readOnlyReason);
  if(this.conflict)throw Error(this.conflictMessage());
  if(this.locked)throw Error('Während des Suite-Updates werden keine Einstellungen gespeichert.');
 }
 conflictMessage(){return (this.shared?.lastReview?.conflicts?.length?'Die PKM-Einstellungen widersprechen sich. Bitte „Änderungen vergleichen“ öffnen und die gewünschten Einstellungen auswählen.':'Aktualisierte PKM-Einstellungen sind verfügbar. Bitte nach abgeschlossener Synchronisation „Änderungen ansehen“ öffnen und die Einstellungen laden.')+(this.conflict?.backupError?' Sicherung fehlgeschlagen: '+this.conflict.backupError:'');}
 async readDisk(){if(this.shared?.active)return this.shared.incoming();return await this.adapter.exists(this.path)?await this.adapter.read(this.path):null;}
 async validateIncoming(){const raw=await this.readDisk();if(raw===null)throw Error('Die eingegangenen Einstellungen fehlen noch. Bitte die Synchronisation abschließen und erneut versuchen.');let parsed;try{parsed=JSON.parse(raw);}catch{throw Error('Die eingegangenen Einstellungen sind noch unvollständig oder beschädigt. Es wurde nichts übernommen. Bitte die Synchronisation prüfen.');}validateRoot(parsed,this.validators);if(this.data?.modules?.['category-manager']?.identityMode==='names-v1'&&parsed.modules['category-manager']?.identityMode!=='names-v1')throw Error('Der eingegangene Stand verwendet das alte ID-Modell. Das aktive Namensmodell wird nicht dadurch ersetzt. Bitte PKM-Einstellungen vergleichen / wiederherstellen.');return raw;}
 async retryConflictBackups(){
  if(!this.conflict)return;
  const failures=this.backupFailures.splice(0);this.conflict.backupError=null;
  for(const item of failures){this.conflictBackups.delete(fingerprint(item.pending));try{await this.blockExternal(item.incomingRaw,item.pending);}catch{/* blockExternal always rejects after safeguarding */}}
  if(this.conflict.backupError)throw Error('Die Sicherung konnte noch nicht erstellt werden. Bitte den Speicherplatz prüfen und erneut versuchen. '+this.conflict.backupError);
 }
 async blockExternal(incomingRaw,pending=null){
  const first=!this.conflict;
  if(first)this.conflict={incomingRaw,backupPath:null,backupError:null};
  if(pending&&fingerprint(split(pending,{device:{}}))!==fingerprint(split(this.data,{device:{}})))this.conflict.localPending=true;
  // Keep each distinct rejected intent, including queued module saves. Unique
  // filenames avoid one device's recovery copy replacing another device's.
  const key=fingerprint(pending);
  if(!this.conflictBackups.has(key)){
   const save=(async()=>{
    const path=this.base+'/sync-conflict-'+Date.now()+'-'+Math.random().toString(36).slice(2,12)+'.json';
    const text=JSON.stringify({schemaVersion:1,kind:'suite-sync-conflict',createdAt:new Date().toISOString(),loaded:this.data,pending,incomingRaw},null,2);
    try{if(await this.adapter.exists(path))throw Error('Sicherungsname bereits vorhanden');await this.adapter.write(path,text);if(await this.adapter.read(path)!==text)throw Error('Sicherung nicht verifiziert');this.conflict.backupPath=path;}
    catch(error){this.conflict.backupError=error.message;this.backupFailures.push({incomingRaw,pending:clone(pending)});}
   })();
   this.conflictBackups.set(key,save);
  }
  await this.conflictBackups.get(key);
  if(first)try{this.onConflict?.(this.conflict);}catch(error){console.error('[PKM Suite] Sync-Hinweis',error);}
  throw Error(this.conflictMessage());
 }
 async checkDisk(pending=null){
  if(this.shared?.active)return this.shared.check(pending);
  if(this.conflict)return this.blockExternal(this.conflict.incomingRaw,pending);
  let raw;
  try{raw=await this.readDisk();}
  catch(error){return this.blockExternal('Datei nicht lesbar: '+error.message,pending);}
  let matches=raw===null&&this.data===null;
  if(raw!==null&&this.data!==null)try{matches=fingerprint(JSON.parse(raw))===fingerprint(this.data);}catch{/* partial external JSON is never replaced */}
  if(!matches)return this.blockExternal(raw,pending);
  return raw;
 }
 assertCurrent(){const operation=this.queue.catch(()=>{}).then(()=>this.checkDisk());this.queue=operation;return operation;}
 async commit(next){
  validateRoot(next,this.validators);if(this.shared?.active)return this.shared.commit(next);
  // A no-op must still notice foreign settings, but creates neither another
  // recovery intent nor a new main/previous file for sync clients to upload.
  if(this.data!==null&&fingerprint(next)===fingerprint(this.data)){await this.checkDisk();return;}
  const text=JSON.stringify(next,null,2),before=await this.checkDisk(next),exists=before!==null;
  if(exists){await this.adapter.write(this.base+'/data.previous.json',before);if(await this.adapter.read(this.base+'/data.previous.json')!==before)throw Error('PKM-Sicherung konnte nicht verifiziert werden.');}
  await this.checkDisk(next);
  try{await this.adapter.write(this.path,text);const after=await this.readDisk();if(after!==text)return await this.blockExternal(after,next);}
  catch(error){
   if(this.conflict)throw error;
   const after=await this.readDisk();
   // Roll back only our own complete write or its known truncated prefix.
   // An incoming valid/damaged foreign version must never be rolled back.
   if(after===before)throw error;
   let truncated=false;try{JSON.parse(after);}catch{truncated=typeof after==='string'&&text.startsWith(after);}
   if(after!==text&&!truncated)return this.blockExternal(after,next);
   try{if(await this.readDisk()!==after)return this.blockExternal(await this.readDisk(),next);if(exists){await this.adapter.write(this.path,before);if(await this.readDisk()!==before)return this.blockExternal(await this.readDisk(),next);}else await this.adapter.remove(this.path);}
   catch(restore){if(this.conflict)throw restore;await this.blockExternal(await this.readDisk(),next);}
   throw error;
  }
  this.data=clone(next);
 }
 enqueue(change){if(this.locked)return Promise.reject(Error('Während des Suite-Updates werden keine Einstellungen gespeichert.'));const operation=this.queue.catch(()=>{}).then(async()=>{if(!this.data)throw Error('PKM-Speicher nicht geöffnet.');const next=clone(this.data);change(next);await this.commit(next);});this.queue=operation;return operation;}
 readModule(id){if(!IDS.includes(id))throw Error('Unbekanntes Modul');return clone(this.data.modules[id]);}
 writeModule(id,value){if(!IDS.includes(id)||!object(value))return Promise.reject(Error('Ungültige Moduleinstellungen'));const saved=clone(value);return this.enqueue(next=>{next.modules[id]=saved;});}
 calendar(enabled){return this.enqueue(next=>{next.preferences.calendarEnabled=enabled===true;});}
 async flush(){await this.queue;}
}
module.exports={SuiteStorage,validateRoot,IDS,clone};
