'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_FOLDER_TEST_VAULT;

test('Folder settings reuse protection and move the restore folder field', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const context = browser.contexts()[0];
    const page = context.pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    const folder = 'Synthetic protected ' + Date.now();
    const restoreLabel = 'Wiederherstellungsordner für Papierkorb-Dateien';
    const oldRestore = await page.evaluate(async folder => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.getModule('event-calendar')?.calendarModal?.close();
      await app.vault.createFolder(folder);
      await app.vault.create(folder + '/Test.md', '# Synthetic');
      app.setting.open();
      app.setting.openTabById('pkm-suite');
      return suite.getModule('vault-tree-navigator').settings.trashRestoreFolder;
    }, folder);
    const settings = context.pages().find(tab => tab !== page && tab.url() === 'about:blank') || page;
    settings.setDefaultTimeout(5000);
    page.setDefaultTimeout(5000);
    const root = settings.locator('.pkm-suite-settings-content');
    await root.getByRole('button', { name: 'Übersicht', exact: true }).click();
    assert.equal(await root.getByText(restoreLabel, { exact: true }).count(), 0);
    const folderToggleLabels=[
      'Aktive Datei im Ordnerbaum anzeigen',
      'Andere Ordner beim Öffnen zuklappen',
      'Andere Ordner beim Dateiwechsel zuklappen'
    ];
    for(const label of folderToggleLabels)assert.equal(await root.getByText(label,{exact:true}).count(),0);
    assert(await root.getByText('Dauer der Aufklappanimation', { exact: true }).isVisible());

    await root.getByRole('button', { name: 'Ordner', exact: true }).click();
    assert.equal(await root.getByRole('heading', { level: 3 }).first().innerText(), 'Ordnerschutz');
    assert(await root.getByRole('heading',{name:'Ordnerbaum',exact:true}).isVisible());
    for(const label of folderToggleLabels)assert(await root.getByText(label,{exact:true}).isVisible());
    const picker = root.getByRole('combobox', { name: 'Neuen Ordner schützen' });
    await picker.selectOption(folder);
    await root.getByRole('button', { name: 'Ordner schützen', exact: true }).click();
    await root.getByText(folder, { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(async folder => {
      try { await app.vault.trash(app.vault.getAbstractFileByPath(folder + '/Test.md'), false); }
      catch (error) { return error.message.includes(folder) && !!app.vault.getAbstractFileByPath(folder + '/Test.md'); }
      return false;
    }, folder), true);
    const mode = root.getByRole('combobox', { name: 'Beim Löschen, Verschieben oder Umbenennen' });
    await mode.selectOption('confirm');
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].folderProtection.settings.mode === 'confirm');

    const restore = root.locator('.setting-item').filter({ hasText: restoreLabel }).getByRole('textbox');
    assert.equal(await restore.inputValue(), oldRestore);
    await restore.fill('Synthetic restore');
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].storage.readModule('vault-tree-navigator')?.trashRestoreFolder === 'Synthetic restore');

    await page.evaluate(async () => {
      app.setting.close();
      const overview = app.plugins.plugins['pkm-suite'].getModule('vault-tree-navigator');
      await overview.activateView(true);
    });
    await page.getByRole('button', { name: 'Weitere Aktionen der Übersicht' }).click();
    await page.getByText('Ordnerschutz …', { exact: true }).click();
    const dialog = page.locator('.modal').filter({ hasText: 'Geschützte Ordner' });
    assert(await dialog.getByText(folder, { exact: true }).isVisible());
    assert.equal(await dialog.getByRole('combobox', { name: 'Beim Löschen, Verschieben oder Umbenennen' }).inputValue(), 'confirm');
    await dialog.locator('.setting-item').filter({ hasText: folder }).getByRole('button', { name: 'Schutz aufheben' }).click();
    await page.waitForFunction(folder => !app.plugins.plugins['pkm-suite'].folderProtection.settings.paths.includes(folder), folder);
    await page.evaluate(()=>app.plugins.plugins['pkm-suite'].folderProtection.dialog.close());
    await page.evaluate(()=>{
      app.setting.open();
      app.setting.openTabById('pkm-suite');
    });
    const reopened=context.pages().find(tab=>tab!==page&&tab.url()==='about:blank')||page;
    const reopenedRoot=reopened.locator('.pkm-suite-settings-content');
    await reopenedRoot.getByRole('button',{name:'Ordner',exact:true}).click();
    const stored=await page.evaluate(()=>app.plugins.plugins['pkm-suite'].getModule('vault-tree-navigator').settings.autoRevealActive);
    const toggle=reopenedRoot.locator('.setting-item').filter({has:reopened.getByText(folderToggleLabels[0],{exact:true})}).locator('.checkbox-container');
    assert.equal(await toggle.evaluate(el=>el.classList.contains('is-enabled')),stored);
    await toggle.click();
    await page.waitForFunction(value=>app.plugins.plugins['pkm-suite'].storage.readModule('vault-tree-navigator')?.autoRevealActive===value,!stored);
    await toggle.click();
    await page.waitForFunction(value=>app.plugins.plugins['pkm-suite'].storage.readModule('vault-tree-navigator')?.autoRevealActive===value,stored);
  } finally {
    await browser.close();
  }
});
