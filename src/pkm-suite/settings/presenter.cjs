'use strict';
const {canonical}=require('./store.cjs');
const {handler}=require('./module-apply.cjs');
const copy=value=>value==null?value:JSON.parse(JSON.stringify(value));
const localNavigation=['expanded','selectedId','navWidth','filesWidth','previewWidth','modalFilesWidth','modalNavWidth'];
// Live application is limited to module presentation APIs, never their startup migrations.
function createSuitePresenter(suite,{validate=()=>{}}={}){
 const presenter=async({settings,modulesChanged})=>{
  validate(settings);
  const unsupported=modulesChanged.filter(id=>!['category-manager','line-margin-selector','vault-tree-navigator','visual-navigator','event-calendar'].includes(id));
  if(unsupported.length)throw Error('Live settings application not yet supported: '+unsupported.join(', '));
  const oldPreferences=suite.storage.data.preferences,newPreferences=settings.preferences;
  const preferenceKeys=new Set([...Object.keys(oldPreferences),...Object.keys(newPreferences)]);
  if([...preferenceKeys].some(key=>!['appearance','calendarEnabled','dialogWidths','folderProtection','sharedDefaults','starterBasePending'].includes(key)&&canonical(oldPreferences[key])!==canonical(newPreferences[key])))throw Error('Live preference application not yet supported');
  const nav=modulesChanged.includes('visual-navigator')?suite.getModule('visual-navigator'):null;
  if(modulesChanged.includes('visual-navigator')&&(!nav||!settings.modules['visual-navigator']))throw Error('Live navigation module unavailable');
  const before=copy(suite.storage.data),previousModule=nav?copy(nav.store.data):null;
  const handlers=[];
  for(const id of modulesChanged.filter(id=>id!=='visual-navigator')){
   const module=suite.getModule(id);if(!module&&id==='event-calendar')continue;
   if(!module||!settings.modules[id])throw Error('Live settings module unavailable: '+id);
   const operation=handler(suite,id,module);handlers.push({id,operation,snapshot:operation.capture()});
  }
  const oldCalendar=!!suite.getModule('event-calendar');let startedCalendar=false;
  const views=suite.app.workspace.getLeavesOfType('visual-navigator-view').map(leaf=>({view:leaf.view,tree:leaf.view.treeEl?.scrollTop,cards:leaf.view.cardsEl?.scrollTop}));
  try{
   for(const {id,operation}of handlers){let value=copy(settings.modules[id]);if(id==='vault-tree-navigator')for(const field of ['expandedPaths','pinnedExpanded','trashChronology'])if(Object.hasOwn(suite.storage.data.modules[id]||{},field))value[field]=copy(suite.storage.data.modules[id][field]);suite.storage.data.modules[id]=copy(value);await operation.apply(value);}
   if(nav){
    const incoming=copy(settings.modules['visual-navigator']);
    for(const key of localNavigation)if(Object.hasOwn(previousModule,key))incoming[key]=copy(previousModule[key]);
    if(incoming.selectedId&&!incoming.containers.some(item=>item.id===incoming.selectedId))incoming.selectedId=null;
    nav.store.data=incoming;suite.storage.data.modules['visual-navigator']=copy(incoming);
   }
   if(Object.hasOwn(newPreferences,'appearance'))suite.storage.data.preferences.appearance=copy(newPreferences.appearance);
   else delete suite.storage.data.preferences.appearance;
   if(Object.hasOwn(newPreferences,'dialogWidths'))suite.storage.data.preferences.dialogWidths=copy(newPreferences.dialogWidths);
   else delete suite.storage.data.preferences.dialogWidths;
   if(Object.hasOwn(newPreferences,'folderProtection'))suite.storage.data.preferences.folderProtection=copy(newPreferences.folderProtection);
   else delete suite.storage.data.preferences.folderProtection;
   if(Object.hasOwn(newPreferences,'sharedDefaults'))suite.storage.data.preferences.sharedDefaults=copy(newPreferences.sharedDefaults);
   else delete suite.storage.data.preferences.sharedDefaults;
   if (newPreferences.starterBasePending === true) suite.storage.data.preferences.starterBasePending = true;
   else delete suite.storage.data.preferences.starterBasePending;
   suite.storage.data.preferences.calendarEnabled=newPreferences.calendarEnabled;
   suite.applyAppearance();
   for(const {operation}of handlers)await operation.render();
   if(nav)await nav.commit({persist:false});
   if(newPreferences.calendarEnabled&&!oldCalendar){try{await suite.startModule('event-calendar');startedCalendar=true;presenter.calendarIssue=null;}catch(error){presenter.calendarIssue=error.message;}}
   else if(!newPreferences.calendarEnabled&&oldCalendar)await suite.stopModule('event-calendar');
   const folderDialog=nav?.folderSourcesModal;
   if(folderDialog&&!folderDialog.sourceSaving){
    const id=folderDialog.collectionId;
    const previous=previousModule.containers.find(item=>item.id===id);
    if(canonical(previous)!==canonical(nav.store.get(id)??undefined))folderDialog.render();
   }
   suite.storage.acceptPresentation?.(suite.storage.data);
   for(const {view,tree,cards}of views){if(view.treeEl&&tree!==undefined)view.treeEl.scrollTop=tree;if(view.cardsEl&&cards!==undefined)view.cardsEl.scrollTop=cards;}
  }catch(error){
   suite.storage.data=before;if(nav)nav.store.data=previousModule;
   for(const {operation,snapshot}of [...handlers].reverse())await operation.restore(snapshot);
   if(startedCalendar)await suite.stopModule('event-calendar');
   try{suite.applyAppearance();for(const {operation}of handlers)await operation.render();if(nav)await nav.commit({persist:false});}catch(rollback){error.message+='; presentation rollback failed: '+rollback.message;}
   throw error;
  }
 };
 presenter.calendarIssue=null;return presenter;
}
module.exports={createSuitePresenter};
