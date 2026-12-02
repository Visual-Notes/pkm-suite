'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const ROLES=Object.freeze({ui:{label:'Bedienelemente und Listen',min:12,max:28},tree:{label:'Ordner, Gruppen und Sammlungen',min:12,max:30},heading:{label:'Bereichsüberschriften',min:16,max:32},note:{label:'Notiztext',min:14,max:32},title:{label:'Notiztitel',min:20,max:48},properties:{label:'Eigenschaften',min:12,max:28},table:{label:'Tabellen',min:12,max:32},width:{label:'Lesbare Seitenbreite',min:320,max:1600}});
const PROFILES=Object.freeze(['desktop','desktopSmall','mobile']);
const HEADING_DEFAULTS=Object.freeze({enabled:true,h1:180,h2:150,h3:130,h4:115,h5:100,h6:100});
const HEADING_ROLES=Object.freeze(['h1','h2','h3','h4','h5','h6']);
const DEFAULTS=Object.freeze({
 desktop:Object.freeze({ui:20,tree:20,heading:22,note:22,title:35,properties:18,table:22,width:1100,headings:HEADING_DEFAULTS}),
 desktopSmall:Object.freeze({ui:18,tree:18,heading:20,note:20,title:32,properties:16,table:20,width:900,headings:HEADING_DEFAULTS}),
 mobile:Object.freeze({ui:16,tree:17,heading:22,note:22,title:31,properties:16,table:18,width:1100,headings:HEADING_DEFAULTS}),
 responsive:Object.freeze({enabled:true,breakpoint:1500}),
 collapseNoteProperties:true,
 additionalStyling:true,
 additionalStylingCss:null,
 additionalStylingDefaultCss:null
});
const bounded=(value,min,max,fallback)=>typeof value==='number'&&Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback;
function normalizeAppearance(raw){
 const result={};
 for(const profile of PROFILES){
  result[profile]={};
  for(const [role,limits]of Object.entries(ROLES))result[profile][role]=bounded(raw?.[profile]?.[role],limits.min,limits.max,DEFAULTS[profile][role]);
  const headings={enabled:raw?.[profile]?.headings?.enabled!==false};
  for(const h of HEADING_ROLES)headings[h]=bounded(raw?.[profile]?.headings?.[h],80,300,HEADING_DEFAULTS[h]);
  result[profile].headings=headings;
 }
 result.responsive={enabled:raw?.responsive?.enabled!==false,breakpoint:bounded(raw?.responsive?.breakpoint,600,2800,1500)};
 result.collapseNoteProperties=typeof raw?.collapseNoteProperties==='boolean'
  ? raw.collapseNoteProperties : DEFAULTS.collapseNoteProperties;
 result.additionalStyling=typeof raw?.additionalStyling==='boolean'?raw.additionalStyling:DEFAULTS.additionalStyling;
 result.additionalStylingCss=typeof raw?.additionalStylingCss==='string'?raw.additionalStylingCss:null;
 result.additionalStylingDefaultCss=typeof raw?.additionalStylingDefaultCss==='string'?raw.additionalStylingDefaultCss:null;
 return result;
}
function requireProfile(profile){if(!PROFILES.includes(profile))throw Error(uiText("ui.unknown-font-profile"));}
function changeAppearance(raw,profile,role,value){requireProfile(profile);if(!Object.hasOwn(ROLES,role))throw Error(uiText("ui.unknown-font-size"));const n=Number(value),limits=ROLES[role];if(!Number.isFinite(n)||n<limits.min||n>limits.max)throw Error(uiText("ui.font-size-outside-the-valid-range"));const next=normalizeAppearance(raw);next[profile][role]=n;return next;}
function changeHeading(raw,profile,role,value){
 requireProfile(profile);const next=normalizeAppearance(raw);
 if(role==='enabled'){if(typeof value!=='boolean')throw Error(uiText("ui.invalid-heading-selection"));}
 else if(!HEADING_ROLES.includes(role)||typeof value!=='number'||!Number.isFinite(value)||value<80||value>300)throw Error(uiText("ui.heading-size-must-be-between-80-and-300-percent"));
 next[profile].headings[role]=value;return next;
}
function changeResponsive(raw,change){
 const next=normalizeAppearance(raw);
 if(Object.hasOwn(change,'enabled')){if(typeof change.enabled!=='boolean')throw Error(uiText("ui.invalid-automatic-dialing"));next.responsive.enabled=change.enabled;}
 if(Object.hasOwn(change,'breakpoint')){const n=change.breakpoint;if(typeof n!=='number'||!Number.isFinite(n)||n<600||n>2800)throw Error(uiText("ui.window-width-shall-be-between-600-and-2800-px"));next.responsive.breakpoint=n;}
 return next;
}
function changeAdditionalStyling(raw,enabled){if(typeof enabled!=='boolean')throw Error(uiText("ui.invalid-design-selection"));return{...normalizeAppearance(raw),additionalStyling:enabled};}
function changeAdditionalStylingCss(raw,css,expected){if(css!==null&&typeof css!=='string')throw Error(uiText("ui.invalid-css"));const next=normalizeAppearance(raw);if(expected!==undefined&&next.additionalStylingCss!==expected)throw Error(uiText("ui.the-css-has-since-been-changed-please-reopen-the"));return{...next,additionalStylingCss:css};}
function changeStylingDefault(raw,css,expected){if(css!==null&&typeof css!=='string')throw Error(uiText("ui.invalid-css-standard"));const next=normalizeAppearance(raw);if(expected!==undefined&&next.additionalStylingDefaultCss!==expected)throw Error(uiText("ui.the-css-standard-has-since-been-changed-please-open"));return{...next,additionalStylingDefaultCss:css};}
function selectAppearance(raw,mobile,width){const config=normalizeAppearance(raw),small=!mobile&&config.responsive.enabled&&Number.isFinite(width)&&width>0&&width<config.responsive.breakpoint,profile=mobile?'mobile':small?'desktopSmall':'desktop';return{profile,values:config[profile]};}
function headingPixels(values,heading){return Math.round(values.note*values.headings[heading])/100;}
function resetAppearanceProfile(raw,profile){requireProfile(profile);const next=normalizeAppearance(raw);next[profile]=JSON.parse(JSON.stringify(DEFAULTS[profile]));return next;}
module.exports={ROLES,PROFILES,HEADING_ROLES,DEFAULTS,normalizeAppearance,changeAppearance,changeHeading,changeResponsive,changeAdditionalStyling,changeAdditionalStylingCss,changeStylingDefault,selectAppearance,headingPixels,resetAppearanceProfile};
