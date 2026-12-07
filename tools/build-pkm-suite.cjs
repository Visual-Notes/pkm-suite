'use strict';
const fs=require('node:fs'),path=require('node:path'),esbuild=require('esbuild');
const root=path.resolve(__dirname,'..'),ids=['category-manager','line-margin-selector','vault-tree-navigator','visual-navigator','event-calendar'];
function licenseNotice(label,file){
 const license=fs.readFileSync(path.join(root,file),'utf8').trim();
 return '/*!\n'+label+'\n\n'+license+'\n*/\n';
}
const suiteNotice=licenseNotice('PKM Suite','src/pkm-suite/LICENSE');
const calendarNotice=licenseNotice('FullCalendar, @fullcalendar/core and @full-ui/headless-calendar 7.1.3','src/pkm-suite/vendor/fullcalendar-license.txt');
const yamlNotice=licenseNotice('yaml 2.8.1','src/pkm-suite/vendor/yaml-license.txt');
const preactNotice=licenseNotice('Preact 10.29.8','src/pkm-suite/vendor/preact-license.txt');
function change(source,from,to,expected){const n=source.split(from).length-1;if(n!==expected)throw Error('Source contract changed: '+from+' ('+n+' instead of '+expected+')');return source.split(from).join(to);}
function factory(id){const dir=path.join(root,'src/pkm-suite/modules'),original=fs.readFileSync(path.join(dir,id+'.cjs'),'utf8'),manifest=JSON.parse(fs.readFileSync(path.join(dir,id+'.json'),'utf8'));let code=original;
 const obsidianRequire=/require\((['\"])obsidian\1\)/g;let apiCount=0;code=code.replace(obsidianRequire,()=>{apiCount++;return 'suite.obsidianApi('+JSON.stringify(id)+')';});const expectedApi={'category-manager':1,'line-margin-selector':2,'vault-tree-navigator':1,'visual-navigator':1,'event-calendar':1};if(apiCount!==expectedApi[id])throw Error('Obsidian API imports changed: '+id+' '+apiCount);
 if(id==='visual-navigator'){
  code=change(code,"app.plugins?.getPlugin?.('category-manager') || app.plugins?.plugins?.['category-manager']","suite.getModule('category-manager')",1);
  code=change(code,"plugin.app.plugins?.plugins?.['vault-tree-navigator']","suite.getModule('vault-tree-navigator')",3);

 }
 if(id==='vault-tree-navigator'){
  code=change(code,"app?.plugins?.plugins?.['visual-navigator']","suite.getModule('visual-navigator')",1);
  code=change(code,"this.app.plugins?.getPlugin?.('category-manager') || this.app.plugins?.plugins?.['category-manager']","suite.getModule('category-manager')",1);
  code=change(code,"app?.plugins?.getPlugin?.('category-manager') || app?.plugins?.plugins?.['category-manager']","suite.getModule('category-manager')",1);
 }
 if(/class (?:UpdateModal|VaultTreeUpdateModal|CmgrUpdateModal|LmsUpdateModal)\b|function (?:readNavigatorUpdateZip|readVaultTreeUpdateZip|readCmgrUpdateZip|readLmsUpdateZip|parseUpdateZip)\b|async installUpdate\(/.test(code))throw Error('Obsolete module updater: '+id);
 let validator="if(value!==null&&(!value||typeof value!=='object'||Array.isArray(value)))throw Error('Ungültige Einstellungen: '+"+JSON.stringify(id)+");";
 if(id==='category-manager')validator+='if(value!==null)assertCatalog(value);';
 if(id==='visual-navigator')validator+="if(value!==null){if(value.schemaVersion!==SCHEMA_VERSION||!Array.isArray(value.containers))throw Error(suite.t('catalog.validationCollectionsFormat'));const ids=new Set();for(const c of value.containers){if(!c||typeof c.id!=='string'||!c.id||ids.has(c.id)||typeof c.name!=='string'||!['node','collection'].includes(c.kind))throw Error(suite.t('catalog.validationCollection'));ids.add(c.id);}for(const c of value.containers){if(c.parentId!==null&&c.parentId!==undefined&&!value.containers.some(p=>p.id===c.parentId&&p.kind==='node'))throw Error(suite.t('catalog.validationCollectionGroup'));}const normalized=new NavigationStore(value);if(normalized.data.containers.length!==value.containers.length)throw Error(suite.t('catalog.validationCollectionTransfer'));}";
 if(id==='vault-tree-navigator')validator+="if(value&&value.pinnedPaths!==undefined&&(!Array.isArray(value.pinnedPaths)||value.pinnedPaths.some(p=>typeof p!=='string')))throw Error(suite.t('catalog.validationPins'));";
 if(id==='event-calendar')validator+="if(value&&value.folder!==undefined&&typeof value.folder!=='string')throw Error(suite.t('catalog.validationCalendarFolder'));";
 return JSON.stringify(id)+':(function(){const module={exports:{}};const exports=module.exports;\n'+code+'\nreturn{Plugin:module.exports,manifest:'+JSON.stringify(manifest)+',validate(value){'+validator+'}};})()';
}
(async()=>{const factories="module.exports=function(suite){return{\n"+ids.map(factory).join(',\n')+'\n};};';
 await esbuild.build({entryPoints:[root+'/src/pkm-suite/index.cjs'],bundle:true,platform:'node',format:'cjs',target:'es2020',loader:{'.css':'text'},banner:{js:suiteNotice+calendarNotice+preactNotice+yamlNotice+fs.readFileSync(root+'/src/pkm-suite/vendor/css-language-license.txt','utf8')},outfile:root+'/dist/main.js',external:['obsidian','@codemirror/state','@codemirror/view','@codemirror/language','@codemirror/commands','@codemirror/autocomplete','@lezer/common','@lezer/lr','@lezer/highlight'],legalComments:'inline',plugins:[{name:'pkm-internal-modules',setup(build){build.onResolve({filter:/^pkm-internal-modules$/},()=>({path:'pkm-internal-modules',namespace:'pkm'}));build.onLoad({filter:/.*/,namespace:'pkm'},()=>({contents:factories,loader:'js',resolveDir:root+'/src/pkm-suite/modules'}));}}]});
 const cssOrder=['vault-tree-navigator','visual-navigator','line-margin-selector','category-manager','event-calendar'];fs.writeFileSync(root+'/dist/styles.css',suiteNotice+calendarNotice+'/* PKM Suite: module style order followed by central appearance profiles. */\n'+cssOrder.map(id=>'\n/* Module: '+id+' */\n'+fs.readFileSync(root+'/src/pkm-suite/modules/'+id+'.css','utf8')).join('')+'\n.pkm-suite-settings-content{overflow-anchor:none}.pkm-suite-settings-nav{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:28px}.pkm-suite-settings-nav button[aria-pressed="true"]{background:var(--background-modifier-hover);color:var(--text-accent)}.pkm-suite-error{color:var(--text-error);white-space:pre-wrap}\n');
 fs.appendFileSync(root+'/dist/styles.css','\n'+fs.readFileSync(root+'/src/pkm-suite/appearance.css','utf8'));
 fs.appendFileSync(root+'/dist/styles.css','\n'+fs.readFileSync(root+'/src/pkm-suite/dialog-widths.css','utf8'));
 fs.appendFileSync(root+'/dist/styles.css','\n'+fs.readFileSync(root+'/src/pkm-suite/dialog-layout.css','utf8'));
 fs.appendFileSync(root+'/dist/styles.css','\n'+fs.readFileSync(root+'/src/pkm-suite/mode-switcher.css','utf8'));
 fs.appendFileSync(root+'/dist/styles.css','\n'+fs.readFileSync(root+'/src/pkm-suite/mobile-safe-area.css','utf8'));
 fs.copyFileSync(root+'/manifest.json',root+'/dist/manifest.json');
 console.log('Built PKM Suite release assets in dist/.');
})().catch(e=>{console.error(e);process.exitCode=1;});
