'use strict';
const {hostUiText: uiText} = require("../localization.cjs");
const {canonical}=require('./store.cjs');
const {hash}=require('../shared-state.cjs');
const marker='pkmSuiteTransport';
const retired=canonical({kind:'pkm-suite-settings-retired',transport:1});
// Each property is an opaque complete snapshot. Sync can overlay top-level
// properties without separating a payload from its checksum.
const slot=/^pkmSuiteDevice:[-a-zA-Z0-9_]{1,128}:[0-9a-f]{64}$/;
const hasTransport=value=>value?.[marker]===1;
function parse(raw){try{return JSON.parse(raw);}catch{return null;}}
async function readFile(adapter,path){return await adapter.exists(path)?adapter.read(path):null;}

function syncFile({app,base,key,deviceId,io,replace,validateLegacy}){
 const adapter=app.vault.adapter,target=base+'/data.json',legacy=base+'/settings.json',slotPrefix='pkmSuiteDevice:'+deviceId+':';
 const activatedKey=key+':transport',local=()=>app.loadLocalStorage(activatedKey)===true;
 let store,observed,lastRaw,lastCombined;
 async function checkedSlot(name,raw){
  const incoming=await store._decode(raw);
  if(!name.endsWith(':'+incoming.checksum))throw Error(uiText("ui.pkm-device-status-does-not-match-its-file-key"));
  return incoming;
 }
 async function combined(value){
  let snapshot=null;
  for(const [name,raw] of Object.entries(value).sort()){
   if(!slot.test(name))continue;
   const incoming=await checkedSlot(name,raw);
   snapshot=snapshot?await store._merge(snapshot,incoming):incoming;
  }
  if(!snapshot)throw Error(uiText("ui.the-common-pkm-file-does-not-yet-contain-a"));
  return snapshot;
 }
 async function archive(oldRaw,legacyRaw){
  const record={kind:'pkm-suite-transport',data:oldRaw,settings:legacyRaw};
  const dir=app.vault.configDir+'/pkm-suite-backups',path=dir+'/transport-before-'+await hash(record)+'.json',text=canonical(record);
  if(!await adapter.exists(dir)){try{await adapter.mkdir(dir);}catch(error){if(!await adapter.exists(dir))throw error;}}
  const previous=await readFile(adapter,path);
  if(previous===null)await adapter.write(path,text);
  if(await adapter.read(path)!==text)throw Error(uiText("ui.pkm-transport-security-does-not-match-the-template"));
 }
 async function retire(raw,expected){
  const guard=async()=>{
   if(await readFile(adapter,target)!==expected||await readFile(adapter,legacy)!==raw)throw Error(uiText("ui.pkm-age-has-changed-during-the-changeover"));
  };
  await replace({path:legacy,text:retired,guard});
  if(await readFile(adapter,legacy)!==retired)throw Error(uiText("ui.pkm-old-age-could-not-be-decommissioned"));
 }
 async function publish(raw,expected,legacyRaw,{initial=false,repair=false}={}){
  const value=initial?{[marker]:1}:parse(expected);
  if(!initial&&!repair&&!hasTransport(value)&&expected!==null)throw Error(uiText("ui.the-existing-data-json-has-no-valid-pkm-transport"));
  const next=hasTransport(value)?{...value}:{[marker]:1};
  if(repair)for(const [name,incoming] of Object.entries(next)){
   if(slot.test(name))try{await checkedSlot(name,incoming);}catch{delete next[name];}
  }
  const revision=(await store._decode(raw)).checksum;
  // A stale copy must never overwrite a newer slot during a JSON overlay.
  for(const name of Object.keys(next))if(slot.test(name)&&name.startsWith(slotPrefix))delete next[name];
  next[slotPrefix+revision]=raw;
  const guard=async()=>{
   if(await readFile(adapter,target)!==expected||await readFile(adapter,legacy)!==legacyRaw)throw Error(uiText("ui.pkm-settings-have-changed-during-preparation"));
  };
  await guard();
  await replace({path:target,text:canonical(next),guard});
 }
 return {
  bind(value){store=value;},
  io:{...io,async read(){
   const raw=await readFile(adapter,target),value=parse(raw),old=await readFile(adapter,legacy);
   observed={raw,old};
   if(hasTransport(value)){
    let result;
    try{result=lastRaw===raw?lastCombined:await combined(value);}
    catch{return raw;}
    store._assertMode(result.payload.settings);
    if(old!==null&&old!==retired){
     const legacySnapshot=await store._decode(old);
     const merged=await store._merge(result,legacySnapshot);
     await archive(raw,old);
     if(merged.checksum!==result.checksum){
      await publish(canonical(merged),raw,old);
      const incoming=await readFile(adapter,target);observed={raw:incoming,old};
      result=await combined(parse(incoming));
      if((await store._merge(result,legacySnapshot)).checksum!==result.checksum)throw Error(uiText("ui.an-older-pkm-stand-is-waiting-for-takeover"));
     }
     await retire(old,observed.raw);
     observed.old=retired;
    }
    lastRaw=observed.raw;lastCombined=result;
    if(!local())await app.saveLocalStorage(activatedKey,true);
    return canonical(result);
   }
   if(local()){
    if(raw===null)return null;
    return raw;
   }
   if(old===null||old===retired)return null;
   const snapshot=await store._decode(old);
   store._assertMode(snapshot.payload.settings);
   if(raw!==null)validateLegacy(value);
   await archive(raw,old);
   await publish(canonical(snapshot),raw,old,{initial:true});
   const received=await readFile(adapter,target);
   const verified=await combined(parse(received));
   if((await store._merge(verified,snapshot)).checksum!==verified.checksum)throw Error(uiText("ui.the-transferred-pkm-status-could-not-be-confirmed"));
   await retire(old,received);
   observed={raw:received,old:retired};
   await app.saveLocalStorage(activatedKey,true);
   return canonical(verified);
  },async replace({repair=false}={}){
   const raw=await io.readStaged();
   if(!observed||!raw)throw Error(uiText("ui.local-pkm-setup-is-missing"));
   await publish(raw,observed.raw,observed.old,{repair:repair&&(local()||hasTransport(parse(observed.raw)))});
  }},
 };
}
module.exports={syncFile,hasTransport,parse,readFile};
