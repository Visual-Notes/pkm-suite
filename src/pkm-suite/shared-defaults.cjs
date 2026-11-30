'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const {translate}=require('./localization.cjs');
function settingsError(textKey, values){
 return Object.assign(new Error(translate('de',textKey,values)),{textKey,values});
}
// One suite-owned value after an explicit choice. Legacy differences remain
// readable until that choice; loading never seeds or overwrites settings.
const VN='visual-navigator',VTN='vault-tree-navigator';
const BASE_WINDOW_PERCENT=90;
const STANDARD_TEMPLATE_FOLDER='Vorlagen';
const STANDARD_TEMPLATE_NAME='Standardvorlage.md';
const STANDARD_TEMPLATE_PATH=STANDARD_TEMPLATE_FOLDER+'/'+STANDARD_TEMPLATE_NAME;
const STANDARD_TEMPLATE_CONTENT='---\nCAT: []\nSUB: []\n---\n';
// The starter template was shipped empty. Apply its defaults when creating
// the note so existing template files and customized content stay intact.
async function readNoteTemplate(vault,file){
 const content=await vault.read(file);
 return file.path===STANDARD_TEMPLATE_PATH&&content===''?STANDARD_TEMPLATE_CONTENT:content;
}
function templateCreationPath(value){
 const input=value.trim();
 if(!input)return STANDARD_TEMPLATE_PATH;
 const path=input.toLowerCase().endsWith('.md')?input:input.replace(/\/$/,'')+'/'+STANDARD_TEMPLATE_NAME;
 return validateValue('template',path);
}
async function createTemplate(vault,TFolder,TFile,path,{reuse=false,content=''}={}){
 validateValue('template',path);
 if(!path)throw settingsError('defaults.error.pathNeeded');
 const existing=vault.getAbstractFileByPath(path);
 if(existing){
  if(reuse&&existing instanceof TFile)return existing;
  throw settingsError('defaults.error.pathTaken',{path});
 }
 let parent='';
 for(const part of path.split('/').slice(0,-1)){
  parent=parent?parent+'/'+part:part;
  let folder=vault.getAbstractFileByPath(parent);
  if(!folder){
   try{folder=await vault.createFolder(parent);}
   catch(error){folder=vault.getAbstractFileByPath(parent);if(!folder)throw error;}
  }
  if(!(folder instanceof TFolder))throw settingsError('defaults.error.folderTaken',{path:parent});
 }
 try{return await vault.create(path,content);}
 catch(error){
  const arrived=vault.getAbstractFileByPath(path);
  if(reuse&&arrived instanceof TFile)return arrived;
  throw error;
 }
}
function ensureStandardTemplate(vault,TFolder,TFile){
 return createTemplate(vault,TFolder,TFile,STANDARD_TEMPLATE_PATH,{reuse:true,content:STANDARD_TEMPLATE_CONTENT});
}
// Reuse an intact default or create a fresh copy beside customized files.
async function restoreStandardTemplate(vault,TFolder,TFile){
 for(let copy=0;;copy++){
  const suffix=copy>1?' '+copy:'';
  const path=copy===0?STANDARD_TEMPLATE_PATH:`${STANDARD_TEMPLATE_FOLDER}/Standardvorlage (PKM Suite${suffix}).md`;
  const existing=vault.getAbstractFileByPath(path);
  if(existing&&!(existing instanceof TFile))continue;
  const file=existing||await createTemplate(vault,TFolder,TFile,path,{reuse:true,content:STANDARD_TEMPLATE_CONTENT});
  if(await vault.read(file)===STANDARD_TEMPLATE_CONTENT)return file;
 }
}
const FIELDS={
 template:{fields:{[VN]:'newNoteTemplatePath',[VTN]:'newNoteTemplatePath'},defaults:{[VN]:null,[VTN]:null}},
 weblinkFolder:{fields:{[VN]:'newWeblinkDefaultFolder',[VTN]:'webLinkDefaultFolder'},defaults:{[VN]:null,[VTN]:''}},
 baseWidth:{fields:{[VN]:'basePopoutWidth',[VTN]:'basePopoutWidth'},defaults:{[VN]:1440,[VTN]:1440},min:500,max:6000},
 baseHeight:{fields:{[VN]:'basePopoutHeight',[VTN]:'basePopoutHeight'},defaults:{[VN]:900,[VTN]:900},min:350,max:4000},
 baseWidthPercent:{fields:{},defaults:{},min:25,max:100,unit:'%'},
 baseHeightPercent:{fields:{},defaults:{},min:25,max:100,unit:'%'},
 baseEscape:{fields:{[VTN]:'basePopoutCloseOnEscape'},defaults:{[VTN]:true}}
};
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object||{},key);
function field(key){if(!own(FIELDS,key))throw Error(uiText("ui.unknown-default-setting"));return FIELDS[key];}
function validPath(value){return typeof value==='string'&&!/^[\\/]|[\\\u0000-\u001f]/.test(value)&&!value.split('/').some(part=>!part||part==='.'||part==='..');}
function validateValue(key,value){
 const f=field(key);
 if(f.min){if(!Number.isSafeInteger(value)||value<f.min||value>f.max)throw settingsError('defaults.error.range',{min:f.min,max:f.max,unit:f.unit||'px'});}
 else if(key==='baseEscape'){if(typeof value!=='boolean')throw Error(uiText("ui.invalid-esc-default"));}
 else if(key==='template'){if(value!==null&&(!validPath(value)||!value.toLowerCase().endsWith('.md')))throw settingsError('defaults.error.invalidTemplate');}
 else if(value!==''&&!validPath(value))throw settingsError('defaults.error.invalidFolder');
 return value;
}
function validate(values){if(values===undefined)return;if(!values||typeof values!=='object'||Array.isArray(values))throw Error(uiText("ui.invalid-common-defaults"));for(const key of Object.keys(FIELDS))if(own(values,key))validateValue(key,values[key]);}
function legacy(root,key){const f=field(key);return Object.fromEntries(Object.entries(f.fields).map(([id,name])=>[id,own(root.modules?.[id],name)?root.modules[id][name]:f.defaults[id]]));}
function inspect(root,key){
 const values=legacy(root,key),shared=root.preferences?.sharedDefaults;
 if(own(shared,key))return{shared:true,mixed:false,value:validateValue(key,shared[key]),legacy:values};
 const options=Object.values(values);return{shared:false,mixed:options.some(value=>value!==options[0]),value:options[0],legacy:values};
}
function legacyDefault(module,key){
 const id=module.store?.data?VN:VTN,f=field(key),value=module.store?.data?.[f.fields[id]]??module.settings?.[f.fields[id]];
 return value===undefined?f.defaults[id]:value;
}
function getDefault(module,key){
 const fallback=legacyDefault(module,key);
 return module.suiteDefaults?module.suiteDefaults.get(key,fallback):fallback;
}
function inspectBaseDimension(root,key){
 const percent=inspect(root,key+'Percent').value;
 if(percent!==undefined)return{percent,pixels:[]};
 const old=inspect(root,key);
 const pixels=old.shared?[{value:old.value}]:Object.entries(old.legacy)
  .filter(([id,value])=>value!==field(key).defaults[id])
  .map(([id,value])=>({id,value}));
 return{percent:pixels.length?null:BASE_WINDOW_PERCENT,pixels};
}
function baseWindowSize(module){
 const workspace=module.app.workspace;
 const win=(workspace.rootSplit?.containerEl?.ownerDocument||workspace.containerEl?.ownerDocument)?.defaultView;
 const dimension=(key,outer,inner,available)=>{
  const percent=module.suiteDefaults?.get(key+'Percent',undefined);
  const legacy=legacyDefault(module,key);
  if(percent===undefined){
   const shared=module.suiteDefaults?.get(key,undefined);
   if(shared!==undefined)return shared;
   if(legacy!==field(key).defaults[VN])return legacy;
  }
  const reference=outer>0?outer:inner;
  if(!(reference>0))return legacy;
  const pixels=Math.round(reference*(percent??BASE_WINDOW_PERCENT)/100);
  return available>0?Math.min(pixels,available):pixels;
 };
 return{
  width:dimension('baseWidth',win?.outerWidth,win?.innerWidth,win?.screen?.availWidth),
  height:dimension('baseHeight',win?.outerHeight,win?.innerHeight,win?.screen?.availHeight)
 };
}
async function setDefault(module,key,value){
 validateValue(key,value);
 if(module.suiteDefaults)return module.suiteDefaults.set(key,value);
 // Synthetic module hosts and the source's standalone compatibility boundary.
 const id=module.store?.data?VN:VTN,target=module.store?.data||module.settings,name=field(key).fields[id],before=target[name];
 target[name]=value;try{await (module.store?module.persist(true):module.saveSettings());}catch(error){target[name]=before;throw error;}
}
function signature(root,key){return JSON.stringify(inspect(root,key));}
async function save(suite,key,value,expected){
 validateValue(key,value);const storage=await suite.storageForWrite();
 await storage.enqueue(next=>{
  if(suite.stopping)throw settingsError('defaults.error.stopping');
  if(expected!==undefined&&signature(next,key)!==expected)throw settingsError('defaults.error.changed');
  next.preferences.sharedDefaults={...next.preferences.sharedDefaults,[key]:value};
 });
}
function attach(suite,module){module.suiteDefaults={get(key,fallback){const shared=suite.storage?.data?.preferences?.sharedDefaults;return own(shared,key)?validateValue(key,shared[key]):fallback;},set:(key,value)=>save(suite,key,value)};module.suiteOpenDefaults=()=>{suite.app.setting.open();suite.app.setting.openTabById(suite.manifest.id);suite.settingPage.section='defaults';suite.settingPage.display();};}
function registerNativeNoteTemplate(suite,{TFile,Notice}){
 const {fileManager,vault}=suite.app;
 const original=fileManager?.createNewFile;
 if(typeof original!=='function')return;
 async function createWithTemplate(folder,name,extension,content){
  const fallback=()=>original.apply(this,arguments);
  // Insert as initial file content, before any create event or editor opens.
  if(extension!=='md'||content!==undefined||suite.stopping||
     suite.app.plugins?.enabledPlugins?.has('default-template'))return fallback();
  const storage=suite.storage;
  if(!storage?.data||storage.cachedRead||storage.conflict||suite.settingsStore?.status().readOnly)return fallback();
  const {mixed,value}=inspect(storage.data,'template');
  if(mixed||!value)return fallback();
  let text;
  try{
   const template=vault.getAbstractFileByPath(value);
   if(!(template instanceof TFile)||template.extension.toLowerCase()!=='md')throw Error(uiText("ui.no-submission-found"));
   text=await readNoteTemplate(vault,template);
   if(vault.getAbstractFileByPath(value)!==template)throw Error(uiText("ui.template-was-moved-during-reading"));
  }catch(error){
   new Notice('PKM Suite: '+error.message+uiText("ui.the-new-note-is-created-without-a-template"),8000);
   return fallback();
  }
  if(suite.stopping||suite.storage!==storage||inspect(storage.data,'template').value!==value)return fallback();
  return original.call(this,folder,name,extension,text);
 }
 fileManager.createNewFile=createWithTemplate;
 suite.register(()=>{if(fileManager.createNewFile===createWithTemplate)fileManager.createNewFile=original;});
}
function registerRenames(suite){
 suite.registerEvent(suite.app.vault.on('rename',(file,oldPath)=>{
  const values=suite.storage?.data?.preferences?.sharedDefaults;
  if(!values||!['template','weblinkFolder'].some(key=>typeof values[key]==='string'&&(values[key]===oldPath||file.children&&values[key].startsWith(oldPath+'/'))))return;
  void suite.storageForWrite().then(storage=>storage.enqueue(next=>{
   if(suite.stopping)return;
   const shared=next.preferences.sharedDefaults;if(!shared)return;
   for(const key of ['template','weblinkFolder'])if(typeof shared[key]==='string'&&(shared[key]===oldPath||file.children&&shared[key].startsWith(oldPath+'/')))shared[key]=file.path+shared[key].slice(oldPath.length);
  })).catch(error=>suite.defaultsRenameError?.(error));
 }));
}
module.exports={STANDARD_TEMPLATE_PATH,readNoteTemplate,BASE_WINDOW_PERCENT,templateCreationPath,createTemplate,ensureStandardTemplate,restoreStandardTemplate,FIELDS,validate,validateValue,inspect,inspectBaseDimension,baseWindowSize,signature,getDefault,setDefault,save,attach,registerRenames,registerNativeNoteTemplate};
