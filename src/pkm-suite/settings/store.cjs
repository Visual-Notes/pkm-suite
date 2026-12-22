'use strict';
// One complete current settings file, with original versions per logical unit.
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = value => JSON.stringify(value, (_key, item) => object(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const same = (a, b) => canonical(a) === canonical(b);
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareVersion = (a, b) => a.time - b.time || compareText(a.device, b.device) || a.sequence - b.sequence;
// Retained as a diagnostic helper, not the rule used for combining settings.
const compare = (a, b) => !a ? b ? -1 : 0 : !b ? 1 : compareVersion(a.payload.version, b.payload.version)
  || compareText(a.checksum, b.checksum);
async function digest(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)))))
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function seal(payload) { return canonical({payload, checksum: await digest(payload)}); }
const revision = snapshot => snapshot?.checksum || null;
const validVersion = version => object(version) && Number.isSafeInteger(version.time) && version.time > 0
  && Number.isSafeInteger(version.sequence) && version.sequence > 0
  && typeof version.device === 'string' && version.device.length > 0 && version.device.length <= 256;

class SingleSettings {
  constructor({deviceId, io, local, backups = null, validate, project = value => value,
    units, assemble, now = Date.now, onChange = null, backupLimit = 3, readFallback = null}) {
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256
      || [validate, units, assemble].some(fn => typeof fn !== 'function')
      || !Number.isInteger(backupLimit) || backupLimit < 1 || backupLimit > 10) throw Error('Invalid prototype options');
    Object.assign(this, {deviceId, io, local, backups, validate, project, units, assemble, now, onChange, backupLimit});
    this.meta = {format: 2, device: deviceId, clock: 0, sequence: 0, accepted: null, pending: null, ui: {}};
    this.readFallback = readFallback ? this._prepare(readFallback) : null;
    this.ready = false;
    this.hadCache = false;
    this.dirtyCache = false;
    this.issueKind = null;
    this.issue = this.writeIssue = this.cacheIssue = this.backupIssue = this.listenerIssue = null;
    this.ring = [];
    this.backupScheduled = this.backupDirty = false;
    this.queue = this.backupQueue = Promise.resolve();
  }

  _job(fn) {
    const result = this.queue.catch(() => {}).then(fn);
    this.queue = result;
    return result;
  }
  _best(meta = this.meta) { return meta.pending || meta.accepted; }
  _prepare(settings) {
    const value = copy(this.project(copy(settings)));
    const result = this.validate(copy(value));
    if (result?.then) throw Error('Validator must be synchronous');
    if (!same(this.assemble(this.units(value)), value)) throw Error('Settings codec is not reversible');
    return value;
  }
  _assertMode(settings) {
    if ((this._best()?.payload.settings || this.readFallback)?.modules?.['category-manager']?.identityMode === 'names-v1'
      && settings.modules?.['category-manager']?.identityMode !== 'names-v1') throw Object.assign(Error('Identity downgrade refused'), {code:'PKM_IDENTITY_DOWNGRADE'});
  }
  async _pack(cells) {
    const ordered = [...cells].sort(([a], [b]) => compareText(a, b));
    const present = new Map(ordered.filter(([, cell]) => cell.exists).map(([key, cell]) => [key, cell.value]));
    const settings = this._prepare(this.assemble(present));
    const versions = ordered.map(([, cell]) => cell.version).sort(compareVersion);
    if (!versions.length) throw Error('Empty settings snapshot');
    const payload = {format: 4, kind: 'pkm-suite-settings', version: copy(versions.at(-1)), settings, cells: ordered};
    const envelope = {payload, checksum: await digest(payload)};
    if (new TextEncoder().encode(canonical(envelope)).length > 2 * 1024 * 1024) throw Error('Invalid snapshot size');
    return envelope;
  }
  async _check(envelope) {
    const payload = envelope?.payload;
    if (!object(envelope) || !object(payload) || payload.format !== 4 || payload.kind !== 'pkm-suite-settings'
      || !Array.isArray(payload.cells) || !validVersion(payload.version)
      || typeof envelope.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(envelope.checksum)
      || await digest(payload) !== envelope.checksum) throw Error('Incomplete or invalid settings snapshot');
    const cells = new Map();
    for (const entry of payload.cells) {
      if (!Array.isArray(entry) || entry.length !== 2) throw Error('Invalid setting entry');
      const [key, cell] = entry;
      let path;
      try { path = JSON.parse(key); } catch { throw Error('Invalid setting key'); }
      if (!Array.isArray(path) || !['field', 'entity', 'order'].includes(path[0]) || path.length < 2
        || path.length > 20 || path.some(part => typeof part !== 'string') || JSON.stringify(path) !== key
        || cells.has(key) || !object(cell) || typeof cell.exists !== 'boolean' || !Object.hasOwn(cell, 'value')
        || !validVersion(cell.version) || !cell.exists && cell.value !== null) throw Error('Invalid setting metadata');
      cells.set(key, copy(cell));
    }
    const rebuilt = await this._pack(cells);
    if (!same(rebuilt, envelope)) throw Error('Setting values or metadata do not match snapshot');
    return rebuilt;
  }
  async _decode(raw) {
    if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > 2 * 1024 * 1024) throw Error('Invalid snapshot size');
    return this._check(JSON.parse(raw));
  }
  async _merge(a, b) {
    if (revision(a) === revision(b)) return a;
    const cells = new Map(copy(a.payload.cells));
    for (const [key, incoming] of b.payload.cells) {
      const previous = cells.get(key);
      const order = previous ? compareVersion(incoming.version, previous.version) : 1;
      if (!order && !same(incoming, previous)) throw Error('Reused setting edit identity with different contents');
      if (order > 0) cells.set(key, copy(incoming));
    }
    const result = await this._pack(cells);
    this._assertMode(result.payload.settings);
    return result;
  }
  async _save(next, required = false) {
    if (!this.dirtyCache && same(next, this.meta)) return;
    try {
      await this.local.write(copy(next));
      this.meta = copy(next);
      this.dirtyCache = false;
      this.cacheIssue = null;
    } catch (error) {
      this.cacheIssue = error.message;
      if (required) throw Error('Local durable save failed: ' + error.message);
      this.meta = copy(next);
      this.dirtyCache = true;
    }
  }
  _notify(before, after, source) {
    if (!after || before && same(before.payload.settings, after.payload.settings)) return;
    const old = before?.payload.settings || null, next = after.payload.settings;
    const moduleIds = new Set([...Object.keys(old?.modules || {}), ...Object.keys(next.modules || {})]);
    const event = {source, revision: after.checksum, settings: copy(next), previous: old ? copy(old) : null,
      modulesChanged: [...moduleIds].filter(id => !old || !same(old.modules?.[id], next.modules[id])),
      preferencesChanged: !old || !same(old.preferences, next.preferences)};
    try {
      const result = this.onChange?.(event);
      if (result?.catch) result.catch(error => { this.listenerIssue = error.message; });
    } catch (error) { this.listenerIssue = error.message; }
  }
  _remember(snapshot) {
    if (!snapshot || !this.backups || this.ring.some(item => item.checksum === snapshot.checksum)) return;
    this.ring = [copy(snapshot), ...this.ring].slice(0, this.backupLimit);
    this.backupDirty = true;
    if (this.backupScheduled) return;
    this.backupScheduled = true;
    this.backupQueue = this.backupQueue.catch(() => {}).then(async () => {
      try {
        while (this.backupDirty) {
          this.backupDirty = false;
          try { await this.backups.write(copy(this.ring)); this.backupIssue = null; }
          catch (error) { this.backupIssue = error.message; }
        }
      } finally { this.backupScheduled = false; }
    });
  }
  async _ingest(snapshot) {
    this._assertMode(snapshot.payload.settings);
    const before = this._best();
    let merged;
    try { merged = before ? await this._merge(before, snapshot) : snapshot; }
    catch (error) {
      // Remember observed valid edit times even when the combination is invalid.
      // A later corrective user edit must be newer than the values it corrects.
      const observed = copy(this.meta);
      observed.clock = Math.max(observed.clock, snapshot.payload.version.time);
      await this._save(observed);
      throw error;
    }
    const next = copy(this.meta);
    next.clock = Math.max(next.clock, merged.payload.version.time);
    next.accepted = copy(merged);
    next.pending = revision(merged) === revision(snapshot) ? null : copy(merged);
    await this._save(next);
    if (!before || !same(before.payload.settings, merged.payload.settings)) this._remember(before);
    this._notify(before, merged, 'remote');
  }
  async _read() {
    try {
      const raw = await this.io.read();
      if (raw === null) return {raw, missing: true};
      const snapshot = await this._decode(raw);
      this._assertMode(snapshot.payload.settings);
      return {raw, snapshot};
    } catch (error) { return {error: error.message,kind:error.code==='PKM_IDENTITY_DOWNGRADE'?'incompatible':'unreadable'}; }
  }
  async _publish(snapshot) {
    this.writeIssue = null;
    // Retry a bounded number of fresh arrivals, then leave a durable outbox.
    for (let attempt = 0; attempt < 3; attempt++) {
      const outbox = copy(this.meta);
      outbox.pending = copy(snapshot);
      await this._save(outbox, true);
      const text = canonical(snapshot);
      try {
        await this.io.stage(text);
        if (await this.io.readStaged() !== text) throw Error('Staged snapshot differs');
        const check = await this._read();
        if (check.error) { this.issue = check.error; return; }
        if (check.snapshot) {
          await this._ingest(check.snapshot);
          const current = this._best();
          if (revision(current) === revision(check.snapshot)) {
            await this.io.discard();
            this.writeIssue = this.issue = null;
            return;
          }
          if (revision(current) !== revision(snapshot)) {
            await this.io.discard();
            snapshot = current;
            continue;
          }
        }
        await this.io.replace();
        const raw = await this.io.read();
        if (raw !== text) {
          if (raw !== null) await this._ingest(await this._decode(raw));
          throw Error('Active snapshot changed during publication');
        }
        await this._finish(snapshot);
        return;
      } catch (error) {
        let raw;
        try { raw = await this.io.read(); } catch {}
        if (raw === text) { await this._finish(snapshot); return; }
        this.writeIssue = error.message;
        return;
      }
    }
    this.writeIssue = 'Active settings kept changing during publication; local settings retained for retry';
  }
  async _finish(snapshot) {
    const next = copy(this.meta);
    next.accepted = copy(snapshot);
    next.pending = null;
    await this._save(next);
    this.writeIssue = this.issue = null;this.issueKind=null;
  }
  async _refresh(publish = true) {
    const input = await this._read();
    this.issue = input.error || null;this.issueKind=input.error?(input.kind||'unreadable'):null;
    let usable = !input.error;
    if (input.snapshot) {
      try { await this._ingest(input.snapshot); }
      catch (error) { this.issue = error.message; this.issueKind='incompatible'; usable = false; }
    }
    if (this.dirtyCache && !input.snapshot) await this._save(copy(this.meta));
    const best = this._best();
    if (input.snapshot && !this.meta.pending && revision(best) === revision(input.snapshot)) this.writeIssue = null;
    if (input.missing) {this.issue = best ? 'Active file missing; using verified local state' : 'No settings received';this.issueKind='missing';}
    if (publish && best && usable && this.meta.pending) {
      try { await this._publish(best); }
      catch (error) { this.writeIssue = error.message; }
    }
    return this.status();
  }
  open() {
    return this._job(async () => {
      if (this.ready) return this._refresh();
      try {
        const raw = await this.local.read();
        this.hadCache = raw !== null;
        if (raw !== null) {
          if (!object(raw) || raw.format !== 2 || raw.device !== this.deviceId || !Number.isSafeInteger(raw.clock)
            || raw.clock < 0 || !Number.isSafeInteger(raw.sequence) || raw.sequence < 0 || !object(raw.ui)) throw Error('Invalid local cache');
          const next = copy(raw);
          if (next.accepted) next.accepted = await this._check(next.accepted);
          if (next.pending) next.pending = await this._check(next.pending);
          if (next.accepted && next.pending && revision(await this._merge(next.accepted, next.pending)) !== revision(next.pending))
            throw Error('Pending settings omit accepted edits');
          this.meta = next;
        }
      } catch (error) { this.cacheIssue = error.message; }
      // Passive history never gates the active read, including a stalled adapter.
      if (this.backups) this.backupQueue = this.backupQueue.then(async () => {
        try {
          const ring = await this.backups.read();
          if (Array.isArray(ring)) for (const item of ring.slice(0, this.backupLimit)) {
            try {
              const checked = await this._check(item);this._assertMode(checked.payload.settings);
              if (!this.ring.some(snapshot => snapshot.checksum === checked.checksum)) this.ring.push(checked);
            } catch {}
          }
          this.ring = this.ring.slice(0, this.backupLimit);
          if (!this._best() && this.ring[0]) {const recovered=copy(this.meta);recovered.accepted=copy(this.ring[0]);recovered.clock=Math.max(recovered.clock,recovered.accepted.payload.version.time);await this._save(recovered);}
        } catch (error) { this.backupIssue = error.message; }
      });
      this.ready = true;
      return this._refresh();
    });
  }
  initialize(settings) {
    return this._job(async () => {
      this._requireOpen();
      const input = await this._read();
      if (this.hadCache || this._best() || input.raw !== null || input.error) throw Error('Existing or incomplete settings cannot be initialized');
      return this._edit(() => settings, true);
    });
  }
  _requireOpen() { if (!this.ready) throw Error('Prototype store must be opened'); }
  refresh() { return this._job(async () => { this._requireOpen(); return this._refresh(); }); }
  edit(change) {
    return this._job(async () => { this._requireOpen(); await this._refresh(false); return this._edit(change, false); });
  }
  async _edit(change, initial, prepareOnly = false, forceKeys = null) {
    const before = this._best();
    if (!before && !initial) throw Error('No valid settings to edit');
    const draft = before ? copy(before.payload.settings) : null, result = change(draft);
    if (result?.then) { result.catch?.(() => {}); throw Error('Edit intent must be synchronous'); }
    const settings = this._prepare(initial ? result : draft);
    this._assertMode(settings);
    if (before && !forceKeys && same(settings, before.payload.settings)) return this.status();
    const next = copy(this.meta);
    const time = Math.max(Number(this.now()), next.clock + 1, (before?.payload.version.time || 0) + 1);
    const sequence = next.sequence + 1;
    if (!Number.isSafeInteger(time) || time < 1 || !Number.isSafeInteger(sequence)) throw Error('Invalid saved edit time');
    const previous = before ? this.units(before.payload.settings) : new Map(), after = this.units(settings);
    const cells = new Map(copy(before?.payload.cells || [])), version = {time, device: this.deviceId, sequence};
    for (const key of new Set([...previous.keys(), ...after.keys(), ...(forceKeys || [])])) {
      if (!forceKeys && previous.has(key) === after.has(key) && same(previous.get(key), after.get(key))) continue;
      cells.set(key, {exists: after.has(key), value: after.has(key) ? copy(after.get(key)) : null, version: copy(version)});
    }
    const snapshot = await this._pack(cells);
    next.clock = time;
    next.sequence = sequence;
    next.pending = snapshot;
    await this._save(next, true);
    this._remember(before);
    this._notify(before, snapshot, 'local');
    return prepareOnly ? this.status() : this._refresh();
  }
  recoverySnapshot() { return copy(this._best() || this.ring[0] || null); }
  repair(expectedRaw, expectedRevision = null) {
    return this._job(async () => { this._requireOpen(); return this._repairNow(expectedRaw, expectedRevision); });
  }
  async _repairNow(expectedRaw, expectedRevision) {
    const snapshot = this.recoverySnapshot();
    if (!snapshot) throw Error('No verified recovery snapshot available');
    this._assertMode(snapshot.payload.settings);
    const changed = () => Object.assign(Error('Active settings changed since repair preview'), {code: 'PKM_REPAIR_STALE'});
    if (expectedRevision && snapshot.checksum !== expectedRevision || await this.io.read() !== expectedRaw) throw changed();
    const next = copy(this.meta);next.clock = Math.max(next.clock, snapshot.payload.version.time);next.pending = copy(snapshot);await this._save(next, true);
    const text = canonical(snapshot);
    try {
      await this.io.stage(text);if (await this.io.readStaged() !== text) throw Error('Recovery preparation differs');
      if (await this.io.read() !== expectedRaw) throw changed();
      await this.io.replace({repair:true});if (await this.io.read() !== text) throw Error('Recovery publication changed');
      await this._finish(snapshot);return this.status();
    } catch (error) {
      let raw;try { raw = await this.io.read(); } catch {}
      if (raw === text) { await this._finish(snapshot);return this.status(); }
      this.writeIssue = error.message;throw error;
    }
  }
  restoreFromBackup(settings, expectedRaw) {
    return this._job(async () => {
      this._requireOpen();
      if (await this.io.read() !== expectedRaw) throw Object.assign(Error('Active settings changed since restore preview'), {code:'PKM_REPAIR_STALE'});
      await this._refresh(false);if(await this.io.read()!==expectedRaw)throw Object.assign(Error('Active settings changed since restore preview'),{code:'PKM_REPAIR_STALE'});
      const before = copy(this.meta),forceKeys=new Set(this._best()?.payload.cells.map(([key])=>key)||[]);
      try{for(const [key]of (await this._decode(expectedRaw)).payload.cells)forceKeys.add(key);}catch{}
      await this._edit(draft => {if (!draft) return settings;for (const key of Object.keys(draft)) delete draft[key];Object.assign(draft, copy(settings));}, !this._best(), true, [...forceKeys]);
      try { return await this._repairNow(expectedRaw, this._best().checksum); }
      catch (error) {if (error.code === 'PKM_REPAIR_STALE') {await this._save(before, true);await this._refresh(false);}throw error;}
    });
  }
  setUi(value) {
    return this._job(async () => {
      this._requireOpen();
      if (!object(value)) throw Error('Invalid local UI state');
      const next = copy(this.meta);
      next.ui = copy(value);
      await this._save(next, true);
      return this.getUi();
    });
  }
  getUi() { return copy(this.meta.ui); }
  getSettings() { return copy(this._best()?.payload.settings || this.readFallback || null); }
  getPreference(key) { return copy((this._best()?.payload.settings || this.readFallback)?.preferences?.[key]); }
  status() {
    return {settings: this.getSettings(), revision: revision(this._best()), pending: !!this.meta.pending,
      readOnly: !this._best(), durable: !this.dirtyCache, receiveIssue: this.issue, receiveKind:this.issueKind, writeIssue: this.writeIssue,
      cacheIssue: this.cacheIssue, backupIssue: this.backupIssue, listenerIssue: this.listenerIssue};
  }
  drainBackups() { return this.backupQueue; }
}
module.exports = {SingleSettings, canonical, seal, compare};
