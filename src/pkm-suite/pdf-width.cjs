'use strict';
const {PdfSidebars}=require('./pdf-sidebar.cjs');

// Per occurrence, in the PDF link fragment. Native page/rect/zoom options and
// aliases stay intact; the PDF asset and Suite settings are never rewritten.
const WIDTHS = Object.freeze({half:'50%', 'two-thirds':'66.666667%', full:'100%'});
const ATTRIBUTE = 'data-pkm-pdf-width';
function parseLine(text) {
  if(typeof text!=='string')return null;
  const wiki=/^ {0,3}!\[\[([^\]\r\n]+)\]\][ \t]*$/.exec(text);
  const md=!wiki&&/^ {0,3}!\[[^\]\r\n]*\]\([ \t]*(?:<([^>\r\n]+)>|([^()\s]+))[ \t]*\)[ \t]*$/.exec(text);
  if(!wiki&&!md)return null;
  const raw=wiki?wiki[1]:md[1]||md[2];
  const target=wiki?raw.split('|',1)[0]:raw;
  const path=target.split('#',1)[0];
  if(!/\.pdf$/i.test(path)||/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path))return null;
  const hash=target.indexOf('#'),parts=hash<0?[]:target.slice(hash+1).split('&');
  const own=parts.filter(p=>/^pkm-width(?:=|$)/.test(p));
  if(own.length>1||(own.length&&!Object.hasOwn(WIDTHS,own[0].slice(10))))return null;
  const start=wiki?text.indexOf('[[')+2:md[1]?text.indexOf('<')+1:text.indexOf('](')+2+text.slice(text.indexOf('](')+2).search(/\S/);
  return {text,target,path,width:own.length?own[0].slice(10):'native',start,end:start+target.length,parts,hash};
}
function withWidth(text,width) {
  const parsed=parseLine(text);
  if(!parsed||width!=='native'&&!Object.hasOwn(WIDTHS,width))return null;
  if(parsed.width===width)return text;
  const parts=parsed.parts.filter(p=>!/^pkm-width(?:=|$)/.test(p));
  if(width!=='native')parts.push('pkm-width='+width);
  const target=parsed.path+(parts.length?'#'+parts.join('&'):'');
  return text.slice(0,parsed.start)+target+text.slice(parsed.end);
}
// Fenced/indented code, YAML and HTML comments must never become PDF controls.
function sourceLines(text) {
  const result=[],lines=String(text).split(/\r?\n/);let fence=null,front=lines[0]?.trim()==='---',comment=false,raw=null;
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(front){if(i&&/^(?:---|\.\.\.)\s*$/.test(line))front=false;continue;}
    if(fence){if(new RegExp('^ {0,3}'+fence[0]+'{'+fence.length+',}[ \\t]*$').test(line))fence=null;continue;}
    if(comment){if(line.includes('-->'))comment=false;continue;}
    if(raw){if(new RegExp('</'+raw+'\\s*>','i').test(line))raw=null;continue;}
    const open=/^ {0,3}(`{3,}|~{3,})/.exec(line);if(open){fence=open[1];continue;}
    if(line.includes('<!--')){comment=!line.slice(line.indexOf('<!--')+4).includes('-->');continue;}
    const tag=/^ {0,3}<(pre|script|style|textarea)(?:\s|>)/i.exec(line);
    if(tag){if(!new RegExp('</'+tag[1]+'\\s*>','i').test(line))raw=tag[1];continue;}
    const parsed=parseLine(line);if(parsed)result.push({...parsed,line:i+1});
  }
  return result;
}
function apply(element,width) {
  if(Object.hasOwn(WIDTHS,width)){if(element.getAttribute(ATTRIBUTE)!==width)element.setAttribute(ATTRIBUTE,width);}
  else element.removeAttribute(ATTRIBUTE);
}
function pdfs(root){return [...(root.matches?.('.pdf-embed')?[root]:[]),...root.querySelectorAll('.pdf-embed')];}

class LiveWidths {
  constructor(view,isLive){
    this.view=view;this.isLive=isLive;this.sidebars=new PdfSidebars(view.contentDOM,()=>this.isLive(view.state));this.managed=new Set();this.dead=false;this.frame=0;
    const win=view.dom.ownerDocument.defaultView;this.win=win;
    this.observer=new win.MutationObserver(()=>this.schedule());
    this.observer.observe(view.contentDOM,{childList:true,subtree:true,attributes:true,attributeFilter:['class','src']});this.schedule();
  }
  schedule(){if(!this.dead&&!this.frame)this.frame=this.win.requestAnimationFrame(()=>{this.frame=0;this.refresh();});}
  refresh(){
    if(this.dead)return;
    const current=new Set(),view=this.view;
    const elements=pdfs(view.contentDOM);
    if(elements.length&&this.isLive(view.state)){
      if(this.document!==view.state.doc){this.document=view.state.doc;this.lines=new Map(sourceLines(this.document.toString()).map(p=>[p.line,p]));}
      const lines=this.lines;
      for(const element of elements){
        try{
          // CM's actual position mapping works with virtualized documents;
          // never guess by basename, global DOM order or visual proximity.
          const line=element.closest('.cm-line')||element;
          const pos=view.posAtDOM(line,0),parsed=lines.get(view.state.doc.lineAt(pos).number);
          if(!parsed)continue;
          const siblings=pdfs(line);if(siblings.length!==1)continue;
          apply(element,parsed.width);current.add(element);
        }catch(_){/* An unresolved native widget keeps its existing layout. */}
      }
    }
    for(const element of this.managed)if(!current.has(element))apply(element,'native');
    this.managed=current;this.sidebars.refresh();
  }
  destroy(){this.sidebars.destroy();this.dead=true;this.observer.disconnect();if(this.frame)this.win.cancelAnimationFrame(this.frame);for(const e of this.managed)apply(e,'native');this.managed.clear();}
}
function normalizedPath(path){try{return decodeURIComponent(String(path).split('#',1)[0]);}catch(_){return null;}}
function renderReading(root,context,source,resolvePath=path=>path){
  const lines=sourceLines(source),groups=new Map(),managed=new Set();
  for(const element of pdfs(root)){
    const section=context.getSectionInfo?.(element);if(!section)continue;
    const key=section.lineStart+':'+section.lineEnd;
    if(!groups.has(key))groups.set(key,{section,elements:[]});groups.get(key).elements.push(element);
  }
  for(const {section,elements} of groups.values()){
    const candidates=lines.filter(p=>p.line>section.lineStart&&p.line<=section.lineEnd+1);
    if(candidates.length!==elements.length)continue;
    for(let i=0;i<elements.length;i++){
      const element=elements[i],parsed=candidates[i],src=element.getAttribute('src')||element.getAttribute('data-href');
      if(src&&normalizedPath(resolvePath(normalizedPath(src)))!==normalizedPath(resolvePath(normalizedPath(parsed.path))))continue;
      apply(element,parsed.width);managed.add(element);
    }
  }
  return managed;
}
module.exports={PdfSidebars,WIDTHS,ATTRIBUTE,parseLine,withWidth,sourceLines,LiveWidths,renderReading,apply};
