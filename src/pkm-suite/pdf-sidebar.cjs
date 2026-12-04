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
const HEIGHT_FIT='data-pkm-pdf-height-fit';
const ROUNDING_OVERFLOW='data-pkm-pdf-rounding-overflow';
const fitObservers=new WeakMap();

// PDF.js keeps the named zoom mode in its viewer, not on the rendered page.
// Observe changes only for the embedded viewers managed by this module.
function acquireFitObserver(win) {
  const proto=(win.pdfjsViewer||globalThis.pdfjsViewer)?.PDFViewer?.prototype;
  if(typeof proto?.update!=='function')return null;
  let state=fitObservers.get(proto);
  if(!state){
    const original=proto.update;
    const callbacks=new WeakMap();
    const viewers=new WeakMap();
    const wrapped=function(...args){
      const result=original.apply(this,args);
      const viewport=this.container;
      if(viewport?.classList.contains('pdf-viewer-container')&&viewport.closest('.pdf-embed')){
        viewers.set(viewport,this);
        for(const callback of callbacks.get(viewport)||[])callback(this);
      }
      return result;
    };
    state={proto,original,wrapped,callbacks,viewers,users:0};
    fitObservers.set(proto,state);
    proto.update=wrapped;
  }
  state.users++;
  return {
    watch(viewport,callback){
      const list=state.callbacks.get(viewport)||new Set();
      list.add(callback);
      state.callbacks.set(viewport,list);
      const viewer=state.viewers.get(viewport);
      if(viewer)callback(viewer);
      return ()=>list.delete(callback);
    },
    release(){
      if(--state.users)return;
      if(proto.update===state.wrapped)proto.update=state.original;
      fitObservers.delete(proto);
    }
  };
}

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
    if(!this.fitObserver&&pdfs.length)this.fitObserver=acquireFitObserver(this.win);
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
    if(!this.entries.size&&this.fitObserver){this.fitObserver.release();this.fitObserver=null;}
  }
  updatePageFit(content,state,pages){
    const viewport=content.querySelector(':scope > .pdf-viewer-container');
    const pageStack=pages===1?viewport?.querySelector('.pdfViewer'):null;
    const page=pageStack?.querySelector('.page');
    if(state.viewport!==viewport||state.pageStack!==pageStack||state.page!==page){
      this.releasePageFit(state);
      state.viewport=viewport;
      state.pageStack=pageStack;
      state.page=page;
      if(page){this.resize?.observe(viewport);this.resize?.observe(pageStack);this.resize?.observe(page);}
    }
    if(!viewport||!page)return;
    if(!state.releaseFit&&this.fitObserver){
      state.releaseFit=this.fitObserver.watch(viewport,viewer=>{
        const heightFit=viewer.pagesCount===1&&viewer.currentScaleValue==='page-height';
        if(viewport.hasAttribute(HEIGHT_FIT)!==heightFit)viewport.toggleAttribute(HEIGHT_FIT,heightFit);
        this.schedule();
      });
    }
    const rect=page.getBoundingClientRect();
    const frame=viewport.getBoundingClientRect();
    const ratio=frame.height/viewport.offsetHeight;
    const top=(rect.top-frame.top)/ratio-viewport.clientTop+viewport.scrollTop;
    // PDF.js rounds its fitted page and the native scroll area independently.
    // Use the page bounds to ignore trailing space without hiding a zoomed page.
    const fits=rect.height>0&&viewport.clientHeight>0&&top>=-1&&top+rect.height/ratio<=viewport.clientHeight+1;
    if(viewport.hasAttribute(PAGE_FITS)!==fits)viewport.toggleAttribute(PAGE_FITS,fits);
    // Keep the native width and scrolling. Removing the gutter would refit the page.
    const excess=viewport.scrollHeight-viewport.clientHeight;
    const rounding=viewport.clientHeight>0&&excess>0&&excess<=4&&viewport.scrollWidth-viewport.clientWidth<=4;
    if(viewport.hasAttribute(ROUNDING_OVERFLOW)!==rounding)viewport.toggleAttribute(ROUNDING_OVERFLOW,rounding);
  }
  releasePageFit(state){
    state.releaseFit?.();
    state.releaseFit=null;
    if(state.viewport){state.viewport.removeAttribute(PAGE_FITS);state.viewport.removeAttribute(HEIGHT_FIT);state.viewport.removeAttribute(ROUNDING_OVERFLOW);this.resize?.unobserve(state.viewport);}
    if(state.pageStack)this.resize?.unobserve(state.pageStack);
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
  destroy(){if(this.dead)return;this.dead=true;this.observer.disconnect();this.resize?.disconnect();if(this.frame)this.win.cancelAnimationFrame(this.frame);for(const[e,s]of this.entries)this.release(e,s);this.entries.clear();this.fitObserver?.release();}
}
module.exports={PdfSidebars,guardThumbnail};
