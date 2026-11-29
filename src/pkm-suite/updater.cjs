'use strict';
// Adapted from the confirmed VN ZIP engine; suite identity and whole-suite flush.
const { translate } = require('./localization.cjs');

const UPDATE_FILES = ['main.js', 'manifest.json', 'styles.css'];
const UPDATE_MAX_ARCHIVE = 12 * 1024 * 1024;
const UPDATE_LIMITS = { 'main.js': 8 * 1024 * 1024, 'manifest.json': 64 * 1024, 'styles.css': 2 * 1024 * 1024 };

function compareVersions(a, b, locale = 'de') {
  const parse = (s) => {
    if (typeof s !== 'string' || !/^\d+\.\d+\.\d+$/.test(s)) throw new Error(translate(locale, 'update.invalidVersion'));
    return s.split('.').map(Number);
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) {
    crc ^= value;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function readNavigatorUpdateZip(buffer, locale = 'de') {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 22 || buffer.byteLength > UPDATE_MAX_ARCHIVE) {
    throw new Error(translate(locale, 'update.archiveSize'));
  }
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const u16 = (at) => view.getUint16(at, true);
  const u32 = (at) => view.getUint32(at, true);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0 || u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== u16(end + 10)) {
    throw new Error(translate(locale, 'update.invalidArchive'));
  }
  const count = u16(end + 10), cdSize = u32(end + 12), cdStart = u32(end + 16);
  if (count > 40 || count === 0xffff || cdSize === 0xffffffff || cdStart === 0xffffffff || cdStart + cdSize > end) {
    throw new Error(translate(locale, 'update.archiveFormat'));
  }
  const selected = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let offset = cdStart;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > cdStart + cdSize || u32(offset) !== 0x02014b50) throw new Error(translate(locale, 'update.invalidDirectory'));
    const flags = u16(offset + 8), method = u16(offset + 10), crc = u32(offset + 16);
    const compressed = u32(offset + 20), expanded = u32(offset + 24);
    const nameLen = u16(offset + 28), extraLen = u16(offset + 30), commentLen = u16(offset + 32);
    const local = u32(offset + 42);
    const next = offset + 46 + nameLen + extraLen + commentLen;
    if (next > cdStart + cdSize) throw new Error(translate(locale, 'update.invalidFilename'));
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset = next;
    const segments = name.replace(/\\/g, '/').split('/');
    if (name.includes('\\') || name.startsWith('/') || segments.includes('..') || segments.includes('.') || /^[A-Za-z]:/.test(name)) {
      throw new Error(translate(locale, 'update.unsafePaths'));
    }
    const match = /^(?:pkm-suite\/)?(main\.js|manifest\.json|styles\.css)$/.exec(name);
    if (!match) continue;
    const filename = match[1];
    if (selected.has(filename) || (flags & 1) || ![0, 8].includes(method) || expanded > UPDATE_LIMITS[filename] || compressed > UPDATE_MAX_ARCHIVE) {
      throw new Error(translate(locale, 'update.invalidPluginFile'));
    }
    if (local + 30 > cdStart || u32(local) !== 0x04034b50) throw new Error(translate(locale, 'update.invalidEntry'));
    const localNameLen = u16(local + 26), localExtraLen = u16(local + 28);
    const localNameEnd = local + 30 + localNameLen;
    const dataStart = localNameEnd + localExtraLen;
    if (localNameEnd > cdStart || dataStart + compressed > cdStart || u16(local + 8) !== method ||
        decoder.decode(bytes.subarray(local + 30, localNameEnd)) !== name) {
      throw new Error(translate(locale, 'update.invalidMetadata'));
    }
    selected.set(filename, { method, crc, compressed, expanded, dataStart });
  }
  if (offset !== cdStart + cdSize || UPDATE_FILES.some((file) => !selected.has(file))) {
    throw new Error(translate(locale, 'update.missingFiles'));
  }
  const result = {};
  for (const name of UPDATE_FILES) {
    const e = selected.get(name);
    const input = bytes.subarray(e.dataStart, e.dataStart + e.compressed);
    let output;
    if (e.method === 0) output = input;
    else {
      if (typeof DecompressionStream === 'undefined') throw new Error(translate(locale, 'update.unsupportedDecompression'));
      try {
        const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > UPDATE_LIMITS[name] || total > e.expanded) {
            await reader.cancel();
            throw new Error(translate(locale, 'update.decompressedSize'));
          }
          chunks.push(part.value);
        }
        output = new Uint8Array(total);
        let position = 0;
        for (const chunk of chunks) { output.set(chunk, position); position += chunk.length; }
      } catch (_) { throw new Error(translate(locale, 'update.decompressionFailed')); }
    }
    if (output.length !== e.expanded || crc32(output) !== e.crc) throw new Error(translate(locale, 'update.checksum', { file: name }));
    result[name] = decoder.decode(output);
  }
  let manifest;
  try { manifest = JSON.parse(result['manifest.json']); } catch (_) { throw new Error(translate(locale, 'update.invalidManifest')); }
  if (!manifest || manifest.id !== 'pkm-suite' || !manifest.version || !manifest.minAppVersion) {
    throw new Error(translate(locale, 'update.invalidUpdate'));
  }
  compareVersions(manifest.version, '0.0.0', locale);
  if (!result['main.js'].trim() || !result['styles.css'].trim()) throw new Error(translate(locale, 'update.emptyProgramFile'));
  return { manifest, files: result };
}

async function ensureAdapterFolder(adapter, path) {
  if (await adapter.exists(path)) return;
  const parent = path.slice(0, path.lastIndexOf('/'));
  if (parent && parent !== path) await ensureAdapterFolder(adapter, parent);
  if (!(await adapter.exists(path))) await adapter.mkdir(path);
}

async function applyNavigatorUpdate(plugin, update, locale = 'de') {
  if (!update || !update.manifest || update.manifest.id !== plugin.manifest.id) {
    throw new Error(translate(locale, 'update.wrongPluginId'));
  }
  if (compareVersions(update.manifest.version, plugin.manifest.version, locale) < 0) {
    throw new Error(translate(locale, 'update.downgrade'));
  }
  // Save the current in-memory navigation and wait for all queued saves.
  await plugin.flush();
  const adapter = plugin.app.vault.adapter;
  const base = plugin.manifest.dir || `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`;
  if (!(await adapter.exists(base))) throw new Error(translate(locale, 'update.missingPluginFolder'));
  const originals = {};
  for (const name of UPDATE_FILES) originals[name] = await adapter.read(`${base}/${name}`);
  const dataPath=plugin.settingsContext?.path||plugin.storage?.path||`${base}/data.json`;
  const originalDataRaw = await adapter.read(dataPath);
  const oldData = typeof plugin.exportSettingsForBackup === 'function' ? await plugin.exportSettingsForBackup() : originalDataRaw;
  const backupRoot = `${plugin.app.vault.configDir}/pkm-suite-backups`;
  await ensureAdapterFolder(adapter, backupRoot);
  const label = `${new Date().toISOString().replace(/[:.]/g, '-')}-v${plugin.manifest.version}-${Math.random().toString(36).slice(2, 7)}`;
  const backup = `${backupRoot}/${label}`;
  await adapter.mkdir(backup);
  // Fail safely before replacing program files if the backup cannot be written/verified.
  for (const name of UPDATE_FILES) await adapter.write(`${backup}/${name}`, originals[name]);
  await adapter.write(`${backup}/data.json`, oldData);
  if(plugin.settingsContext||dataPath!==`${base}/data.json`){
    const rawBackup=dataPath===`${base}/data.json`?'transport.json':'settings.json';
    await adapter.write(`${backup}/${rawBackup}`,originalDataRaw);
    if(await adapter.read(`${backup}/${rawBackup}`)!==originalDataRaw)throw new Error(translate(locale, 'update.settingsBackupFailed'));
  }
  for (const name of [...UPDATE_FILES, 'data.json']) {
    const expected = name === 'data.json' ? oldData : originals[name];
    if (await adapter.read(`${backup}/${name}`) !== expected) throw new Error(translate(locale, 'update.backupFailed'));
  }
  const staged = [];
  const touched = [];
  try {
    for (const name of UPDATE_FILES) {
      const path = `${base}/.${name}.ovn-pending`;
      staged.push(path);
      await adapter.write(path, update.files[name]);
      if (await adapter.read(path) !== update.files[name]) throw new Error(translate(locale, 'update.stagingFailed', { file: name }));
    }
    for (const name of UPDATE_FILES) {
      touched.push(name); // Include partially written files in a possible rollback.
      await adapter.write(`${base}/${name}`, update.files[name]);
      if (await adapter.read(`${base}/${name}`) !== update.files[name]) throw new Error(translate(locale, 'update.writeCheckFailed', { file: name }));
    }
    if (await adapter.read(dataPath) !== originalDataRaw) throw new Error(translate(locale, 'update.settingsChanged'));
  } catch (error) {
    const rollbackProblems = [];
    for (const name of touched) {
      try { await adapter.write(`${base}/${name}`, originals[name]); }
      catch (restoreError) { rollbackProblems.push(name); console.error('[PKM Suite] Rollback failed:', restoreError); }
    }
    if (rollbackProblems.length) throw new Error(translate(locale, 'update.restoreFailed', { files: rollbackProblems.join(', '), path: backup }));
    throw new Error(translate(locale, 'update.restored', { detail: error.message }));
  } finally {
    for (const path of staged) {
      try { if (await adapter.exists(path)) await adapter.remove(path); } catch (_) { /* harmless leftover pending file */ }
    }
  }
  return backup;
}


module.exports={read:readNavigatorUpdateZip,apply:applyNavigatorUpdate,compare:compareVersions};
