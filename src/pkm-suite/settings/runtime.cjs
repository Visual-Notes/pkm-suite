'use strict';
const {canonical}=require('./store.cjs');
const copy=value=>value==null?value:JSON.parse(JSON.stringify(value));
const defaultTimer={set:(fn,ms)=>setTimeout(fn,ms),clear:id=>clearTimeout(id)};
class SettingsRuntime {
 constructor({store,subscribe=()=>()=>{},timer=defaultTimer,interval=2500,canApply=()=>true,apply,initialSettings=null,onStatus=null}){
  if(!store||typeof apply!=='function'||!Number.isFinite(interval)||interval<10)throw Error('Invalid runtime options');
  Object.assign(this,{store,subscribe,timer,interval,canApply,apply,onStatus});this.presented=copy(initialSettings);this.running=false;this.flight=null;this.again=false;this.timerId=null;this.dispose=null;this.applyIssue=null;this.runtimeIssue=null;this.generation=0;
 }
 async start(){if(this.running)return this.idle();this.running=true;this.generation++;try{this.dispose=this.subscribe(()=>{void this.request();});}catch(error){this.runtimeIssue=error.message;}await this.request();}
 _schedule(){if(!this.running||this.timerId!==null)return;this.timerId=this.timer.set(()=>{this.timerId=null;void this.request();},this.interval);}
 request(){
  if(!this.running)return Promise.resolve();this.again=true;if(this.flight)return this.flight;
  const generation=this.generation;
  this.flight=Promise.resolve().then(async()=>{
   for(let pass=0;pass<2&&this.running&&generation===this.generation&&this.again;pass++){
    this.again=false;
    try{await this.store.refresh();this.runtimeIssue=null;}catch(error){this.runtimeIssue=error.message;}
    if(!this.running||generation!==this.generation)return;
    const settings=this.store.getSettings();if(!settings||canonical(settings)===canonical(this.presented))continue;
    try{
     if(!this.canApply())continue;
     const prior=this.presented,ids=new Set([...Object.keys(prior?.modules||{}),...Object.keys(settings.modules||{})]);
     await this.apply({settings:copy(settings),previous:copy(prior),modulesChanged:[...ids].filter(id=>canonical(prior?.modules?.[id])!==canonical(settings.modules[id])),preferencesChanged:canonical(prior?.preferences)!==canonical(settings.preferences)});
     if(!this.running||generation!==this.generation)return;
     this.presented=copy(settings);this.applyIssue=null;
    }catch(error){this.applyIssue=error.message;}
   }
  }).catch(error=>{this.runtimeIssue=error.message;}).finally(()=>{this.flight=null;this._schedule();try{this.onStatus?.(this.status());}catch(error){this.runtimeIssue=error.message;}});
  return this.flight;
 }
 async idle(){await this.flight;}
 async stop(){this.running=false;this.generation++;this.again=false;if(this.timerId!==null)this.timer.clear(this.timerId);this.timerId=null;try{this.dispose?.();}finally{this.dispose=null;await this.flight;}}
 status(){return{...this.store.status(),running:this.running,applyIssue:this.applyIssue,runtimeIssue:this.runtimeIssue,waitingToApply:canonical(this.store.getSettings())!==canonical(this.presented)};}
}
module.exports={SettingsRuntime};
