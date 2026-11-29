'use strict';
const {translate}=require('./localization.cjs');
// Desktop pinning is device-local; Mobile pinning belongs to the current note.
const preferenceKey='pkm-suite-modal-toc-visible-v1',visibility=new WeakMap();
function tocVisible(app){if(!visibility.has(app)){let saved=false;try{saved=app.loadLocalStorage?.(preferenceKey)===true;}catch(_){}visibility.set(app,saved);}return visibility.get(app);}
function headingText(raw){return raw.replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,(_,target,label)=>label||target).replace(/<[^>]*>/g,'').replace(/\\([\\`*{}\[\]()#+.!_>~-])/g,'$1').replace(/[*_`~]/g,'').trim();}
function noteHeadings(text){
  const lines=String(text||'').replace(/^\uFEFF/,'').split(/\r?\n/),out=[],counts=new Map();
  let frontmatter=lines[0]==='---',fence=null,comment=false,html=null,previous=null;
  const add=(raw,level,line)=>{const label=headingText(raw);if(!label)return;const key=level+'\0'+label,occurrence=counts.get(key)||0;counts.set(key,occurrence+1);out.push({text:label,level,line,occurrence});};
  for(let line=0;line<lines.length;line++){
    let value=lines[line];
    if(frontmatter){if(line>0&&/^(?:---|\.\.\.)\s*$/.test(value))frontmatter=false;continue;}
    if(fence){if(new RegExp('^ {0,3}'+fence.char+'{'+fence.length+',}\\s*$').test(value))fence=null;previous=null;continue;}
    if(html){const ended=html==='blank'?!value.trim():new RegExp('</'+html+'\\s*>','i').test(value);if(ended)html=null;previous=null;continue;}
    // Comments cannot manufacture outline entries, including multi-line comments.
    if(comment){const end=value.indexOf('-->');if(end<0)continue;value=value.slice(end+3);comment=false;}
    value=value.replace(/<!--.*?-->/g,'');const opening=value.indexOf('<!--');if(opening>=0){value=value.slice(0,opening);comment=true;}

    const rawTag=value.match(/^ {0,3}<(script|pre|style|textarea)(?:\s|>|$)/i);
    if(rawTag){const tag=rawTag[1].toLowerCase();if(!new RegExp('</'+tag+'\\s*>','i').test(value))html=tag;previous=null;continue;}
    if(/^ {0,3}<\/?(?:address|article|aside|blockquote|div|dl|fieldset|figure|footer|form|h[1-6]|header|hr|main|nav|ol|p|section|table|ul)(?:\s|\/?>|$)/i.test(value)){html='blank';previous=null;continue;}
    const start=value.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if(start&&!(start[1][0]==='`'&&start[2].includes('`'))){fence={char:start[1][0],length:start[1].length};previous=null;continue;}
    if(!value.trim()||/^(?: {4}|\t| {0,3}>)/.test(value)){previous=null;continue;}
    const atx=value.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*?)|\s*)$/);
    if(atx){if(atx[1].length<=3)add((atx[2]||'').replace(/[ \t]+#+[ \t]*$/,''),atx[1].length,line);previous=null;continue;}
    const underline=value.match(/^ {0,3}(=+|-+)[ \t]*$/);
    if(underline&&previous){add(previous.text,underline[1][0]==='='?1:2,previous.line);previous=null;continue;}
    // List items / thematic breaks are not setext heading paragraphs.
    if(/^(?: {0,3}(?:[-+*]\s|\d+[.)]\s)| {0,3}(?:\*\s*){3,}$| {0,3}(?:-\s*){3,}$)/.test(value)){previous=null;continue;}
    previous=previous?{text:previous.text+' '+value.trim(),line:previous.line}:{text:value.trim(),line};
  }
  return out;
}
function viewText(view){try{if(typeof view?.getViewData==='function')return view.getViewData();if(typeof view?.editor?.getValue==='function')return view.editor.getValue();return view?.editor?.cm?.state?.doc?.toString()||'';}catch(_){return '';}}
function scrollNote(view,line){
  if(!view||!Number.isFinite(line)||line<0)return false;
  // Native Markdown modes map source line positions to their own rendered geometry.
  // applyScroll does not change the cursor, selection, focus or current mode.
  const mode=view.currentMode||(view.getMode?.()==='preview'?view.previewMode:view.editMode);
  if(typeof mode?.applyScroll==='function'){mode.applyScroll(line);return true;}
  if(view.getMode?.()!=='preview'&&typeof view.editor?.scrollIntoView==='function'){
    view.editor.scrollIntoView({from:{line,ch:0},to:{line,ch:0}},true);return true;
  }
  return false;
}
function nativeMode(view){return view?.currentMode||(view?.getMode?.()==='preview'?view.previewMode:view?.editMode);}
function nativeScrollLine(view){try{const line=nativeMode(view)?.getScroll?.();return Number.isFinite(line)?line:null;}catch(_){return null;}}
function smoothNoteScroll(view,line,{win,valid=()=>true,onStep=()=>{}}={}){
  let frame=null,cancelled=false;const mode=nativeMode(view),start=nativeScrollLine(view);
  const cancel=()=>{cancelled=true;if(frame!==null)win.cancelAnimationFrame(frame);frame=null;};
  if(!valid()||!Number.isFinite(line)||line<0)return cancel;
  if(!win?.requestAnimationFrame||win.matchMedia?.('(prefers-reduced-motion: reduce)').matches||start===null||typeof mode?.applyScroll!=='function'||Math.abs(start-line)<.01){scrollNote(view,line);onStep();return cancel;}
  const began=win.performance.now(),duration=Math.min(650,280+Math.sqrt(Math.abs(line-start))*8);
  const step=now=>{
    frame=null;if(cancelled||!valid()||nativeMode(view)!==mode)return;
    const progress=Math.min(1,Math.max(0,(now-began)/duration)),eased=1-Math.pow(1-progress,3);
    // Fractional native line coordinates work with both virtual CodeMirror and
    // the Reading renderer. No target DOM node, cursor dispatch or mode switch.
    mode.applyScroll(progress===1?line:start+(line-start)*eased);onStep();
    if(progress<1)frame=win.requestAnimationFrame(step);
  };
  frame=win.requestAnimationFrame(step);return cancel;
}
let nextLabelId=0;
class ModalToc {
  constructor({app,host,portal,actions,getView,getFile,setIcon,locale='de'}){
    this.uiText=(key,values)=>translate(locale,key,values);
    Object.assign(this,{app,host,getView,getFile});this.refs=[];this.disposed=false;this.timer=null;
    this.mobilePinned=false;this.tocFile=getFile();
    this.hovered=false;this.shown=false;this.rows=[];this.domListeners=[];this.hoverPointers=new Set();
    const doc=host.ownerDocument;this.win=doc.defaultView;this.hoverMedia=this.win.matchMedia('(hover: hover)');
    this.button=doc.createElement('button');this.button.type='button';this.button.className='ovn-note-toc-toggle';this.button.setAttribute('aria-label',this.uiText("ui.table-of-contents"));setIcon?.(this.button,'list-tree');if(!this.button.firstChild)this.button.textContent='☷';actions.append(this.button);
    this.panel=doc.createElement('nav');this.panel.className='ovn-note-toc';this.panel.hidden=true;const panelLabel=doc.createElement('span');panelLabel.hidden=true;panelLabel.id='ovn-toc-label-'+(++nextLabelId);panelLabel.textContent=this.uiText("ui.note-table-of-contents");this.panel.setAttribute('aria-labelledby',panelLabel.id);this.panel.append(panelLabel);
    this.marker=doc.createElement('span');this.marker.className='ovn-note-toc-position';this.marker.hidden=true;this.marker.setAttribute('aria-hidden','true');
    this.top=doc.createElement('button');this.top.type='button';this.top.className='ovn-note-toc-top';this.bold=doc.createElement('strong');this.top.append(this.bold);this.panel.append(this.marker,this.top,doc.createElement('hr'));
    this.list=doc.createElement('div');this.list.className='ovn-note-toc-list';this.panel.append(this.list);
    // Separate heading minimap at the note edge. The toolbar button only pins.
    this.rail=doc.createElement('div');this.rail.className='ovn-note-toc-rail';this.rail.hidden=true;this.rail.tabIndex=0;this.rail.setAttribute('role','button');
    const label=doc.createElement('span');label.className='ovn-note-toc-rail-label';label.id='ovn-toc-rail-label-'+(++nextLabelId);label.textContent=this.uiText("ui.temporarily-show-the-table-of-contents");this.rail.setAttribute('aria-labelledby',label.id);
    this.strokes=doc.createElement('div');this.strokes.className='ovn-note-toc-strokes';this.strokes.setAttribute('aria-hidden','true');this.rail.append(label,this.strokes);(portal||host).append(this.panel,this.rail);
    const openPreview=()=>{if(!this.canHover())return;this.clearHoverTimers();this.hovered=true;this.updateVisibility();};
    this.dom(this.rail,'click',openPreview);
    this.dom(this.rail,'keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();openPreview();this.top.focus({preventScroll:true});}});
    this.dom(this.hoverMedia,'change',()=>{if(!this.canHover()){this.hovered=false;this.hoverPointers.clear();this.clearHoverTimers();}this.updateVisibility();});
    this.button.addEventListener('click',()=>{
      this.clearHoverTimers();this.hoverPointers.clear();this.hovered=false;
      const visible=!this.pinned();
      if(this.mobile())this.mobilePinned=visible;else{visibility.set(app,visible);try{app.saveLocalStorage?.(preferenceKey,visible);}catch(_){}}
      this.updateVisibility();app.workspace.trigger?.('pkm-suite:modal-toc-visibility');
    });
    this.top.addEventListener('click',()=>this.jump(null));
    const enter=event=>{
      if(event.pointerType==='touch'||!this.canHover())return;
      this.hoverPointers.add(event.currentTarget);this.clearHoverTimers();
      this.hoverTimer=setTimeout(()=>{this.hoverTimer=null;this.hovered=true;this.updateVisibility();},120);
    };
    const leave=event=>{
      if(event?.type==='pointerleave')this.hoverPointers.delete(event.currentTarget);
      this.clearHoverTimers();
      this.leaveTimer=setTimeout(()=>{this.leaveTimer=null;if(this.hoverPointers.size||this.panel.querySelector(':focus-visible')||this.rail.matches(':focus-visible'))return;this.hovered=false;this.updateVisibility();},320);
    };
    for(const element of [this.rail,this.panel]){this.dom(element,'pointerenter',enter);this.dom(element,'pointerleave',leave);}
    this.dom(this.rail,'focusout',leave);
    this.dom(this.panel,'focusin',()=>this.clearHoverTimers());this.dom(this.panel,'focusout',leave);
    this.dom(this.panel,'keydown',event=>{if(event.key==='Escape'&&!this.pinned()){event.preventDefault();event.stopPropagation();this.hovered=false;this.updateVisibility();this.rail.focus({preventScroll:true});}});
    this.listen(app.workspace,'pkm-suite:modal-toc-visibility',()=>this.updateVisibility());
    this.listen(app.workspace,'editor-change',(editor,view)=>{if(view===getView()||editor===getView()?.editor){this.cancelScroll();this.schedule();}});
    this.listen(app.workspace,'layout-change',()=>{this.cancelScroll();this.schedule();});
    this.listen(app.workspace,'markdown-scroll',view=>{if(view===getView())this.scheduleActive(true);});
    this.listen(app.workspace,'pkm-suite:note-scroll-request',(view,owner)=>{if(view===getView()&&owner!=='toc')this.cancelScroll();});
    this.listen(app.vault,'modify',file=>{if(file===getFile())this.schedule();});
    this.listen(app.vault,'rename',()=>this.schedule());
    this.listen(app.metadataCache,'changed',file=>{if(file===getFile())this.schedule();});
    this.dom(host,'scroll',()=>this.scheduleActive(true),true);
    this.dom(this.list,'scroll',()=>this.scheduleActive(false),{passive:true});
    for(const element of [this.panel,this.rail])this.dom(element,'wheel',event=>this.wheelNote(event),{passive:false});
    for(const name of ['wheel','touchstart','pointerdown','keydown'])this.dom(host,name,()=>this.cancelScroll(),{capture:true,passive:true});
    this.updateVisibility();
  }
  mobile(){return this.host.ownerDocument.body.classList.contains('is-mobile');}
  pinned(){return this.mobile()?this.mobilePinned:tocVisible(this.app);}
  canHover(){return this.hoverMedia.matches&&!this.host.ownerDocument.body.classList.contains('is-mobile');}
  dom(element,name,fn,options){element.addEventListener(name,fn,options);this.domListeners.push(()=>element.removeEventListener(name,fn,options));}
  listen(emitter,name,callback){if(typeof emitter?.on==='function')this.refs.push([emitter,emitter.on(name,callback)]);}
  clearHoverTimers(){clearTimeout(this.hoverTimer);clearTimeout(this.leaveTimer);this.hoverTimer=this.leaveTimer=null;}
  cancelScroll(){this.scrollCancel?.();this.scrollCancel=null;}
  schedule(){if(this.disposed||this.timer!==null)return;this.timer=setTimeout(()=>{this.timer=null;this.updateVisibility();},120);}
  updateVisibility(){
    if(this.disposed)return;
    const file=this.getFile();if(this.mobile()&&this.tocFile!==file){this.mobilePinned=false;this.hovered=false;this.clearHoverTimers();this.cancelScroll();}this.tocFile=file;
    const pinned=this.pinned(),available=this.getView()?.file?.path===this.getFile()?.path,visible=(pinned||this.hovered)&&available;
    this.rail.hidden=pinned||!available||!this.canHover();this.rail.setAttribute('aria-expanded',String(visible));
    this.button.setAttribute('aria-expanded',String(visible));this.button.setAttribute('aria-pressed',String(pinned));
    if(visible===this.shown){this.refresh();this.position();return;}
    this.shown=visible;clearTimeout(this.hideTimer);this.hideTimer=null;
    if(this.openFrame!=null)this.win.cancelAnimationFrame(this.openFrame);this.openFrame=null;
    this.panel.inert=!visible;this.panel.setAttribute('aria-hidden',String(!visible));
    if(visible){
      this.panel.hidden=false;this.refresh();this.position();
      this.openFrame=this.win.requestAnimationFrame(()=>{this.openFrame=null;if(!this.disposed&&this.shown)this.panel.classList.add('is-open');});
    }else{
      this.panel.classList.remove('is-open');
      const delay=this.win.matchMedia('(prefers-reduced-motion: reduce)').matches?0:190;
      this.hideTimer=setTimeout(()=>{this.hideTimer=null;if(!this.disposed&&!this.shown)this.panel.hidden=true;},delay);
      this.refresh();this.position();
    }
  }
  refresh(){
    if(this.disposed||(!this.shown&&this.rail.hidden))return;
    const file=this.getFile(),view=this.getView();if(!file||view?.file?.path!==file.path)return;
    const text=viewText(view),signature=file.path+'\0'+file.basename+'\0'+text;
    this.bold.textContent=file.basename;
    if(this.signature===signature)return;this.signature=signature;const scroll=this.list.scrollTop;this.list.replaceChildren();this.strokes.replaceChildren();this.rows=[];
    this.titleStroke=this.host.ownerDocument.createElement('span');this.titleStroke.className='ovn-note-toc-stroke ovn-note-toc-title-stroke';this.strokes.append(this.titleStroke);
    for(const heading of noteHeadings(text)){
      const button=this.host.ownerDocument.createElement('button');button.type='button';button.className='ovn-note-toc-heading';button.style.setProperty('--toc-level',String(heading.level));button.textContent=heading.text;button.addEventListener('click',()=>this.jump(heading));this.list.append(button);const stroke=this.host.ownerDocument.createElement('span');stroke.className='ovn-note-toc-stroke';stroke.dataset.level=String(heading.level);stroke.style.setProperty('--toc-level',String(heading.level));this.strokes.append(stroke);this.rows.push({heading,button,stroke});
    }
    if(!this.rows.length){const empty=this.host.ownerDocument.createElement('p');empty.className='ovn-note-toc-empty';empty.textContent=this.uiText("ui.no-h1-h3-headings");this.list.append(empty);}
    this.list.scrollTop=scroll;this.scheduleActive(true);
  }
  wheelNote(event){
    if(this.disposed||event.ctrlKey||event.defaultPrevented||(!event.deltaX&&!event.deltaY))return;
    const view=this.getView();if(view?.file?.path!==this.getFile()?.path)return;
    const move=target=>{
      const horizontal=event.shiftKey&&!event.deltaX,line=event.deltaMode===1,page=event.deltaMode===2;
      target.scrollBy({left:(horizontal?event.deltaY:event.deltaX)*(line?16:page?target.clientWidth:1),
        top:(horizontal?0:event.deltaY)*(line?16:page?target.clientHeight:1),behavior:'auto'});
    };
    if(event.altKey&&this.panel.contains(event.target)){
      event.preventDefault();event.stopPropagation();move(this.list);this.scheduleActive(false);return;
    }
    const content=view.contentEl||view.containerEl,reading=view.getMode?.()==='preview';
    const scroller=reading?content?.querySelector('.markdown-preview-view'):
      view.editor?.cm?.scrollDOM||content?.querySelector('.cm-scroller');
    if(!scroller?.isConnected||!this.host.contains(scroller)||this.panel.contains(scroller))return;
    event.preventDefault();event.stopPropagation();this.cancelScroll();
    // The TOC is a portal beside the native note. Notify its existing input
    // listeners before scrolling so Top/TOC animations stop on user input.
    const routed=new this.win.WheelEvent('wheel',{bubbles:true,cancelable:true,
      deltaX:event.deltaX,deltaY:event.deltaY,deltaZ:event.deltaZ,deltaMode:event.deltaMode,
      clientX:event.clientX,clientY:event.clientY,shiftKey:event.shiftKey,
      altKey:event.altKey,metaKey:event.metaKey});
    scroller.dispatchEvent(routed);if(routed.defaultPrevented)return;
    move(scroller);this.scheduleActive(true);
  }
  jump(heading){
    if(this.disposed)return;
    const view=this.getView(),file=this.getFile();if(view?.file?.path!==file?.path)return;
    const current=heading?noteHeadings(viewText(view)).find(h=>h.level===heading.level&&h.text===heading.text&&h.occurrence===heading.occurrence):null;
    if(heading&&!current){this.refresh();return;}
    this.cancelScroll();this.app.workspace.trigger?.('pkm-suite:note-scroll-request',view,'toc');
    this.scrollCancel=smoothNoteScroll(view,current?.line||0,{win:this.win,valid:()=>!this.disposed&&this.getView()===view&&view.file===file,onStep:()=>this.scheduleActive(true)});
  }
  scheduleActive(reveal){
    if(this.disposed||(!this.shown&&this.rail.hidden))return;this.revealActive=this.revealActive||reveal;
    if(this.activeFrame!=null)return;
    this.activeFrame=this.win.requestAnimationFrame(()=>{this.activeFrame=null;const reveal=this.revealActive;this.revealActive=false;this.updateActive(reveal);});
  }
  updateActive(reveal){
    if(this.disposed||(!this.shown&&this.rail.hidden))return;
    const view=this.getView();if(view?.file?.path!==this.getFile()?.path)return;
    const line=nativeScrollLine(view)??0;
    let target=this.top,stroke=this.titleStroke;for(const row of this.rows){if(row.heading.line>line+.05)break;target=row.button;stroke=row.stroke;}
    if(this.activeButton!==target){this.activeButton?.removeAttribute('aria-current');target.setAttribute('aria-current','location');this.activeButton=target;}
    if(this.activeStroke!==stroke){this.activeStroke?.classList.remove('is-active');stroke?.classList.add('is-active');this.activeStroke=stroke;}
    if(!this.rail.hidden&&stroke){
      const top=stroke.offsetTop,bottom=top+stroke.offsetHeight;
      if(top<this.strokes.scrollTop)this.strokes.scrollTop=top;
      else if(bottom>this.strokes.scrollTop+this.strokes.clientHeight)this.strokes.scrollTop=bottom-this.strokes.clientHeight;
    }
    if(!this.shown)return;
    let rect=target.getBoundingClientRect();const panel=this.panel.getBoundingClientRect(),list=this.list.getBoundingClientRect();
    if(target!==this.top&&reveal){
      const delta=rect.top<list.top?rect.top-list.top:rect.bottom>list.bottom?rect.bottom-list.bottom:0;
      if(delta){this.list.scrollTo({top:this.list.scrollTop+delta,behavior:'instant'});rect=target.getBoundingClientRect();}
    }
    const top=target===this.top?rect.top:Math.max(rect.top,list.top),bottom=target===this.top?rect.bottom:Math.min(rect.bottom,list.bottom);
    this.marker.hidden=bottom-top<16;if(this.marker.hidden)return;
    const height=Math.max(16,Math.min(28,bottom-top-8));
    this.marker.style.height=height+'px';this.marker.style.transform='translateY('+(top-panel.top+(bottom-top-height)/2)+'px)';
  }
  position(){
    if(this.disposed||(!this.shown&&this.rail.hidden))return;
    const rect=this.host.getBoundingClientRect(),modal=this.host.closest('.lms-modal-editor-window')?.getBoundingClientRect()||rect;
    const center=(modal.top+modal.bottom)/2,railLeft=rect.right-50;
    const header=this.getView()?.headerEl||this.host.querySelector('.view-header');
    const contentTop=Math.max(rect.top,header?.getBoundingClientRect().bottom||rect.top);
    const centeredHeight=Math.max(0,Math.min(center-contentTop,rect.bottom-center)*2-32);
    if(!this.rail.hidden){
      Object.assign(this.rail.style,{position:'fixed',left:railLeft+'px',top:center+'px',maxHeight:Math.min(240,centeredHeight)+'px'});
      // Bound the enlarged hover target to note content, keeping native controls clear.
      this.rail.style.setProperty('--ovn-toc-hover-room-top',Math.max(0,center-contentTop-8)+'px');
      this.rail.style.setProperty('--ovn-toc-hover-room-bottom',Math.max(0,rect.bottom-center-8)+'px');
    }
    if(this.shown){
      const pinned=this.pinned(),right=pinned?rect.right-16:railLeft-8,width=Math.max(0,Math.min(280,right-rect.left-16));
      if(this.mobile()){
        const nav=this.button.closest('.ovn-mobile-note-toolbar')||this.host.querySelector('.ovn-mobile-note-toolbar');
        const top=Math.max(contentTop,nav?.getBoundingClientRect().bottom||contentTop)+8,bottom=Math.min(rect.bottom,this.win.innerHeight)-12;
        Object.assign(this.panel.style,{position:'fixed',left:(right-width)+'px',right:'auto',top:top+'px',translate:'none',width:width+'px',maxWidth:width+'px',maxHeight:Math.max(0,bottom-top)+'px'});
      }else{
      Object.assign(this.panel.style,{position:'fixed',left:(right-width)+'px',right:'auto',top:center+'px',translate:'0 -50%',width:width+'px',maxWidth:width+'px',maxHeight:centeredHeight+'px'});
      }
    }
    this.scheduleActive(false);
  }
  ready(){if(this.disposed)return;this.cancelScroll();this.signature=null;this.updateVisibility();}
  dispose(){
    if(this.disposed)return;this.disposed=true;this.cancelScroll();this.clearHoverTimers();clearTimeout(this.hideTimer);if(this.timer!==null)clearTimeout(this.timer);this.timer=null;
    for(const key of ['openFrame','activeFrame'])if(this[key]!=null)this.win.cancelAnimationFrame(this[key]);
    for(const remove of this.domListeners)remove();this.domListeners=[];
    for(const [emitter,ref]of this.refs)emitter.offref?.(ref);this.refs=[];this.panel.remove();this.rail.remove();this.button.remove();
  }
}
module.exports={ModalToc,noteHeadings,scrollNote,smoothNoteScroll,nativeScrollLine,tocVisible};
