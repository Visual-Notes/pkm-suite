'use strict';

// The native thumbnail helper can walk out of an embedded viewer when all
// thumbnails fit. Bound only that synchronous operation to its PDF embed.
// Native page scrolling, selection and keyboard handling still run unchanged.
const guards=new WeakMap();
function guardThumbnail(win,element) {
  const proto=(win.pdfjsViewer||globalThis.pdfjsViewer)?.PDFThumbnailViewer?.prototype;
  if(typeof proto?.scrollThumbnailIntoView!=='function')return null;
  let state=guards.get(proto);
  if(!state){
    const original=proto.scrollThumbnailIntoView,embeds=new Map();
    const wrapped=function(...args){
      const embed=this.container?.closest?.('.pdf-embed');
      const owner=embeds.get(embed);
      if(!owner||owner.win.document.body.classList.contains('is-mobile'))return original.apply(this,args);
      const parents=[];
      for(let p=embed.parentElement;p;p=p.parentElement)parents.push([p,p.scrollTop,p.scrollLeft]);
      try{return original.apply(this,args);}
      finally{for(const[p,top,left]of parents){if(p.scrollTop!==top)p.scrollTop=top;if(p.scrollLeft!==left)p.scrollLeft=left;}}
    };
    state={proto,original,wrapped,embeds};guards.set(proto,state);proto.scrollThumbnailIntoView=wrapped;
  }
  const owner=state.embeds.get(element);state.embeds.set(element,{win,count:(owner?.count||0)+1});
  let live=true;
  return()=>{
    if(!live)return;live=false;
    const owner=state.embeds.get(element);if(owner?.count>1)owner.count--;else state.embeds.delete(element);
    if(!state.embeds.size){if(state.proto.scrollThumbnailIntoView===state.wrapped)state.proto.scrollThumbnailIntoView=state.original;guards.delete(proto);}
  };
}
const ATTRIBUTE='data-pkm-pdf-sidebar';
const DEFAULT_ATTRIBUTE='data-pkm-pdf-default-width';
const PAGE_FITS='data-pkm-pdf-page-fits';
const VARIABLES=['--pkm-pdf-sidebar-width','--pkm-pdf-base-width'];
const WIDTHS={half:'50%','two-thirds':'66.666667%',full:'100%'};
class PdfSidebars {
  constructor(root,active=()=>true){
    this.root=root;this.active=active;this.win=root.ownerDocument.defaultView;this.entries=new Map();this.frame=0;this.dead=false;
    this.observer=new this.win.MutationObserver(()=>this.schedule());
    this.observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['class','style','max','data-pkm-pdf-width']});
    this.resize=this.win.ResizeObserver?new this.win.ResizeObserver(()=>this.schedule()):null;
    this.schedule();
  }
  schedule(){if(!this.dead&&!this.frame)this.frame=this.win.requestAnimationFrame(()=>{this.frame=0;this.refresh();});}
  refresh(){
    if(this.dead)return;
    const current=new Set(),enabled=this.active()&&!this.win.document.body.classList.contains('is-mobile');
    const pdfs=enabled?[...(this.root.matches?.('.pdf-embed')?[this.root]:[]),...this.root.querySelectorAll('.pdf-embed')]:[];
    for(const element of pdfs){
      const content=element.querySelector('.pdf-content-container'),sidebar=element.querySelector('.pdf-sidebar-container');
      if(!content||!sidebar)continue;
      current.add(element);
      let state=this.entries.get(element);
      if(!state){
        state={attribute:element.getAttribute(ATTRIBUTE),defaultAttribute:element.getAttribute(DEFAULT_ATTRIBUTE),initialized:false,toggle:null,opening:false,vars:new Map(VARIABLES.map(k=>[k,[element.style.getPropertyValue(k),element.style.getPropertyPriority(k)]])),release:null,sidebar};
        this.entries.set(element,state);this.resize?.observe(element);this.resize?.observe(sidebar);
      }
      if(state.sidebar!==sidebar){this.resize?.unobserve(state.sidebar);state.sidebar=sidebar;state.initialized=false;this.resize?.observe(sidebar);}
      if(!state.release)state.release=guardThumbnail(this.win,element);
      const explicit=WIDTHS[element.getAttribute('data-pkm-pdf-width')]||element.style.width;
      if(!explicit){if(element.getAttribute(DEFAULT_ATTRIBUTE)!=='two-thirds')element.setAttribute(DEFAULT_ATTRIBUTE,'two-thirds');}
      else this.restoreDefault(element,state);
      // Native initialization may restore a closed sidebar after rendering.
      // Honor the first real user toggle, including a deliberate close.
      const toggle=element.querySelector('.pdf-toolbar-left .clickable-icon svg.lucide-layout-list')?.closest('.clickable-icon');
      if(state.toggle!==toggle){
        state.toggle?.removeEventListener('click',state.onToggle,true);state.toggle=toggle;
        state.onToggle=event=>{if(event.isTrusted&&!state.opening)state.initialized=true;};
        toggle?.addEventListener('click',state.onToggle,true);
      }
      const pages=Number(element.querySelector('.pdf-page-input')?.getAttribute('max'));
      this.updatePageFit(content,state,pages);
      if(!state.initialized&&toggle&&Number.isInteger(pages)&&pages>0&&element.querySelector('.page canvas')&&
          content.classList.contains('sidebarOpen')!==(pages>1)&&!content.classList.contains('sidebarMoving')){
        state.opening=true;try{toggle.click();}finally{state.opening=false;}
      }
      const open=content.classList.contains('sidebarOpen'),width=sidebar.getBoundingClientRect().width;
      if(open&&width>0){
        const base=WIDTHS[element.getAttribute('data-pkm-pdf-width')]||element.style.width||WIDTHS['two-thirds'];
        this.variable(element,'--pkm-pdf-base-width',base);this.variable(element,'--pkm-pdf-sidebar-width',width+'px');
        if(element.getAttribute(ATTRIBUTE)!=='open')element.setAttribute(ATTRIBUTE,'open');
      }else this.restoreStyle(element,state);
    }
    for(const[element,state]of this.entries)if(!current.has(element)){this.release(element,state);this.entries.delete(element);}
  }
  updatePageFit(content,state,pages){
    const viewport=content.querySelector(':scope > .pdf-viewer-container');
    const page=pages===1?viewport?.querySelector('.pdfViewer .page'):null;
    if(state.viewport!==viewport||state.page!==page){
      this.releasePageFit(state);
      state.viewport=viewport;
      state.page=page;
      if(viewport&&page){this.resize?.observe(viewport);this.resize?.observe(page);}
    }
    if(!viewport||!page)return;
    const rect=page.getBoundingClientRect();
    const top=rect.top-viewport.getBoundingClientRect().top-viewport.clientTop+viewport.scrollTop;
    // PDF.js rounds its fitted page and the native scroll area independently.
    // Use the page bounds to ignore trailing space without hiding a zoomed page.
    const fits=rect.height>0&&viewport.clientHeight>0&&top>=-1&&top+rect.height<=viewport.clientHeight+1;
    if(viewport.hasAttribute(PAGE_FITS)!==fits)viewport.toggleAttribute(PAGE_FITS,fits);
  }
  releasePageFit(state){
    if(state.viewport){state.viewport.removeAttribute(PAGE_FITS);this.resize?.unobserve(state.viewport);}
    if(state.page)this.resize?.unobserve(state.page);
  }
  variable(element,key,value){if(element.style.getPropertyValue(key)!==value)element.style.setProperty(key,value);}
  restoreStyle(element,state){
    if(state.attribute===null){if(element.hasAttribute(ATTRIBUTE))element.removeAttribute(ATTRIBUTE);}
    else if(element.getAttribute(ATTRIBUTE)!==state.attribute)element.setAttribute(ATTRIBUTE,state.attribute);
    for(const[key,[value,priority]]of state.vars){
      if(value){if(element.style.getPropertyValue(key)!==value||element.style.getPropertyPriority(key)!==priority)element.style.setProperty(key,value,priority);}
      else if(element.style.getPropertyValue(key))element.style.removeProperty(key);
    }
  }
  restoreDefault(element,state){
    if(state.defaultAttribute===null){if(element.hasAttribute(DEFAULT_ATTRIBUTE))element.removeAttribute(DEFAULT_ATTRIBUTE);}
    else if(element.getAttribute(DEFAULT_ATTRIBUTE)!==state.defaultAttribute)element.setAttribute(DEFAULT_ATTRIBUTE,state.defaultAttribute);
  }
  release(element,state){state.toggle?.removeEventListener('click',state.onToggle,true);this.restoreStyle(element,state);this.restoreDefault(element,state);this.releasePageFit(state);this.resize?.unobserve(element);this.resize?.unobserve(state.sidebar);state.release?.();}
  destroy(){if(this.dead)return;this.dead=true;this.observer.disconnect();this.resize?.disconnect();if(this.frame)this.win.cancelAnimationFrame(this.frame);for(const[e,s]of this.entries)this.release(e,s);this.entries.clear();}
}
module.exports={PdfSidebars,guardThumbnail};
