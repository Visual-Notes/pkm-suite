'use strict';
// Presentation only: no file names, links, frontmatter or note text are written.
const SOFT='\u00ad',words=new Map();let patterns=null,maxPattern=0;
function dictionary(){
 if(patterns)return patterns;
 patterns=new Map();
 for(const pattern of require('./vendor/de-hyphenation-patterns.cjs').split(' ')){
  let key='',values=[0];
  for(const character of pattern){
   if(character>='0'&&character<='9')values[values.length-1]=Number(character);
   else{key+=character;values.push(0);}
  }
  const previous=patterns.get(key);
  if(previous)values=values.map((v,i)=>Math.max(v,previous[i]||0));
  patterns.set(key,Uint8Array.from(values));maxPattern=Math.max(maxPattern,key.length);
 }
 return patterns;
}
function wordWithBreaks(word){
 if(word.length<12 || word.length>256)return word;
 if(words.has(word))return words.get(word);
 // Match using composed letters, but emit the original graphemes (macOS may
 // expose decomposed umlauts). Normalization never reaches displayed bytes.
 const letters=Array.from(word.matchAll(/\P{M}\p{M}*/gu),m=>m[0]);
 if(letters.length<12||letters.length>128)return word;
 const lower=letters.map(letter=>letter.normalize('NFC').toLowerCase()).join('');
 if(!/^[a-zäöüß]+$/iu.test(lower)||lower.length!==letters.length)return word;
 const map=dictionary(),padded='.'+lower+'.',weights=new Uint8Array(padded.length+1);
 for(let start=0;start<padded.length;start++)for(let end=start+1;end<=Math.min(padded.length,start+maxPattern);end++){
  const values=map.get(padded.slice(start,end));if(!values)continue;
  for(let i=0;i<values.length;i++)weights[start+i]=Math.max(weights[start+i],values[i]);
 }
 let result='';
 for(let i=0;i<letters.length;i++){
  if(i>=2 && i<=letters.length-2 && weights[i+1]%2===1)result+=SOFT;
  result+=letters[i];
 }
 if(words.size>=1024)words.delete(words.keys().next().value);
 words.set(word,result);return result;
}
function hyphenateGerman(text){
 const original=String(text??'');
 // Preserve intentional soft hyphens, addresses and machine-like identifiers.
 if(original.includes(SOFT)||/\b(?:https?:\/\/|www\.)/iu.test(original))return original;
 return original.replace(/[\p{L}\p{M}\p{N}_]+/gu,wordWithBreaks);
}
function formatTitle(element,title){
 const original=String(title??''),language=element.closest('[lang]')?.getAttribute('lang')||element.ownerDocument.documentElement.lang||'';
 const text=/^de(?:[-_]|$)/iu.test(language)?hyphenateGerman(original):original;
 element.textContent=text;
 if(text!==original){element.setAttribute('data-pkm-hyphenated-title','de');element.setAttribute('aria-label',original);}
 else{if(element.hasAttribute('data-pkm-hyphenated-title'))element.removeAttribute('aria-label');element.removeAttribute('data-pkm-hyphenated-title');}
 return element;
}
function installCopyGuard(root){
 const doc=root.ownerDocument;
 const copy=event=>{
  if(event.defaultPrevented||!event.clipboardData)return;
  const selection=doc.defaultView.getSelection();if(!selection||selection.isCollapsed||selection.rangeCount!==1)return;
  const ancestor=selection.getRangeAt(0).commonAncestorContainer;
  const element=ancestor.nodeType===1?ancestor:ancestor.parentElement;
  const title=element?.closest('[data-pkm-hyphenated-title="de"]');
  if(!title||!root.contains(title))return;
  const text=selection.toString();if(!text.includes(SOFT))return;
  event.clipboardData.setData('text/plain',text.replace(/\u00ad/gu,''));event.preventDefault();
 };
 doc.addEventListener('copy',copy);return()=>doc.removeEventListener('copy',copy);
}
module.exports={hyphenateGerman,formatTitle,installCopyGuard};
