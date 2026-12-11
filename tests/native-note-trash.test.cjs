'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_CLEANUP_TEST_VAULT;

test('Note trash skips link-only candidates and shows the actual attachment plan', { skip: !endpoint || !vault, timeout: 45_000 }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
  try {
    await page.setViewportSize({ width: 1200, height: 900 });
    page.setDefaultTimeout(7500);
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    for (const cancel of await page.locator('.ovn-notes-trash-modal:visible').getByRole('button', { name: 'Abbrechen' }).all()) await cancel.click();
    const root = 'Synthetic note trash ' + Date.now();
    await page.evaluate(async root => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      await suite.collectionsStartup;
      window.noteTrashTestSettings = {
        attachmentFolderPath: app.vault.getConfig('attachmentFolderPath'), trashOption: app.vault.getConfig('trashOption')
      };
      app.vault.setConfig('attachmentFolderPath', './Attachments');
      app.vault.setConfig('trashOption', 'local');
      await app.vault.createFolder(root);
      await app.vault.createFolder(root + '/Attachments');
      const names = ['linked.pdf', 'embed.pdf', 'reference.pdf', 'shared.pdf', 'example.pdf', 'escaped.pdf', 'cover.png'];
      for (const name of names) await app.vault.createBinary(root + '/Attachments/' + name, new Uint8Array([0]).buffer);
      const attachment = name => root + '/Attachments/' + name;
      await app.vault.create(root + '/Untitled.md', '---\ncover: https://example.com/image.jpg\n---\n');
      await app.vault.create(root + '/Owned.md', [
        '---', 'cover: "[[' + attachment('cover.png') + ']]"', '---', '',
        '[Download](<Attachments/linked.pdf>)',
        '![[Attachments/embed.pdf]]', '![[Attachments/shared.pdf]]',
        '![Reference][ref]', '', '[ref]: <Attachments/reference.pdf>',
        '\\![[Attachments/escaped.pdf]]', '', '```md', '![[Attachments/example.pdf]]', '```', ''
      ].join('\n'));
      await app.vault.create(root + '/Another view.canvas', JSON.stringify({
        nodes: [{ id: 'legacy', type: 'file', file: attachment('shared.pdf'), x: 0, y: 0, width: 300, height: 200 }], edges: []
      }));
      const nav = suite.getModule('visual-navigator');
      const group = nav.store.add('node', root);
      const collection = nav.store.add('collection', root + ' cards', group.id);
      nav.store.addNote(collection.id, root + '/Untitled.md');
      nav.store.data.expanded = nav.store.data.expanded.filter(id => id !== group.id);
      await nav.commit();
      await nav.activateView({ mainWorkspace: true });
    }, root);

    const open = name => page.evaluate(path => {
      app.plugins.plugins['pkm-suite'].getModule('visual-navigator').trashNotes([path]);
    }, root + '/' + name + '.md');
    const modal = page.locator('.ovn-notes-trash-modal:visible');
    const confirm = modal.getByRole('button', { name: 'In Papierkorb verschieben', exact: true });
    const tree = page.locator('.ovn-tree:visible').first();
    await tree.locator('.ovn-container').filter({ hasText: root }).click();
    await tree.locator('.ovn-container').filter({ hasText: root + ' cards' }).click();
    await page.locator('.ovn-card').filter({ hasText: 'Untitled' }).click({ button: 'right' });
    await page.locator('.ovn-action-menu').getByRole('menuitem', { name: 'Notiz in den Papierkorb verschieben', exact: true }).click();
    await modal.getByText('Die Notiz wird in den Papierkorb verschoben.', { exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector('.ovn-notes-trash-modal button.mod-warning')?.disabled);
    assert.equal(await modal.locator('.ovn-form-error').count(), 0);
    assert.equal(await modal.getByText(/0 Anhänge|0 verknüpfte|Linkindex/).count(), 0);
    await confirm.click();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(path => !!app.vault.getFileByPath(path), root + '/Untitled.md'), false);

    await open('Owned');
    await modal.getByText('3 Anhänge kommen mit. Ein Anhang bleibt im Vault.', { exact: true }).waitFor();
    assert.equal(await modal.locator('.ovn-form-error').count(), 0);
    assert.equal(await modal.getByText(/linked\.pdf|example\.pdf|escaped\.pdf/).count(), 0);
    await confirm.click();
    await modal.waitFor({ state: 'hidden' });
    const assetsLeft = await page.evaluate(root => app.vault.getFiles().filter(file =>
      file.path.startsWith(root + '/Attachments/')).map(file => file.name).sort(), root);
    assert.deepEqual(assetsLeft, ['escaped.pdf', 'example.pdf', 'linked.pdf', 'shared.pdf']);
    assert.equal(await page.evaluate(path => !!app.vault.getFileByPath(path), root + '/Owned.md'), false);
  } finally {
    await page.evaluate(() => {
      for (const [key, value] of Object.entries(window.noteTrashTestSettings || {})) app.vault.setConfig(key, value);
    });
    await browser.close();
  }
});
