'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
// Names are the portable note contract. Catalog IDs remain private UI handles.
exports.create=function(H){
 const {clone,keyOf,readValues,writeProperty,extractRawFrontmatter,makeId}=H;
 const eq=(a,b)=>JSON.stringify(a,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)===JSON.stringify(b,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
 const isNames=c=>c?.identityMode==='names-v1';
 const allSubs=c=>c.categories.flatMap(cat=>cat.subs.map(sub=>({...sub,categoryId:cat.id,categoryName:cat.name}))).concat((c.unassignedSubs||[]).map(s=>({...s,categoryId:null,categoryName:uiText("ui.without-cat-3")})));
 const dropIds=fm=>{for(const k of Object.keys(fm))if(['cm_cat_ids','cm_sub_ids'].includes(keyOf(k)))delete fm[k];};
 const unique=values=>[...new Map(values.map(v=>[keyOf(v),v])).values()];
 function state(c,fm){const cats=unique(readValues(fm,'CAT')),subs=unique(readValues(fm,'SUB')),known=allSubs(c);return{status:cats.length||subs.length?'ready':'empty',linked:false,warnings:[],cats:cats.map(name=>({name,id:c.categories.find(x=>keyOf(x.name)===keyOf(name))?.id||'name-cat:'+keyOf(name)})),subs:subs.map(name=>known.find(x=>keyOf(x.name)===keyOf(name))||{name,id:'name-sub:'+keyOf(name),categoryId:null,categoryName:uiText("ui.without-cat-3")})};}
 function filters(_c,input){return clone(input||[]).map(rule=>{if(['cat','sub'].includes(keyOf(rule.property))){rule.values=unique([...(rule.values||[]),...(rule.cmCatRefs||[]).map(x=>x.name),...(rule.cmSubRefs||[]).map(x=>x.name)]);delete rule.cmCatRefs;delete rule.cmSubRefs;}return rule;});}
 function matches(fm,rule){try{if(!['cat','sub'].includes(keyOf(rule?.property)))return false;const property=keyOf(rule.property)==='cat'?'CAT':'SUB',values=readValues(fm,property),exists=Object.keys(fm).some(k=>keyOf(k)===keyOf(property)),op=rule.operator||'contains';if(op==='exists')return exists;if(op==='missing')return !exists;if(op==='empty')return exists&&!values.length;if(!exists)return op==='not_contains'&&rule.includeMissing===true;const wanted=filters(null,[rule])[0].values||[],hit=wanted.some(v=>values.some(x=>keyOf(x)===keyOf(v)));return op==='not_contains'?!hit:op==='contains'&&hit;}catch{return false;}}
 function options(c,renames={}){const subs=allSubs(c),counts=new Map();for(const s of subs)counts.set(keyOf(s.name),(counts.get(keyOf(s.name))||0)+1);return subs.map(s=>({...s,duplicate:counts.get(keyOf(s.name))>1,target:Object.hasOwn(renames,s.id)?renames[s.id]:counts.get(keyOf(s.name))>1?s.name+' – '+s.categoryName:s.name}));}
 function mapping(c,renames){const rows=options(c,renames),seen=new Set();for(const row of rows){const name=H.labelFromInput(row.target);if(!name||seen.has(keyOf(name)))throw Error(uiText("ui.sub-names-must-be-unique")+row.target);row.target=name;seen.add(keyOf(name));}return rows;}
 function noteTarget(c,fm,rows,choices={}){const next=clone(fm),cats=readValues(fm,'CAT'),subs=readValues(fm,'SUB');let hints=[];try{hints=readValues(fm,'CM_SUB_IDS');}catch{}const assigned=[];for(let i=0;i<subs.length;i++){const name=subs[i],candidates=rows.filter(r=>keyOf(r.name)===keyOf(name));let chosen;
   if(candidates.length===1)chosen=candidates[0];else if(candidates.length>1){const hint=candidates.find(r=>r.id===hints[i]);const contextual=candidates.filter(r=>cats.some(cat=>keyOf(cat)===keyOf(r.categoryName)));chosen=choices[i]?candidates.find(r=>r.id===choices[i]):contextual.length===1?contextual[0]:hint&&(!contextual.length||contextual.some(r=>r.id===hint.id))?hint:null;if(!chosen)throw Error('SUB „'+name+uiText("ui.is-ambiguous-please-select-the-previous-cat"));}
   assigned.push(chosen?chosen.target:name);
  }if(!eq(subs,unique(assigned)))writeProperty(next,'SUB',unique(assigned));dropIds(next);return next;}
 function migrateNavigation(nav,c,rows,catRenames={},filterChoices={},issues=[],resolutions=[]){
  if(nav===null)return null;
  const next=clone(nav),byId=new Map(rows.map(r=>[r.id,r])),containers=new Map((nav.containers||[]).map(x=>[x.id,x]));
  function collectionName(value){const names=[value.name],seen=new Set([value.id]);let parent=containers.get(value.parentId);while(parent&&!seen.has(parent.id)){names.unshift(parent.name);seen.add(parent.id);parent=containers.get(parent.parentId);}return names.filter(Boolean).join(' / ');}
  function convert(rules,path,location){
   const catNames=rules.filter(r=>keyOf(r.property)==='cat'&&(!r.operator||r.operator==='contains')).flatMap(r=>[...(r.values||[]),...(r.cmCatRefs||[]).map(x=>x.name)]);
   return rules.flatMap((rule,index)=>{
    if(!['cat','sub'].includes(keyOf(rule.property)))return [rule];
    const r=clone(rule),filterKey=JSON.stringify([...path,String(index)]);
    if(keyOf(r.property)==='cat')r.values=unique([...(r.values||[]),...(r.cmCatRefs||[]).map(x=>x.name)].map(name=>{const old=c.categories.find(cat=>keyOf(cat.name)===keyOf(name));return old&&catRenames[old.id]?catRenames[old.id]:name;}));
    else{
     const names=unique([...(r.values||[]),...(r.cmSubRefs||[]).map(x=>x.name)]),keepNamesAllowed=names.length>0&&names.every(n=>typeof n==='string'&&n.trim()&&rows.filter(x=>keyOf(x.name)===keyOf(n)).length<2);
     try{
      const values=[],covered=new Set();
      for(const ref of r.cmSubRefs||[]){
       let row=byId.get(ref.id);
       if(!row){const candidates=rows.filter(x=>keyOf(x.name)===keyOf(ref.name)),context=candidates.filter(x=>keyOf(x.categoryName)===keyOf(ref.cat));if(context.length===1)row=context[0];else if(candidates.length===1)row=candidates[0];}
       if(!row)throw Error(uiText("ui.sub-assignment-not-resolvable")+ref.name);
       values.push(row.target);covered.add(keyOf(ref.name));
      }
      for(const name of r.values||[]){if(covered.has(keyOf(name)))continue;const all=rows.filter(x=>keyOf(x.name)===keyOf(name)),context=all.filter(x=>catNames.some(n=>keyOf(n)===keyOf(x.categoryName))),candidates=context.length?context:all;if(candidates.length>1&&!context.length)throw Error('SUB-Zuordnung mehrdeutig: '+name);values.push(...(candidates.length?candidates.map(x=>x.target):[name]));}
      r.values=unique(values);
     }catch(error){
      const choice=filterChoices[filterKey],target=choice?.action==='replace'&&byId.get(choice.id);let description;
      if(choice?.action==='remove'){description=uiText("ui.remove-sub-filter");}
      else if(target){r.values=[target.target];description=uiText("ui.replace-sub-filters-with")+target.target;}
      else if(choice?.action==='keep'&&keepNamesAllowed){r.values=names.map(n=>rows.find(x=>keyOf(x.name)===keyOf(n))?.target||n);description='Sichtbare SUB-Namen beibehalten: '+r.values.join(' · ');}
      else {issues.push({kind:'filter',path:location,filterKey,reason:error.message,names,operator:r.operator||'contains',keepNamesAllowed});return [rule];}
      resolutions.push({path:location,filterKey,description,before:clone(rule)});
      if(choice.action==='remove')return [];
     }
    }
    delete r.cmCatRefs;delete r.cmSubRefs;return [r];
   });
  }
  function visit(value,path=[],location=uiText("ui.collection-filters")){
   if(!value||typeof value!=='object')return;
   if(typeof value.name==='string')location=(path.includes('trash')?uiText("ui.recycle-basket"):'')+collectionName(value);
   for(const [k,v]of Object.entries(value)){
    const child=[...path,k];
    if(['propertyFilters','globalPropertyFilters'].includes(k)&&Array.isArray(v))value[k]=convert(v,child,k==='globalPropertyFilters'?uiText("ui.global-collection-filters"):location);
    else visit(v,child,location);
   }
  }
  visit(next);return next;
 }
 function snapshot(plugin){return plugin.suiteNameMigrationSnapshot?.()||{catalog:clone(plugin.catalog),navigation:null};}
 function cleanEditor(app,file,raw){app.workspace?.iterateAllLeaves?.(leaf=>{const view=leaf?.view;if(view?.file===file&&(view.dirty||view.savePromise||(typeof view.getViewData==='function'&&view.getViewData()!==raw)))throw Error(uiText("ui.unstored-note")+file.path);});}
 async function plan(plugin,renames={},choices={},catRenames={},renameOnly=false,filterChoices={}){await plugin.suiteAssertCurrent?.();const before=snapshot(plugin),catalog=clone(plugin.catalog),rows=mapping(catalog,renames),nextCatalog=clone(catalog);nextCatalog.identityMode='names-v1';for(const sub of allSubs(nextCatalog)){const row=rows.find(r=>r.id===sub.id);for(const cat of nextCatalog.categories)for(const s of cat.subs)if(s.id===sub.id)s.name=row.target;for(const s of nextCatalog.unassignedSubs||[])if(s.id===sub.id)s.name=row.target;}
 for(const cat of nextCatalog.categories)if(catRenames[cat.id]){const name=H.labelFromInput(catRenames[cat.id]);if(!name)throw Error(uiText("ui.invalid-cat-name"));cat.name=name;}
 const entries=[],blocked=[],filterResolutions=[];const nextNavigation=migrateNavigation(before.navigation,catalog,rows,catRenames,filterChoices,blocked,filterResolutions);
 for(const file of plugin.app.vault.getMarkdownFiles()){let fm;try{const raw=await plugin.app.vault.read(file);cleanEditor(plugin.app,file,raw);fm=extractRawFrontmatter(raw);let nextFm=noteTarget(catalog,fm,rows,choices[file.path]);const catValues=readValues(fm,'CAT'),nextCats=catValues.map(name=>{const old=catalog.categories.find(cat=>keyOf(cat.name)===keyOf(name));return old&&catRenames[old.id]?catRenames[old.id]:name;});if(!eq(catValues,nextCats))writeProperty(nextFm,'CAT',unique(nextCats));if(renameOnly&&eq(catValues,readValues(nextFm,'CAT'))&&eq(readValues(fm,'SUB'),readValues(nextFm,'SUB')))nextFm=clone(fm);entries.push({file,path:file.path,raw,fm,nextFm,changed:!eq(fm,nextFm)});
  for(const name of readValues(nextFm,'CAT'))if(!nextCatalog.categories.some(c=>keyOf(c.name)===keyOf(name)))nextCatalog.categories.push({id:makeId(),name,subs:[]});
  for(const name of readValues(nextFm,'SUB'))if(!allSubs(nextCatalog).some(s=>keyOf(s.name)===keyOf(name)))(nextCatalog.unassignedSubs||=[]).push({id:makeId(),name});
 }catch(error){blocked.push({path:file.path,reason:error.message,fm});}}
 H.assertCatalog(nextCatalog);const result={before,catalogFingerprint:JSON.stringify(catalog),revision:plugin.revision,rows,nextCatalog,nextNavigation,entries,blocked,filterResolutions,renames:clone(renames),choices:clone(choices)};plans.set(result,{signature:signature(result),files:result.entries.map(e=>e.file)});return result;}
 const progress=(plugin,done,total,phase)=>{try{plugin._nameMigrationProgress?.({done,total,phase});}catch{/* Progress display never decides a write. */}};
 const plans=new WeakMap(),signature=p=>JSON.stringify([p.before,p.catalogFingerprint,p.revision,p.rows,p.nextCatalog,p.nextNavigation,p.entries.map(e=>[e.path,e.raw,e.fm,e.nextFm,e.changed]),p.blocked,p.filterResolutions]);
 async function apply(plugin,p){const job=async()=>{await plugin.suiteBeginNameMigration?.();try{if(p.blocked.length)throw Error(uiText("ui.please-clarify-all-ambiguous-or-unreadable-entries-first"));if(!plans.has(p)||plans.get(p).signature!==signature(p)||p.entries.some((e,i)=>e.file!==plans.get(p).files[i]))throw Error(uiText("ui.preview-has-been-changed"));const originals=new Map(p.entries.map(e=>[e.file,e.path]));const guard=async()=>{await plugin.suiteAssertCurrent?.();const files=plugin.app.vault.getMarkdownFiles();if(files.length!==p.entries.length||files.some(f=>originals.get(f)!==f.path))throw Error(uiText("ui.notebook-has-changed-since-the-preview"));if(plugin.revision!==p.revision||JSON.stringify(plugin.catalog)!==p.catalogFingerprint||!eq(snapshot(plugin),p.before))throw Error(uiText("ui.catalog-or-settings-changed-since-the-preview"));};await guard();
 const validate=async e=>{if(plugin.app.vault.getAbstractFileByPath(e.path)!==e.file||await plugin.app.vault.read(e.file)!==e.raw)throw Error(uiText("ui.note-changed-since-the-preview")+e.path);cleanEditor(plugin.app,e.file,e.raw);};for(const e of p.entries)await validate(e);
 const backup=await H.cmgrCreateMigrationBackup(plugin.app.vault.adapter,{ready:p.entries.filter(e=>e.changed)}),catalogBackup=await H.cmgrWriteVerifiedBackup(plugin.app.vault.adapter,plugin.catalog,'manual');
 await H.cmgrEnsureBackupDirectory(plugin.app.vault.adapter);const configBackup=H.CMGR_BACKUP_DIR+'/names-config-'+Date.now()+'-'+Math.random().toString(36).slice(2)+'.json',text=JSON.stringify({schemaVersion:1,kind:'names-model-original-config',before:p.before},null,2);if(await plugin.app.vault.adapter.exists(configBackup))throw Error(uiText("restore.backupExists"));await plugin.app.vault.adapter.write(configBackup,text);if(await plugin.app.vault.adapter.read(configBackup)!==text)throw Error(uiText("ui.configuration-backup-not-verified"));
 const committed=[],writtenRaw=new Map(),write=(file,fn)=>plugin._nativeFrontmatterWriter?plugin._nativeFrontmatterWriter(file,fn):plugin.app.fileManager.processFrontMatter(file,fn),patch=(fm,target)=>{for(const k of Object.keys(fm))if(['cat','sub','cm_cat_ids','cm_sub_ids'].includes(keyOf(k)))delete fm[k];for(const [k,v]of Object.entries(target))if(['cat','sub','cm_cat_ids','cm_sub_ids'].includes(keyOf(k)))fm[k]=clone(v);};
 plugin._nameMigrationRunning=true;progress(plugin,0,p.entries.filter(e=>e.changed).length,uiText("ui.move-notes-2"));try{for(const e of p.entries.filter(e=>e.changed)){await guard();await validate(e);committed.push(e);await write(e.file,fm=>{if(!eq(fm,e.fm))throw Error(uiText("ui.properties-simultaneously-changed")+e.path);patch(fm,e.nextFm);});const afterRaw=await plugin.app.vault.read(e.file);if(!eq(extractRawFrontmatter(afterRaw),e.nextFm))throw Error(uiText("ui.memory-check-failed")+e.path);writtenRaw.set(e.file,afterRaw);if(committed.length%10===0||committed.length===p.entries.filter(e=>e.changed).length)progress(plugin,committed.length,p.entries.filter(e=>e.changed).length,uiText("ui.move-notes-2"));}
 await guard();for(const e of p.entries){const raw=await plugin.app.vault.read(e.file);if(raw!==(writtenRaw.get(e.file)||e.raw))throw Error(uiText("ui.note-changed-during-the-changeover")+e.path);cleanEditor(plugin.app,e.file,raw);}progress(plugin,committed.length,committed.length,uiText("ui.store-catalog-and-collection-filters"));if(plugin.suiteCommitNameMigration)await plugin.suiteCommitNameMigration(p.before,p.nextCatalog,p.nextNavigation);else await plugin.saveData?.(clone(p.nextCatalog));plugin.catalog=clone(p.nextCatalog);plugin.revision++;H.cmgrNotifyCatalogChanged(plugin);return{changed:committed.length,backup,catalogBackup,configBackup};
 }catch(error){const failures=[];for(const e of committed.reverse())try{await guard();if(plugin.app.vault.getAbstractFileByPath(e.path)!==e.file)throw Error(uiText("ui.file-moved"));await write(e.file,fm=>{if(eq(fm,e.fm))return;if(!eq(fm,e.nextFm))throw Error(uiText("ui.receive-foreign-properties"));patch(fm,e.fm);});}catch(rollback){failures.push(e.path+': '+rollback.message);}throw Error((failures.length?uiText("ui.reversal-incomplete")+failures.join('; '):uiText("ui.reset-changes-2"))+' '+error.message+' Originalsicherungen: '+backup+' · '+configBackup);
 }finally{plugin._nameMigrationRunning=false;}}finally{plugin.suiteEndNameMigration?.();}};const pending=(plugin._saving||Promise.resolve()).then(job);plugin._saving=pending.catch(()=>{});return pending;}
 return{isNames,allSubs,state,filters,matches,options,plan,apply,dropIds,unique};
};
