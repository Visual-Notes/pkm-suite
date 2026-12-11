'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const finite=(n,fallback)=>typeof n==='number'&&Number.isFinite(n)?Math.max(0,Math.min(100,n)):fallback;
function normalizeNoteBackdrop(raw){return{enabled:raw?.enabled===true,brightness:finite(raw?.brightness,0),opacity:finite(raw?.opacity,50)};}
function changeNoteBackdrop(raw,key,value){const next=normalizeNoteBackdrop(raw);if(key==='enabled'){if(typeof value!=='boolean')throw Error(uiText("ui.invalid-background-selection"));}else if(!['brightness','opacity'].includes(key)||typeof value!=='number'||!Number.isFinite(value)||value<0||value>100)throw Error(uiText("ui.background-value-outside-the-valid-range"));next[key]=value;return next;}
function noteBackdropColor(raw){const c=normalizeNoteBackdrop(raw),tone=Math.round(c.brightness*255/100);return`rgba(${tone}, ${tone}, ${tone}, ${c.opacity/100})`;}
const managers=new WeakMap();
function ownerDocument(modal){return modal.modalEl?.ownerDocument||modal.ownerDocument;}
function portal(modal){return modal.containerEl?.classList?.contains('modal-container')?modal.containerEl:modal.modalEl?.closest('.modal-container');}
// A snippet may transition opacity even when our value is important. Finish
// only that background transition at a handoff, without replaying animations
// or changing the snippet's stored styles.
function settleBackdropOpacity(el){for(const a of el.getAnimations?.()||[])if(a.transitionProperty==='opacity')try{a.finish();}catch{/* Infinite/externally cancelled effects do not own this handoff. */}}
class BackdropStack{
 constructor(doc){this.doc=doc;this.owners=new Set();this.saved=new Map();this.guarded=new Map();this.inherited=new StyleLease();this.observer=new doc.defaultView.MutationObserver(()=>this.refresh());this.observer.observe(doc.body,{childList:true});}
 restore(){this.inherited.clear();for(const [p,old]of this.saved){const el=old.el;if(el.style.getPropertyValue('opacity')==='0'&&el.style.getPropertyPriority('opacity')==='important'){if(old.value)el.style.setProperty('opacity',old.value,old.priority);else el.style.removeProperty('opacity');settleBackdropOpacity(el);}if(!old.hadClass)p.classList.remove('pkm-backdrop-suspended');}this.saved.clear();for(const [p,had]of this.guarded)if(!had)p.classList.remove('pkm-single-backdrop');this.guarded.clear();}
 refresh(){
  this.restore();for(const token of this.owners)if(token.retired&&!portal(token.modal)?.isConnected){this.owners.delete(token);token.onDetached?.();}if(!this.owners.size){this.observer.disconnect();managers.delete(this.doc);return;}if(![...this.owners].some(t=>!t.passive))return;
  const win=this.doc.defaultView,portals=[...this.doc.querySelectorAll('.modal-container')].filter(p=>{const s=win.getComputedStyle(p);return p.isConnected&&!p.classList.contains('pkm-modal-pending')&&s.display!=='none'&&s.visibility!=='hidden'&&p.getClientRects().length;}).map((p,i)=>({p,i,z:Number.parseInt(win.getComputedStyle(p).zIndex)||0})).sort((a,b)=>a.z-b.z||a.i-b.i);
  const top=portals.at(-1)?.p;
  // A lightbox over a note leaves the dimming layer behind the note, even
  // while the viewer fades out. Ordinary child forms inherit its appearance.
  const behind=[...this.owners].find(t=>portal(t.modal)===top&&t.backdropBehind)?.backdropBehind;
  const visibleBackdrop=portals.some(({p})=>p===behind)?behind:top;
  const parents=new Map([...this.owners].filter(t=>t.inheritFrom).map(t=>[portal(t.modal),t.inheritFrom]));
  let source=top;const seen=new Set();while(parents.has(source)&&!seen.has(source)){seen.add(source);source=parents.get(source);}
  if(source!==top&&portals.some(v=>v.p===source)){const bg=source.querySelector(':scope > .modal-bg'),target=top.querySelector(':scope > .modal-bg');if(bg&&target){const computed=win.getComputedStyle(bg);for(const key of ['background-color','background-image','opacity','backdrop-filter','-webkit-backdrop-filter','filter','box-shadow'])this.inherited.set(target,key,computed.getPropertyValue(key));settleBackdropOpacity(target);}}
  for(const {p}of portals){this.guarded.set(p,p.classList.contains('pkm-single-backdrop'));p.classList.add('pkm-single-backdrop');}
  for(const {p}of portals)if(p!==visibleBackdrop){const el=p.querySelector(':scope > .modal-bg');if(!el)continue;this.saved.set(p,{el,value:el.style.getPropertyValue('opacity'),priority:el.style.getPropertyPriority('opacity'),hadClass:p.classList.contains('pkm-backdrop-suspended')});p.classList.add('pkm-backdrop-suspended');el.style.setProperty('opacity','0','important');settleBackdropOpacity(el);}
 }
}
function observeBackdrop(modal,{inheritFrom=null,backdropBehind=null,onDetached=null,passive=false}={}){const doc=ownerDocument(modal);let m=managers.get(doc);if(!m){m=new BackdropStack(doc);managers.set(doc,m);}const token={modal,inheritFrom,backdropBehind,onDetached,passive};m.owners.add(token);m.refresh();let active=true;return{disposeWhenDetached(){if(!active)return;token.retired=true;m.refresh();},dispose(){if(!active)return;active=false;m.restore();m.owners.delete(token);if(m.owners.size)m.refresh();else{m.observer.disconnect();managers.delete(doc);}}};}
function withBackdropChange(modal,change){const doc=ownerDocument(modal),m=managers.get(doc);m?.restore();try{return change();}finally{managers.get(doc)?.refresh();}}
class StyleLease{
 constructor(){this.entries=new Map();}
 set(el,key,value){if(!el)return;let values=this.entries.get(el);if(!values){values=new Map();this.entries.set(el,values);}if(!values.has(key))values.set(key,{old:el.style.getPropertyValue(key),priority:el.style.getPropertyPriority(key)});el.style.setProperty(key,value,'important');values.get(key).applied=el.style.getPropertyValue(key);}
 clear(){for(const [el,values]of this.entries)for(const [key,v]of values)if(el.style.getPropertyValue(key)===v.applied&&el.style.getPropertyPriority(key)==='important'){if(v.old)el.style.setProperty(key,v.old,v.priority);else el.style.removeProperty(key);}this.entries.clear();}
}
function applyNoteBackdrop(modal,raw,{allowMobile=false}={}){
 const p=portal(modal);if(!p)return;const cfg=normalizeNoteBackdrop(raw),enabled=cfg.enabled&&(allowMobile||!ownerDocument(modal).body.classList.contains('is-mobile'));
 withBackdropChange(modal,()=>{modal.noteBackdropLease?.clear();p.classList.remove('pkm-single-backdrop');modal.noteBackdropControl?.dispose();modal.noteBackdropControl=null;if(!enabled)return;
  const lease=modal.noteBackdropLease=new StyleLease(),bg=p.querySelector(':scope > .modal-bg');p.classList.add('pkm-single-backdrop');for(const [key,value]of Object.entries({'background-color':noteBackdropColor(cfg),'background-image':'none',opacity:'1','backdrop-filter':'none',filter:'none','box-shadow':'none'}))lease.set(bg,key,value);modal.noteBackdropControl=observeBackdrop(modal);
 });
}
function clearNoteBackdrop(modal){withBackdropChange(modal,()=>{modal.noteBackdropControl?.dispose();modal.noteBackdropControl=null;modal.noteBackdropLease?.clear();portal(modal)?.classList.remove('pkm-single-backdrop');});}
module.exports={normalizeNoteBackdrop,changeNoteBackdrop,noteBackdropColor,observeBackdrop,withBackdropChange,applyNoteBackdrop,clearNoteBackdrop,StyleLease};
