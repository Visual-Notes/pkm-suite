'use strict';

const {Modal, Notice, Setting, TFolder, normalizePath} = require('obsidian');
const {translate, selectLocale} = require('./localization.cjs');
const {attach: attachDialogDrag} = require('./dialog-drag.cjs');

const guards = new WeakMap();
const localTrashApproval = Symbol('localTrashApproval');

function normalPath(path) {
  return typeof path === 'string' && path && path !== '/' ? normalizePath(path) : '';
}

function contains(root, path) {
  return Boolean(root && (path === root || path.startsWith(root + '/')));
}

function protectedRoots(paths) {
  if (!Array.isArray(paths)) return [];
  const roots = [];
  const ordered = [...new Set(paths.map(normalPath).filter(Boolean))].sort((a,b) => a.length - b.length);
  for (const path of ordered) {
    if (!roots.some(root => contains(root, path))) roots.push(path);
  }
  return roots.sort();
}

function protectionFor(app) {
  return guards.get(app);
}

class FolderProtection {
  constructor(suite) {
    this.suite = suite;
    this.app = suite.app;
    this.t = (key, values) => translate(selectLocale(suite.locale), key, values);
    this.disposers = [];
  }

  get settings() {
    const saved = this.suite.storage?.data?.preferences?.folderProtection;
    return {paths: protectedRoots(saved?.paths), mode: saved?.mode === 'confirm' ? 'confirm' : 'block'};
  }

  covers(path) {
    return this.settings.paths.some(root => contains(root, path));
  }

  affects(path, destination = '') {
    return this.settings.paths.find(root => [path, destination].some(value =>
      contains(root, value) || contains(value, root)));
  }

  async change(update) {
    const storage = await this.suite.storageForWrite();
    await storage.enqueue(next => {
      const current = next.preferences.folderProtection;
      const updated = update({paths: protectedRoots(current?.paths), mode: current?.mode === 'confirm' ? 'confirm' : 'block'});
      next.preferences.folderProtection = {...updated, paths: protectedRoots(updated.paths)};
    });
  }

  install() {
    guards.set(this.app, this);
    const legacy = () => this.app.plugins?.enabledPlugins?.has('folder-delete-guard');
    const wrap = (owner, key, destination = false, applies = () => true) => {
      const original = owner?.[key];
      if (typeof original !== 'function') return;
      const guard = this;
      const replacement = async function(file, ...args) {
        const path = normalPath(file?.path);
        const target = destination ? normalPath(args[0]) : '';
        const match = !legacy() && path && applies.call(this) && guard.affects(path, target);
        const approval = key === 'trash' && args[1]?.[localTrashApproval];
        if (approval) {
          args.pop();
          const expected = approval.get(file);
          if (!expected || expected.path !== path || guard.app.vault.getAbstractFileByPath(path) !== file ||
              (match && (match !== expected.root || guard.settings.mode !== 'confirm'))) {
            throw Error(guard.t('folderProtection.changed'));
          }
          return original.call(this, file, ...args);
        }
        if (!match) return original.call(this, file, ...args);
        const message = guard.t(destination ? 'folderProtection.move' : 'folderProtection.delete', {path: match});
        if (guard.settings.mode === 'confirm' && await guard.confirm(message)) {
          if (file.path !== path || guard.app.vault.getAbstractFileByPath(path) !== file) return false;
          return original.call(this, file, ...args);
        }
        if (guard.settings.mode === 'block') new Notice(message);
        throw Error(message);
      };
      owner[key] = replacement;
      this.disposers.push(() => { if (owner[key] === replacement) owner[key] = original; });
    };
    const {vault, fileManager} = this.app;
    wrap(vault, 'delete');
    wrap(vault, 'trash');
    wrap(vault, 'rename', true);
    // Obsidian's system-trash branch goes directly to the vault adapter.
    wrap(fileManager, 'trashFile', false, function() { return this.getTrashOption?.() === 'system'; });
    const onRename = vault.on('rename', (entry, oldPath) => {
      if (!(entry instanceof TFolder) || !this.settings.paths.some(path => contains(oldPath, path))) return;
      void this.change(settings => ({...settings, paths: settings.paths.map(path =>
        contains(oldPath, path) ? entry.path + path.slice(oldPath.length) : path)}))
        .catch(error => new Notice(error.message));
    });
    this.disposers.push(() => vault.offref(onRename));
  }

  async authorizeLocalTrash(files) {
    if (this.app.plugins?.enabledPlugins?.has('folder-delete-guard')) {
      return file => this.app.vault.trash(file, false);
    }
    const approved = new Map(files.map(file => [file, {path:file.path, root:this.affects(file.path)}]));
    const roots = new Set([...approved.values()].map(item => item.root).filter(Boolean));
    for (const root of roots) {
      const message = this.t('folderProtection.delete', {path:root});
      if (this.settings.mode !== 'confirm' || !await this.confirm(message)) throw Error(message);
    }
    return file => this.app.vault.trash(file, false, {[localTrashApproval]:approved});
  }

  confirm(message) {
    return new Promise(resolve => {
      const dialog = new Modal(this.app);
      this.confirmations ||= new Set();
      this.confirmations.add(dialog);
      let approved = false;
      dialog.setTitle(this.t('folderProtection.title'));
      dialog.contentEl.createEl('p', {text: message});
      dialog.contentEl.createEl('button', {text: this.t('calendar.cancel')}).onclick = () => dialog.close();
      dialog.contentEl.createEl('button', {text: this.t('folderProtection.continue'), cls: 'mod-warning'}).onclick = () => {
        approved = true;
        dialog.close();
      };
      dialog.onClose = () => {this.confirmations.delete(dialog); resolve(approved);};
      dialog.open();
      attachDialogDrag(dialog);
    });
  }

  render(root) {
    root.replaceChildren();
    root.createEl('p', {text: this.t('folderProtection.help')});
    const {paths, mode} = this.settings;
    const folders = this.app.vault.getAllLoadedFiles()
      .filter(file => file instanceof TFolder && normalPath(file.path) && !paths.some(path => contains(path, file.path)))
      .sort((a,b) => a.path.localeCompare(b.path));
    const pickerRow = new Setting(root).setName(this.t('folderProtection.pickerLabel'));
    const picker = pickerRow.controlEl.createEl('select', {attr: {'aria-label': this.t('folderProtection.pickerLabel')}});
    picker.createEl('option', {text: this.t(folders.length ? 'folderProtection.select' : 'folderProtection.noneAvailable'), value: ''});
    picker.disabled = !folders.length;
    for (const {path} of folders) picker.createEl('option', {text: path, value: path});
    const add = pickerRow.controlEl.createEl('button', {text: this.t('folderProtection.add')});
    const refreshSelection = () => {
      const path = picker.value;
      add.disabled = !path;
      const replacesRules = path && paths.some(root => contains(path, root));
      pickerRow.setDesc(this.t(replacesRules ? 'folderProtection.mergeRules' : 'folderProtection.pickerHelp'));
    };
    picker.onchange = refreshSelection;
    refreshSelection();
    const save = async (control, update) => {
      control.disabled = true;
      try { await this.change(update); }
      catch (error) { new Notice(error.message); }
      if (root.isConnected) this.render(root);
    };
    add.onclick = () => {
      const path = picker.value;
      if (path && this.app.vault.getAbstractFileByPath(path) instanceof TFolder)
        void save(add, settings => ({...settings, paths: [...settings.paths, path]}));
    };
    const modeRow = new Setting(root).setName(this.t('folderProtection.mode'));
    const modePicker = modeRow.controlEl.createEl('select', {attr: {'aria-label': this.t('folderProtection.mode')}});
    for (const choice of ['block', 'confirm']) modePicker.createEl('option', {value: choice, text: this.t('folderProtection.' + choice)});
    modePicker.value = mode;
    modePicker.onchange = () => void save(modePicker, settings => ({...settings, mode: modePicker.value}));
    root.createEl('h3', {text: this.t('folderProtection.protectedList')});
    if (!paths.length) root.createEl('p', {text: this.t('folderProtection.emptyList')});
    for (const path of paths) {
      new Setting(root).setName(path).setDesc(this.t('folderProtection.includesDescendants')).addButton(button => {
        button.setButtonText(this.t('folderProtection.remove')).onClick(() =>
          save(button.buttonEl, settings => ({...settings, paths: settings.paths.filter(value => value !== path)})));
      });
    }
  }

  open(dialog) {
    this.dialog?.close();
    this.dialog = dialog;
    dialog.setTitle(this.t('folderProtection.title'));
    dialog.onClose = () => {if (this.dialog === dialog) this.dialog = null;};
    this.render(dialog.contentEl);
    dialog.open();
  }

  dispose() {
    this.dialog?.close();
    for (const dialog of this.confirmations || []) dialog.close();
    for (const dispose of this.disposers.reverse()) dispose();
    if (guards.get(this.app) === this) guards.delete(this.app);
  }
}

module.exports = {FolderProtection, protectionFor};
