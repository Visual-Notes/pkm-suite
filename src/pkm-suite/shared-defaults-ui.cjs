'use strict';
const D=require('./shared-defaults.cjs');
const {translate}=require('./localization.cjs');
function label(t,key,value){
 if(value===null)return t(key==='template'?'defaults.emptyNote':'defaults.noChoice');
 if(value==='')return t('defaults.root');
 if(typeof value==='boolean')return t(value?'defaults.on':'defaults.off');
 return String(value)+(D.FIELDS[key].min?' px':'');
}
function origin(t,id){return t(id==='visual-navigator'?'tab.visual-navigator':'tab.vault-tree-navigator');}
function render(suite,root,{Setting,Modal,SuggestModal,TFile,TFolder,Notice},redraw,section='defaults'){
 const t=(key,values)=>translate(suite.locale,key,values);
 const errorText=error=>error.textKey?t(error.textKey,error.values):error.message;
 root=root.createDiv({cls:'pkm-suite-shared-defaults'});
 const windows=section==='windows';
 root.createEl('h3',{text:windows?t('defaults.titleWindows'):t('defaults.title')});
 root.createEl('p',{cls:'setting-item-description',text:windows
  ?t('defaults.sizeHelp')
  :t('defaults.intro')});
 for(const key of windows?['baseWidthPercent','baseHeightPercent','baseEscape']:['template','weblinkFolder']){
  const f=D.FIELDS[key];
  const state=D.inspect(suite.storage.data,key),expected=D.signature(suite.storage.data,key);
  const locations=values=>Object.entries(values).map(([id,value])=>origin(t,id)+': '+label(t,key,value)).join(' · ');
  const details=state.mixed?t('defaults.different',{values:locations(state.legacy)}):label(t,key,state.value);
  const name=t('defaults.'+key);
  const row=new Setting(root).setName(name).setDesc(details+(key==='baseEscape'?t('defaults.escapeHelp'):''));row.settingEl.dataset.sharedDefault=key;
  const save=async(value,button)=>{button?.setDisabled(true);try{await D.save(suite,key,value,expected);redraw();}catch(error){new Notice(errorText(error),10000);redraw();}};
  if(key==='template'){
   const missing=state.value&&!(suite.app.vault.getAbstractFileByPath(state.value) instanceof TFile);
   row.setDesc(t('defaults.templateStatus',{current:missing?t('defaults.notFound',{value:details}):details,path:D.STANDARD_TEMPLATE_PATH}));
   const openEditor=file=>{
    const editor=suite.getModule('visual-navigator');
    if(!editor)throw Error(t('defaults.editorUnavailable'));
    suite.app.setting.close();
    if(!editor.openNoteInModal(file))throw Error(t('defaults.templateOpenFailed'));
   };
   row.addButton(button=>button.setButtonText(t('defaults.newTemplate')).onClick(()=>{
    const modal=new Modal(suite.app);
    modal.setTitle(t('defaults.newTemplateTitle'));
    const suggested=suite.app.vault.getAbstractFileByPath(D.STANDARD_TEMPLATE_PATH)
     ? 'Vorlagen/Neue Vorlage.md' : D.STANDARD_TEMPLATE_PATH;
    const field=modal.contentEl.createEl('label',{text:t('defaults.filePath')});
    field.style.display='block';
    const input=field.createEl('input',{type:'text'});
    input.value=suggested;
    input.style.cssText='display:block;width:100%;margin-block-start:6px;box-sizing:border-box';
    modal.contentEl.createEl('p',{cls:'setting-item-description',text:t('defaults.filePathHelp')});
    const status=modal.contentEl.createEl('p',{attr:{role:'status'}});
    let created=null;
    new Setting(modal.contentEl).addButton(b=>b.setButtonText(t('defaults.create')).setCta().onClick(async()=>{
     b.setDisabled(true);
     try{
      if(D.signature(suite.storage.data,'template')!==expected)throw Error(t('defaults.selectionChanged'));
      const path=D.templateCreationPath(input.value);
      if(created?.path!==path)created=await D.createTemplate(suite.app.vault,TFolder,TFile,path);
      await D.save(suite,key,created.path,expected);
      modal.close();
      redraw();
      openEditor(created);
     }catch(error){
      const message=created?t('defaults.created',{error:errorText(error)}):errorText(error);
      if(status.isConnected)status.textContent=message;
      else new Notice(message,10000);
     }finally{b.setDisabled(false);}
    }));
    modal.open();
   }));
   row.addButton(button=>button.setButtonText(t('defaults.chooseTemplate')).onClick(()=>{
    class TemplatePicker extends SuggestModal{
     getSuggestions(query){return suite.app.vault.getMarkdownFiles().filter(file=>file.path.toLocaleLowerCase().includes(String(query||'').toLocaleLowerCase())).sort((a,b)=>a.path.localeCompare(b.path,'de')).slice(0,100);}
     renderSuggestion(file,element){element.createEl('div',{text:file.basename});element.createEl('small',{text:file.path});}
     onChooseSuggestion(file){if(!(file instanceof TFile)||file.extension.toLowerCase()!=='md'||suite.app.vault.getAbstractFileByPath(file.path)!==file){new Notice(t('defaults.templateGone'));return;}void save(file.path);}
    }
    const picker=new TemplatePicker(suite.app);picker.setPlaceholder?.(t('defaults.templatePicker'));picker.open();
   }));
   if(!state.mixed&&state.value)row.addButton(button=>button.setButtonText(t('defaults.openTemplate')).onClick(async()=>{
    try{
     const file=suite.app.vault.getAbstractFileByPath(state.value);
     if(!(file instanceof TFile))throw Error(t('defaults.templateUnavailable'));
     openEditor(file);
    }catch(error){new Notice(errorText(error),10000);}
   }));
   row.addButton(button=>button.setButtonText(t('defaults.restoreTemplate')).onClick(async()=>{
    button.setDisabled(true);
    try{
     if(D.signature(suite.storage.data,key)!==expected)throw Error(t('defaults.selectionChanged'));
     const file=await D.restoreStandardTemplate(suite.app.vault,TFolder,TFile);
     await D.save(suite,key,file.path,expected);
     redraw();
    }catch(error){new Notice(errorText(error),10000);redraw();}
   }));
   row.addButton(button=>button.setButtonText(t('defaults.clearTemplate')).setDisabled(!state.mixed&&state.value===null).onClick(()=>save(null,button)));
  }else if(key==='weblinkFolder'){
   row.addDropdown(dropdown=>{
    dropdown.addOption('__unchosen__',state.mixed?t('defaults.chooseCommonFolder'):t('defaults.chooseFolder'));
    const folders=[suite.app.vault.getRoot(),...suite.app.vault.getAllLoadedFiles().filter(file=>file instanceof TFolder&&file.path&&file.path!=='/')];
    const paths=[...new Set(folders.map(folder=>folder?.path==='/'?'':folder?.path).filter(path=>typeof path==='string'))].sort((a,b)=>a.localeCompare(b,'de'));
    for(const path of paths)dropdown.addOption('path:'+path,path||t('defaults.root'));
    if(!state.mixed&&typeof state.value==='string'&&!paths.includes(state.value))dropdown.addOption('path:'+state.value,t('defaults.notFound',{value:state.value}));
    dropdown.setValue(!state.mixed&&typeof state.value==='string'?'path:'+state.value:'__unchosen__').onChange(async value=>{if(!value.startsWith('path:'))return;const path=value.slice(5),folder=path?suite.app.vault.getAbstractFileByPath(path):suite.app.vault.getRoot();if(!(folder instanceof TFolder)){new Notice(t('defaults.folderGone'));redraw();return;}await save(path);});
   });
  }else if(f.unit==='%'){
   const {percent,pixels}=D.inspectBaseDimension(suite.storage.data,key.slice(0,-'Percent'.length));
   row.setDesc(percent===null?t('defaults.previousSize',{values:pixels.map(p=>p.id?origin(t,p.id)+': '+p.value+' px':p.value+' px').join(' · ')}):t('defaults.relativeSize'));
   row.addText(text=>{
    const input=text.inputEl;
    input.type='number';input.min=String(f.min);input.max=String(f.max);input.step='1';
    input.setAttribute('aria-label',t('defaults.percentLabel',{name}));
    text.setValue(percent===null?'':String(percent));
    input.addEventListener('change',()=>void save(input.valueAsNumber));
   });
   if(percent===null)row.addButton(button=>button.setButtonText(t('defaults.usePercent',{percent:D.BASE_WINDOW_PERCENT})).onClick(()=>save(D.BASE_WINDOW_PERCENT,button)));
  }else row.addToggle(toggle=>toggle.setValue(state.value).onChange(value=>save(value)));
  if(state.mixed)for(const [id,value]of Object.entries(state.legacy)){
   try{D.validateValue(key,value);}catch{continue;}
   row.addButton(button=>button.setButtonText(t('defaults.useOrigin',{origin:origin(t,id)})).onClick(()=>save(value,button)));
  }
 }
}
module.exports={render};
