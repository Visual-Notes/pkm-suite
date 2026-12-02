'use strict';

const managedEditors = new WeakSet();

class NotePropertiesDisplay {
  constructor() {
    this.views = new Map();
    this.enabled = false;
  }

  update(enabled, views) {
    this.enabled = enabled;
    for (const [view, record] of this.views) {
      if (!enabled || !views.has(view) || record.editor !== view.metadataEditor) {
        this.restore(view, record);
      }
    }
    if (!enabled) return;
    for (const view of views) {
      const editor = view.metadataEditor;
      if (!view.file || typeof editor?.setCollapse !== 'function' ||
          typeof view.onMarkdownFold !== 'function') continue;
      const record = this.views.get(view);
      if (!record) this.attach(view, editor);
      else if (record.file !== view.file) {
        record.file = view.file;
        record.previous = editor.collapsed === true;
        record.manual = false;
        record.nativeCollapse.call(editor, true, false);
      }
    }
  }

  attach(view, editor) {
    const record = {
      editor, file: view.file, previous: editor.collapsed === true, manual: false,
      nativeCollapse: editor.setCollapse, nativeFold: view.onMarkdownFold,
      ownCollapse: Object.hasOwn(editor, 'setCollapse'), ownFold: Object.hasOwn(view, 'onMarkdownFold')
    };
    record.collapse = (collapsed, persist = true) => {
      if (record.file !== view.file) {
        record.file = view.file;
        record.manual = false;
      }
      if (persist) {
        record.manual = true;
        return record.nativeCollapse.call(editor, collapsed, false);
      }
      record.previous = collapsed === true;
      if (!record.manual) return record.nativeCollapse.call(editor, true, false);
    };
    record.fold = (...args) => {
      // The native fold manager also saves during navigation or text folding.
      // Let it see the note's original property state during that save.
      if (view.file !== record.file) return record.nativeFold.apply(view, args);
      const displayed = editor.collapsed;
      editor.collapsed = record.previous;
      try { return record.nativeFold.apply(view, args); }
      finally { editor.collapsed = displayed; }
    };
    this.views.set(view, record);
    managedEditors.add(editor);
    editor.setCollapse = record.collapse;
    view.onMarkdownFold = record.fold;
    record.nativeCollapse.call(editor, true, false);
  }

  restore(view, record) {
    const {editor} = record;
    if (editor.setCollapse === record.collapse) {
      if (record.ownCollapse) editor.setCollapse = record.nativeCollapse;
      else delete editor.setCollapse;
      if (view.file === record.file) record.nativeCollapse.call(editor, record.previous, false);
    }
    if (view.onMarkdownFold === record.fold) {
      if (record.ownFold) view.onMarkdownFold = record.nativeFold;
      else delete view.onMarkdownFold;
    }
    managedEditors.delete(editor);
    this.views.delete(view);
  }
}

function notePropertiesAreManaged(editor) {
  return managedEditors.has(editor);
}

module.exports = {NotePropertiesDisplay, notePropertiesAreManaged};
