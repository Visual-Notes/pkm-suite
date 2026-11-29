'use strict';
const {observeBackdrop,StyleLease}=require('./backdrop.cjs');
const active=new WeakMap();
const excluded=['lms-modal-editor-window','lms-image-lightbox-modal','ec-calendar-modal'];
function findParent(modal){
 const doc=modal.modalEl?.ownerDocument,win=doc?.defaultView;if(!win)return null;
 return [...doc.querySelectorAll('.modal-container')].filter(p=>p!==modal.containerEl&&p.isConnected&&!p.classList.contains('pkm-modal-pending')&&p.getClientRects().length&&win.getComputedStyle(p).display!=='none'&&win.getComputedStyle(p).visibility!=='hidden').map((p,i)=>({p,i,z:parseInt(win.getComputedStyle(p).zIndex)||0})).sort((a,b)=>a.z-b.z||a.i-b.i).at(-1)?.p||null;
}
function attach(modal,parent){
 const el=modal.modalEl,doc=el?.ownerDocument,win=doc?.defaultView,parentEl=parent?.querySelector(':scope > .modal');
 if(!win||!parentEl?.isConnected||!el.isConnected||excluded.some(c=>el.classList.contains(c)))return;
 active.get(modal)?.dispose();
 const mobilePage=doc.body.classList.contains('is-mobile')&&(el.classList.contains('ec-event-edit-modal')||el.classList.contains('pkm-mobile-note-form'));
 const lease=new StyleLease(),priorClose=modal.onClose;let control,observer,disposed=false;
 const update=()=>{if(disposed||mobilePage||!parentEl.isConnected)return;const width=parentEl.offsetWidth;if(!(width>0))return;const inset=width>700?48:16;lease.set(el,'--pkm-parent-modal-max-width',Math.max(1,width-inset)+'px');lease.set(el,'max-width','min(var(--pkm-parent-modal-max-width), calc(100vw - 16px))');lease.set(el,'min-width','0');lease.set(el,'box-sizing','border-box');};
 const cleanup=()=>{if(disposed)return;disposed=true;observer?.disconnect();win.removeEventListener('resize',update);lease.clear();if(modal.onClose===close)modal.onClose=priorClose;active.delete(modal);};
 const close=function(...args){try{return priorClose?.apply(this,args);}finally{control.disposeWhenDetached();}};
 control=observeBackdrop(modal,{inheritFrom:parent,onDetached:cleanup});
 modal.onClose=close;update();if(!mobilePage&&win.ResizeObserver){observer=new win.ResizeObserver(update);observer.observe(parentEl);}win.addEventListener('resize',update);
 active.set(modal,{dispose(){control.dispose();cleanup();}});
}
module.exports={findParent,attach};
