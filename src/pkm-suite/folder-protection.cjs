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

const modes = ['warn', 'block'];
let nextFieldsetId = 0;

function normalizeRules(saved) {
  const legacyMode = saved?.mode === 'confirm' ? 'warn' : 'block';
  const entries = Array.isArray(saved?.rules) ? saved.rules
    : (Array.isArray(saved?.paths) ? saved.paths.map(path => ({path, mode:legacyMode})) : []);
  const rules = new Map();
  for (const entry of entries) {
    const path = normalPath(entry?.path);
    if (!path || !modes.includes(entry.mode)) continue;
    if (rules.get(path) !== 'block') rules.set(path, entry.mode);
  }
  return [...rules].map(([path, mode]) => ({path, mode})).sort((a,b) => a.path.localeCompare(b.path));
}

function strongestMatch(rules, matches) {
  let best;
  for (const rule of rules) {
    if (!matches(rule.path)) continue;
    if (!best || (rule.mode === best.mode ? rule.path.length > best.path.length : rule.mode === 'block')) best = rule;
  }
  return best;
}

function moveRules(rules, {from, to}) {
  return rules.map(rule => contains(from, rule.path)
    ? {...rule, path:to + rule.path.slice(from.length)} : rule);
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
    this.unsavedRenames = [];
  }

  get settings() {
    // Applying other settings can wait until an open editor or dialog closes.
    // Both the guard and its UI read the verified rules as soon as they arrive.
    const store = this.suite.settingsStore;
    const saved = store ? store.getPreference('folderProtection')
      : this.suite.storage?.data?.preferences?.folderProtection;
    const source = store ? JSON.stringify(saved) : saved;
    if (!this.cachedSettings || source !== this.cachedSource) {
      this.cachedSource = source;
      const rules = normalizeRules({rules:this.unsavedRenames.reduce(moveRules, normalizeRules(saved))});
      this.cachedSettings = {rules, paths:rules.map(rule => rule.path)};
    }
    return this.cachedSettings;
  }

  covering(path) {
    return strongestMatch(this.settings.rules, root => contains(root, path));
  }

  covers(path) { return Boolean(this.covering(path)); }

  affects(path) {
    return strongestMatch(this.settings.rules, root => contains(root, path) || contains(path, root));
  }

  blockedRule(paths) {
    for (const path of paths) {
      const rule = this.affects(path);
      if (rule?.mode === 'block') return rule;
    }
  }

  modeFor(path) {
    return this.settings.rules.find(rule => rule.path === path)?.mode;
  }

  message(rule) {
    return this.t(rule.mode === 'block' ? 'folderProtection.blocked' : 'folderProtection.delete', {path:rule.path});
  }

  async change(update) {
    const storage = await this.suite.storageForWrite();
    await storage.enqueue(next => {
      const current = this.unsavedRenames.reduce(moveRules, normalizeRules(next.preferences.folderProtection));
      next.preferences.folderProtection = {rules:normalizeRules({rules:update(current)})};
    });
    const needsRefresh = !this.suite.settingsStore || this.unsavedRenames.length;
    this.unsavedRenames = [];
    this.cachedSettings = null;
    if (needsRefresh) this.app.workspace.trigger('pkm-suite:folder-protection-changed');
  }

  async setMode(path, mode) {
    path = normalPath(path);
    if (!path || (mode !== null && !modes.includes(mode))) return;
    if (this.pendingRename) await this.pendingRename;
    await this.change(rules => {
      const rest = rules.filter(rule => rule.path !== path);
      if (mode === null) return rest;
      if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)) throw Error(this.t('ui.the-selected-real-folder-no-longer-exists'));
      return [...rest, {path, mode}];
    });
  }

  validateApproval(file, expected) {
    const {path, rule} = expected;
    const match = this.affects(path);
    if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file ||
        (match && (match.mode !== 'warn' || match.path !== rule?.path))) {
      throw Error(this.t('folderProtection.changed'));
    }
  }

  install() {
    guards.set(this.app, this);
    const wrap = (owner, key, applies = () => true) => {
      const original = owner?.[key];
      if (typeof original !== 'function') return;
      const guard = this;
      const replacement = async function(file, ...args) {
        const path = normalPath(file?.path);
        if (!path || !applies.call(this)) return original.call(this, file, ...args);
        if (guard.pendingRename) {
          await guard.pendingRename;
          if (file.path !== path || guard.app.vault.getAbstractFileByPath(path) !== file)
            throw Error(guard.t('folderProtection.changed'));
        }
        const approval = key === 'trash' && args[1]?.[localTrashApproval];
        if (approval) {
          args.pop();
          const expected = approval.get(file);
          if (!expected) throw Error(guard.t('folderProtection.changed'));
          guard.validateApproval(file, expected);
          return original.call(this, file, ...args);
        }
        const rule = guard.affects(path);
        if (!rule) return original.call(this, file, ...args);
        const message = guard.message(rule);
        if (rule.mode === 'block') {
          new Notice(message);
          throw Error(message);
        }
        if (!await guard.confirm(message)) throw Error(message);
        if (guard.pendingRename) await guard.pendingRename;
        guard.validateApproval(file, {path, rule});
        return original.call(this, file, ...args);
      };
      owner[key] = replacement;
      this.disposers.push(() => { if (owner[key] === replacement) owner[key] = original; });
    };
    const {vault, fileManager} = this.app;
    wrap(vault, 'delete');
    wrap(vault, 'trash');
    // Obsidian's system-trash branch goes directly to the vault adapter.
    wrap(fileManager, 'trashFile', function() { return this.getTrashOption?.() === 'system'; });
    const onRename = vault.on('rename', (entry, oldPath) => {
      if (!(entry instanceof TFolder)) return;
      const move = {from:oldPath, to:entry.path};
      const previous = this.pendingRename;
      if (!previous && !this.settings.paths.some(path => contains(oldPath, path))) return;
      const pending = (async () => {
        if (previous) await previous;
        if (!this.settings.paths.some(path => contains(oldPath, path))) return;
        try {
          await this.change(rules => moveRules(rules, move));
        } catch (error) {
          // Keep the rule effective in this session if the settings write fails.
          this.unsavedRenames.push(move);
          this.cachedSettings = null;
          this.app.workspace.trigger('pkm-suite:folder-protection-changed');
          new Notice(error.message);
        }
      })().finally(() => { if (this.pendingRename === pending) this.pendingRename = null; });
      this.pendingRename = pending;
    });
    this.disposers.push(() => vault.offref(onRename));
  }

  async authorizeLocalTrash(files) {
    if (this.pendingRename) await this.pendingRename;
    const approved = new Map(files.map(file => [file, {path:file.path, rule:this.affects(file.path)}]));
    const rules = new Map([...approved.values()].filter(item => item.rule).map(({rule}) => [rule.path, rule]));
    const blocked = [...rules.values()].find(rule => rule.mode === 'block');
    if (blocked) throw Error(this.message(blocked));
    for (const rule of rules.values()) {
      if (!await this.confirm(this.message(rule))) throw Error(this.message(rule));
    }
    if (this.pendingRename) await this.pendingRename;
    for (const [file, expected] of approved) this.validateApproval(file, expected);
    return file => this.app.vault.trash(file, false, {[localTrashApproval]:approved});
  }

  confirm(message) {
    return new Promise(resolve => {
      const dialog = new Modal(this.app);
      this.confirmations ||= new Set();
      this.confirmations.add(dialog);
      let approved = false;
      dialog.setTitle(this.t('folderProtection.title'));
      dialog.contentEl.createEl('p', {text: message, cls:'vtn-trash-warning'});
      const actions = dialog.contentEl.createDiv({cls:'vtn-new-folder-actions'});
      actions.createEl('button', {text: this.t('calendar.cancel')}).onclick = () => dialog.close();
      actions.createEl('button', {text: this.t('folderProtection.continue'), cls: 'mod-warning'}).onclick = () => {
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
    root.classList.add('pkm-folder-protection');
    root.createEl('p', {text: this.t('folderProtection.help')});
    const folders = this.app.vault.getAllLoadedFiles()
      .filter(file => file instanceof TFolder && normalPath(file.path))
      .sort((a,b) => a.path.localeCompare(b.path));
    const pickerRow = new Setting(root).setName(this.t('folderProtection.pickerLabel'));
    pickerRow.settingEl.classList.add('pkm-folder-protection-picker');
    const picker = pickerRow.controlEl.createEl('select', {attr: {'aria-label': this.t('folderProtection.pickerLabel')}});
    picker.createEl('option', {text: this.t(folders.length ? 'folderProtection.select' : 'folderProtection.noneAvailable'), value: ''});
    picker.disabled = !folders.length;
    for (const {path} of folders) picker.createEl('option', {text: path, value: path});
    const foldersByPath = new Set(folders.map(folder => folder.path));
    picker.value = foldersByPath.has(this.selectedPath) ? this.selectedPath : '';
    const pending = root.createDiv({cls:'pkm-folder-protection-pending'});
    root.createEl('h3', {text:this.t('folderProtection.protectedList')});
    const list = root.createDiv({cls:'pkm-folder-protection-list'});
    const rows = new Map();
    let saving = false;

    const save = async (path, mode) => {
      if (saving) return;
      saving = true;
      const adding = !rows.has(path);
      for (const control of root.querySelectorAll('select, input, button')) control.disabled = true;
      try { await this.setMode(path, mode); }
      catch (error) { new Notice(error.message); }
      finally { saving = false; }
      if (!root.isConnected) return;
      if (mode === null && picker.value === path && !this.modeFor(path)) picker.value = '';
      picker.disabled = !folders.length;
      renderList(adding);
      const row = rows.get(path);
      (row?.querySelector(`input[value="${mode}"]`) || picker).focus({preventScroll:true});
    };

    const createRow = (container, path, mode) => {
      const row = container.createDiv({cls:'pkm-folder-protection-row'});
      const groupName = 'pkm-folder-protection-mode-' + ++nextFieldsetId;
      const titleId = groupName + '-folder';
      const detail = row.createDiv({cls:'pkm-folder-protection-path'});
      detail.createDiv({text:path, attr:{id:titleId}});
      const effective = this.covering(path);
      if (effective && effective.path !== path) {
        detail.createDiv({cls:'setting-item-description', text:
          this.t('folderProtection.inherited', {path:effective.path, mode:this.t('folderProtection.' + effective.mode)})});
      }
      const group = row.createEl('fieldset', {attr:{'aria-labelledby':titleId}});
      for (const choice of modes) {
        const label = group.createEl('label');
        const input = label.createEl('input', {type:'radio', attr:{name:groupName, value:choice}});
        input.checked = mode === choice;
        input.addEventListener('change', () => { if (input.checked) void save(path, choice); });
        label.append(this.t('folderProtection.' + choice));
      }
      if (mode) {
        const removeLabel = this.t('folderProtection.remove');
        const remove = row.createEl('button', {text:removeLabel, attr:{type:'button', 'aria-label':removeLabel + ' · ' + path}});
        remove.onclick = () => void save(path, null);
      }
      return row;
    };

    const showSelection = (reveal = false) => {
      const path = picker.value;
      this.selectedPath = path;
      const selectedRow = rows.get(path);
      for (const row of rows.values()) row.classList.toggle('is-selected', row === selectedRow);
      pending.replaceChildren();
      if (path && !selectedRow) createRow(pending, path, null);
      if (reveal && selectedRow && selectedRow.getBoundingClientRect().height > 0) {
        const top = selectedRow.offsetTop;
        const bottom = top + selectedRow.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      }
    };
    const renderList = (reveal = false) => {
      const scrollTop = list.scrollTop;
      rows.clear();
      list.replaceChildren();
      const {rules} = this.settings;
      if (!rules.length) list.createEl('p', {text:this.t('folderProtection.emptyList')});
      for (const {path, mode} of rules) rows.set(path, createRow(list, path, mode));
      list.scrollTop = scrollTop;
      showSelection(reveal);
    };
    picker.onchange = () => showSelection(true);
    renderList();
    return () => { if (root.isConnected && !saving) renderList(); };
  }

  open(dialog) {
    this.dialog?.close();
    this.dialog = dialog;
    dialog.setTitle(this.t('folderProtection.title'));
    const update = this.render(dialog.contentEl);
    const subscription = this.app.workspace.on('pkm-suite:folder-protection-changed', update);
    dialog.onClose = () => {
      this.app.workspace.offref(subscription);
      if (this.dialog === dialog) {
        this.dialog = null;
        this.selectedPath = '';
      }
    };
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
