'use strict';
// One owned stylesheet per managed Obsidian document. textContent never parses HTML.
function apply(body,entry,enabled,css){
 if(!enabled){clear(entry);return;}
 const doc=body.ownerDocument;
 if(!entry.additionalStyle){entry.additionalStyle=doc.createElement('style');entry.additionalStyle.setAttribute('data-pkm-additional-styling','');}
 const style=entry.additionalStyle;
 if(style.textContent!==css)style.textContent=css;
 if(!style.isConnected)(doc.head||doc.documentElement).appendChild(style);
}
function clear(entry){entry.additionalStyle?.remove();entry.additionalStyle=null;}
module.exports={apply,clear};
