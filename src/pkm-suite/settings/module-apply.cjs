'use strict';
const copy=value=>value==null?value:JSON.parse(JSON.stringify(value));
const EDITOR_DEFAULTS={gap:46,width:200,minWidthVw:10,color:'#f3f3f3',autoScroll:true,scrollZone:150,scrollSpeed:500,finalNewline:true,gridColumns:2,gridImageDragEnabled:false,compactBlankLinesEnabled:true,youtubeWidthMode:'native',youtubeFixedWidth:800,youtubePosterEnabled:true};
const CALENDAR_DEFAULTS={folder:'Kalender/Termine',initialView:'dayGridMonth',openMode:'modal',modalWidthMode:'auto',modalWidth:96,modalHeight:90};
function normalizeEditor(value){const result={...EDITOR_DEFAULTS,...copy(value)};result.minWidthVw=Number.isFinite(Number(result.minWidthVw))?Math.max(5,Math.min(30,Number(result.minWidthVw))):10;result.gridImageDragEnabled=result.gridImageDragEnabled===true;result.compactBlankLinesEnabled=result.compactBlankLinesEnabled!==false;result.youtubeWidthMode=['fixed','fluid'].includes(result.youtubeWidthMode)?result.youtubeWidthMode:'native';result.youtubeFixedWidth=Number.isFinite(Number(result.youtubeFixedWidth))?Math.max(320,Math.min(1200,Math.round(Number(result.youtubeFixedWidth)/20)*20)):800;result.youtubePosterEnabled=result.youtubePosterEnabled!==false;return result;}
function overwrite(target,value){for(const key of Object.keys(target))delete target[key];Object.assign(target,copy(value));}
function handler(suite,id,module){
 if(id==='category-manager')return{capture:()=>({catalog:copy(module.catalog),revision:module.revision}),apply:async value=>{module.catalog=copy(value);module.revision++;},restore:async state=>{module.catalog=state.catalog;module.revision=state.revision;},render:()=>suite.app.workspace.trigger?.('category-manager:catalog-changed',{revision:module.revision})};
 if(id==='line-margin-selector')return{capture:()=>copy(module.settings),apply:async value=>overwrite(module.settings,normalizeEditor(value)),restore:async value=>overwrite(module.settings,value),render:()=>module.applySettings()};
 if(id==='vault-tree-navigator')return{capture:()=>copy(module.settings),apply:async value=>{const load=module.loadData;module.loadData=async()=>copy(value);try{await module.loadSettings();}finally{module.loadData=load;}},restore:async value=>{module.settings=value;},render:()=>module.scheduleRefresh()};
 if(id==='event-calendar')return{capture:()=>copy(module.settings),apply:async value=>{module.settings={...CALENDAR_DEFAULTS,...copy(value)};},restore:async value=>{module.settings=value;},render:()=>{module.applyModalSize();module.refreshViews();}};
 throw Error('Unknown settings module: '+id);
}
module.exports={handler,normalizeEditor,EDITOR_DEFAULTS,CALENDAR_DEFAULTS};
