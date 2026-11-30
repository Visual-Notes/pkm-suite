'use strict';
const {hostUiText: uiText} = require("./localization.cjs");
const DEFAULTS=Object.freeze({mode:'window',widthPercent:96,customBackground:false,brightness:0,opacity:75});
const number=(n,min,max,fallback)=>typeof n==='number'&&Number.isFinite(n)?Math.max(min,Math.min(max,n)):fallback;
function normalizeLightbox(raw){return{mode:['image','fixed','window'].includes(raw?.mode)?raw.mode:DEFAULTS.mode,widthPercent:number(raw?.widthPercent,30,100,96),customBackground:raw?.customBackground===true,brightness:number(raw?.brightness,0,100,0),opacity:number(raw?.opacity,0,100,75)};}
function changeLightbox(raw,key,value){const next=normalizeLightbox(raw);if(key==='mode'){if(!['image','fixed','window'].includes(value))throw Error(uiText("ui.unknown-lightbox-size"));}else if(key==='customBackground'){if(typeof value!=='boolean')throw Error(uiText("ui.invalid-background-selection"));}else{const min=key==='widthPercent'?30:0;if(!['widthPercent','brightness','opacity'].includes(key)||typeof value!=='number'||!Number.isFinite(value)||value<min||value>100)throw Error(uiText("ui.lightbox-value-outside-the-valid-range"));}next[key]=value;return next;}
function lightboxGeometry(raw,image,viewport){
 const config=normalizeLightbox(raw),vw=Math.max(1,number(viewport?.width,1,100000,1024)),vh=Math.max(1,number(viewport?.height,1,100000,768));
 if(config.mode==='window')return{width:vw,height:vh};
 const maxW=Math.max(1,vw-16),maxH=Math.max(1,vh-16);
 if(config.mode==='fixed')return{width:Math.min(maxW,vw*config.widthPercent/100),height:Math.min(maxH,vh*.9)};
 const w=number(image?.width>0?image.width:undefined,1,100000,640),h=number(image?.height>0?image.height:undefined,1,100000,480),scale=Math.min(1,Math.max(1,maxW-136)/w,Math.max(1,maxH-68)/h);
 return{width:Math.min(maxW,w*scale+136),height:Math.min(maxH,h*scale+68)};
}
function lightboxBackground(raw){const c=normalizeLightbox(raw),tone=Math.round(c.brightness*255/100);return'rgba('+tone+', '+tone+', '+tone+', '+c.opacity/100+')';}
// Choose a pure black/white line against the displayed surface. Transparent
// surfaces are composited with the theme, so a zero-opacity black backdrop
// does not incorrectly produce white controls on a light theme.
function lightboxInk(surface,background){
 const parse=value=>{const s=String(value||'').trim();let m=s.match(/^#([\da-f]{3}|[\da-f]{6})$/i);if(m){const h=m[1].length===3?m[1].split('').map(c=>c+c).join(''):m[1];return[0,2,4].map(i=>parseInt(h.slice(i,i+2),16)).concat(1);}m=s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);return m?[+m[1],+m[2],+m[3],m[4]===undefined?1:+m[4]]:null;};
 const base=parse(background)||[255,255,255,1],front=parse(surface)||[0,0,0,0],alpha=Math.max(0,Math.min(1,front[3]));
 const rgb=front.slice(0,3).map((v,i)=>(v*alpha+base[i]*(1-alpha))/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
 return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722>.179?'#000':'#fff';
}
module.exports={DEFAULTS,normalizeLightbox,changeLightbox,lightboxGeometry,lightboxBackground,lightboxInk};
