'use strict';
const {hostUiText: uiText} = require("../localization.cjs");
const {translate}=require('../localization.cjs');
const {SingleSettings,canonical}=require('./store.cjs');
const {SettingsBridge}=require('./bridge.cjs');
const {SettingsRuntime}=require('./runtime.cjs');
const {createObsidianPorts,adapterReplace,obsidianSubscription,readLocalCache}=require('./obsidian-port.cjs');
const {createSuitePresenter}=require('./presenter.cjs');
const codec=require('../shared-state.cjs');
const {validateRoot}=require('../storage.cjs');
const {syncFile,hasTransport,parse,readFile}=require('./sync-file.cjs');
const PREFIX='pkm-suite-current-settings-v1';
const copy=value=>JSON.parse(JSON.stringify(value));
const local=(app,key)=>{try{return app.loadLocalStorage(key);}catch{return null;}};
function location(plugin){const base=plugin.manifest.dir||plugin.app.vault.configDir+'/plugins/'+plugin.manifest.id;return{base,path:base+'/settings.json',transportPath:base+'/data.json'};}
async function available(plugin){return !!local(plugin.app,PREFIX+':cache')||!!local(plugin.app,PREFIX+':cache-mirror')||!!local(plugin.app,PREFIX+':mode')||await plugin.app.vault.adapter.exists(location(plugin).path)||hasTransport(parse(await readFile(plugin.app.vault.adapter,location(plugin).transportPath)));}
async function fallback(plugin,validators){
 const a=plugin.app.vault.adapter,old=local(plugin.app,'pkm-suite-local-state-v2');let root;
 try{const verified=old?.verifiedSettings;if(verified&&await codec.hash(verified.root)===verified.checksum)root=validateRoot(verified.root,validators);}catch{}
 if(!root)try{root=validateRoot(JSON.parse(await a.read(location(plugin).base+'/data.json')),validators);}catch{}
 if(!root)try{const dir=plugin.app.vault.configDir+'/pkm-suite-backups',candidates=[];if(await a.exists(dir))for(const path of (await a.list(dir)).files.filter(path=>/\/(?:backend-before|repair-before)-[0-9a-f]{64}\.json$/.test(path)))try{const value=JSON.parse(await a.read(path));if(await codec.hash(value)!==path.slice(-69,-5))continue;validateRoot(value.root,validators);candidates.push(value);}catch{}candidates.sort((x,y)=>(y.createdAt||'').localeCompare(x.createdAt||''));root=candidates[0]?.root;}catch{}
 return root?codec.compose(root,{device:old?.device||{}}):null;
}
async function create(plugin,{initialPresentation=null,legacyInitialization=false}={}){
 const {app}=plugin,{base,path:legacyPath,transportPath}=location(plugin),path=legacyInitialization?legacyPath:transportPath,validators=Object.fromEntries(Object.entries(plugin.definitions).map(([id,def])=>[id,def.validate]));
 const cache=await readLocalCache(app,PREFIX),storedId=cache?.device||local(app,PREFIX+':id');
 const deviceId=typeof storedId==='string'&&/^[-a-zA-Z0-9_]{1,128}$/.test(storedId)?storedId:crypto.randomUUID();
 try{app.saveLocalStorage(PREFIX+':id',deviceId);}catch{}
 const replace=adapterReplace({app,deviceId});
 const ports=createObsidianPorts({app,base,path,key:PREFIX,replace});
 const transport=legacyInitialization?null:syncFile({app,base,key:PREFIX,deviceId,io:ports.io,replace,validateLegacy:value=>validateRoot(value,validators)});
 const reading=initialPresentation||await fallback(plugin,validators);
 const store=new SingleSettings({deviceId,...ports,io:transport?.io||ports.io,validate:root=>validateRoot(root,validators),project:root=>codec.split(root,{device:{}}),units:codec.units,assemble:codec.assemble,readFallback:reading,onChange:({settings,previous})=>{
  if(plugin.settingsStore===store&&!plugin.stopping&&
     canonical(previous?.preferences.folderProtection)!==canonical(settings.preferences.folderProtection))
   app.workspace.trigger('pkm-suite:folder-protection-changed');
 }});
 transport?.bind(store);
 await store.open();
 const bridge=new SettingsBridge({store,codec,initialSettings:reading});Object.assign(bridge,{adapter:app.vault.adapter,base,path,configDir:app.vault.configDir,validators});if(store.getSettings())await bridge.open();
 if(initialPresentation&&bridge.data)bridge.acceptPresentation(initialPresentation);
 try{app.saveLocalStorage(PREFIX+':mode',true);}catch{}
 return{store,bridge,ports,base,path,presenter:null,runtime:null};
}
function start(plugin,context){
 if(context.runtime)return context.runtime;
 const presenter=context.presenter=createSuitePresenter(plugin,{validate:root=>validateRoot(root,context.bridge.validators)});
 const runtime=context.runtime=new SettingsRuntime({store:context.store,subscribe:obsidianSubscription(plugin.app,[context.path,location(plugin).path]),initialSettings:codec.split(context.bridge.data,{device:{}}),canApply:()=>!context.bridge.pending&&!plugin.stopping&&!plugin.syncApplyBlocked(),apply:presenter,onStatus:()=>plugin.refreshSyncStatus()});
 context.bridge.onCommit=()=>runtime.request();plugin.settingsRuntime=runtime;plugin.settingsStore=context.store;
 plugin.app.workspace.trigger('pkm-suite:folder-protection-changed');
 void runtime.start();return runtime;
}
function lockLegacy(plugin,storage){
 if(storage.currentSettingsPending)return;
 const enqueue=storage.enqueue.bind(storage);
 storage.enqueue=change=>Promise.resolve().then(async()=>{
  if(!plugin.stopping&&await available(plugin)){await plugin.switchToCurrentSettings();return plugin.storage.enqueue(change);}
  const before=copy(storage.data),next=copy(before);change(next);
  if(canonical(codec.split(before,{device:{}}))!==canonical(codec.split(next,{device:{}})))throw Error(uiText("ui.please-change-the-settings-memory-one-time-first-notes"));
  return enqueue(draft=>{for(const [id,fields]of Object.entries(codec.LOCAL))for(const field of fields)if(Object.hasOwn(next.modules[id]||{},field)&&canonical(before.modules[id]?.[field])!==canonical(next.modules[id]?.[field]))draft.modules[id][field]=copy(next.modules[id][field]);});
 });
 storage.currentSettingsPending=true;
}
function message(plugin){
 const t=key=>translate(plugin.locale??'de',key);
 const state=plugin.settingsRuntime?.status()||plugin.settingsStore?.status();
 if(!state)return t('sync.checking');
 if(!plugin.storage?.data)return t('sync.noVerified');
 if(state.readOnly)return t('sync.damagedReadOnly');
 if(!state.durable)return t('sync.localNotSaved');
 if(state.pending)return t('sync.pendingPublish');
 if(state.applyIssue)return t('sync.viewRetry');
 if(state.receiveKind==='incompatible')return t('sync.incompatibleFile');
 if(state.receiveIssue)return t('sync.retryingRead');
 if(state.waitingToApply)return t('sync.waitingForDialog');
 return t('sync.applied');
}
module.exports={PREFIX,location,available,create,start,lockLegacy,message};
