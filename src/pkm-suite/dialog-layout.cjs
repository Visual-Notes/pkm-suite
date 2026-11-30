'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
// Suite-owned form dialogs only. Move existing nodes, never clone controls or
// replace handlers. Business logic continues to own drafts, validation and saves.
const active=new WeakMap();
const SPECIAL='.lms-modal-editor-window,.lms-image-lightbox-modal,.ec-calendar-modal,.pkm-mobile-note-form';
const FOOTERS='.lms-image-remove-actions,.cmgr-footer,.ovn-properties-footer,.ovn-modal-actions,.vtn-new-note-actions,.vtn-new-folder-actions,.vtn-modal-actions,.vtn-command-alias-actions,.tk-form-actions,.pkm-suite-read-status-actions';
const MESSAGES='.cmgr-catalog-save-status,.cmgr-catalog-help,.cmgr-rename-status,.cmgr-bulk-error,.ovn-filter-save-status,.ovn-form-error,.tk-form-status,.pkm-suite-error,[role="status"],[role="alert"]';
let formId=0;
function attach(modal){
 const el=modal.modalEl,content=modal.contentEl,doc=el?.ownerDocument,win=doc?.defaultView;
 el?.classList?.add('pkm-suite-modal');
 if(!content?.querySelectorAll||!doc?.createElement||!win?.MutationObserver||el.matches(SPECIAL)||el.querySelector('.tk-event-mobile-header'))return null;
 const previous=active.get(modal);if(previous?.active){previous.refresh();return previous;}
 const make=cls=>{const node=doc.createElement('div');node.className=cls;return node;};
 let header=el.querySelector(':scope > .modal-header,:scope > .ovn-filter-header');
 if(!header){header=make('modal-header');el.insertBefore(header,content);}
 let title=modal.titleEl&&el.contains(modal.titleEl)?modal.titleEl:header.querySelector('.modal-title');
 if(!title){title=doc.createElement('h2');title.className='modal-title';title.append(...header.childNodes);header.append(title);}
 if(title.parentElement!==header)header.append(title);
 const promote=!title.textContent.trim();header.classList.add('pkm-dialog-header');title.classList.add('pkm-dialog-title');
 let close=el.querySelector('.modal-close-button')||[...el.querySelectorAll(':scope > .modal-header-button')].find(button=>button.querySelector('svg.lucide-x'));
 if(!close){close=doc.createElement('button');close.type='button';close.className='modal-close-button';close.textContent='×';close.onclick=()=>modal.close();el.append(close);}
 close.classList.add('pkm-dialog-close');if(!close.getAttribute('aria-label'))close.setAttribute('aria-label',modal.closeButtonLabel??uiText("ui.close-dialog"));
 el.classList.add('pkm-dialog-layout');
 const external=el.querySelector(':scope > .ovn-filter-footer');
 // Keep real form association and native form submission intact.
 const onlyForm=[...content.children].find(n=>n.tagName==='FORM'&&content.children.length===1);
 const root=onlyForm||content;content.classList.add('pkm-dialog-content');if(onlyForm)onlyForm.classList.add('pkm-dialog-content');
 let body=null,footer=null,messages=null,actions=null,actionNode=null,disposed=false,running=false,lastMessages=null,lastMessageText='';
 const eligible=node=>node&&node.closest('.modal')===el;
 function refresh(){
  if(disposed||running)return;running=true;const focused=doc.activeElement;
  try{
   if(external){
    body=content;body.classList.add('pkm-dialog-body');footer=external;
    const next=[...external.querySelectorAll('.ovn-modal-actions')].at(-1);if(next)actionNode=next;
   }else{
    if(!body?.isConnected||body.parentElement!==root){body=make('pkm-dialog-body');root.prepend(body);}
    const candidates=[...root.querySelectorAll(FOOTERS)].filter(node=>{const form=node.closest('form');return eligible(node)&&(node.parentElement===root||node.parentElement===body||form&&(form.parentElement===root||form.parentElement===body));});
    const next=candidates.at(-1);
    if(next)actionNode=next;else if(!actionNode?.isConnected){
     const children=[...root.children,...body.children],last=children.filter(node=>!node.classList.contains('pkm-dialog-footer')).at(-1);
     if(last?.matches('.setting-item')&&last.querySelector('button')&&!last.querySelector('input,select,textarea'))actionNode=last;
     else{
      const buttons=[...root.children,...body.children].filter(node=>node.tagName==='BUTTON'&&!node.classList.contains('pkm-dialog-close'));
      if(buttons.length){actionNode=make('pkm-dialog-button-row');for(const button of buttons)actionNode.append(button);}
     }
    }
    if(!footer?.isConnected||footer.parentElement!==root){footer=make('pkm-dialog-footer');root.append(footer);messages=actions=null;}
    for(const node of [...root.childNodes])if(node!==body&&node!==footer)body.append(node);
   }
   footer.classList.add('pkm-dialog-footer');
   if(!messages?.isConnected||messages.parentElement!==footer){messages=make('pkm-dialog-messages');footer.prepend(messages);}
   if(!actions?.isConnected||actions.parentElement!==footer){actions=make('pkm-dialog-actions');footer.append(actions);}
   if(actionNode?.isConnected||actionNode?.classList.contains('pkm-dialog-button-row')){
    if(actionNode.parentElement!==actions){
     // Some creation dialogs keep their footer inside a form but their first
     // field outside it. Explicit ownership preserves Enter/native validation.
     for(const control of actionNode.querySelectorAll('button,input,select,textarea')){
      const form=control.form;if(form&&!actionNode.contains(form)){form.id||=('pkm-dialog-form-'+(++formId));control.setAttribute('form',form.id);}
     }
     actions.replaceChildren(actionNode);
    }
   }
   // Known status/help nodes move together, above the original action row.
   const statusNodes=new Set([...root.querySelectorAll(MESSAGES),...footer.querySelectorAll(MESSAGES),...(actionNode?.querySelectorAll('.cmgr-hint,.ovn-picker-count')||[]),modal.status,modal.error,modal.savedStatus]);
   for(const node of statusNodes)if(node?.nodeType===1&&eligible(node)&&node!==messages&&!node.contains(actions)&&!node.querySelector('button,input,select,textarea')&&node.parentElement!==messages&&!node.closest('.pkm-dialog-messages'))messages.append(node);
   for(const node of [...footer.childNodes])if(node!==messages&&node!==actions)messages.append(node);
   // Long comments may scroll; the current result stays visible above actions.
   if(lastMessages!==messages||lastMessageText!==messages.textContent){lastMessages=messages;lastMessageText=messages.textContent;messages.scrollTop=messages.scrollHeight;}
   if(promote){const heading=[...body.children].find(node=>/^H[123]$/.test(node.tagName));if(heading){heading.classList.add('pkm-dialog-source-title');if(title.textContent!==heading.textContent)title.textContent=heading.textContent;}}
   footer.hidden=!actions.querySelector('button,input[type="submit"]')&&!messages.textContent.trim();
   if(focused&&focused!==doc.body&&focused.isConnected&&doc.activeElement!==focused)focused.focus?.({preventScroll:true});
  }finally{running=false;}
 }
 const original=modal.onClose;
 const controller={get active(){return !disposed;},refresh,dispose(){if(disposed)return;disposed=true;observer.disconnect();active.delete(modal);if(modal.onClose===closing)modal.onClose=original;}};
 function closing(...args){controller.dispose();return original?.apply(this,args);}
 modal.onClose=closing;
 const observer=new win.MutationObserver(()=>{if(!el.isConnected){controller.dispose();return;}refresh();});
 active.set(modal,controller);refresh();observer.observe(content,{childList:true,subtree:true});if(external)observer.observe(external,{childList:true,subtree:true});if(el.parentElement)observer.observe(el.parentElement,{childList:true});
 return controller;
}
module.exports={attach};
