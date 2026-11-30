'use strict';
const {hostUiText: uiText} = require("../localization.cjs");
const {units,assemble,split,compose,canonical}=require('../shared-state.cjs');
const copy=value=>JSON.parse(JSON.stringify(value));
function applyTransaction(draft,before,desired){
 const local={device:{}},current=units(split(draft,local,true)),old=units(split(before,{device:{}})),after=units(split(desired,{device:{}})),changed=[];
 const option=(map,key)=>map.has(key)?{exists:true,value:map.get(key)}:{exists:false,value:null};
 for(const key of new Set([...old.keys(),...after.keys()])){
  const was=option(old,key),next=option(after,key),now=option(current,key);if(canonical(was)===canonical(next))continue;
  if(canonical(now)!==canonical(was)&&canonical(now)!==canonical(next))throw Error(uiText("ui.an-affected-setting-has-been-changed-since-the-preview"));
  changed.push([key,next]);
 }
 for(const [key,next]of changed){if(next.exists)current.set(key,copy(next.value));else current.delete(key);}
 const result=compose(assemble(current),local);for(const key of Object.keys(draft))delete draft[key];Object.assign(draft,result);
}
module.exports={applyTransaction};
