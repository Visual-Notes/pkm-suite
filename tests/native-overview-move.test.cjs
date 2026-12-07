'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_OVERVIEW_TEST_VAULT;

test('Overview opens the same move dialog from a context menu and a drop', {skip:!endpoint || !vault}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const {chromium} = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    page.setDefaultTimeout(7500);
    await page.setViewportSize({width:1280,height:900});
    const prefix = 'Synthetic move ' + Date.now();
    const source = `${prefix} source/${prefix} note.md`;
    const destination = prefix + ' destination';
    await page.evaluate(async ({prefix,source,destination}) => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      await app.vault.createFolder(prefix + ' source');
      await app.vault.createFolder(destination);
      await app.vault.create(source, '# Synthetic move');
      await suite.getModule('vault-tree-navigator').activateView(true);
    }, {prefix,source,destination});
    const overview = page.locator('.vtn-root:visible').first();
    assert.equal(await overview.getByRole('button',{name:'Schnellzugriff',exact:true}).count(),1);
    const search = overview.locator('.vtn-search');
    await search.fill(prefix);
    const sourceRow = overview.locator(`[data-file-path="${source}"]:visible`).first();
    const targetRow = overview.locator(`.vtn-result[data-folder-path="${destination}"]`);
    await targetRow.waitFor();

    const dialog = page.locator('.vtn-move-entry-dialog:visible');
    const targetPath = dialog.getByRole('status');
    const confirm = dialog.getByRole('button',{name:'Verschieben',exact:true});
    await sourceRow.click({button:'right'});
    await page.locator('.vtn-context-menu').getByRole('menuitem',{name:/Verschieben/}).click();
    await dialog.getByLabel('Zielordner wählen',{exact:true}).fill(destination);
    assert.equal(await targetPath.innerText(),'Ziel: —');
    assert(await confirm.isDisabled());
    await dialog.getByRole('treeitem',{name:destination,exact:true}).click();
    const contextSummary = await dialog.locator('.vtn-move-paths').innerText();
    assert.match(contextSummary, /Quelle:/);
    assert.equal(await targetPath.innerText(), 'Ziel: ' + destination);
    assert.equal(await dialog.locator('.vtn-move-confirm').innerText(), 'Bitte Verschiebung bestätigen.');
    await dialog.getByRole('button',{name:'Abbrechen'}).click();

    const sourceBox = await sourceRow.boundingBox();
    const targetBox = await targetRow.boundingBox();
    await page.mouse.move(sourceBox.x + 25, sourceBox.y + sourceBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + 25, targetBox.y + targetBox.height / 2, {steps:10});
    await page.mouse.up();
    await dialog.getByLabel('Anderen Zielordner wählen',{exact:true}).waitFor();
    assert.equal(await dialog.locator('.vtn-move-paths').innerText(), contextSummary);
    assert(await dialog.getByText('Anhänge werden in den eingestellten Anhangsordner kopiert und die Links aktualisiert.', {exact:true}).isVisible());
    await confirm.click();
    await dialog.waitFor({state:'hidden'});
    await page.waitForFunction(path => !!app.vault.getAbstractFileByPath(path), `${destination}/${prefix} note.md`);
    assert.equal(await page.evaluate(path => app.vault.getAbstractFileByPath(path) === null, source),true);
  } finally { await browser.close(); }
});
