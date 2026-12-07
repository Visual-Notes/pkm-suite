'use strict';
const {translate}=require('./localization.cjs');
// One owner for the Suite desktop columns. Manual targets are shared settings;
// automatic dimensions are derived per window and never stored.
const NAV='visual-navigator-view',FILES='vault-tree-navigator-view';
const EDITORS=new Set(['markdown','pdf','image','canvas','audio','video','empty','webviewer']);
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const type=leaf=>leaf?.getViewState?.()?.type||leaf?.view?.getViewType?.();
function leaves(node){return Array.isArray(node?.children)?node.children.flatMap(leaves):node?[node]:[];}
function column(root,leaf){const seen=new Set();for(let n=leaf;n&&!seen.has(n);n=n.parent){if(n.parent===root)return n;seen.add(n);}return null;}
function plan(width,{files=true,mode='auto',filesWidth=250,navWidth=340,editor=false,minFilesWidth=0}={}){
 const w=Math.max(0,Number(width)||0);
 // Both columns grow over the same interval of available workspace widths.
 const progress=clamp((w-1500)/(1920-1500),0,1);
 const filesFloor=files?minFilesWidth:0;
 let f=files?Math.max(filesFloor,mode==='manual'?clamp(filesWidth,160,500):250+(350-250)*progress):0;
 let n=mode==='manual'?clamp(navWidth,220,540):340+(430-340)*progress;
 // Reserve real content space; requested widths yield gracefully in narrow
 // windows and return when the same window grows again.
 const reserve=Math.min(editor?580:320,w*.46),budget=Math.max(0,w-reserve-1);
 if(f+n>budget){const ratio=budget/Math.max(1,f+n);f*=ratio;n*=ratio;}
 if(f<filesFloor){f=filesFloor;n=Math.max(0,budget-f);}
 return{files:Math.round(f),collections:Math.round(n)};
}
class DesktopLayout{
 constructor(suite){this.suite=suite;this.styles=new Map();this.frame=null;this.observer=null;this.last=null;this.pendingRepair=null;this.dragCleanup=null;}
 get vn(){return this.suite.getModule('visual-navigator');}
 get data(){return this.vn?.store?.data;}
 get manualWidths(){
  const data=this.data||{},shared=data.desktopManualWidths;
  return {filesWidth:clamp(Number.isFinite(shared?.filesWidth)?shared.filesWidth:(data.filesWidth??250),160,500),navWidth:clamp(Number.isFinite(shared?.navWidth)?shared.navWidth:(data.navWidth??340),220,540)};
 }
 schedule(){
  if(this.suite.stopping||this.frame)return;
  const win=this.suite.app.workspace?.rootSplit?.containerEl?.ownerDocument?.defaultView;
  if(!win)return;
  const id=win.requestAnimationFrame(()=>{this.frame=null;this.apply();});
  this.frame={win,id};
 }
 cancelScheduled(){
  if(!this.frame)return;
  this.frame.win.cancelAnimationFrame(this.frame.id);
  this.frame=null;
 }
 set(node,properties){if(!node?.style)return;let before=this.styles.get(node);if(!before){before=new Map();this.styles.set(node,before);}for(const [p,v]of Object.entries(properties)){if(!before.has(p))before.set(p,[node.style.getPropertyValue(p),node.style.getPropertyPriority(p)]);if(node.style.getPropertyValue(p)!==v)node.style.setProperty(p,v);}}
 restore(node){const before=this.styles.get(node);if(!before)return;for(const [p,[v,priority]]of before){if(v)node.style.setProperty(p,v,priority);else node.style.removeProperty(p);}this.styles.delete(node);}
 reset(){this.cancelScheduled();this.observer?.disconnect();this.observer=null;this.observed=null;this.dragCleanup?.();for(const node of [...this.styles.keys()])this.restore(node);this.last=null;this.weightState=null;this.failedRepair=null;}
 rightEditor(root,nav){const group=column(root,nav);if(!group||root.direction==='horizontal')return null;return(root.children||[]).slice(root.children.indexOf(group)+1).find(c=>leaves(c).some(l=>EDITORS.has(type(l))&&!l.getViewState?.()?.pinned));}
 async repairTabs(nav){
  const ws=this.suite.app.workspace,root=ws.rootSplit;
  if(this.pendingRepair||!this.data||this.data.noteCardOpenMode==='modal'||this.rightEditor(root,nav)||typeof ws.createLeafBySplit!=='function')return;
  // A restored background gallery may share its tab group with real notes.
  // Move only our own gallery by recreating its view in a left split. User
  // editor tabs are retained in their original group, never detached.
  const repairKey=nav.parent;if(this.failedRepair===repairKey)return;
  const siblings=nav.parent?.children||[];
  // A right editor is created on demand when a note opens. Keep a closed
  // right split closed unless a real editor still shares the gallery tabs.
  if(!siblings.some(l=>l!==nav&&type(l)!=='empty'&&EDITORS.has(type(l))))return;
  this.pendingRepair=(async()=>{await Promise.resolve();let replacement;try{
   if(this.suite.stopping||!this.vn||this.data.noteCardOpenMode==='modal')return;
   replacement=ws.createLeafBySplit(nav,'vertical',true);
   if(!replacement||replacement===nav)throw Error(uiText("ui.no-separate-collection-view-available"));
   await replacement.setViewState({...nav.getViewState(),active:false});
   if(this.suite.stopping){replacement.detach?.();return;}
   nav.detach?.();
  }catch(error){if(replacement&&replacement!==nav&&type(replacement)!==NAV)replacement.detach?.();this.failedRepair=repairKey;console.warn('[PKM Suite] Desktop-Aufteilung:',error);}
  finally{this.pendingRepair=null;if(!this.failedRepair)this.schedule();}})();await this.pendingRepair;
 }
 apply(){
  if(this.suite.stopping||this.applying)return;const ws=this.suite.app.workspace,root=ws?.rootSplit,doc=root?.containerEl?.ownerDocument;
  if(!root?.containerEl||doc?.body.classList.contains('is-mobile')){this.reset();return;}
  const nav=ws.getLeavesOfType(NAV).find(l=>column(root,l)),view=nav?.view;
  if(!nav){this.reset();return;}
  if(this.data?.noteCardOpenMode!=='modal'&&!this.rightEditor(root,nav))void this.repairTabs(nav);
  // Native deferred tabs need not have a live view until repair/activation.
  if(!view?.navPane||!view?.cardPane)return;
  const group=column(root,nav),right=this.rightEditor(root,nav),modal=this.data.noteCardOpenMode==='modal'&&!this.vn.modalNativeEditorVisible;
  const rightLeaves=right?leaves(right):[];
  // Modal note mode may hide the spare editor column. A native browser tab
  // needs visible controls, even when it was restored in that same column.
  const browsers=rightLeaves.filter(leaf=>type(leaf)==='webviewer'&&leaf!==this.vn.webViewerModal?.leaf);
  const couldHide=modal&&right&&rightLeaves.every(l=>EDITORS.has(type(l))&&!l.getViewState?.()?.pinned);
  const hide=couldHide&&!browsers.length;
  const dock=ws.leftSplit,dockEl=dock?.containerEl,dockVisible=!!dockEl&&!dock.collapsed&&!dockEl.classList.contains('is-sidedock-collapsed');
  const hosted=dockVisible&&ws.getLeavesOfType(FILES).some(l=>{const el=l.view?.containerEl||l.containerEl;if(!el||!dockEl.contains(el))return false;const r=el.getBoundingClientRect();return r.width>0&&r.height>0;});
  const dockWidth=dockVisible?dockEl.getBoundingClientRect().width:0,available=root.containerEl.clientWidth+(hosted?dockWidth:0);
  if(available<=0)return;
  const mode=this.data.desktopLayoutMode==='manual'?'manual':'auto';
  // Native sidebar dragging is authoritative and switches to the same manual
  // mode as our own divider. Programmatic writes and resizes cannot do this.
  if(!this.preview&&hosted&&this.last?.hosted&&this.last.mode===mode&&Math.abs(this.last.available-available)<2&&Math.abs(this.last.files-dockWidth)>4){void this.manual({filesWidth:clamp(Math.round(dockWidth),160,500),navWidth:clamp(Math.round(view.navPane.getBoundingClientRect().width),220,540)}).catch(error=>console.warn('[PKM Suite] Spaltenbreite nicht gespeichert:',error));return;}
  const minFilesWidth=hosted?parseFloat(doc.defaultView.getComputedStyle(dockEl).minWidth)||0:0;
  const p=plan(available,{files:hosted,mode:this.preview?'manual':mode,filesWidth:this.preview?.filesWidth??this.manualWidths.filesWidth,navWidth:this.preview?.navWidth??this.manualWidths.navWidth,editor:!!right&&!hide,minFilesWidth});
  this.applying=true;try{
   const live=new Set([view.navPane,view.cardPane]);
   if(group?.containerEl)live.add(group.containerEl);if(right?.containerEl)live.add(right.containerEl);
   for(const n of [...this.styles.keys()])if(!live.has(n)||n===right?.containerEl&&!hide&&modal)this.restore(n);
   if(hide)this.set(right.containerEl,{display:'none'});else if(right?.containerEl?.style.display==='none'&&this.styles.has(right.containerEl))this.restore(right.containerEl);
   const simple=(root.children?.length===1||root.children?.length===2&&root.children[0]===group&&right===root.children[1])&&root.direction!=='horizontal';
   const weightKey=[available,p.files,p.collections,mode,!!hide].join(':');
   if(simple&&(this.weightState?.key!==weightKey||this.weightState?.group!==group||this.weightState?.right!==right)){
    this.weightState={key:weightKey,group,right};
    this.set(group.containerEl,{'min-width':'0px','flex-basis':'0px','flex-grow':'1'});
    if(right&&!hide){const remaining=Math.max(1,root.containerEl.clientWidth),gallery=p.collections+Math.max(200,(remaining-p.collections)*.43);this.set(group.containerEl,{'flex-grow':String(gallery/remaining)});this.set(right.containerEl,{'min-width':'0px','flex-basis':'0px','flex-grow':String(Math.max(.01,1-gallery/remaining))});}
   }
   // Size after native sidebar allocation. In complex user layouts preserve
   // other panes and constrain navigation to its actual gallery area.
   this.last={available,files:p.files,hosted,mode};
   if(hosted&&typeof dock.setSize==='function'&&Math.abs(dockWidth-p.files)>1){dock.setSize(p.files);this.last.files=dockEl.getBoundingClientRect().width;}
   const galleryWidth=group.containerEl?.getBoundingClientRect().width||view.navPane.parentElement.clientWidth;
   const n=simple?p.collections:Math.min(p.collections,Math.max(0,galleryWidth-200));
   this.set(view.navPane,{'--ovn-nav-width':n+'px','min-width':'0px','max-width':'none','flex-basis':n+'px'});
   this.set(view.cardPane,{'min-width':'0px'});
   const observe=root.containerEl.parentElement||root.containerEl;
   if(this.observed!==observe&&typeof doc.defaultView.ResizeObserver==='function'){this.observer?.disconnect();this.observed=observe;this.observer=new doc.defaultView.ResizeObserver(()=>this.schedule());this.observer.observe(observe);this.observer.observe(root.containerEl);}
  }finally{this.applying=false;}
 }
 async manual(values){
  const vn=this.vn,data=this.data;if(!data)return;
  values=Object.fromEntries(Object.entries(values).map(([key,value])=>{
   if(!['filesWidth','navWidth'].includes(key)||!Number.isFinite(value))throw Error(uiText("ui.invalid-column-width"));
   return[key,Math.round(clamp(value,key==='filesWidth'?160:220,key==='filesWidth'?500:540))];
  }));
  const previous={desktopLayoutMode:data.desktopLayoutMode,desktopManualWidths:data.desktopManualWidths,filesWidth:data.filesWidth,navWidth:data.navWidth};
  const shared={...this.manualWidths,...values};
  Object.assign(data,{desktopLayoutMode:'manual',desktopManualWidths:shared,...values});this.last=null;this.apply();
  try{await vn.persist(true);}catch(error){
   if(this.data===data&&data.desktopManualWidths===shared){Object.assign(data,previous);this.last=null;this.apply();}
   throw error;
  }
 }
 startCollectionsResize(view,event){
  if(event.button!==0||view.contentEl.ownerDocument.body.classList.contains('is-mobile'))return;
  event.preventDefault();this.dragCleanup?.();const doc=view.contentEl.ownerDocument,start=event.clientX,width=view.navPane.getBoundingClientRect().width;
  const filesWidth=this.suite.app.workspace.leftSplit?.containerEl?.getBoundingClientRect().width||this.manualWidths.filesWidth;
  let moved=false,next=width;const move=e=>{moved ||= Math.abs(e.clientX-start)>1;next=clamp(Math.round(width+e.clientX-start),220,540);this.preview={filesWidth,navWidth:next};this.apply();};
  const end=e=>{this.dragCleanup?.();this.preview=null;if(moved&&e.type!=='pointercancel')void this.manual({filesWidth:clamp(Math.round(filesWidth),160,500),navWidth:next}).catch(error=>console.warn('[PKM Suite] Spaltenbreite nicht gespeichert:',error));else this.apply();};
  doc.addEventListener('pointermove',move);doc.addEventListener('pointerup',end);doc.addEventListener('pointercancel',end);
  this.dragCleanup=()=>{doc.removeEventListener('pointermove',move);doc.removeEventListener('pointerup',end);doc.removeEventListener('pointercancel',end);this.dragCleanup=null;this.preview=null;};
 }
 async automatic(){const data=this.data,previous=data.desktopLayoutMode;data.desktopLayoutMode='auto';this.last=null;this.apply();try{await this.vn.persist(true);}catch(error){data.desktopLayoutMode=previous;this.last=null;this.apply();throw error;}}
 renderSettings(root,Setting,refresh){
  const uiText=(key,values)=>translate(this.suite.locale??'de',key,values);
  root.createEl('h3',{text:uiText("tab.columns")});
  if(!this.data){root.createEl('p',{text:uiText("ui.desktop-columns-become-available-when-overview-and")});return;}
  root.createEl('p',{text:uiText("ui.automatically-the-columns-grow-fluently-with-the")});
  root.createEl('p',{text:uiText("ui.mode-selection-and-changed-manual-widths-are")});
  const report=error=>{root.createEl('p',{text:error.message,cls:'pkm-suite-error'});};
  new Setting(root).setName(uiText("ui.column-widths")).setDesc(uiText("ui.automatically-apply-the-default-ranges-immediately-manually")).addDropdown(d=>d.addOption('auto',uiText("ui.automatic-standard")).addOption('manual',uiText("ui.manual")).setValue(this.data.desktopLayoutMode==='manual'?'manual':'auto').onChange(async value=>{try{if(value==='auto')await this.automatic();else await this.manual(this.data.desktopManualWidths?this.manualWidths:{filesWidth:Math.round(this.suite.app.workspace.leftSplit?.containerEl?.getBoundingClientRect().width||this.manualWidths.filesWidth),navWidth:Math.round(this.suite.app.workspace.getLeavesOfType(NAV).find(l=>l.view?.navPane)?.view.navPane.getBoundingClientRect().width||this.manualWidths.navWidth)});}catch(e){report(e);}refresh();}));
  if(this.data.desktopLayoutMode==='manual')for(const [key,label,min,max]of [['filesWidth',uiText("tab.vault-tree-navigator"),160,500],['navWidth',uiText("tab.visual-navigator"),220,540]])new Setting(root).setName(label).setDesc(uiText("ui.common-target-width-in-pixels-for-all")).addText(t=>{t.setValue(String(this.manualWidths[key]));const input=t.inputEl;input.type='number';input.min=String(min);input.max=String(max);input.addEventListener('change',async()=>{const value=Number(input.value);if(!/^\d+$/.test(input.value)||!Number.isSafeInteger(value)||value<min||value>max){input.value=String(this.manualWidths[key]);return;}try{await this.manual({[key]:value});}catch(e){input.value=String(this.manualWidths[key]);report(e);}});});
 }
}
module.exports={DesktopLayout,plan,column,leaves};
