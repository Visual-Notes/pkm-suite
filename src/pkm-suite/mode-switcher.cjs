'use strict';
// Adapted from user-provided Mode Switcher Buttons 0.1.4 (author: OpenAI).
// Exact uploaded sources and hashes: provenance/mode-switcher-buttons-0.1.4/.
// Presentation only: native Markdown leaf state, no Suite settings or note writes.
const { getLanguage, MarkdownView,Notice,setIcon,Platform}=require('obsidian');
const uiText = require('./localization.cjs').createUiTranslator(getLanguage);
const MODES=[
 {id:'live',label:'LIVE',title:'Live Preview',icon:'edit-3'},
 {id:'source',label:'SOURCE',title:'Source mode',icon:'code-xml'},
 {id:'reading',label:'READING',title:'Reading view',icon:'book-open'},
];
const LEGACY='mode-switcher-buttons';
class ModeSwitcher {
 constructor(plugin){this.plugin=plugin;this.app=plugin.app;this.records=new Map();this.frames=new Map();this.refs=[];this.aliases=new Map();this.pending=new WeakSet();this.disposed=true;}
 start(){
  if(!this.disposed)return;this.disposed=false;
  const workspace=this.app.workspace;
  const watch=(emitter,name,fn)=>{if(typeof emitter?.on==='function')this.refs.push([emitter,emitter.on(name,fn)]);};
  for(const name of ['layout-change','active-leaf-change','file-open','window-open','window-close'])watch(workspace,name,()=>this.scheduleRefresh());
  watch(this.app.plugins,'changed',()=>this.scheduleRefresh());
  const root=workspace.containerEl,win=root?.ownerDocument?.defaultView;
  if(win?.MutationObserver&&root){this.workspaceObserver=new win.MutationObserver(()=>this.scheduleRefresh());this.workspaceObserver.observe(root,{childList:true,subtree:true});}
  this.registerCommands();this.scheduleRefresh();
 }
 legacyActive(){return !!this.app.plugins?.plugins?.[LEGACY]||this.app.plugins?.enabledPlugins?.has(LEGACY)===true;}
 registerCommands(){
  this.commands=[];
  for(const [id,name,target]of [['cycle-modes',uiText("ui.cycle-note-view-live-preview-source-reading"),null],['reading-mode',uiText("ui.open-note-in-reading-view"),'reading'],['live-preview-mode',uiText("ui.open-note-in-live-preview"),'live'],['source-mode',uiText("ui.open-note-in-source-mode"),'source']]){
   const command={id:'note-'+id,name,checkCallback:checking=>{const view=this.app.workspace.activeLeaf?.view;if(this.disposed||!(view instanceof MarkdownView))return false;if(!checking)void this.setMode(view,target||({live:'source',source:'reading',reading:'live'}[this.getCurrentMode(view)]));return true;}};
   this.plugin.addCommand(command);this.commands.push({id:LEGACY+':'+id,name:'PKM Suite: '+name,checkCallback:command.checkCallback});
  }
 }
 reconcileAliases(){
  const registry=this.app.commands?.commands;
  for(const [id,owned]of this.aliases)if(this.legacyActive()||registry?.[id]!==owned){if(registry?.[id]===owned)this.app.commands.removeCommand(id);this.aliases.delete(id);}
  if(this.legacyActive()||!registry||typeof this.app.commands.addCommand!=='function')return;
  for(const command of this.commands||[])if(!registry[command.id]){
   this.app.commands.addCommand({...command});const owned=registry[command.id];if(!owned)continue;this.aliases.set(command.id,owned);
   const descriptor=Object.getOwnPropertyDescriptor(registry,command.id);if(descriptor?.configurable)Object.defineProperty(registry,command.id,{...descriptor,enumerable:false});
  }
 }
 scheduleRefresh(win=this.app.workspace.activeLeaf?.view?.containerEl?.ownerDocument?.defaultView||this.app.workspace.containerEl?.ownerDocument?.defaultView){
  if(this.disposed||!win?.requestAnimationFrame||win.closed||this.frames.has(win))return;
  this.frames.set(win,win.requestAnimationFrame(()=>{this.frames.delete(win);if(!this.disposed)this.refreshAllMarkdownLeaves();}));
 }
 refreshAllMarkdownLeaves(){
  if(this.disposed)return;
  this.reconcileAliases();const live=new Set();
  if(!this.legacyActive())this.app.workspace.iterateAllLeaves(leaf=>{const view=leaf.view;if(!(view instanceof MarkdownView)||!view.containerEl?.isConnected)return;live.add(view);this.ensureButtons(view);this.updateButtons(view);});
  for(const [view,record]of this.records)if(!live.has(view)){this.removeRecord(record);this.records.delete(view);}
 }
 ensureButtons(view){
  const root=view.containerEl,doc=root.ownerDocument,win=doc.defaultView;
  let record=this.records.get(view);
  if(record?.root!==root){if(record)this.removeRecord(record);record={root,group:null,settings:null};if(win?.MutationObserver){record.observer=new win.MutationObserver(()=>this.scheduleRefresh(win));record.observer.observe(root,{childList:true,subtree:true});}this.records.set(view,record);}
  const actions=root.querySelector('.view-actions');if(!actions){record.group?.remove();record.settings?.remove();return;}
  const mobile=Platform?.isMobile===true||doc.body.classList.contains('is-mobile');
  const existingMobileToolbar=root.querySelector('.ovn-mobile-note-toolbar');
  // The Suite's mobile toolbar already owns modes, Back and their focus behavior.
  // Keep only the settings shortcut in the native header, also offered by its More menu.
  if(mobile&&existingMobileToolbar){record.group?.remove();record.group=null;}
  else {
   if(!record.group){
    const group=record.group=doc.createElement('div');group.className='msb-mode-buttons';group.dataset.pkmModeSwitcher='true';group.setAttribute('role','group');group.setAttribute('aria-label',uiText("ui.note-view"));
    for(const def of MODES){
     const button=doc.createElement('button');button.type='button';button.className='msb-mode-button clickable-icon';button.dataset.mode=def.id;button.setAttribute('aria-label',def.title);button.title=def.title;button.setAttribute('aria-pressed','false');
     const icon=doc.createElement('span');icon.className='msb-mode-icon';setIcon(icon,def.icon);
     const label=doc.createElement('span');label.className='msb-mode-label';label.textContent=def.label;button.append(icon,label);
     button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();void this.setMode(view,def.id);});group.append(button);
    }
   }
   if(actions.firstElementChild!==record.group)actions.insertBefore(record.group,actions.firstChild);
  }
  if(!record.settings){
   const container=record.settings=doc.createElement('div');container.className='msb-settings-container';container.dataset.pkmModeSwitcher='true';
   const button=doc.createElement('button');button.type='button';button.className='msb-settings-button clickable-icon view-action';button.setAttribute('aria-label',uiText("ui.open-obsidian-settings"));button.title=uiText("ui.open-obsidian-settings");setIcon(button,'settings');
   button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();if(!this.disposed)this.app.commands.executeCommandById('app:open-settings');});container.append(button);
  }
  if(actions.lastElementChild!==record.settings)actions.append(record.settings);
 }
 getCurrentMode(view){return view.getMode()==='preview'?'reading':view.leaf.getViewState()?.state?.source===true?'source':'live';}
 updateButtons(view){
  if(this.disposed)return;const group=this.records.get(view)?.group;if(!group)return;
  const current=this.getCurrentMode(view);
  for(const button of group.querySelectorAll('.msb-mode-button')){const active=button.dataset.mode===current;button.classList.toggle('is-active',active);button.classList.toggle('is-disabled',active);button.setAttribute('aria-pressed',String(active));button.disabled=this.pending.has(view);}
 }
 async setMode(view,target){
  if(this.disposed||this.legacyActive()||!MODES.some(mode=>mode.id===target)||this.pending.has(view)||view.leaf?.view!==view)return;
  const state=view.leaf.getViewState();if(state.type!=='markdown'||!state.state||this.getCurrentMode(view)===target)return;
  const next={...state,state:{...state.state,mode:target==='reading'?'preview':'source',source:target==='source'}};
  this.pending.add(view);this.updateButtons(view);
  try{await view.leaf.setViewState(next);}
  catch(error){if(!this.disposed){console.error('[PKM Suite] Notizansicht wechseln',error);new Notice(uiText("ui.could-not-switch-the-note-view"));}}
  finally{this.pending.delete(view);if(!this.disposed){this.updateButtons(view);this.scheduleRefresh(view.containerEl?.ownerDocument?.defaultView);}}
 }
 removeRecord(record){record.observer?.disconnect();record.group?.remove();record.settings?.remove();}
 dispose(){
  if(this.disposed)return;this.disposed=true;
  for(const [win,frame]of this.frames)if(!win.closed)win.cancelAnimationFrame(frame);this.frames.clear();
  this.workspaceObserver?.disconnect();this.workspaceObserver=null;
  for(const [emitter,ref]of this.refs)emitter.offref?.(ref);this.refs=[];
  for(const record of this.records.values())this.removeRecord(record);this.records.clear();
  const registry=this.app.commands?.commands;for(const [id,owned]of this.aliases)if(registry?.[id]===owned)this.app.commands.removeCommand(id);this.aliases.clear();
 }
}
module.exports={ModeSwitcher,MODES};
