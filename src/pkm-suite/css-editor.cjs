'use strict';
// Host CodeMirror instances keep extension identities shared with Obsidian.
const {EditorState,Compartment}=require('@codemirror/state');
const {EditorView,keymap,lineNumbers,drawSelection}=require('@codemirror/view');
const {history,historyKeymap,defaultKeymap,indentLess,isolateHistory,redo}=require('@codemirror/commands');
const {syntaxHighlighting,HighlightStyle,bracketMatching,indentUnit}=require('@codemirror/language');
const {tags}=require('@lezer/highlight');
const {cssLanguage}=require('@codemirror/lang-css');
function create(parent,text,onChange){
 const editable=new Compartment();let isLocked=false;
 const colors=HighlightStyle.define([
  {tag:tags.comment,color:'var(--code-comment,var(--text-muted))'},
  {tag:[tags.tagName,tags.className,tags.labelName],color:'var(--code-tag,var(--text-accent))'},
  {tag:[tags.propertyName,tags.attributeName,tags.variableName],color:'var(--code-property,var(--text-accent))'},
  {tag:[tags.string,tags.color],color:'var(--code-string,var(--color-green))'},
  {tag:[tags.number,tags.unit],color:'var(--code-value,var(--color-orange))'},
  {tag:[tags.keyword,tags.operatorKeyword,tags.modifier,tags.atom],color:'var(--code-keyword,var(--color-purple))'}
 ]);
 const view=new EditorView({parent,root:parent.ownerDocument,state:EditorState.create({doc:text,extensions:[
  cssLanguage,syntaxHighlighting(colors),lineNumbers(),drawSelection(),bracketMatching(),history(),indentUnit.of('  '),EditorState.tabSize.of(2),
  keymap.of([{key:'Mod-Shift-z',run:redo,preventDefault:true},{key:'Tab',run:view=>{if(view.state.readOnly)return false;view.dispatch(view.state.replaceSelection('  '),{scrollIntoView:true,userEvent:'input.indent',annotations:isolateHistory.of('full')});return true;}},{key:'Shift-Tab',run:indentLess},...defaultKeymap,...historyKeymap]),
  editable.of([]),EditorView.contentAttributes.of({'aria-label':'CSS',spellcheck:'false',autocapitalize:'off',autocorrect:'off'}),
  EditorView.updateListener.of(update=>{if(update.docChanged)onChange(update.state.doc.toString());})
 ]})});
 return {view,getValue:()=>view.state.doc.toString(),setValue:value=>view.dispatch({changes:{from:0,to:view.state.doc.length,insert:value}}),focus:()=>view.focus(),setReadOnly:locked=>{if(isLocked===locked)return;isLocked=locked;view.dispatch({effects:editable.reconfigure([EditorState.readOnly.of(locked),EditorView.editable.of(!locked)])});},destroy:()=>view.destroy()};
}
module.exports={create};
