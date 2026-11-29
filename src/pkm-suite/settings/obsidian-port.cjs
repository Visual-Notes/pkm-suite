'use strict';
const {canonical}=require('./store.cjs');
const {hash}=require('../shared-state.cjs');
async function cacheRecords(app,key){const result=[];for(const suffix of [':cache',':cache-mirror'])try{const record=await app.loadLocalStorage(key+suffix);if(record?.format===1&&Number.isSafeInteger(record.revision)&&record.revision>0&&record.checksum===await hash(record.value))result.push({record,suffix});else if(record?.format===2&&typeof record.device==='string')result.push({record:{revision:0,value:record},suffix});}catch{}return result.sort((a,b)=>b.record.revision-a.record.revision);}
async function readLocalCache(app,key){return(await cacheRecords(app,key))[0]?.record.value??null;}

function createObsidianPorts({app,path,key,replace,base='.obsidian/plugins/pkm-suite'}){
 if(!app?.vault?.adapter||typeof app.loadLocalStorage!=='function'||typeof app.saveLocalStorage!=='function'
  ||typeof key!=='string'||!key||typeof path!=='string'||!path.startsWith(base+'/')||!path.endsWith('.json')||path.includes('\\')||path.includes('\0')
  ||path.split('/').some(part=>part==='..'||!part))throw Error('Invalid experimental Obsidian port');
 const a=app.vault.adapter;let mirrorIssue=null;
 const save=async(suffix,value)=>{await app.saveLocalStorage(key+suffix,value);if(canonical(await app.loadLocalStorage(key+suffix))!==canonical(value))throw Error('Local settings save could not be verified');};
 const read=async()=>await a.exists(path)?a.read(path):null;
 return{
  io:{read,stage:text=>save(':stage',{text}),readStaged:async()=>((await app.loadLocalStorage(key+':stage'))?.text??null),
   replace:async()=>{if(typeof replace!=='function')throw Error('Verified file publication is unavailable on this host');const staged=await app.loadLocalStorage(key+':stage');if(typeof staged?.text!=='string')throw Error('Local preparation missing');await replace({path,text:staged.text});},discard:()=>save(':stage',null)},
  local:{read:()=>readLocalCache(app,key),write:async value=>{const records=await cacheRecords(app,key),record={format:1,revision:(records[0]?.record.revision||0)+1,value,checksum:await hash(value)};await save(':cache',record);try{await save(':cache-mirror',record);mirrorIssue=null;}catch(error){mirrorIssue=error.message;}}},
  get mirrorIssue(){return mirrorIssue;},
  backups:{read:async()=>await app.loadLocalStorage(key+':backups')||[],write:ring=>save(':backups',ring)},
 };
}
function desktopReplace({app,fs,nodePath,tempDir}){
 const base=app.vault.adapter.getBasePath?.()||app.vault.adapter.basePath;
 if(typeof base!=='string'||!fs||!nodePath||!tempDir)throw Error('Desktop filesystem capability required');
 return async({path,text})=>{
  const target=nodePath.resolve(base,path);
  if(!target.startsWith(nodePath.resolve(base)+nodePath.sep))throw Error('Shared path escapes vault');
  await fs.mkdir(nodePath.dirname(target),{recursive:true});await fs.mkdir(tempDir,{recursive:true});
  const [destination,temporary]=await Promise.all([fs.stat(nodePath.dirname(target)),fs.stat(tempDir)]);
  if(destination.dev!==temporary.dev)throw Error('Local preparation must share the destination filesystem for atomic rename');
  const stage=nodePath.join(tempDir,'settings-'+crypto.randomUUID()+'.pending');
  try{
   const handle=await fs.open(stage,'wx',0o600);try{await handle.writeFile(text,'utf8');await handle.sync();}finally{await handle.close();}
   if(await fs.readFile(stage,'utf8')!==text)throw Error('Local preparation differs');
   await fs.rename(stage,target);
  }finally{await fs.rm(stage,{force:true});}
 };
}
// DataAdapter.rename may forbid replacing an existing target. In that case
// write the verified staged bytes directly, without a delete gap. The core's
// durable checked outbox/cache protects against a partial write; this fallback
// is deliberately not described as an atomic or power-loss-durable rename.
function adapterReplace({app,deviceId}){
 const a=app?.vault?.adapter;if(!a||!['exists','read','write','rename','remove'].every(key=>typeof a[key]==='function')||!/^[-a-zA-Z0-9_]{1,128}$/.test(deviceId))throw Error('Obsidian rename capability required');
 let capability=null;
 const remove=async path=>{if(await a.exists(path))await a.remove(path);};
 const probe=dir=>{
  if(!capability)capability=(async()=>{
   if(!await a.exists(dir)){if(typeof a.mkdir!=='function')throw Error('Settings folder unavailable');await a.mkdir(dir);}
   const prefix=dir+'/.settings-probe-'+crypto.randomUUID(),one=prefix+'-a.tmp',two=prefix+'-b.tmp';
   try{await a.write(one,'new');await a.write(two,'old');try{await a.rename(one,two);}catch(error){if(await a.read(one)==='new'&&await a.read(two)==='old')return false;throw error;}if(await a.exists(one)||await a.read(two)!=='new')throw Error('Adapter replacement could not be verified');return true;}
   finally{await remove(one);await remove(two);}
  })().catch(error=>{capability=null;throw error;});return capability;
 };
 return async({path,text,guard})=>{
  if(typeof path!=='string'||path.startsWith('/')||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('Invalid shared settings path');
  const dir=path.slice(0,path.lastIndexOf('/'));const canRename=await probe(dir);const stage=dir+'/.settings-'+deviceId+'.pending';
  try{await a.write(stage,text);if(await a.read(stage)!==text)throw Error('Adapter preparation differs');const rename=canRename||!await a.exists(path);await guard?.();if(rename)await a.rename(stage,path);else await a.write(path,text);}
  finally{await remove(stage);}
 };
}
function obsidianSubscription(app,sharedPath){
 return notify=>{
  const disposers=[],windows=new Set();
  const attach=win=>{if(!win||windows.has(win))return;windows.add(win);const visible=()=>{if(win.document.visibilityState!=='hidden')notify();};win.addEventListener('focus',visible);win.document.addEventListener('visibilitychange',visible);disposers.push(()=>{win.removeEventListener('focus',visible);win.document.removeEventListener('visibilitychange',visible);});};
  const listen=(source,name,fn)=>{if(!source?.on)return;const ref=source.on(name,fn);disposers.push(()=>source.offref(ref));};
  for(const event of ['create','modify','delete','rename'])listen(app.vault,event,(file,oldPath)=>{if([sharedPath].flat().some(path=>file?.path===path||oldPath===path))notify();});
  listen(app.workspace,'window-open',(workspaceWindow,win)=>{attach(win||workspaceWindow?.win||workspaceWindow?.doc?.defaultView);notify();});
  attach(globalThis.window);app.workspace?.iterateAllLeaves?.(leaf=>attach(leaf.view?.containerEl?.ownerDocument?.defaultView));
  return()=>{for(const dispose of disposers.splice(0))dispose();windows.clear();};
 };
}
module.exports={readLocalCache,createObsidianPorts,desktopReplace,adapterReplace,obsidianSubscription};
