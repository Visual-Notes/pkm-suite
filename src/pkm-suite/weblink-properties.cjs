'use strict';
// Native view defaults only. Files are saved by the existing native/CM writers
// after an explicit edit, never by opening a Weblink.
const {notePropertiesAreManaged} = require('./note-properties-display.cjs');
const sessions = new WeakMap();
function defaults(properties) {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {value:properties, added:[]};
  const keys = new Set(Object.keys(properties).map(key => key.toLowerCase()));
  const added = ['CAT','SUB'].filter(key => !keys.has(key.toLowerCase()));
  return {value: added.length ? {...properties,...Object.fromEntries(added.map(key => [key,[]]))} : properties, added};
}
function endDefaults(view, editor, session, restoreDisplay) {
  session.active = false;
  const ownWrapper = editor.synchronize === session.wrapper;
  if (ownWrapper) {
    if (session.own) editor.synchronize = session.original;
    else delete editor.synchronize;
  }
  sessions.delete(editor);
  // On module unload remove only unchanged empty presentation defaults.
  // Never overwrite user input or a new file loaded into the same editor.
  if (restoreDisplay && ownWrapper && view.file === session.file && !editor.hasFocus?.()) {
    let current;
    try { current = editor.serialize(); } catch (_) { return; }
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const next = {...current};
      let changed = false;
      for (const key of session.added) if (Array.isArray(next[key]) && !next[key].length) {
        delete next[key]; changed = true;
      }
      if (changed) { try { session.original.call(editor,next); } catch (_) { /* Native teardown may already have started. */ } }
    }
  }
}
function clearStaleWeblinkProperties(view, force = false) {
  const editor = view?.metadataEditor, element = editor?.containerEl;
  const session = editor && sessions.get(editor);
  if (session && (force || session.file !== view.file)) endDefaults(view,editor,session,force);
  if (element?.dataset?.ovnWeblinkPath && (force || element.dataset.ovnWeblinkPath !== view.file?.path)) {
    element.classList.remove('ovn-weblink-properties');
    delete element.dataset.ovnWeblinkPath;
  }
}
function expandWeblinkProperties(view, file) {
  clearStaleWeblinkProperties(view);
  if (!file || view?.file !== file) return;
  const editor = view.metadataEditor, element = editor?.containerEl;
  if (element?.classList && element.dataset) {
    element.classList.add('ovn-weblink-properties');
    element.dataset.ovnWeblinkPath = file.path;
  }
  if (editor && !sessions.has(editor) && typeof editor.synchronize === 'function' && typeof editor.serialize === 'function') {
    const original = editor.synchronize;
    const session = {file,original,own:Object.hasOwn(editor,'synchronize'),active:true,added:[]};
    session.wrapper = function(properties,...args) {
      if (!session.active || view.file !== file) return original.call(this,properties,...args);
      const draft = defaults(properties); session.added = draft.added;
      return original.call(this,draft.value,...args);
    };
    sessions.set(editor,session); editor.synchronize = session.wrapper;
    try { editor.synchronize(editor.serialize()); }
    catch (error) { endDefaults(view,editor,session,false); throw error; }
  }
  if (!notePropertiesAreManaged(editor) && view.canShowProperties?.() !== false) editor?.setCollapse?.(false, false);
}
module.exports = { expandWeblinkProperties, clearStaleWeblinkProperties };
