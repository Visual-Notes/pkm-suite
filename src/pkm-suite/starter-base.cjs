'use strict';

const { parseYaml } = require('obsidian');
const SELECTION_LAYOUT = 'pkm-suite-selection-table';

function starterBaseSource(viewName) {
  return `filters: 'file.ext == "md"'
views:
  - type: ${SELECTION_LAYOUT}
    name: ${JSON.stringify(viewName)}
    order:
      - file.name
      - file.folder
    sort:
      - property: file.name
        direction: ASC
`;
}

async function ensureStarterBase(vault, TFile, viewName) {
  const sources = ['Notizen', 'Notes'].map(name=>JSON.stringify(parseYaml(starterBaseSource(name))));
  const desired = starterBaseSource(viewName);
  const matches = async file => {
    if (!(file instanceof TFile)) return false;
    const text = await vault.read(file);
    try { return sources.includes(JSON.stringify(parseYaml(text))); }
    catch (_) { return false; }
  };
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : ' ' + index;
    const path = 'PKM Suite' + suffix + '.base';
    const existing = vault.getAbstractFileByPath(path);
    if (!existing && !await vault.adapter.exists(path)) {
      try { return await vault.create(path, desired); }
      catch (error) {
        const concurrent = vault.getAbstractFileByPath(path);
        if (!concurrent) throw error;
        if (await matches(concurrent)) return concurrent;
      }
    } else if (await matches(existing)) return existing;
  }
}

module.exports = {SELECTION_LAYOUT, ensureStarterBase};
