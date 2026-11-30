'use strict';
const {translate}=require('./localization.cjs');
// Move the existing controls, preserving their submit/cancel handlers and form
// association. Only the presentation changes; template and folder state stay owned
// by the originating VN/VTN dialog.
// Android may shrink only visualViewport while keeping the layout viewport.
// Keep the page and footer within that visible area; release every listener.
function mobileFormViewport(el){
 const win=el.ownerDocument.defaultView,viewport=win.visualViewport;
 const update=()=>{
  const height=viewport?.height||win.innerHeight,top=Math.max(0,viewport?.offsetTop||0);
  el.style.setProperty('--pkm-form-viewport-height',Math.min(height,win.innerHeight)+'px');
  el.style.setProperty('--pkm-form-viewport-top',top+'px');
 };
 update();win.addEventListener('resize',update);viewport?.addEventListener('resize',update);viewport?.addEventListener('scroll',update);
 return()=>{win.removeEventListener('resize',update);viewport?.removeEventListener('resize',update);viewport?.removeEventListener('scroll',update);
  el.style.removeProperty('--pkm-form-viewport-height');el.style.removeProperty('--pkm-form-viewport-top');};
}
// A form opens as an overview. Focus the non-editable dialog, not an input;
// Obsidian's later initial-input focus must be disabled on mobile as well.
function startMobileForm(modal){
 modal.hasInitialInputFocus=false;
 const el=modal.modalEl;el.tabIndex=-1;el.focus({preventScroll:true});
 el.scrollTop=0;modal.contentEl.scrollTop=0;
}
function mobileNoteForm(modal,{heading,footerContent,error,onBack,locale='de'}){
 const uiText=(key,values)=>translate(locale,key,values);
 const el=modal.modalEl,body=modal.contentEl,doc=el.ownerDocument;
 const mobile=doc.body.classList.contains('is-mobile');
 modal.containerEl.classList.toggle('pkm-mobile-note-form-container',mobile);
 if(!mobile){
  el.classList.remove('pkm-mobile-note-form');body.classList.remove('pkm-mobile-note-form-body');return null;
 }
 const header=doc.createElement('div');header.className='pkm-mobile-note-form-header';
 const back=doc.createElement('button');back.type='button';back.className='pkm-mobile-note-form-back';back.setAttribute('aria-label',uiText("calendar.back"));
 back.innerHTML='<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7M5 12h14"/></svg>';
 back.addEventListener('click',onBack);heading.textContent=uiText("ui.new-note");header.append(back,heading);body.before(header);
 const footer=doc.createElement('div');footer.className='pkm-mobile-note-form-footer';
 if(error&&!footerContent.contains(error))footer.append(error);
 footer.append(footerContent);body.after(footer);
 body.querySelectorAll('.vnt-note-template-status').forEach(node=>node.remove());
 body.querySelectorAll('.vnt-note-search,.vtn-move-search').forEach(node=>{
  for(const label of body.querySelectorAll('label[for]'))if(label.htmlFor===node.id)label.removeAttribute('for');
  node.remove();
 });
 const input=body.querySelector('.vnt-note-title-input');if(input)input.placeholder=uiText("ui.note-name");
 el.classList.add('pkm-mobile-note-form');body.classList.add('pkm-mobile-note-form-body');
 const releaseViewport=mobileFormViewport(el);
 startMobileForm(modal);
 let disposed=false;return{dispose(){if(disposed)return;disposed=true;releaseViewport();header.remove();footer.remove();
  // Keep page painting until the native closing portal is actually detached.
 }};
}
module.exports={mobileNoteForm,mobileFormViewport,startMobileForm};
