'use strict';
const obsidian=require('obsidian');
const {selectLocale,translate,createUiTranslator,setHostLanguage}=require('./localization.cjs');
const uiText=createUiTranslator(obsidian.getLanguage);
setHostLanguage(obsidian.getLanguage);
const dialogWidths=require('./dialog-widths.cjs');
const dialogLayout=require('./dialog-layout.cjs');
const additionalStyling=require('./additional-styling.cjs');
const cssEditor=require('./css-editor.cjs');
const DEFAULT_STYLING_CSS=require('./additional-styling.css');
const {ModeSwitcher}=require('./mode-switcher.cjs');
const {NotePropertiesDisplay}=require('./note-properties-display.cjs');
const {ensureStarterBase}=require('./starter-base.cjs');
const sharedDefaults=require('./shared-defaults.cjs');
const sharedDefaultsUi=require('./shared-defaults-ui.cjs');
const {DesktopLayout}=require('./desktop-layout.cjs');
const {OVERVIEW_ICON,OVERVIEW_ICON_SVG}=require('./overview-icon.cjs');
const {FolderProtection}=require('./folder-protection.cjs');
const dialogBackdrop=require('./dialog-backdrop.cjs');
const {Plugin,PluginSettingTab,Setting,Modal,Notice}=obsidian;
const {SuiteStorage,IDS}=require('./storage.cjs');
const makeDefinitions=require('pkm-internal-modules');
const currentSettings=require('./settings/factory.cjs');
const {SettingsMigration}=require('./settings/migration.cjs');
const {applyTransaction}=require('./settings/transaction.cjs');
const {LegacyResolution}=require('./legacy-settings.cjs');
const {NameRecovery,SettingsBackups,mode:identityMode}=require('./recovery.cjs');
const {units:sharedUnits,canonical:sharedCanonical,split:sharedSplit,LOCAL:localFields}=require('./shared-state.cjs');
const {ROLES,DEFAULTS,PROFILES,HEADING_ROLES,normalizeAppearance,changeAppearance,changeHeading,changeResponsive,changeAdditionalStyling,changeAdditionalStylingCss,changeStylingDefault,selectAppearance,headingPixels,resetAppearanceProfile}=require('./appearance.cjs');
class SuiteModal extends Modal{constructor(app,plugin,width='compact'){super(app);if(plugin)this.plugin=plugin;dialogWidths.wrapOpen(this,width,{onOpen:(modal,parent)=>{if(!parent)this.plugin?.registerDialogBackdrop?.(modal);dialogLayout.attach(modal);}});}}
const LABELS={'category-manager':'ui.categories','line-margin-selector':'module.editor','vault-tree-navigator':'module.overview','visual-navigator':'module.collections','event-calendar':'calendar.name'};
function withSettingsScroll(root,render){
 const positions=[];
 for(let el=root;el;el=el.parentElement){
  if(el.scrollTop)positions.push([el,el.scrollTop]);
 }
 try{return render();}
 finally{for(const [el,top]of positions)el.scrollTop=top;}
}
const COLLECTIONS_INTRO_VERSION='pkm-suite-collections-introduced-version';
class SuiteSettings extends PluginSettingTab{
 constructor(app,plugin){super(app,plugin);this.plugin=plugin;this.section='general';this.activeTab=null;}
 hide(){this.settingsLayoutObserver?.disconnect();if(this.folderProtectionEvent)this.app.workspace.offref(this.folderProtectionEvent);this.folderProtectionEvent=null;this.activeTab?.hide?.();this.activeTab=null;this.containerEl?.classList.remove('pkm-suite-settings-content');}
 display(){
  const sameSection=this.renderedSection===this.section;
  this.renderedSection=this.section;
  const render=()=>{
   this.renderSection();
   const root=this.containerEl;
   const updateLayout=()=>{
    for(const row of root.querySelectorAll('.setting-item')){
     const description=row.querySelector(':scope > .setting-item-info > .setting-item-description');
     const control=row.querySelector(':scope > .setting-item-control > :is(input:not([type]),input[type="text"],input[type="search"],input[type="number"],textarea,select,button)');
     const hasDescription=!!(description?.firstElementChild||description?.textContent);
     row.classList.toggle('pkm-setting-wrap-description',!!control&&hasDescription);
    }
   };
   updateLayout();
   this.settingsLayoutObserver = new root.ownerDocument.defaultView.MutationObserver(updateLayout);
   this.settingsLayoutObserver.observe(root,{childList:true,subtree:true,characterData:true});
  };
  return sameSection?withSettingsScroll(this.containerEl,render):render();
 }
 renderSection(){const t=this.plugin.t;this.hide();const root=this.containerEl;root.classList.add('pkm-suite-settings-content');if(this.plugin.storage?.data)this.plugin.applyAppearance(root.ownerDocument.body);root.empty();root.createEl('h2',{text:'PKM Suite'});const nav=root.createDiv({cls:'pkm-suite-settings-nav'});
  const moduleSections=IDS.map(id=>[id,t('tab.'+id)]);
  moduleSections.splice(IDS.indexOf('vault-tree-navigator')+1,0,['folders',t('tab.folders')]);
  for(const [key,label] of [['general',t('tab.general')],['appearance',t('tab.appearance')],['dialogs',t('tab.windows')],['layout',t('tab.columns')],['defaults',t('tab.defaults')],...moduleSections]){const b=nav.createEl('button',{text:label});b.type='button';b.setAttribute('aria-pressed',String(this.section===key));b.onclick=()=>{this.section=key;this.display();};}
  if(this.plugin.storage?.data&&!this.plugin.settingsContext)new Setting(root).setName(t('settings.migrate')).setDesc(t('settings.migrateDescription')).addButton(b=>b.setButtonText(t('settings.migrateButton')).onClick(()=>this.plugin.openSettingsMigration()));
  if(this.plugin.storage?.conflict){this.plugin.syncNotice?.hide();this.plugin.syncNotice=null;new Setting(root).setName(t('settings.compare')).setDesc(this.plugin.syncMessage()).addButton(b=>b.setButtonText(this.plugin.syncComparisonLabel()).onClick(()=>this.plugin.openSyncDialog()));return;}
  if(this.plugin.storage?.cachedRead)new Setting(root).setName(t('settings.cached')).setDesc(t('settings.cachedDescription')+this.plugin.storage.readOnlyReason).addButton(b=>b.setButtonText(t('settings.check')).onClick(()=>this.plugin.openSyncDialog()));
  if(this.plugin.failure){root.createEl('p',{text:this.plugin.syncReadError||this.plugin.failure,cls:'pkm-suite-error'});if(this.plugin.storage?.shared)new Setting(root).addButton(b=>b.setButtonText(t('settings.retry')).onClick(()=>this.plugin.openSyncDialog()));return;}
  if(this.section==='defaults'){sharedDefaultsUi.render(this.plugin,root,this.plugin.obsidianApi('shared-defaults'),()=>this.display());return;}
  if(this.section==='appearance'){this.renderAppearance(root);return;}
  if(this.section==='dialogs'){this.renderDialogWidths(root);return;}
  if(this.section==='layout'){this.plugin.desktopLayout.renderSettings(root,Setting,()=>this.display());return;}
  if(this.section==='folders'){
   const content=root.createDiv({cls:'pkm-suite-module-settings'});
   content.createEl('h3',{text:t('folderProtection.title')});
   const update=this.plugin.folderProtection.render(content.createDiv());
   this.folderProtectionEvent=this.app.workspace.on('pkm-suite:folder-protection-changed',update);
   this.plugin.tabs.get('vault-tree-navigator')?.renderFolderSettings(content);
   return;
  }
  if(this.section==='event-calendar'){
  new Setting(root).setName(t('calendar.enabled')).setDesc(t('calendar.enabledHelp')).addToggle(t=>t.setValue(this.plugin.storage?.data.preferences.calendarEnabled===true).onChange(async enabled=>{t.setDisabled(true);try{await this.plugin.setCalendar(enabled);}catch(e){new Notice(e.message,10000);}finally{this.display();}}));
   if(!this.plugin.tabs.has(this.section))return;
  }
  if(this.section!=='general'){const tab=this.plugin.tabs.get(this.section);if(!tab){root.createEl('p',{text:t('settings.unavailable')});return;}this.activeTab=tab;tab.containerEl=root.createDiv({cls:'pkm-suite-module-settings'});tab.display();return;}
  if(this.plugin.settingsContext)new Setting(root).setName(t('settings.devices')).setDesc(t('settings.devicesDescription')).addButton(b=>b.setButtonText(t('settings.syncStatus')).onClick(()=>this.plugin.openSyncDialog()));
  if(this.plugin.storage?.shared)new Setting(root).setName(t('settings.shared')).setDesc(t('settings.sharedDescription')).addButton(b=>b.setButtonText(t('settings.review')).onClick(()=>new SharedChangesModal(this.app,this.plugin).open()));
  new Setting(root).setName('PKM Suite '+this.plugin.manifest.version).setDesc(t('settings.description'));
  const maintenance=root.createEl('details',{cls:'pkm-suite-maintenance'});maintenance.createEl('summary',{text:t('settings.backupSummary')});
  new Setting(maintenance).setName(t('settings.backup')).setDesc(t('settings.backupDescription')).addButton(b=>b.setButtonText(t('settings.backupButton')).onClick(async()=>{b.setDisabled(true);try{await this.plugin.flush();const result=await new SettingsBackups(this.plugin.storage).create();new Notice(t('settings.backupDone',{path:result.path}),12000);}catch(e){new Notice(t('settings.backupError',{error:e.message}),12000);}finally{b.setDisabled(false);}}));
  new Setting(maintenance).setName(t('settings.restore')).setDesc(t('settings.restoreDescription')).addButton(b=>b.setButtonText(t('settings.restoreButton')).onClick(()=>this.plugin.openNameRecovery()));
  if(this.plugin.storage.shared){const compact=this.plugin.storage.shared.current?.latest,row=new Setting(maintenance).setName(t('settings.syncStorage')).setDesc(compact?t('settings.compactActive'):t('settings.compactDescription'));if(!compact||compact.legacyCount)row.addButton(b=>b.setButtonText(compact?t('settings.cleanHistory'):t('settings.compact')).onClick(()=>new CompactSettingsModal(this.app,this.plugin).open()));}


 }
 renderAppearance(root){
  this.appearanceProfile ||= root.ownerDocument.body.classList.contains('is-mobile')?'mobile':'desktop';
  const config=normalizeAppearance(this.plugin.storage.data.preferences.appearance);
  root.createEl('h3',{text:uiText("ui.open-notes-and-files")});
  const overview=this.plugin.getModule('vault-tree-navigator');
  const collections=this.plugin.getModule('visual-navigator');
  const addMode=(label,read,save)=>new Setting(root).setName(label).addDropdown(d=>d
   .addOption('modal',uiText("ui.dialog")).addOption('tab','Tab').setValue(read())
   .onChange(async mode=>{d.setDisabled(true);try{await save(mode);}catch(error){new Notice(error.message,10000);}finally{d.setValue(read()).setDisabled(false);}}));
  if(overview)addMode(uiText("ui.from-overview"),()=>overview.settings.openWithVnModal?'modal':'tab',async mode=>{
   const before=overview.settings.openWithVnModal,value=mode==='modal';
   overview.settings.openWithVnModal=value;
   try{await overview.saveSettings();}catch(error){if(overview.settings.openWithVnModal===value)overview.settings.openWithVnModal=before;throw error;}
  });
  if(collections)addMode(uiText("ui.from-collections"),()=>collections.store.data.noteCardOpenMode,async mode=>{
   const data=collections.store.data,before=data.noteCardOpenMode;
   data.noteCardOpenMode=mode;
   try{await collections.persist(true);}catch(error){if(collections.store.data===data&&data.noteCardOpenMode===mode)data.noteCardOpenMode=before;throw error;}
   collections.modalNativeEditorVisible=false;this.plugin.desktopLayout.schedule();
  });
  if(collections&&!root.ownerDocument.body.classList.contains('is-mobile'))
   addMode(uiText("ui.open-websites-from-weblinks"),()=>collections.store.data.weblinkOpenMode,async mode=>{
    const data=collections.store.data,before=data.weblinkOpenMode;
    data.weblinkOpenMode=mode;
    try{await collections.persist(true);}catch(error){if(collections.store.data===data&&data.weblinkOpenMode===mode)data.weblinkOpenMode=before;throw error;}
   });
  root.createEl('h3',{text:uiText("ui.note-properties-appearance")});
  new Setting(root).setName(uiText("ui.collapse-note-properties")).setDesc(uiText("ui.collapse-note-properties-description"))
    .addToggle(toggle=>toggle.setValue(config.collapseNoteProperties).onChange(async value=>{
      toggle.setDisabled(true);
      try { await this.plugin.saveAppearance(raw=>({...normalizeAppearance(raw),collapseNoteProperties:value})); }
      catch (error) { new Notice(error.message,10000); }
      finally { toggle.setValue(normalizeAppearance(this.plugin.storage.data.preferences.appearance).collapseNoteProperties).setDisabled(false); }
    }));
  root.createEl('h3',{text:uiText("ui.appearance-profiles")});
  root.createEl('p',{cls:'setting-item-description',text:uiText("ui.desktop-large-desktop-small-and-smartphone-can")});
  new Setting(root).setName(uiText("ui.switch-desktop-profile-automatically")).setDesc(uiText("ui.switches-between-desktop-small-and-desktop-large")).addToggle(t=>t.setValue(config.responsive.enabled).onChange(async value=>{try{await this.plugin.setResponsiveAppearance({enabled:value});this.display();}catch(e){new Notice(e.message,10000);this.display();}}));
  if(config.responsive.enabled){const row=new Setting(root).setName(uiText("ui.desktop-large-from-px")).setDesc(uiText("ui.use-large-desktop-at-or-above-this"));row.settingEl.dataset.typeControl='breakpoint';row.addSlider(slider=>slider.setLimits(600,2800,50).setValue(config.responsive.breakpoint).setDynamicTooltip().onChange(async value=>{try{await this.plugin.setResponsiveAppearance({breakpoint:value});}catch(e){new Notice(e.message,10000);}}));}
  const status=root.createEl('p',{cls:'pkm-suite-appearance-status'});
  this.appearanceStatus=status;this.updateAppearanceStatus();
  const profiles=root.createDiv({cls:'pkm-suite-appearance-profiles'});
  for(const key of PROFILES){const b=profiles.createEl('button',{text:this.plugin.t('appearance.profile.'+key)});b.setAttribute('aria-pressed',String(key===this.appearanceProfile));b.onclick=()=>{this.appearanceProfile=key;this.display();};}
  const profile=this.appearanceProfile,values=config[profile];
  root.createEl('h3',{text:this.plugin.t('appearance.editProfile',{profile:this.plugin.t('appearance.profile.'+profile)})});
  if(profile==='desktopSmall'&&!config.responsive.enabled)root.createEl('p',{text:uiText("ui.desktop-small-is-only-used-for-automatic")});
  root.createEl('p',{text:uiText("ui.section-headings-are-captions-such-as-overviews")});
  const headingRows=new Map(),describeHeading=(h,value,note)=>this.plugin.t('appearance.headingSize',{percent:value,base:note,size:Number((note*value/100).toFixed(1))});
  for(const [role,limits]of Object.entries(ROLES)){const describe=value=>value+' px'+(role==='width'?uiText("ui.applies-when-readable-line-length-is-enabled"):role==='tree'&&profile==='mobile'?uiText("ui.on-phones-this-also-applies-to-note"):'');const row=new Setting(root).setName(this.plugin.t('appearance.role.'+role)).setDesc(describe(values[role]));row.settingEl.dataset.fontRole=role;row.addSlider(slider=>slider.setLimits(limits.min,limits.max,1).setValue(values[role]).setDynamicTooltip().onChange(async value=>{try{await this.plugin.setAppearance(profile,role,value);row.setDesc(describe(value));if(role==='note'){const next=normalizeAppearance(this.plugin.storage.data.preferences.appearance)[profile];for(const [h,r]of headingRows)r.setDesc(describeHeading(h,next.headings[h],next.note));}}catch(e){new Notice(e.message,10000);}}));}
  root.createEl('h3',{text:uiText("ui.headings-within-the-note")});
  new Setting(root).setName(uiText("ui.control-h1-h6-with-the-suite")).setDesc(uiText("ui.turn-off-is-the-theme-or-the")).addToggle(t=>t.setValue(values.headings.enabled).onChange(async value=>{try{await this.plugin.setHeadingAppearance(profile,'enabled',value);this.display();}catch(e){new Notice(e.message,10000);this.display();}}));
  if(values.headings.enabled)for(const [i,h]of HEADING_ROLES.entries()){const row=new Setting(root).setName('H'+(i+1)+' · '+ '#'.repeat(i+1)+uiText("ui.heading")).setDesc(describeHeading(h,values.headings[h],values.note));row.settingEl.dataset.headingRole=h;headingRows.set(h,row);row.addSlider(slider=>slider.setLimits(80,300,5).setValue(values.headings[h]).setDynamicTooltip().onChange(async value=>{try{await this.plugin.setHeadingAppearance(profile,h,value);const next=normalizeAppearance(this.plugin.storage.data.preferences.appearance)[profile];row.setDesc(describeHeading(h,value,next.note));}catch(e){new Notice(e.message,10000);}}));}
  new Setting(root).setName(uiText("ui.reset-this-profile")).setDesc(uiText("ui.resets-only-font-sizes-page-width-and")).addButton(b=>b.setButtonText(uiText("ui.defaults")).onClick(async()=>{try{await this.plugin.resetAppearance(profile);this.display();}catch(e){new Notice(e.message,10000);}}));
  const styling=new Setting(root).setName(uiText("ui.additional-design")).setDesc(uiText("ui.design-notes-icons-and-menus-additional-font"));
  styling.addButton(button=>button.setButtonText(uiText("ui.edit-css")).onClick(()=>this.plugin.openStylingEditor()));
  styling.settingEl.dataset.additionalStyling='enabled';styling.addToggle(toggle=>toggle.setValue(config.additionalStyling).onChange(async enabled=>{toggle.setDisabled(true);try{await this.plugin.setAdditionalStyling(enabled);}catch(error){new Notice(error.message,10000);}finally{toggle.setValue(normalizeAppearance(this.plugin.storage.data.preferences.appearance).additionalStyling).setDisabled(false);}}));
 }
 renderDialogWidths(root){
  this.plugin.tabs.get('visual-navigator')?.renderWindowSettings(root);
  sharedDefaultsUi.render(this.plugin,root,this.plugin.obsidianApi('shared-defaults'),()=>this.display(),'windows');
  root.createEl('h3',{text:uiText("ui.dialog-widths")});
  root.createEl('p',{text:uiText("ui.four-size-classes-apply-together-on-your")});
  for(const [key,definition]of Object.entries(dialogWidths.CLASSES)){
   root.createEl('h4',{text:this.plugin.t(definition.labelKey)});root.createEl('p',{text:this.plugin.t(definition.descriptionKey)});
   for(const [field,limit]of Object.entries(dialogWidths.LIMITS)){
    const current=()=>dialogWidths.normalize(this.plugin.storage.data.preferences.dialogWidths)[key][field],describe=value=>this.plugin.t(field==='maxWidthPx'?'windows.maxWidthValue':'windows.relativeWidthValue',{value});
    const row=new Setting(root).setName(field==='maxWidthPx'?uiText("ui.pixel-boundary"):uiText("ui.percentage-of-window-width")).setDesc(describe(current()));row.settingEl.dataset.dialogSize=key;row.settingEl.dataset.dialogField=field;
    row.addSlider(slider=>slider.setLimits(limit.min,limit.max,limit.step).setValue(current()).setDynamicTooltip().onChange(async value=>{try{await this.plugin.setDialogWidth(key,field,value);}catch(e){new Notice(e.message,10000);}finally{slider.setValue(current());row.setDesc(describe(current()));}}));
   }
   new Setting(root).setName(this.plugin.t('windows.resetSize',{size:this.plugin.t(definition.labelKey)})).addButton(b=>b.setButtonText(uiText("ui.defaults")).onClick(async()=>{try{await this.plugin.resetDialogWidth(key);this.display();}catch(e){new Notice(e.message,10000);}}));
  }
 }
 updateAppearanceStatus(){
  const el=this.appearanceStatus;if(!el?.isConnected||!this.plugin.storage?.data)return;
  const context=this.plugin.appearanceContext(el.ownerDocument.body),selected=selectAppearance(this.plugin.storage.data.preferences.appearance,context.mobile,context.width);
  const text=this.plugin.t(!context.mobile&&context.width>0?'appearance.profileWindow':'appearance.profileActive',{profile:this.plugin.t('appearance.profile.'+selected.profile),width:context.width});if(el.textContent!==text)el.textContent=text;
 }



}
class PkmSuitePlugin extends Plugin{
 async onload(){
  obsidian.addIcon(OVERVIEW_ICON,OVERVIEW_ICON_SVG);
  this.register(()=>obsidian.removeIcon(OVERVIEW_ICON));
  this.locale=selectLocale(obsidian.getLanguage?.());
  this.t=(key,values)=>translate(this.locale,key,values);
  this.pendingCalendar=Promise.resolve();
  this.notePropertiesDisplay=new NotePropertiesDisplay();
  this.folderProtection=new FolderProtection(this);
  this.folderProtection.install();this.register(()=>this.folderProtection.dispose());
  this.desktopLayout=new DesktopLayout(this);this.modules=new Map();this.moduleModals=new Map();this.moduleApis=new Map();this.definitions=makeDefinitions(this);this.tabs=new Map();this.failure=null;this.stopping=false;this.settingPage=new SuiteSettings(this.app,this);this.addSettingTab(this.settingPage);
  this.addCommand({id:'open-settings',name:this.t('command.settings'),callback:()=>{this.app.setting.open();this.app.setting.openTabById(this.manifest.id);}});
  this.addCommand({id:'getting-started',name:this.t('command.onboarding'),callback:()=>this.openGettingStarted()});
  this.addCommand({id:'check-synced-settings',name:this.t('command.sync'),callback:async()=>{await this.checkSyncedStorage();this.openSyncDialog();}});
  try{
   const conflicts=this.conflicts();if(conflicts.length)throw Error(uiText("ui.please-deactivate-the-previous-plugins-first")+conflicts.map(id=>uiText(LABELS[id])).join(', ')+uiText("ui.then-re-enable-pkm-suite-no-settings-have-been"));
   this.app.workspace.onLayoutReady(()=>{
    if(!this.stopping&&!obsidian.Platform?.isMobile&&this.app.vault.getConfig?.('showRibbon')===false)
     this.app.vault.setConfig?.('showRibbon',true);
   });
   const validators=Object.fromEntries(IDS.map(id=>[id,this.definitions[id].validate]));let migration={imported:false,sources:[]};if(await currentSettings.available(this)){this.settingsContext=await currentSettings.create(this);this.storage=this.settingsContext.bridge;this.settingsStore=this.settingsContext.store;}else{this.storage=new SuiteStorage(this.app.vault.adapter,this.app.vault.configDir,this.manifest.dir||this.app.vault.configDir+'/plugins/'+this.manifest.id,validators,{sharedHistory:true,latestWins:true,allowCachedRead:true,readLocal:()=>this.app.loadLocalStorage('pkm-suite-local-state-v2'),writeLocal:v=>this.app.saveLocalStorage('pkm-suite-local-state-v2',v)});this.storage.onConflict=()=>this.showSyncConflict();migration=await this.storage.open({requireExisting:this.app.__pkmSuiteAdoptionPath===this.storage.path});}if(this.storage.data)this.applyAppearance();this.registerEvent(this.app.workspace.on('window-open',(workspaceWindow,win)=>this.applyAppearance(win?.document?.body||workspaceWindow?.doc?.body)));
   if(this.settingsContext&&!this.storage.data){this.settingsWaitingInitial=true;this.syncReady=true;this.registerSyncPausedViews();this.registerInterval(setInterval(()=>this.checkSyncedStorage(),2000));return;}
   if(this.storage.conflict){currentSettings.lockLegacy(this,this.storage);this.syncPausedHeads=this.storage.shared?.accepted?.heads?.slice();this.registerSyncPausedViews();this.syncReady=true;this.registerInterval(setInterval(()=>this.checkSyncedStorage(),2000));this.showSyncConflict();return;}
   this.defaultsRenameError=error=>new Notice(uiText("ui.preset-after-renaming-not-stored")+error.message,10000);sharedDefaults.registerRenames(this);sharedDefaults.registerNativeNoteTemplate(this,obsidian);
   for(const id of IDS.slice(0,4))await this.startModule(id);
   for(const event of ['layout-change','active-leaf-change','file-open'])
    this.registerEvent(this.app.workspace.on(event,()=>this.scheduleNoteProperties()));
   this.applyNoteProperties();
   this.app.workspace.onLayoutReady(()=>{
    if(this.stopping)return;
    this.applyNoteProperties();
    this.starterBaseTask=this.prepareStarterBase().catch(error=>{
     if(this.stopping)return;
     console.warn('[PKM Suite] Starter Base:',error);
     new Notice(uiText("ui.starter-base-creation-failed"),10000);
    });
   });

   this.modeSwitcher=new ModeSwitcher(this);this.modeSwitcher.start();
   if(migration.imported&&!migration.sources.length)try{await sharedDefaults.ensureStandardTemplate(this.app.vault,obsidian.TFolder,obsidian.TFile);}catch(error){new Notice(error.message,10000);}
   if(this.storage.data.preferences.calendarEnabled)try{
    await this.startModule('event-calendar');
    if(migration.imported&&!migration.sources.length)await this.getModule('event-calendar')?.prepareDefaultFolder();
   }catch(e){new Notice(uiText("ui.calendar-could-not-start")+e.message,12000);}
   this.registerEvent(this.app.workspace.on('layout-change',()=>this.checkConflicts()));
   if(typeof this.app.plugins?.on==='function')this.registerEvent(this.app.plugins.on('changed',()=>this.checkConflicts()));
   if(migration.imported&&migration.sources.length)new Notice(uiText("ui.pkm-suite-existing-settings-adopted-originals-are"),10000);
   if(this.settingsContext)currentSettings.start(this,this.settingsContext);else currentSettings.lockLegacy(this,this.storage);
   this.syncReady=true;
   this.registerInterval(setInterval(()=>this.checkSyncedStorage(),2000));
   await this.checkSyncedStorage();
   this.freshOnboarding=migration.imported&&!migration.sources.length&&!this.settingsContext;
   this.app.workspace.onLayoutReady(()=>{
    if(this.stopping)return;
    this.collectionsStartup=this.showCollectionsAfterInstall().catch(error=>console.warn('[PKM Suite] Sammlungen beim Start:',error));
    if(this.freshOnboarding)this.openGettingStarted({fresh:true});
   });
  }catch(error){this.failure=error.message;await this.stopModules();this.clearAppearance();let currentTransfer=false;if(this.storage?.shared&&!this.storage.data){try{const h=this.storage.shared;currentTransfer=!!h.local.currentBaseline||await this.storage.adapter.exists(h.current.marker)||JSON.parse(await this.storage.adapter.read(h.marker)).kind==='pkm-settings-current';}catch{}}if(currentTransfer){this.syncWaitingInitial=true;this.syncReady=true;this.registerSyncPausedViews();this.registerInterval(setInterval(()=>this.checkSyncedStorage(),2000));new Notice(this.t('sync.initialTransfer'),10000);return;}new Notice('PKM Suite: '+error.message,15000);console.error('[PKM Suite]',error);}
 }
 onExternalSettingsChange(){return this.checkSyncedStorage();}
 async checkSyncedStorage(){
  if(this.settingsMigrationInProgress||this.stopping)return;if(this.settingsContext){if(this.settingsWaitingInitial){if(this.syncChecking)return;this.syncChecking=true;try{await this.settingsStore.refresh();if(this.settingsStore.getSettings()){await this.storage.open();if(this.settingsStore.status().durable||!this.settingsStore.status().receiveIssue)await this.reloadSettingsBackend();}}finally{this.syncChecking=false;if(!this.stopping)this.refreshSyncStatus();}}else if(this.syncReady)await this.settingsRuntime?.request();return;}if(this.storage?.data&&await currentSettings.available(this)){await this.switchToCurrentSettings();return;}
  if(!this.syncReady||this.stopping||this.compacting||this.syncReloading||this.syncChecking)return;
  this.syncChecking=true;const cachedAtStart=this.storage?.cachedRead;
  try{
   // A cold partial start may have failed before SharedHistory became active.
   // Retry its actual reader; never compare an unopened store with data.json.
   if(this.syncWaitingInitial&&!this.modules.size){
    if(!await this.storage.shared.openExisting())throw Error(this.t('sync.missing'));
    const review=this.storage.shared.accepted;
    if(review.conflicts.length){this.syncWaitingInitial=false;this.syncPausedHeads=review.heads.slice();}
    else if(!this.syncApplyBlocked())await this.adoptSyncedSettings({automatic:true});
    this.syncReadError=null;this.syncReadCode=null;this.syncReadNotice?.hide();this.syncReadNotice=null;return;
   }
   try{await this.storage.assertCurrent();}catch(error){if(!this.storage.conflict)throw error;}
   if(!this.modules.size&&this.syncPausedHeads&&!this.storage.conflict){const r=await this.storage.shared.review();if(!this.syncApplyBlocked()&&this.storage.shared.hasResolutionAfter(r,this.syncPausedHeads))await this.adoptSyncedSettings({automatic:true});}
   if(this.storage?.conflict&&this.storage.shared?.active){
    const review=await this.storage.shared.review();this.storage.shared.lastReview=review;
    if(!this.modules.size){if(this.syncWaitingInitial&&!review.conflicts.length&&!this.syncApplyBlocked())await this.adoptSyncedSettings({automatic:true});else if(this.syncPausedHeads&&!this.sharedChangesModal&&!this.syncApplyBlocked()&&this.storage.shared.hasResolutionAfter(review,this.syncPausedHeads))await this.adoptSyncedSettings({automatic:true});}
    else if(!review.conflicts.length&&!this.storage.conflict.localPending&&!this.syncApplyBlocked()){
     // Finish already queued saves. Any rejected local intent prevents an
     // automatic reload and remains in its verified conflict backup.
     try{await this.flush();}catch(error){if(!this.storage.conflict)throw error;}
     if(!this.storage.conflict.localPending&&!this.syncApplyBlocked())await this.adoptSyncedSettings({automatic:true});
    }
   }else{this.syncNotice?.hide();this.syncNotice=null;}
   this.syncReadError=null;this.syncReadCode=null;this.syncReadNotice?.hide();this.syncReadNotice=null;
  }catch(error){
   this.syncReadError=error.message;this.syncReadCode=error.code||null;
   if(!this.syncReadNotice)this.syncReadNotice=new Notice((this.modules.size?this.t('sync.readOnlyNotice'):this.t('sync.unreadableNotice'))+error.message,10000);
  }finally{this.syncChecking=false;this.refreshSyncStatus();if(cachedAtStart&&!this.storage?.cachedRead)this.settingsSyncRefreshPending=true;if(this.settingsSyncRefreshPending&&!this.stopping&&['general','appearance'].includes(this.settingPage.section)&&this.settingPage.containerEl?.isShown?.()&&!this.syncApplyBlocked()){this.settingPage.display();this.settingsSyncRefreshPending=false;}}
 }
 syncApplyBlocked(){
  if(this.legacyResolutionModal?.busy||this.legacyResolutionModal?.dirty||this.compactionModal||this.sharedChangesModal||this.recoveryModal||this.nameMigrationPending||this.pendingWrites)return true;
  const bodies=new Set([document.body,...(this.appearanceBodies?.keys()||[])]);let blocked=false;
  this.app.workspace.iterateAllLeaves?.(leaf=>{const v=leaf.view;if(v instanceof obsidian.MarkdownView&&(v.dirty||v.savePromise))blocked=true;if(v.containerDragState||v.cardDragState)blocked=true;if(v.containerEl?.ownerDocument?.body)bodies.add(v.containerEl.ownerDocument.body);});
  for(const m of this.modules.values())if(m.saveTimer||m.moveInProgress||m.updateInProgress)blocked=true;
  const folderSources=this.getModule('visual-navigator')?.folderSourcesModal;
  const idleFolderDialog=folderSources&&!folderSources.sourceSaving?folderSources.containerEl:null;
  for(const body of bodies){if(body.ownerDocument.defaultView?.closed)continue;const active=body.ownerDocument.activeElement;if(!idleFolderDialog?.contains(active)&&(active?.matches?.('input,select,textarea,[contenteditable="true"]')||active?.closest?.('.cm-editor')))blocked=true;for(const modal of body.querySelectorAll('.modal-container'))if(modal.isShown?.()??modal.getClientRects().length>0){const ownSettings=this.settingPage.containerEl?.isShown?.()&&['general','appearance'].includes(this.settingPage.section)&&(modal.matches('.mod-settings')||modal.querySelector('.mod-settings'));if(!ownSettings&&modal!==idleFolderDialog&&modal!==this.readStatusModal?.containerEl&&!(modal===this.legacyResolutionModal?.containerEl&&!this.legacyResolutionModal.dirty&&!this.legacyResolutionModal.busy))blocked=true;}}
  return blocked;
 }
 captureLocalPresentation(){
  const modules={};for(const [id,fields]of Object.entries(localFields)){const m=this.getModule(id),data=id==='visual-navigator'?m?.store?.data:m?.settings;if(!data)continue;modules[id]={};for(const field of fields){const value=field==='expandedPaths'?[...(m.expandedPaths||[])]:data[field];if(value!==undefined)modules[id][field]=JSON.parse(JSON.stringify(value));}}
  const views=this.app.workspace.getLeavesOfType('visual-navigator-view').filter(l=>l.view.treeEl).map(l=>({state:l.getViewState().state,tree:l.view.treeEl.scrollTop,cards:l.view.cardsEl?.scrollTop||0}));
  return{path:this.storage.path,modules,views,settings:this.settingPage.containerEl?.isShown?.()?{section:this.settingPage.section,profile:this.settingPage.appearanceProfile}:null};
 }

 syncComparisonLabel(){if(this.syncReadCode==='PKM_LEGACY_REVIEW')return this.t('sync.checkLegacy');return this.syncReadError||this.syncWaitingInitial?this.t('sync.retry'):this.storage?.shared?.lastReview?.conflicts?.length?this.t('sync.viewConflict'):this.t('sync.viewChanges');}
 syncMessage(){if(this.settingsContext)return currentSettings.message(this);if(this.syncReadError||this.syncWaitingInitial)return(this.modules.size?this.t('sync.cached'):this.t('sync.unverified'))+(this.syncReadError||this.failure||'');return this.storage?.shared?.lastReview?.conflicts?.length?this.t('sync.conflict'):this.storage?.conflict?.localPending?this.t('sync.localDraft'):this.t('sync.received');}
 refreshSyncStatus(){
  if(this.stopping)return;
  if(this.settingsContext){const state=this.settingsRuntime?.status()||this.settingsStore.status();if(state.receiveIssue||state.pending||state.applyIssue||!state.durable){this.syncStatusEl ||= this.addStatusBarItem();this.syncStatusEl.textContent='PKM: '+(state.readOnly?this.t('sync.statusReceiving'):state.pending?this.t('sync.statusPending'):this.t('sync.statusRetry'));this.syncStatusEl.title=currentSettings.message(this);this.syncStatusEl.onclick=()=>this.openSyncDialog();}else{this.syncStatusEl?.remove();this.syncStatusEl=null;}if(this.readStatusModal?.status)this.readStatusModal.status.textContent=currentSettings.message(this);return;}
  if(this.stopping)return;
  this.app.workspace.iterateAllLeaves?.(leaf=>leaf.view.updateSyncStatus?.());
  if(this.syncReadError||this.storage?.cachedRead){this.syncStatusEl ||= this.addStatusBarItem();this.syncStatusEl.textContent=this.syncReadCode==='PKM_LEGACY_REVIEW'?this.t('sync.statusLegacy'):this.t('sync.statusWaiting');this.syncStatusEl.title=this.syncMessage();this.syncStatusEl.onclick=()=>this.openSyncDialog();}
  else if(this.syncStatusEl){this.syncStatusEl.remove();this.syncStatusEl=null;}
  if(!this.syncReadError&&!this.storage?.cachedRead&&!this.storage?.conflict){this.readStatusModal?.close();if(!this.legacyResolutionModal?.dirty&&!this.legacyResolutionModal?.busy)this.legacyResolutionModal?.close();}
 }

 registerSyncPausedViews(){
  const suite=this;
  for(const [type,title,icon]of [['visual-navigator-view',this.t('tab.visual-navigator'),'layers'],['vault-tree-navigator-view',this.t('tab.vault-tree-navigator'),OVERVIEW_ICON]]){
   class SyncPausedView extends obsidian.ItemView{
    constructor(leaf){super(leaf);this.pkmSyncPaused=true;this.savedState={};}
    getViewType(){return type;}getDisplayText(){return title;}getIcon(){return icon;}
    getState(){return this.savedState;}async setState(state){this.savedState=state||{};}
    async onOpen(){const root=this.contentEl;root.empty();const card=root.createDiv({cls:'pkm-suite-sync-paused'});card.createEl('h2',{text:suite.t('sync.pausedTitle')});this.statusText=card.createEl('p');card.createEl('p',{text:suite.t('sync.pausedHelp')});this.statusButton=card.createEl('button');this.statusButton.onclick=()=>suite.openSyncDialog();this.updateSyncStatus();}
    updateSyncStatus(){if(this.statusText)this.statusText.textContent=suite.syncMessage();if(this.statusButton)this.statusButton.textContent=suite.syncComparisonLabel();}
    async onClose(){this.contentEl.empty();}
   }
   this.registerView(type,leaf=>new SyncPausedView(leaf));
  }
 }
 showSyncConflict(){
  if(this.stopping||this.syncNotice||(!this.storage?.shared?.lastReview?.conflicts?.length&&!this.storage?.conflict?.localPending))return;
  this.getModule('category-manager')?._discoveryNotice?.hide();
  const message=document.createDocumentFragment();message.append(this.storage?.shared?.lastReview?.conflicts?.length?this.t('sync.choiceRequired'):this.t('sync.incomingNotice'));const button=document.createElement('button');button.textContent=this.syncComparisonLabel();button.onclick=()=>this.openSyncDialog();message.append(button);this.syncNotice=new Notice(message,8000);
  // Never replace an open settings form merely because new settings arrived.
 }
 openNameRecovery(){new NameRecoveryModal(this.app,this).open();}
 async openSyncDialog(){if(this.settingsContext){if(this.readStatusModal){this.readStatusModal.status.textContent=currentSettings.message(this);return;}const dialog=this.readStatusModal=new SuiteModal(this.app,this);dialog.modalEl.classList.add('pkm-suite-read-status');dialog.closeButtonLabel=this.t('dialog.close');dialog.titleEl.textContent=this.t('sync.statusTitle');dialog.status=dialog.contentEl.createEl('p',{text:currentSettings.message(this)});const actions=new Setting(dialog.contentEl);actions.settingEl.classList.add('pkm-suite-read-status-actions');actions.addButton(b=>b.setButtonText(this.t('sync.restoreLocal')).setDisabled(!this.settingsStore.recoverySnapshot()||!this.settingsStore.status().receiveIssue||this.settingsStore.status().receiveKind==='incompatible').onClick(async()=>{b.setDisabled(true);try{await this.storage.repairCurrent();dialog.status.textContent=this.t('sync.repaired');}catch(error){dialog.status.textContent=error.code==='PKM_REPAIR_STALE'?this.t('sync.repairStale'):error.message;}finally{b.setDisabled(false);}}));actions.addButton(b=>b.setButtonText(this.t('sync.chooseBackup')).onClick(()=>{dialog.close();this.openNameRecovery();}));actions.addButton(b=>b.setButtonText(this.t('sync.retry')).onClick(async()=>{await this.settingsRuntime?.request();dialog.status.textContent=currentSettings.message(this);})).addButton(b=>b.setButtonText(this.t('dialog.close')).onClick(()=>dialog.close()));dialog.onClose=()=>{if(this.readStatusModal===dialog)this.readStatusModal=null;};dialog.open();return;}if(this.legacyResolutionModal)return;if(this.syncReadError||this.syncWaitingInitial){await this.checkSyncedStorage();if(this.syncReadError){if(this.syncReadCode==='PKM_LEGACY_REVIEW'){this.readStatusModal?.close();new LegacyResolutionModal(this.app,this).open();return;}if(this.readStatusModal){this.readStatusModal.status.textContent=this.syncMessage();return;}const dialog=this.readStatusModal=new SuiteModal(this.app,this);dialog.closeButtonLabel=this.t('dialog.close');dialog.titleEl.textContent=this.t('sync.waitingTitle');dialog.status=dialog.contentEl.createEl('p',{text:this.syncMessage()});new Setting(dialog.contentEl).addButton(b=>b.setButtonText(this.t('sync.retry')).onClick(async()=>{await this.checkSyncedStorage();dialog.status.textContent=this.syncReadError?this.syncMessage():this.t('sync.rechecked');})).addButton(b=>b.setButtonText(this.t('dialog.close')).onClick(()=>dialog.close()));dialog.onClose=()=>{if(this.readStatusModal===dialog)this.readStatusModal=null;};dialog.open();return;}if(this.stopping)return;}if(this.storage?.shared&&this.storage?.conflict){if(this.sharedChangesModal){this.sharedChangesModal.check();return;}this.syncNotice?.hide();this.syncNotice=null;new SharedChangesModal(this.app,this).open();return;}if(!this.storage?.conflict){new Notice(this.t('sync.upToDateNotice'));return;}if(this.syncModal)return;this.syncNotice?.hide();this.syncNotice=null;this.syncModal=new SuiteSyncModal(this.app,this);this.syncModal.open();}
 async adoptSyncedSettings({automatic=false}={}){
  if(this.settingsContext){await this.settingsRuntime?.request();return;}
  if(this.syncReloading||this.stopping)throw Error(this.t('sync.alreadyApplying'));
  this.syncReloading=true;
  try{
   await this.storage.retryConflictBackups();await this.storage.validateIncoming();
   const views=new Set();this.app.workspace.iterateAllLeaves?.(leaf=>{const view=leaf.view;if(view instanceof obsidian.MarkdownView&&view.file)views.add(view);});
   for(const view of views)if(view.dirty||view.savePromise)await view.save();
   // Validate again after saving editors; never turn a missing/partial synced
   // root into a clean install during this explicit reload.
   await this.storage.validateIncoming();
   if(automatic&&this.syncApplyBlocked())return;
   const presentation=this.captureLocalPresentation();
   const collectionsOpen=this.app.workspace.getLeavesOfType('visual-navigator-view').length>0,activeLeaf=this.app.workspace.activeLeaf,leftCollapsed=this.app.workspace.leftSplit?.collapsed,pausedViews=[],priorLeaves=new Set();
   this.app.workspace.iterateAllLeaves?.(leaf=>{priorLeaves.add(leaf);if(leaf.view.pkmSyncPaused)pausedViews.push({leaf,state:leaf.getViewState()});});
   await this.app.plugins.unloadPlugin(this.manifest.id);await this.cleanupPromise;
   const priorAdoption=this.app.__pkmSuiteAdoptionPath,priorPresentation=this.app.__pkmSuitePresentation;this.app.__pkmSuiteAdoptionPath=this.storage.path;this.app.__pkmSuitePresentation=presentation;
   try{await this.app.plugins.loadPlugin(this.manifest.id);}finally{if(priorAdoption===undefined)delete this.app.__pkmSuiteAdoptionPath;else this.app.__pkmSuiteAdoptionPath=priorAdoption;if(priorPresentation===undefined)delete this.app.__pkmSuitePresentation;else this.app.__pkmSuitePresentation=priorPresentation;}
   const next=this.app.plugins.plugins[this.manifest.id];if(!next||next.failure||next.storage?.conflict)throw Error(next?.failure||this.t('sync.adoptionFailed'));
   // VTN may create its default sidebar while Obsidian is still restoring our
   // protected leaves. Keep the saved leaves; remove only new automatic copies.
   if(pausedViews.length)await next.getModule('vault-tree-navigator')?.activationPromise;
   const automaticViews=[];if(pausedViews.length)this.app.workspace.iterateAllLeaves?.(leaf=>{if(!priorLeaves.has(leaf))automaticViews.push({leaf,type:leaf.getViewState().type});});
   const restored=new Set();for(const {leaf,state}of pausedViews)if(leaf.parent){await leaf.setViewState(state,{focus:false});restored.add(state.type);}
   for(const {leaf,type}of automaticViews)if(restored.has(type)&&leaf.parent)leaf.detach();
   if(collectionsOpen)await next.getModule('visual-navigator').activateView();
   const liveViews=this.app.workspace.getLeavesOfType('visual-navigator-view').filter(l=>l.view.treeEl);for(let i=0;i<liveViews.length;i++){const saved=presentation.views[i];if(!saved)continue;await liveViews[i].view.setState(saved.state||{},{});liveViews[i].view.treeEl.scrollTop=saved.tree;if(liveViews[i].view.cardsEl)liveViews[i].view.cardsEl.scrollTop=saved.cards;}
   if(activeLeaf?.parent&&activeLeaf.view instanceof obsidian.MarkdownView&&this.app.workspace.getLeavesOfType('markdown').includes(activeLeaf))this.app.workspace.setActiveLeaf(activeLeaf,{focus:false});
   if(presentation.settings){next.settingPage.section=presentation.settings.section;next.settingPage.appearanceProfile=presentation.settings.profile;this.app.setting.open();this.app.setting.openTabById(this.manifest.id);next.settingPage.display();}
   if(leftCollapsed)this.app.workspace.leftSplit?.collapse();
   if(!automatic)new Notice(this.t('sync.adoptionDone'));
  }finally{this.syncReloading=false;}
 }
 async prepareStarterBase(){
  if(this.storage.cachedRead || this.storage.conflict || this.settingsStore?.status().readOnly ||
     this.storage.data.preferences.starterBasePending!==true || typeof obsidian.BasesView!=='function')return;
  const overview=this.getModule('vault-tree-navigator');
  if(!overview)return;
  const file=await ensureStarterBase(this.app.vault,obsidian.TFile,uiText("ui.starter-base-notes"));
  if(this.stopping)return;
  if(!overview.settings.pinnedPaths.includes(file.path) && !await overview.pinFile(file.path))return;
  await overview.saveSettings();
  await this.storage.enqueue(next=>{delete next.preferences.starterBasePending;});
 }
 scheduleNoteProperties(){
  if(this.notePropertiesScheduled||this.stopping||!this.notePropertiesDisplay.enabled)return;
  this.notePropertiesScheduled=true;
  queueMicrotask(()=>{this.notePropertiesScheduled=false;this.applyNoteProperties();});
 }
 applyNoteProperties(){
  if(this.stopping||!this.storage?.data)return;
  const config=this.storage.data.preferences.appearance;
  const enabled=typeof config?.collapseNoteProperties==='boolean' ? config.collapseNoteProperties : DEFAULTS.collapseNoteProperties;
  const views=new Set();
  if(enabled){
   this.app.workspace.iterateAllLeaves?.(leaf=>{if(leaf.view?.metadataEditor)views.add(leaf.view);});
   const modal=this.getModule('visual-navigator')?.nativeEditorModal;
   if(modal&&!modal.closed&&modal.leaf?.view?.metadataEditor)views.add(modal.leaf.view);
  }
  this.notePropertiesDisplay.update(enabled,views);
 }
 applyAppearance(targetBody){
  const profiles=normalizeAppearance(this.storage.data.preferences.appearance);this.appearanceBodies ||= new Map();
  const bodies=new Set([document.body,targetBody,this.settingPage?.containerEl?.ownerDocument?.body,...this.appearanceBodies.keys()]);
  this.app.workspace.iterateAllLeaves?.(leaf=>{if(leaf.view?.containerEl?.ownerDocument?.body)bodies.add(leaf.view.containerEl.ownerDocument.body);});
  for(const body of bodies){
   if(!body)continue;const win=body.ownerDocument.defaultView;
   if(!win||win.closed){const prior=this.appearanceBodies.get(body);if(prior)this.restoreAppearanceBody(body,prior);continue;}
   let before=this.appearanceBodies.get(body);
   if(!before){
    before={classes:new Map(['pkm-suite-font-profile','pkm-suite-small-window','pkm-suite-note-headings','pkm-suite-additional-styling'].map(c=>[c,body.classList.contains(c)])),attribute:body.getAttribute('data-pkm-font-profile'),vars:new Map(),win};
    before.resize=()=>this.refreshAppearanceWindows();
    before.close=()=>this.restoreAppearanceBody(body,before);
    win.addEventListener('resize',before.resize);win.addEventListener('pagehide',before.close,{once:true});this.appearanceBodies.set(body,before);
   }
   for(const profile of PROFILES){for(const role of Object.keys(ROLES))this.setAppearanceVariable(body,'--pkm-'+profile+'-'+role,profiles[profile][role]+'px');for(const h of HEADING_ROLES)this.setAppearanceVariable(body,'--pkm-'+profile+'-'+h+'-size',headingPixels(profiles[profile],h)+'px');}
   for(const [key,value]of dialogWidths.variables(this.storage.data.preferences.dialogWidths))this.setAppearanceVariable(body,key,value);
   body.classList.add('pkm-suite-font-profile');this.updateAppearanceBody(body,profiles);
  }
  this.applyNoteProperties();this.settingPage?.updateAppearanceStatus();this.refreshDialogBackdrops();this.desktopLayout?.schedule();
 }
 setAppearanceVariable(body,key,value){const before=this.appearanceBodies.get(body);if(!before.vars.has(key))before.vars.set(key,{value:body.style.getPropertyValue(key),priority:body.style.getPropertyPriority(key)});body.style.setProperty(key,value);}
 appearanceContext(body){
  let reference=body;const win=body.ownerDocument.defaultView,settings=this.app.setting;
  // A settings pop-out is a dialog of its original Obsidian window. Never
  // derive its font profile from the dialog dimensions.
  if(body!==document.body&&(settings?.getPopoutWindow?.()===win||body.querySelector('.modal.mod-settings'))){
   const owner=settings?.win?.document?.body;reference=owner&&owner!==body&&!owner.ownerDocument.defaultView?.closed?owner:document.body;
  }
  const width=Number(reference.ownerDocument.defaultView?.innerWidth);
  return{reference,width:Number.isFinite(width)&&width>0?width:0,mobile:reference.classList.contains('is-mobile')};
 }
 refreshAppearanceWindows(){
  if(this.stopping||!this.storage?.data||!this.appearanceBodies)return;
  const profiles=normalizeAppearance(this.storage.data.preferences.appearance);
  for(const [body,before]of this.appearanceBodies){if(before.win.closed||!body.isConnected){this.restoreAppearanceBody(body,before);continue;}this.updateAppearanceBody(body,profiles);}
  this.settingPage?.updateAppearanceStatus();
 }
 updateAppearanceBody(body,profiles){
  const context=this.appearanceContext(body),selected=selectAppearance(profiles,context.mobile,context.width);
  for(const [name,enabled]of [['pkm-suite-small-window',selected.profile==='desktopSmall'],['pkm-suite-note-headings',selected.values.headings.enabled],['pkm-suite-additional-styling',profiles.additionalStyling]])if(body.classList.contains(name)!==enabled)body.classList.toggle(name,enabled);if(body.getAttribute('data-pkm-font-profile')!==selected.profile)body.setAttribute('data-pkm-font-profile',selected.profile);
  const entry=this.appearanceBodies.get(body);if(entry)additionalStyling.apply(body,entry,profiles.additionalStyling,profiles.additionalStylingCss??profiles.additionalStylingDefaultCss??DEFAULT_STYLING_CSS);
 }

 restoreAppearanceBody(body,before){additionalStyling.clear(before);before.win.removeEventListener('resize',before.resize);before.win.removeEventListener('pagehide',before.close);for(const [key,old]of before.vars){if(old.value)body.style.setProperty(key,old.value,old.priority);else body.style.removeProperty(key);}for(const [c,had]of before.classes)body.classList.toggle(c,had);if(before.attribute===null)body.removeAttribute('data-pkm-font-profile');else body.setAttribute('data-pkm-font-profile',before.attribute);this.appearanceBodies.delete(body);}
 clearAppearance(){for(const [body,before]of this.appearanceBodies||[])this.restoreAppearanceBody(body,before);}
 async setDialogWidth(key,field,value){
  dialogWidths.change(null,key,field,value);
  if(this.stopping)throw Error(uiText("defaults.error.stopping"));
  await this.storage.enqueue(next=>{if(this.stopping)throw Error(uiText("defaults.error.stopping"));next.preferences.dialogWidths=dialogWidths.change(next.preferences.dialogWidths,key,field,value);});this.applyAppearance();
 }
 async resetDialogWidth(key){
  if(!Object.hasOwn(dialogWidths.CLASSES,key))throw Error(uiText("ui.unknown-window-class"));
  await this.storage.enqueue(next=>{if(this.stopping)throw Error(uiText("defaults.error.stopping"));const values={...next.preferences.dialogWidths};values[key]=dialogWidths.normalize()[key];next.preferences.dialogWidths=values;});this.applyAppearance();
 }
 async saveAppearance(change){await this.storage.enqueue(next=>{next.preferences.appearance=change(next.preferences.appearance);});this.applyAppearance();}
 async setAppearance(profile,role,value){changeAppearance(null,profile,role,value);await this.saveAppearance(raw=>changeAppearance(raw,profile,role,value));}
 async setHeadingAppearance(profile,role,value){changeHeading(null,profile,role,value);await this.saveAppearance(raw=>changeHeading(raw,profile,role,value));}
 openStylingEditor(){if(this.cssEditorModal?.modalEl?.isConnected){this.cssEditorModal.editor?.focus();return this.cssEditorModal;}const modal=this.cssEditorModal=new StylingCssModal(this.app,this);modal.open();return modal;}
 async setAdditionalStylingCss(css,expected,defaultChange){changeAdditionalStylingCss(null,css);if(this.stopping)throw Error(uiText("defaults.error.stopping"));await this.storage.enqueue(next=>{if(this.stopping)throw Error(uiText("defaults.error.stopping"));next.preferences.appearance=changeAdditionalStylingCss(next.preferences.appearance,css,expected);if(defaultChange)next.preferences.appearance=changeStylingDefault(next.preferences.appearance,defaultChange.value,defaultChange.expected);});if(!this.stopping)this.applyAppearance();}
 async setAdditionalStyling(enabled){changeAdditionalStyling(null,enabled);await this.saveAppearance(raw=>changeAdditionalStyling(raw,enabled));}
 async setResponsiveAppearance(change){changeResponsive(null,change);await this.saveAppearance(raw=>changeResponsive(raw,change));}
 async resetAppearance(profile){resetAppearanceProfile(null,profile);await this.saveAppearance(raw=>resetAppearanceProfile(raw,profile));}

 conflicts(){return IDS.filter(id=>this.app.plugins?.plugins?.[id]||this.app.plugins?.enabledPlugins?.has(id));}
 checkConflicts(){if(this.stopping||this.failure)return;const found=this.conflicts();if(found.length){this.failure=uiText("ui.a-previous-single-plugin-has-been-additionally-activated")+found.map(id=>uiText(LABELS[id])).join(', ')+' deaktivieren und PKM Suite neu aktivieren.';void this.stopModules();new Notice(this.failure,15000);}}
 async storageForWrite(){if(this.stopping)return this.storage;if(!this.settingsContext&&await currentSettings.available(this))await this.switchToCurrentSettings();return this.storage;}
 async switchToCurrentSettings(){
  if(this.settingsContext)return;if(this.settingsSwitching)return this.settingsSwitching;
  this.settingsSwitching=(async()=>{const initial=JSON.parse(JSON.stringify(this.storage.data));const context=await currentSettings.create(this,{initialPresentation:initial});if(this.stopping){await context.bridge.close();return;}this.settingsContext=context;this.settingsStore=context.store;this.storage=context.bridge;this.failure=null;this.syncReadError=null;this.syncReadCode=null;this.syncNotice?.hide();this.syncReadNotice?.hide();this.readStatusModal?.close();if(!this.modules.size){await this.reloadSettingsBackend();return;}currentSettings.start(this,context);this.refreshSyncStatus();})().finally(()=>{this.settingsSwitching=null;});return this.settingsSwitching;
 }
 async reloadSettingsBackend(){
  const paused=[],prior=new Set();this.app.workspace.iterateAllLeaves(leaf=>{prior.add(leaf);if(leaf.view.pkmSyncPaused)paused.push({leaf,state:leaf.getViewState()});});
  await this.app.plugins.unloadPlugin(this.manifest.id);await this.cleanupPromise;await this.app.plugins.loadPlugin(this.manifest.id);const next=this.app.plugins.plugins[this.manifest.id];if(!next||next.failure)throw Error(next?.failure||uiText("ui.the-suite-could-not-open-the-new-storage-yet"));await next.getModule('vault-tree-navigator')?.activationPromise;
  const automatic=[];this.app.workspace.iterateAllLeaves(leaf=>{if(!prior.has(leaf))automatic.push(leaf);});const types=new Set();for(const {leaf,state}of paused)if(leaf.parent){await leaf.setViewState(state,{focus:false});types.add(state.type);}for(const leaf of automatic)if(types.has(leaf.getViewState().type)&&leaf.parent)leaf.detach();
 }
 collectionsIntroduced(){
  return (this.collectionsIntroducedVersion??this.app.loadLocalStorage(COLLECTIONS_INTRO_VERSION))===this.manifest.version;
 }
 async showCollectionsAfterInstall(){
  const workspace=this.app.workspace;
  const doc=workspace.rootSplit?.containerEl?.ownerDocument;
  if(!doc||obsidian.Platform?.isMobile||doc.body.classList.contains('is-mobile')||this.collectionsIntroduced())return;
  const overview=this.getModule('vault-tree-navigator');
  await overview?.activationPromise;
  if(this.stopping)return;
  const leaf=await this.getModule('visual-navigator')?.activateView({mainWorkspace:true});
  if(this.stopping||leaf?.getRoot?.()!==workspace.rootSplit||
     !leaf.view?.treeEl?.isConnected||!leaf.containerEl?.isShown?.())return;
  this.collectionsIntroducedVersion=this.manifest.version;
  this.app.saveLocalStorage(COLLECTIONS_INTRO_VERSION,this.manifest.version);
  workspace.trigger('pkm-suite:collections-introduced');
 }
 openGettingStarted({fresh=this.freshOnboarding}={}){
  if(this.gettingStartedModal||this.settingsMigrationDialog||this.settingsMigrationInProgress||!this.storage?.data)return;
  const t=this.t;
  const dialog=this.gettingStartedModal=new SuiteModal(this.app,this);
  dialog.setTitle(t('welcome.title'));
  dialog.contentEl.createEl('p',{text:t('welcome.intro')});
  if(fresh)dialog.contentEl.createEl('p',{text:t('welcome.firstOpen')});
  const status=dialog.contentEl.createEl('p',{attr:{role:'status'}});
  new Setting(dialog.contentEl)
   .addButton(b=>b.setButtonText(t('welcome.later')).onClick(()=>dialog.close()))
   .addButton(b=>b.setButtonText(t('welcome.open')).setCta().onClick(async()=>{
    b.setDisabled(true);
    try{
     let active=this;
     await this.collectionsStartup;
     if(fresh&&!this.settingsContext){
      this.settingsMigrationInProgress=true;
      const migration=new SettingsMigration(this);
      await migration.apply(await migration.preview());
      dialog.close();
      await this.reloadSettingsBackend();
      active=this.app.plugins.plugins[this.manifest.id];
     }else if(!this.settingsContext){
      dialog.close();
      this.openSettingsMigration();
      return;
     }else dialog.close();
     await active.openCollectionsOnly();
    }catch(error){
     if(this.gettingStartedModal===dialog)status.textContent=error.message;
     else new Notice(error.message,10000);
    }finally{this.settingsMigrationInProgress=false;b.setDisabled(false);}
   }));
  dialog.onClose=()=>{if(this.gettingStartedModal===dialog)this.gettingStartedModal=null;dialog.contentEl.empty();};
  dialog.open();
 }
 async openCollectionsOnly(doc=this.app.workspace.rootSplit?.containerEl?.ownerDocument){
  const workspace=this.app.workspace;
  const collections=await this.getModule('visual-navigator')?.activateView();
  if(this.stopping||!doc||doc.body.classList.contains('is-mobile')||
     collections?.getRoot?.()!==workspace.rootSplit||
     collections?.view?.containerEl?.ownerDocument!==doc)return;
  const otherTabs=[];
  workspace.iterateRootLeaves(leaf=>{
   if(leaf!==collections&&leaf.getRoot()===workspace.rootSplit&&
      leaf.view.containerEl?.ownerDocument===doc)otherTabs.push(leaf);
  });
  for(const leaf of otherTabs)leaf.detach();
 }
 openSettingsMigration(){if(!this.settingsMigrationDialog)new CurrentSettingsMigrationModal(this.app,this).open();}
 obsidianApi(id){
  if(!this.moduleApis.has(id)){
   const suite=this;
   class ModuleModal extends Modal{
    constructor(app){super(app);this.closeButtonLabel=suite.t('dialog.close');let modals=suite.moduleModals.get(id);if(!modals){modals=new Set();suite.moduleModals.set(id,modals);}
     const originalOpen=this.open.bind(this),originalClose=this.onClose.bind(this);let closed;
     this.open=()=>{if(!modals.has(this)){modals.add(this);this.suiteClosed=new Promise(resolve=>{closed=resolve;});}try{return originalOpen();}catch(e){modals.delete(this);closed?.();throw e;}};
     dialogWidths.wrapOpen(this,id==='category-manager'?'management':'compact',{onOpen:(modal,parent)=>{if(!parent)suite.registerDialogBackdrop(modal);dialogLayout.attach(modal);}});
     this.onClose=()=>{const done=()=>{modals.delete(this);closed?.();};let result;try{result=originalClose();}catch(e){done();throw e;}if(result&&typeof result.then==='function')return Promise.resolve(result).catch(e=>console.error('[PKM Suite] Dialog aufräumen',id,e)).finally(done);done();return result;};
    }
   }
   const api={...obsidian,Modal:ModuleModal,getLanguage:()=>suite.locale};
   for(const key of ['SuggestModal','FuzzySuggestModal'])if(typeof obsidian[key]==='function'){const Base=obsidian[key];api[key]=class extends Base{constructor(...args){super(...args);dialogWidths.wrapOpen(this,'selection',{onOpen:(modal,parent)=>{if(!parent)suite.registerDialogBackdrop(modal);}});}};}
   this.moduleApis.set(id,api);
  }
  return this.moduleApis.get(id);
 }

 getSharedModalBackdrop(){return this.modules?.get('visual-navigator')?.store?.data?.noteBackdrop||this.storage?.data?.modules?.['visual-navigator']?.noteBackdrop;}
 registerDialogBackdrop(modal){this.dialogBackdrops ||=new Set();return dialogBackdrop.attach(modal,()=>this.getSharedModalBackdrop(),this.dialogBackdrops);}
 refreshDialogBackdrops(){for(const controller of this.dialogBackdrops||[])controller.apply();for(const box of this.modules?.get('line-margin-selector')?.lightboxes||[])box.applyViewOptions?.();}
 prepareModuleCommands(module,id){
  if(id==='line-margin-selector'||id==='vault-tree-navigator'){
   module.suiteTrashNote=path=>this.getModule('visual-navigator')?.trashNotes([path]);
  }
  if(id==='line-margin-selector'){
   module.suiteOpenWeblinkAddress=(address,mode)=>this.getModule('visual-navigator')?.openWeblinkAddress(address,mode);
   module.suiteChooseWeblink=(file,callback)=>this.getModule('visual-navigator')?.chooseWeblinkForNote(file,callback);
  }
  if(id==='visual-navigator'||id==='vault-tree-navigator')sharedDefaults.attach(this,module);
  if(id==='visual-navigator'){
   module.suiteOpenOverview=()=>this.getModule('vault-tree-navigator')?.activateView(true);
   module.suiteIsCollectionPinned=collectionId=>this.getModule('vault-tree-navigator')?.isCollectionPinned(collectionId);
   module.suiteSetCollectionPinned=(collectionId,pinned)=>this.getModule('vault-tree-navigator')?.setCollectionPinned(collectionId,pinned);
   module.suiteRefreshCollectionPins=()=>this.getModule('vault-tree-navigator')?.refreshCollectionPins();
  }
  if(id==='vault-tree-navigator'){
   module.suiteIndependentOpenModes=true;
   module.suiteOpenFolderProtection=()=>this.folderProtection.open(new SuiteModal(this.app,this,'selection'));
   module.suiteInspectFolder=()=>this.getModule('visual-navigator')?.openFolderAttachmentPicker();
   module.suiteCollectionDropTarget=(hit,file)=>this.getModule('visual-navigator')?.collectionDropTarget(hit,file);
   module.suiteLinkDroppedNote=(file,id)=>this.getModule('visual-navigator')?.linkDroppedNote(file,id);
   module.suiteCollectionName=collectionId=>this.getModule('visual-navigator')?.collectionName(collectionId);
   module.suiteOpenCollection=collectionId=>this.getModule('visual-navigator')?.openCollection(collectionId);
   const collectionLeaves=doc=>this.app.workspace.getLeavesOfType('visual-navigator-view')
    .filter(leaf=>leaf.view.containerEl?.ownerDocument===doc);
   module.suiteCollectionsOpen=doc=>collectionLeaves(doc).length>0;
   module.suiteCollectionsIntroduced=()=>this.collectionsIntroduced();
   module.suiteCalendar=()=>this.storage?.data?.preferences.calendarEnabled?this.getModule('event-calendar'):null;
   module.suiteToggleCollections=async doc=>{
    const leaves=collectionLeaves(doc);
    if(leaves.length){for(const leaf of leaves)leaf.detach();return;}
    if(!this.settingsContext){this.openGettingStarted();return;}
    await this.openCollectionsOnly(doc);
   };
  }
  if(id==='event-calendar'){
   module.suiteLocale=this.locale;
   module.suiteCalendarChanged=()=>this.app.workspace.trigger('pkm-suite:calendar-entry-changed');
   module.suiteTrashEvent=(path,onResult)=>{
    const navigator=this.getModule('visual-navigator');
    if(!navigator)throw Error(uiText("ui.note-management-is-not-currently-available"));
    return navigator.trashNotes([path],onResult,false,{localTrash:true});
   };
  }
  module.suiteDesktopLayout=this.desktopLayout;
  module.suiteOpenDesktopLayout=()=>{this.app.setting.open();this.app.setting.openTabById(this.manifest.id);this.settingPage.section='layout';this.settingPage.display();};
  module.suiteNoteBackdrop=()=>this.getSharedModalBackdrop();module.suiteRefreshDialogBackdrops=()=>this.refreshDialogBackdrops();
  if(id==='category-manager'){
   module.suiteOpenBaseFileInModal=(file,navigationPaths,originLeaf)=>{
    const navigator=this.getModule('visual-navigator');
    if(!navigator)return false;
    return file.extension.toLowerCase()==='md'
      ? navigator.openNoteInModal(file,navigationPaths,null,{originLeaf})
      : navigator.openAttachmentInModalConfirmed(file,true,{originLeaf});
   };
   module.suiteTrashNotes=(paths,onResult,allFiles)=>{const vn=this.getModule('visual-navigator');if(!vn)throw Error(uiText("ui.note-management-is-not-currently-available"));return vn.trashNotes(paths,onResult,allFiles);};
   module.suiteBeginNameMigration=async()=>{if(this.nameMigrationPending)throw Error(uiText("ui.a-name-change-is-already-underway"));const vn=this.getModule('visual-navigator');await Promise.all([vn?.saveQueue,vn?.sourceSaveQueue].filter(Boolean));this.nameMigrationPending=true;};
   module.suiteEndNameMigration=()=>{this.nameMigrationPending=false;};
   module.suiteNameMigrationSnapshot=()=>({root:JSON.parse(JSON.stringify(this.storage.data)),catalog:this.storage.readModule('category-manager'),navigation:this.storage.readModule('visual-navigator')});
   module.suiteCommitNameMigration=async(before,catalog,navigation)=>{
    await this.storage.enqueue(next=>{const desired=JSON.parse(JSON.stringify(before.root));desired.modules['category-manager']=JSON.parse(JSON.stringify(catalog));desired.modules['visual-navigator']=JSON.parse(JSON.stringify(navigation));applyTransaction(next,before.root,desired);});
    const vn=this.getModule('visual-navigator');if(vn&&navigation){vn.store.data=JSON.parse(JSON.stringify(navigation));try{vn.commit({persist:false});}catch(e){console.error('[PKM Suite] Namensmodell anzeigen',e);}}
   };
  }
  module.openSuiteSyncDialog=()=>this.openSyncDialog();
  module.suiteAssertCurrent=()=>{if(this.legacyResolutionInProgress||this.legacyResolutionModal?.busy)return Promise.reject(Error(uiText("ui.please-wait-for-the-completion-of-the-recruitment-matching")));if(this.nameMigrationPending&&id!=='category-manager')return Promise.reject(Error(uiText("ui.please-wait-for-the-name-change")));if(this.stopping||module._loaded===false)return Promise.reject(Error(uiText("ui.the-pkm-suite-is-terminated")));return this.storage.assertCurrent();};
  module.suiteAssertWritable=()=>{if(this.stopping||module._loaded===false)throw Error(uiText("ui.the-pkm-suite-is-terminated"));this.storage.assertWritable();};
  Object.defineProperty(module,'suiteSyncBlocked',{get:()=>!!this.storage.conflict||!!this.storage.cachedRead});

 }
 getModule(id){const module=this.modules.get(id);return module?._loaded?module:null;}
 async startModule(id){if(this.getModule(id))return;const def=this.definitions[id],module=new def.Plugin(this.app,{...def.manifest,name:'PKM Suite',dir:this.manifest.dir||this.app.vault.configDir+'/plugins/'+this.manifest.id});this.prepareModuleCommands(module,id);const originalUnload=module.onunload.bind(module);module.onunload=()=>{try{module.suiteCleanup=Promise.resolve(originalUnload());}catch(e){module.suiteCleanup=Promise.reject(e);}};const resume=this.app.__pkmSuitePresentation?.path===this.storage.path?this.app.__pkmSuitePresentation.modules[id]:null;module.suiteResumePresentation=!!resume;module.loadData=async()=>{const data=this.storage.readModule(id);return resume?{...data,...resume}:data;};module.saveData=async data=>{if(module.suiteStarting&&this.settingsStore?.status().readOnly)return;if(this.settingsMigrationInProgress)throw Error(uiText("ui.the-one-time-memory-changeover-is-ongoing"));if(this.legacyResolutionInProgress||this.legacyResolutionModal?.busy)throw Error(uiText("ui.please-wait-for-the-completion-of-the-recruitment-matching"));if(this.nameMigrationPending)throw Error(uiText("ui.during-the-name-change-no-further-settings-are-saved"));const storage=await this.storageForWrite();this.pendingWrites=(this.pendingWrites||0)+1;try{return await storage.writeModule(id,data);}finally{this.pendingWrites--;}};module.addSettingTab=tab=>{const display=tab.display.bind(tab);tab.display=()=>withSettingsScroll(tab.containerEl,display);this.tabs.set(id,tab);module.settingTab=tab;module.register(()=>{tab.hide?.();this.tabs.delete(id);module.settingTab=null;});};this.modules.set(id,module);module.suiteApplyNoteProperties=()=>this.applyNoteProperties();module.suiteStarting=true;try{await module.load();}catch(error){module.unload();await module.suiteCleanup;this.modules.delete(id);throw error;}finally{module.suiteStarting=false;module.suiteCalendarChanged?.();}}
 async stopModule(id){if(id==='visual-navigator'||id==='vault-tree-navigator')this.desktopLayout?.reset();const module=this.modules.get(id);if(!module)return;const modals=[...(this.moduleModals.get(id)||[])];for(const modal of modals)Modal.prototype.close.call(modal);await Promise.all(modals.map(modal=>modal.suiteClosed));module.unload();await module.suiteCleanup;this.modules.delete(id);module.suiteCalendarChanged?.();await Promise.all([module.saveQueue,module.sourceSaveQueue,module.settingsSavePromise,module.noteBackdropSaveQueue,module._saving,module.trashOrderQueue,module.lightboxSaveQueue].filter(Boolean));}
 stopModules(){this.modeSwitcher?.dispose();if(this.stopPromise)return this.stopPromise;this.stopPromise=(async()=>{for(const id of [...this.modules.keys()].reverse())try{await this.stopModule(id);}catch(e){console.error('[PKM Suite] Aufräumen',id,e);}try{await this.storage?.flush();}catch(error){if(!this.storage?.conflict)throw error;}})().finally(()=>{this.stopPromise=null;});return this.stopPromise;}
 setCalendar(enabled){const operation=this.pendingCalendar.catch(()=>{}).then(async()=>{if(this.failure||!this.storage)throw Error(uiText("ui.pkm-suite-is-not-ready"));await this.storage.assertCurrent();if(enabled){try{await this.startModule('event-calendar');await this.storage.calendar(true);this.getModule('event-calendar')?.suiteCalendarChanged?.();}catch(e){await this.stopModule('event-calendar');throw e;}await this.getModule('event-calendar')?.prepareDefaultFolder();}else{await this.stopModule('event-calendar');await this.storage.calendar(false);}});this.pendingCalendar=operation;return operation;}
 async flush(){await this.pendingCalendar;for(const module of this.modules.values())await Promise.all([module.saveQueue,module.sourceSaveQueue,module.settingsSavePromise,module.noteBackdropSaveQueue,module._saving,module.trashOrderQueue,module.lightboxSaveQueue].filter(Boolean));await this.storage?.flush();}
 exportSettingsForBackup(){return JSON.stringify(this.storage.snapshotForBackup?.()||this.storage.data,null,2);}
 onunload(){this.gettingStartedModal?.close();this.modeSwitcher?.dispose();const settingsStopped=this.settingsRuntime?.stop();this.settingsMigrationDialog?.close(true);this.stopping=true;this.notePropertiesDisplay.update(false,new Set());this.cssEditorModal?.close();this.syncNotice?.hide();this.syncReadNotice?.hide();this.syncStatusEl?.remove();this.readStatusModal?.close();this.legacyResolutionModal?.close(true);this.syncModal?.close(true);this.recoveryModal?.close(true);this.compactionModal?.close(true);this.sharedChangesModal?.close(true);this.settingPage?.hide();this.cleanupPromise=Promise.resolve(this.pendingCalendar).catch(()=>{}).then(()=>settingsStopped).then(()=>this.starterBaseTask).then(()=>this.stopModules()).finally(async()=>{await this.settingsContext?.bridge.close();this.clearAppearance();});}
}
class StylingCssModal extends SuiteModal{
 constructor(app,plugin){super(app,plugin,'selection');const config=normalizeAppearance(plugin.storage.data.preferences.appearance);this.initial=config.additionalStylingCss;this.defaultInitial=config.additionalStylingDefaultCss;this.draft=this.initial;this.defaultDraft=this.defaultInitial;this.busy=false;this.closed=false;}
 onOpen(){
  this.modalEl.classList.add('pkm-suite-css-editor');this.setTitle(uiText("ui.edit-css-2"));const root=this.contentEl,presets=root.createDiv({cls:'pkm-css-presets'});
  const button=(label,action)=>{const b=presets.createEl('button',{text:label});b.type='button';b.onclick=()=>{if(!this.busy)action();};return b;};
  this.resetButton=button(uiText("defaults.restoreTemplate"),()=>{this.editor.setValue(this.defaultDraft??DEFAULT_STYLING_CSS);this.draft=null;this.update();});
  this.defineButton=button('Als Standard festlegen',()=>{const value=this.editor.getValue();this.defaultDraft=value===DEFAULT_STYLING_CSS?null:value;this.draft=null;this.update();});
  this.factoryButton=button('Werksstandard',()=>{this.defaultDraft=null;this.editor.setValue(DEFAULT_STYLING_CSS);this.draft=null;this.update();});
  const host=root.createDiv({cls:'pkm-suite-css-input'});this.editor=cssEditor.create(host,this.initial??this.defaultInitial??DEFAULT_STYLING_CSS,value=>{this.draft=value===(this.defaultDraft??DEFAULT_STYLING_CSS)?null:value;this.update();});
  this.status=root.createEl('p');this.status.setAttribute('role','status');
  new Setting(root).addButton(button=>{this.cancelButton=button;button.setButtonText(uiText("calendar.cancel")).onClick(()=>this.close());}).addButton(button=>{this.applyButton=button;button.setButtonText(uiText("ui.apply")).setCta().onClick(()=>this.save());});this.update();
 }
 dirty(){return this.draft!==this.initial||this.defaultDraft!==this.defaultInitial;}
 update(){this.applyButton?.setDisabled(this.busy||!this.dirty());this.resetButton.disabled=this.busy;this.defineButton.disabled=this.busy||this.editor.getValue()===(this.defaultDraft??DEFAULT_STYLING_CSS);this.factoryButton.disabled=this.busy;this.editor.setReadOnly(this.busy);this.cancelButton?.setDisabled(this.busy);if(this.status)this.status.textContent=this.busy?uiText("ui.css-is-stored"):this.dirty()?uiText("ui.not-yet-stored"):uiText("ui.there-are-no-changes");}
 async save(){if(this.busy||!this.dirty())return;this.busy=true;this.update();try{await this.plugin.setAdditionalStylingCss(this.draft,this.initial,{value:this.defaultDraft,expected:this.defaultInitial});if(!this.closed)this.close();if(!normalizeAppearance(this.plugin.storage.data.preferences.appearance).additionalStyling)new Notice(uiText("ui.the-additional-configuration-is-switched-off"));}catch(error){if(this.closed)return;this.busy=false;this.update();this.status.textContent=error.message;}}
 onClose(){this.closed=true;this.editor?.destroy();if(this.plugin.cssEditorModal===this)this.plugin.cssEditorModal=null;}
}
class SuiteSyncModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.closeButtonLabel=plugin.t('dialog.close');}
  close(force=false){if(this.busy&&!force){new Notice(this.plugin.t('sync.adoptBusy'));return;}super.close();}
 onClose(){if(this.plugin.syncModal===this)this.plugin.syncModal=null;}
 onOpen(){
  this.modalEl.classList.add('pkm-suite-sync-modal');const root=this.contentEl,storage=this.plugin.storage;
  root.createEl('h2',{text:this.plugin.t('sync.adoptTitle')});
  const loaded=identityMode(storage.data),incoming=(()=>{try{return identityMode(JSON.parse(storage.conflict.incomingRaw));}catch{return 'invalid';}})();
  root.createEl('p',{text:this.plugin.t('sync.adoptModels',{loaded:this.plugin.t(loaded==='names-v1'?'sync.modelNames':'sync.modelIds'),incoming:this.plugin.t(incoming==='names-v1'?'sync.modelNames':incoming==='invalid'?'sync.modelUnreadable':'sync.modelIds')})});
  if(loaded==='names-v1'&&incoming!=='names-v1')root.createEl('p',{text:this.plugin.t('sync.rejectIds'),cls:'pkm-suite-error'});
  new Setting(root).addButton(b=>b.setButtonText(this.plugin.t('sync.compareRestore')).onClick(()=>{this.close();this.plugin.openNameRecovery();}));
  root.createEl('p',{text:this.plugin.t('sync.adoptIntro')});
  root.createEl('p',{text:this.plugin.t('sync.adoptPause')});
  root.createEl('p',{text:this.plugin.t('sync.adoptHow')});
  root.createEl('p',{text:this.plugin.t('sync.adoptDrafts')});
  const details=root.createEl('details');details.createEl('summary',{text:this.plugin.t('sync.adoptDetails')});const info=details.createEl('p');info.style.overflowWrap='anywhere';info.textContent=storage.conflict.backupPath?this.plugin.t('sync.backupPath',{path:storage.conflict.backupPath}):this.plugin.t('sync.backupFailed',{detail:storage.conflict.backupError||this.plugin.t('sync.checkSpace')});
  if(storage.conflict.backupError)root.createEl('p',{text:this.plugin.t('sync.backupWarning',{detail:storage.conflict.backupError}),cls:'pkm-suite-error'});
  const status=root.createEl('p');status.setAttribute('role','status');
  let later;new Setting(root).addButton(b=>{later=b;b.setButtonText(this.plugin.t('sync.later')).onClick(()=>this.close());}).addButton(b=>b.setButtonText(this.plugin.t('sync.adoptNow')).setCta().setDisabled(loaded==='names-v1'&&incoming!=='names-v1').onClick(async()=>{this.busy=true;b.setDisabled(true);later.setDisabled(true);status.textContent=this.plugin.t('sync.adopting');try{await this.plugin.adoptSyncedSettings();}catch(error){status.textContent=error.message;new Notice(error.message,10000);this.busy=false;b.setDisabled(false);later.setDisabled(false);}}));
 }
}
class SharedChangesModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.closeButtonLabel=plugin.t('dialog.close');this.busy=false;this.generation=0;plugin.sharedChangesModal=this;}
 onOpen(){this.modalEl.addClass('pkm-shared-changes-modal');this.setTitle(this.plugin.t('shared.title'));this.check();}
 close(force=false){if(this.busy&&!force)return;this.generation++;if(this.plugin.sharedChangesModal===this)this.plugin.sharedChangesModal=null;super.close();}
 async check(){if(this.busy)return;const generation=++this.generation,t=this.plugin.t;const root=this.contentEl;root.empty();root.createEl('p',{text:t('shared.checking')});try{const r=await this.plugin.storage.shared.review();if(generation!==this.generation)return;this.review=r;this.render();}catch(e){root.createEl('p',{text:e.message,cls:'pkm-suite-error'});new Setting(root).addButton(b=>b.setButtonText(t('sync.retry')).onClick(()=>this.check())).addButton(b=>b.setButtonText(t('dialog.close')).onClick(()=>this.close()));}}
 describe(option){const t=this.plugin.t;if(!option.exists)return t('shared.deleted');const v=option.value;if(Array.isArray(v)){const names=new Map(this.review.states.flatMap(s=>[...(s.state.modules['category-manager']?.categories||[]),...(s.state.modules['visual-navigator']?.containers||[])]).map(x=>[x.id,x.name]));return v.map(x=>names.get(x)||String(x)).join(' → ');}if(v?.modules)return t('shared.root',{model:t(v.modules['category-manager']?.identityMode==='names-v1'?'sync.modelNames':'shared.previousModel'),count:v.modules['visual-navigator']?.containers?.filter(c=>c.kind==='collection').length||0});if(v?.source){const folders=(v.source.folders||[]).map(f=>f.path).join(' · ')||t('shared.none');const filters=(v.source.propertyFilters||[]).map(r=>r.property+': '+[...(r.values||[]),...(r.cmSubRefs||[]).map(s=>s.name),...(r.cmCatRefs||[]).map(c=>c.name)].join(' · ')).join('; ')||t('shared.none');return t('shared.collection',{name:v.name,folders,filters});}if(v?.name)return v.name+(v.subs?' · SUB: '+v.subs.map(s=>s.name).join(' · '):'');return JSON.stringify(v);}
 describeRootChanges(state,base=this.review.root){const t=this.plugin.t,a=sharedUnits(sharedSplit(base,{device:{}})),b=sharedUnits(sharedSplit(state,{device:{}})),changes=[];for(const k of new Set([...a.keys(),...b.keys()])){if(sharedCanonical(a.get(k))===sharedCanonical(b.get(k)))continue;const [type,...path]=JSON.parse(k),old=a.get(k),next=b.get(k);if(type==='order')continue;const label=(type==='entity'&&path[1]==='visual-navigator'?t('shared.group',{name:next?.name||old?.name}):next?.name||old?.name||path.slice(1).join(' / '));changes.push(t('shared.diff',{label,old:a.has(k)?this.describe({exists:true,value:old}):t('shared.missing'),next:b.has(k)?this.describe({exists:true,value:next}):t('shared.deleted')}));}return changes;}
 render(){const t=this.plugin.t,root=this.contentEl,r=this.review;root.empty();const choices={},changed=!!this.plugin.storage.conflict||r.token!==this.plugin.storage.shared.accepted?.token;
 root.createEl('p',{text:t('shared.about')});
 root.createEl('p',{text:r.conflicts.length?t('shared.needsChoice',{count:r.conflicts.length}):changed?t('shared.ready'):t('shared.current')});
 if(changed&&!r.conflicts.length){const differences=this.describeRootChanges(r.root,this.plugin.storage.data);if(differences.length){root.createEl('h4',{text:t('shared.changed')});for(const text of differences)root.createEl('p',{text});}}
 root.createEl('p',{text:t('shared.profiles')});

 let apply;const selects=[];
 for(const c of r.conflicts){const label=c.labelKey?t(c.labelKey,c.labelValues):c.label;const box=root.createDiv({cls:'pkm-shared-conflict'});box.createEl('h4',{text:label});const select=box.createEl('select');select.setAttribute('aria-label',label);select.createEl('option',{value:'',text:t('shared.choose')});c.options.forEach((v,i)=>select.createEl('option',{value:String(i),text:t('shared.versionDetail',{number:i+1,detail:this.describe(v)})}));if(c.key==='$root')c.options.forEach((v,i)=>{const differences=this.describeRootChanges(v.value),d=box.createEl('details');d.open=differences.length<=12;d.createEl('summary',{text:t('shared.versionDiff',{number:i+1,count:differences.length})});for(const text of differences)d.createEl('p',{text});});selects.push(select);const details=box.createEl('details');details.createEl('summary',{text:t('shared.showOptions')});c.options.forEach((v,i)=>{details.createEl('strong',{text:t('shared.version',{number:i+1})});details.createEl('pre',{text:v.exists?JSON.stringify(v.value,null,2):t('shared.deleted')});});select.onchange=()=>{if(select.value==='')delete choices[c.key];else choices[c.key]=Number(select.value);apply.setDisabled(Object.keys(choices).length!==r.conflicts.length);};}
 const status=root.createEl('p');status.setAttribute('role','status');new Setting(root).addButton(b=>b.setButtonText(t('dialog.close')).onClick(()=>this.close())).addButton(b=>b.setButtonText(t('sync.retry')).onClick(()=>this.check())).addButton(b=>{apply=b;b.setButtonText(r.conflicts.length?t('shared.applySelected'):changed?t('shared.applyNew'):t('shared.upToDate')).setCta().setDisabled(!!r.conflicts.length||!changed).onClick(async()=>{if(this.busy)return;this.busy=true;b.setDisabled(true);selects.forEach(s=>s.disabled=true);status.textContent=t('shared.applying');try{if(r.conflicts.length)await this.plugin.storage.shared.resolve(r,choices);else{const next=await this.plugin.storage.shared.review();if(next.token!==r.token)throw Error(t('shared.stale'));}await this.plugin.adoptSyncedSettings();this.busy=false;this.close();}catch(e){this.busy=false;status.textContent=e.message;new Notice(e.message,12000);selects.forEach(s=>s.disabled=false);}});});
 }
}
class LegacyResolutionModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.engine=new LegacyResolution(plugin.storage);this.busy=false;this.dirty=false;this.generation=0;plugin.legacyResolutionModal=this;}
 close(force=false){if(this.busy&&force!==true)return;this.generation++;if(this.plugin.legacyResolutionModal===this)this.plugin.legacyResolutionModal=null;super.close();}
 onOpen(){this.plugin.syncReadNotice?.hide();this.modalEl.classList.add('pkm-suite-legacy-resolution');this.modalEl.style.maxWidth='900px';this.titleEl.textContent=uiText("ui.complete-older-settings");this.check();}
 async check(){if(this.busy)return;const generation=++this.generation;this.contentEl.empty();this.contentEl.createEl('p',{text:uiText("ui.additional-settings-are-checked")});try{const preview=await this.engine.preview();if(generation!==this.generation)return;this.preview=preview;this.dirty=false;this.render();}catch(error){if(generation!==this.generation)return;this.contentEl.createEl('p',{text:error.message,cls:'pkm-suite-error'});new Setting(this.contentEl).addButton(b=>b.setButtonText(uiText("sync.retry")).onClick(()=>this.check())).addButton(b=>b.setButtonText(uiText("dialog.close")).onClick(()=>this.close()));}}
 describe(option){const result=SharedChangesModal.prototype.describe.call({plugin:this.plugin,review:{states:[{state:this.preview.root}]}},option);return result==='true'?uiText("defaults.on"):result==='false'?uiText("defaults.off"):result;}
 render(){const root=this.contentEl,p=this.preview,choices={};root.empty();
  root.createEl('p',{text:p.count?uiText("ui.additional-files-from-the-previous-settings-store"):uiText("ui.the-additional-files-have-already-been-matched")});
  if(!p.count){new Setting(root).addButton(b=>b.setButtonText(uiText("dialog.close")).onClick(()=>this.close()));return;}
  root.createEl('p',{text:uiText("ui.when-completed-the-current-settings-and-all")});
  for(const issue of p.issues)root.createEl('p',{text:issue,cls:'pkm-suite-error'});
  for(const difference of p.differences){const box=root.createDiv({cls:'pkm-shared-conflict'});box.style.overflowWrap='anywhere';box.createEl('h3',{text:difference.label});box.createEl('p',{text:uiText("ui.current")+this.describe(difference.current)});const select=box.createEl('select');select.style.width='100%';select.style.maxWidth='100%';select.setAttribute('aria-label',difference.label);select.createEl('option',{value:'',text:uiText("ui.keep-current-value")});difference.options.forEach((value,index)=>select.createEl('option',{value:String(index),text:uiText("ui.accept-additional-value")+this.describe(value)}));select.onchange=()=>{if(select.value==='')delete choices[difference.key];else choices[difference.key]=Number(select.value);this.dirty=Object.keys(choices).length>0;apply.setButtonText(this.dirty?uiText("ui.save-choices-and-finish"):uiText("ui.maintain-current-status-and-complete"));};}
  const status=root.createEl('p');status.setAttribute('role','status');let apply,cancel;
  const actions=new Setting(root),mobile=this.modalEl.ownerDocument.body.classList.contains('is-mobile');if(mobile){actions.settingEl.style.display='block';actions.controlEl.style.width='100%';actions.controlEl.style.flexDirection='column';actions.controlEl.style.alignItems='stretch';}
  const fit=b=>{if(mobile){Object.assign(b.buttonEl.style,{width:'100%',height:'auto',minHeight:'44px',padding:'8px 12px',lineHeight:'1.3',flex:'none'});}};
  actions.addButton(b=>{cancel=b;fit(b);b.buttonEl.style.whiteSpace='normal';b.setButtonText(uiText("calendar.cancel")).onClick(()=>this.close());}).addButton(b=>{apply=b;fit(b);b.buttonEl.style.whiteSpace='normal';b.buttonEl.style.maxWidth='100%';b.setButtonText(uiText("ui.maintain-current-status-and-complete")).setCta().onClick(async()=>{if(this.busy)return;this.busy=true;b.setDisabled(true);cancel.setDisabled(true);status.textContent=uiText("ui.backing-up-settings-and-finishing-sync");this.plugin.legacyResolutionInProgress=true;try{const result=await this.engine.apply(p,choices);await this.plugin.adoptSyncedSettings();this.busy=false;this.close();new Notice(result.retained.length?uiText("ui.settings-reconciliation-completed-some-backed-up-files"):uiText("ui.recruitment-reconciliation-completed")+result.removed+uiText("ui.removed-secured-old-files"),8000);}catch(error){this.busy=false;status.textContent=error.message;b.setDisabled(false);cancel.setDisabled(false);}finally{this.plugin.legacyResolutionInProgress=false;}});});
 }
}
class CompactSettingsModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.busy=false;plugin.compactionModal=this;}
 close(force=false){if(this.busy&&!force)return;if(this.plugin.compactionModal===this)this.plugin.compactionModal=null;super.close();}
 async onOpen(){this.modalEl.classList.add('pkm-suite-compact-settings');this.setTitle(uiText("ui.summary-of-hiring-history"));const root=this.contentEl;root.createEl('p',{text:uiText("ui.prerequisite-all-devices-use-pkm-suite-0")});const status=root.createEl('p');status.setAttribute('role','status');try{await this.plugin.flush();this.preview=await this.plugin.storage.shared.previewCompaction();}catch(e){status.textContent=e.message;return;}
  root.createEl('p',{text:this.preview.current?uiText("ui.the-compact-storage-is-already-active-existing"):this.preview.count+uiText("ui.previous-settings-files-will-be-fully-backed")});
  const label=root.createEl('label'),check=label.createEl('input',{type:'checkbox'});label.createSpan({text:uiText("ui.all-devices-are-updated-and-fully-matched")});let apply;new Setting(root).addButton(b=>b.setButtonText(uiText("calendar.cancel")).onClick(()=>this.close())).addButton(b=>{apply=b;b.setButtonText(uiText("ui.back-up-and-compact-history")).setCta().setDisabled(true).onClick(async()=>{if(this.busy||!check.checked)return;this.busy=true;this.plugin.compacting=true;apply.setDisabled(true);check.disabled=true;status.textContent=uiText("ui.save-settings-and-change-memory");try{await this.plugin.flush();const result=await this.plugin.storage.shared.compact(this.preview);this.busy=false;this.close();if(!this.plugin.stopping)this.plugin.settingPage.display();new Notice(uiText("ui.setting-history-is-backed-up-and-summarized"),6000);}catch(e){status.textContent=e.message;this.busy=false;check.disabled=false;}finally{this.plugin.compacting=false;}});});check.onchange=()=>apply.setDisabled(!check.checked);
 }
}
class NameRecoveryModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.closeButtonLabel=plugin.t('dialog.close');plugin.recoveryModal=this;this.recovery=new NameRecovery(plugin.storage,{settings:true,locale:plugin.locale});this.busy=false;this.generation=0;}
 close(force=false){if(this.busy&&!force){new Notice(this.plugin.t('restore.busy'));return;}this.generation++;if(this.plugin.recoveryModal===this)this.plugin.recoveryModal=null;super.close();}
 onOpen(){this.modalEl.classList.add('pkm-suite-name-recovery');this.check();}
 async check(){if(this.busy)return;const generation=++this.generation,t=this.plugin.t;this.contentEl.empty();this.contentEl.createEl('p',{text:t('restore.comparing')});try{const p=await this.recovery.preview();if(generation!==this.generation)return;this.preview=p;this.render();}catch(e){this.contentEl.createEl('p',{text:e.message,cls:'pkm-suite-error'});}}
 render(){
  const t=this.plugin.t,root=this.contentEl,p=this.preview;root.empty();this.setTitle(t('restore.title'));
  root.createEl('p',{text:t('restore.about')});
  if(!p.candidates.length)root.createEl('p',{text:t('restore.noBackup')});
  let selected=null;const select=root.createEl('select');select.setAttribute('aria-label',t('restore.chooseLabel'));select.createEl('option',{value:'',text:t('restore.choose')});
  for(const candidate of p.candidates){
   const source=candidate.source, beforeMigration=source.includes('/history-before-');
   let backup=t(beforeMigration?'restore.beforeMigration':source.includes('/settings-')?'restore.manual':'restore.automatic');
   if(candidate.date&&!beforeMigration){
    const date=new Date(candidate.date).toLocaleString(this.plugin.locale==='de'?'de-AT':'en');
    backup=t('restore.dated',{backup,date});
   }
   select.createEl('option',{value:candidate.key,text:t('restore.summary',{backup,categories:candidate.categories,collections:candidate.collections})});
  }
  const source=root.createEl('p');source.style.overflowWrap='anywhere';
  const confirm=root.createEl('label',{cls:'pkm-name-confirm'}),check=confirm.createEl('input',{type:'checkbox'});confirm.createSpan({text:t('restore.confirm')});
  const status=root.createEl('p');status.setAttribute('role','status');
  const actions=new Setting(root);let apply,close;actions.addButton(b=>{close=b;b.setButtonText(t('dialog.close')).onClick(()=>this.close());}).addButton(b=>b.setButtonText(t('restore.compareAgain')).onClick(()=>this.check())).addButton(b=>{apply=b;b.setButtonText(t('restore.apply')).setCta().setDisabled(true).onClick(async()=>{
   if(!selected||!check.checked||this.busy)return;this.busy=true;apply.setDisabled(true);close.setDisabled(true);select.disabled=check.disabled=true;status.textContent=t('restore.applying');
   try{this.plugin.nameMigrationPending=true;const result=await this.recovery.apply(p,selected);await this.plugin.adoptSyncedSettings();this.busy=false;this.close();new Notice(t('restore.done',{path:result.backup}),15000);}
   catch(e){this.busy=false;status.textContent=e.message;new Notice(e.message,15000);close.setDisabled(false);select.disabled=check.disabled=false;}
   finally{this.plugin.nameMigrationPending=false;}
  });});
  select.onchange=()=>{selected=select.value;source.textContent=p.candidates.find(c=>c.key===selected)?.source||'';apply.setDisabled(!selected||!check.checked);};check.onchange=()=>apply.setDisabled(!selected||!check.checked);
 }
}
class CurrentSettingsMigrationModal extends SuiteModal{
 constructor(app,plugin){super(app);this.plugin=plugin;this.engine=new SettingsMigration(plugin);this.busy=false;}
 async onOpen(){this.modalEl.addClass('pkm-suite-current-migration');this.plugin.settingsMigrationDialog=this;this.titleEl.textContent=uiText("ui.change-over-memory-once");this.contentEl.createEl('p',{text:uiText("ui.the-current-status-displayed-on-this-device")});this.status=this.contentEl.createEl('p');try{this.preview=await this.engine.preview();this.status.textContent=this.preview.categories+uiText("ui.categories-2")+this.preview.collections+uiText("ui.collections")+this.preview.files+uiText("ui.previous-settings-files-are-backed-up");}catch(error){this.status.textContent=error.message;return;}let confirmed=false,apply;new Setting(this.contentEl).setName(uiText("ui.all-three-devices-use-this-suite-version")).addToggle(toggle=>toggle.onChange(value=>{confirmed=value;apply?.setDisabled(!confirmed);}));new Setting(this.contentEl).addButton(b=>b.setButtonText(uiText("calendar.cancel")).onClick(()=>this.close())).addButton(b=>{apply=b;b.setButtonText(uiText("ui.back-up-and-switch-storage")).setCta().setDisabled(true).onClick(async()=>{if(!confirmed||this.busy)return;this.busy=true;this.plugin.settingsMigrationInProgress=true;b.setDisabled(true);this.status.textContent=uiText("ui.backup-settings-and-check-new-memory");try{const result=await this.engine.apply(this.preview);this.status.textContent=uiText("ui.changeover-completed-suite-is-reloaded-once");this.plugin.settingsMigrationInProgress=false;await this.plugin.reloadSettingsBackend();new Notice(result.retained.length?uiText("ui.new-settings-store-active-some-older-backed"):uiText("ui.now-other-devices-can-open-obsidian-and"),10000);}catch(error){this.status.textContent=error.message;this.busy=false;this.plugin.settingsMigrationInProgress=false;b.setDisabled(false);}});});}
 close(force=false){if(this.busy&&!force)return;super.close();}
 onClose(){if(this.plugin.settingsMigrationDialog===this)this.plugin.settingsMigrationDialog=null;}
}
PkmSuitePlugin.__test={SuiteSettings,SuiteModal,CurrentSettingsMigrationModal,currentSettings,SettingsMigration,SharedChangesModal,NameRecoveryModal,SuiteSyncModal,NameRecovery,SuiteStorage,makeDefinitions,IDS,normalizeAppearance,DEFAULTS,ROLES};
module.exports=PkmSuitePlugin;
