'use strict';
const {applyNoteBackdrop,clearNoteBackdrop,observeBackdrop}=require('./backdrop.cjs');
const active=new WeakMap();
function attach(modal,provider,registry){
 const el=modal.modalEl,p=modal.containerEl?.classList?.contains('modal-container')?modal.containerEl:el?.closest?.('.modal-container');
 if(!p?.isConnected||['lms-modal-editor-window','lms-image-lightbox-modal'].some(c=>el.classList.contains(c)))return;
 active.get(modal)?.dispose();let disposed=false;const prior=modal.onClose;
 const controller={apply(){if(!disposed)applyNoteBackdrop(modal,provider(),{allowMobile:true});},dispose(){monitor.dispose();cleanup();}};
 const cleanup=()=>{if(disposed)return;disposed=true;clearNoteBackdrop(modal);registry?.delete(controller);active.delete(modal);if(modal.onClose===close)modal.onClose=prior;};
 const monitor=observeBackdrop(modal,{passive:true,onDetached:cleanup});
 const close=function(...args){try{return prior?.apply(this,args);}finally{monitor.disposeWhenDetached();}};
 modal.onClose=close;active.set(modal,controller);registry?.add(controller);controller.apply();return controller;
}
module.exports={attach};
