'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const Module = require('node:module');
const {posix} = require('node:path');
const test = require('node:test');
const {create, start} = require('../src/pkm-suite/settings/factory.cjs');

class TFolder { constructor(path) { this.path = path; } }
const load = Module._load;
let FolderProtection;
try {
  Module._load = function(id, ...args) {
    if (id === 'obsidian') return {TFolder, normalizePath:posix.normalize, Notice:class {}};
    return load.call(this, id, ...args);
  };
  ({FolderProtection} = require('../src/pkm-suite/folder-protection.cjs'));
} finally {
  Module._load = load;
}

function events() {
  const emitter = new EventEmitter();
  return {
    on(event, listener) { emitter.on(event, listener); return {event, listener}; },
    offref({event, listener}) { emitter.off(event, listener); },
    trigger:emitter.emit.bind(emitter)
  };
}

function device(disk) {
  const local = new Map();
  const adapter = {
    exists:async path => disk.has(path), read:async path => disk.get(path),
    mkdir:async path => disk.set(path, null), write:async (path, data) => disk.set(path, data),
    remove:async path => disk.delete(path),
    rename:async (from, to) => { disk.set(to, disk.get(from)); disk.delete(from); }
  };
  const entries = new Map(['SYSTEM', 'SYSTEM/ARCHIV', 'SYSTEM/BASES', 'SYSTEM/CALENDAR', 'SYSTEM/VORLAGEN']
    .map(path => [path, new TFolder(path)]));
  const workspace = events();
  const vault = {...events(), adapter, configDir:'.obsidian',
    getAbstractFileByPath:path => entries.get(path),
    trash:async file => { entries.delete(file.path); }
  };
  const app = {vault, workspace, loadLocalStorage:key => local.get(key), saveLocalStorage:(key, value) => local.set(key, value)};
  const definitions = Object.fromEntries(['category-manager', 'line-margin-selector', 'visual-navigator', 'vault-tree-navigator', 'event-calendar']
    .map(id => [id, {validate:() => {}}]));
  const plugin = {app, entries, definitions, manifest:{id:'pkm-suite'}, locale:'de',
    storageForWrite() { return this.storage; }, syncApplyBlocked:() => true, refreshSyncStatus:() => {}};
  plugin.guard = new FolderProtection(plugin);
  plugin.guard.install();
  return plugin;
}

async function connect(plugin) {
  const context = await create(plugin);
  plugin.storage = context.bridge;
  plugin.settingsStore = context.store;
  const runtime = start(plugin, context);
  await runtime.idle();
  return runtime;
}

test('removing an old parent rule reaches a device with a dialog open', async t => {
  const disk = new Map([['.obsidian/plugins/pkm-suite', null]]);
  const desktop = device(disk), phone = device(disk);
  const seed = await create(desktop, {legacyInitialization:true});
  await seed.store.initialize({schemaVersion:1, migration:{},
    modules:Object.fromEntries(Object.keys(desktop.definitions).map(id => [id,null])),
    preferences:{calendarEnabled:true, folderProtection:{paths:['SYSTEM'], mode:'block'}}
  });
  await seed.bridge.close();
  const desktopRuntime = await connect(desktop);
  const phoneRuntime = await connect(phone);
  t.after(async () => {
    await Promise.all([desktopRuntime.stop(), phoneRuntime.stop()]);
    desktop.guard.dispose();
    phone.guard.dispose();
  });
  const event = {path:'SYSTEM/CALENDAR/Test.md'};
  phone.entries.set(event.path,event);
  assert.equal(phone.guard.modeFor('SYSTEM'), 'block');
  await assert.rejects(phone.app.vault.trash(event, false), /Hebe zuerst den Schutz für „SYSTEM“ auf/);
  assert.equal(phone.entries.get(event.path),event);

  const received = [];
  phone.app.workspace.on('pkm-suite:folder-protection-changed', () => received.push(phone.guard.settings.rules));
  await desktop.guard.setMode('SYSTEM/ARCHIV', 'warn');
  await desktop.guard.setMode('SYSTEM/BASES', 'block');
  await desktop.guard.setMode('SYSTEM/VORLAGEN', 'block');
  await desktop.guard.setMode('SYSTEM', null);
  await phoneRuntime.request();

  assert.equal(phone.storage.data.preferences.folderProtection.paths[0], 'SYSTEM');
  assert.deepEqual(received.at(-1), [
    {path:'SYSTEM/ARCHIV', mode:'warn'}, {path:'SYSTEM/BASES', mode:'block'}, {path:'SYSTEM/VORLAGEN', mode:'block'}
  ]);
  assert.equal(phone.guard.blockedRule([event.path]), undefined);
  const trash = await phone.guard.authorizeLocalTrash([event]);
  await trash(event);
  assert.equal(phone.entries.has(event.path), false);
  assert.equal(phone.guard.affects('SYSTEM/ARCHIV/Note.md').mode, 'warn');
  assert.equal(phone.guard.blockedRule(['SYSTEM/BASES/Sub/Note.md']).path, 'SYSTEM/BASES');
  assert.equal(phone.guard.blockedRule(['SYSTEM']).mode, 'block');

  await phone.guard.setMode('SYSTEM/BASES', null);
  await desktopRuntime.request();
  assert.equal(desktop.guard.blockedRule(['SYSTEM/BASES/Sub/Note.md']), undefined);
  assert.equal(desktop.guard.modeFor('SYSTEM/VORLAGEN'), 'block');
});
