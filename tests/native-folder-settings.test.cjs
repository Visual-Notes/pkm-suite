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
    await page.setViewportSize({width:1280,height:900});
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    const folder = 'Synthetic protected ' + Date.now();
    const child = folder + '/Unterordner';
    const restoreLabel = 'Wiederherstellungsordner für Papierkorb-Dateien';
    const oldRestore = await page.evaluate(async ({folder,child}) => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.folderProtection.dialog?.close();
      suite.getModule('event-calendar')?.calendarModal?.close();
      await app.vault.createFolder(folder);
      await app.vault.create(folder + '/Test.md', '# Synthetic');
      await app.vault.createFolder(child);
      await app.vault.create(child + '/Test.md', '# Synthetic');
      const prefs = suite.storage.data.preferences;
      const old = prefs.folderProtection;
      try {
        prefs.folderProtection = {paths:[folder], mode:'confirm'};
        if (suite.folderProtection.modeFor(folder) !== 'warn') throw Error('Legacy confirmation mode was not migrated');
      } finally { prefs.folderProtection = old; }
      app.setting.open();
      app.setting.openTabById('pkm-suite');
      return suite.getModule('vault-tree-navigator').settings.trashRestoreFolder;
    }, {folder,child});
    const settings = context.pages().find(tab => tab !== page && tab.url() === 'about:blank') || page;
    await settings.setViewportSize({width:1280,height:900});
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
    const picker = root.getByRole('combobox', { name: 'Ordner wählen' });
    const pending = root.locator('.pkm-folder-protection-pending');
    await picker.selectOption(folder);
    await pending.getByRole('radio', { name: 'Vor Löschen warnen' }).check();
    await page.waitForFunction(path => app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path) === 'warn', folder);
    await picker.selectOption(child);
    await pending.getByRole('radio', { name: 'Löschen blockieren' }).check();
    await page.waitForFunction(path => app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path) === 'block', child);
    assert.deepEqual(await page.evaluate(async ({folder,child}) => {
      const paths = [folder, child + '/Test.md'];
      const guard = app.plugins.plugins['pkm-suite'].folderProtection;
      const modes = [guard.modeFor(folder), guard.modeFor(child)];
      for (const path of paths) {
        try { await app.vault.trash(app.vault.getAbstractFileByPath(path), false); }
        catch (error) {
          if (error.message.includes(child) && app.vault.getAbstractFileByPath(path)) continue;
        }
        throw Error('Deletion should have been blocked for ' + path);
      }
      const previous = app.vault.getConfig('trashOption');
      try {
        for (const option of ['none','local','system']) {
          app.vault.setConfig('trashOption', option);
          const path = child + '/' + option + '.md';
          const file = await app.vault.create(path, '# Synthetic');
          try { await app.fileManager.trashFile(file); }
          catch (error) {
            if (error.message.includes(child) && app.vault.getAbstractFileByPath(path) === file) continue;
          }
          throw Error('Native deletion should have been blocked in ' + option + ' mode');
        }
      } finally { app.vault.setConfig('trashOption', previous); }
      return modes;
    }, {folder,child}), ['warn','block']);

    const restore = root.locator('.setting-item').filter({ hasText: restoreLabel }).getByRole('textbox');
    assert.equal(await restore.inputValue(), oldRestore);
    await restore.fill('Synthetic restore');
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].storage.readModule('vault-tree-navigator')?.trashRestoreFolder === 'Synthetic restore');

    await page.evaluate(async () => {
      app.setting.close();
      const overview = app.plugins.plugins['pkm-suite'].getModule('vault-tree-navigator');
      await overview.activateView(true);
    });
    const overview = page.locator('.vtn-root:visible').first();
    const search = overview.locator('.vtn-search');
    await search.fill(folder);
    const childResult = overview.locator(`.vtn-result[data-folder-path="${child}"]`);
    await childResult.locator('.vtn-folder-protection-badge[data-mode="block"]').waitFor();
    assert.equal(await childResult.locator('.vtn-folder-protection-badge svg').count(),1);
    await childResult.click({button:'right'});
    const menu = page.locator('.vtn-context-menu:not(.vtn-context-submenu)');
    const submenu = page.locator('.vtn-context-submenu');
    const protect = menu.getByRole('menuitem',{name:'Ordner schützen'});
    await protect.hover();
    await submenu.waitFor();
    assert(await menu.isVisible());
    assert.equal(await submenu.getByRole('menuitem',{name:'Zurück'}).count(), 0);
    const mainBox = await menu.boundingBox();
    const subBox = await submenu.boundingBox();
    assert(subBox.x >= mainBox.x + mainBox.width - 1 ||
      subBox.x + subBox.width <= mainBox.x + 1);
    await submenu.getByRole('menuitemcheckbox',{name:'Vor Löschen warnen'}).hover();
    assert.equal(await protect.getAttribute('aria-expanded'), 'true');
    await page.mouse.move(1,1);
    await submenu.waitFor({state:'hidden'});

    await protect.hover();
    await menu.getByRole('menuitem').first().hover();
    await submenu.waitFor({state:'hidden'});
    await protect.press('ArrowRight');
    await submenu.getByRole('menuitemcheckbox',{name:'Vor Löschen warnen'}).press('ArrowLeft');
    await submenu.waitFor({state:'hidden'});
    assert.equal(await protect.evaluate(el => el === el.ownerDocument.activeElement), true);
    await protect.press('ArrowRight');
    await submenu.getByRole('menuitem',{name:'Ordnerschutz aufheben'}).click();
    await page.waitForFunction(path => !app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path), child);
    await childResult.locator('.vtn-folder-protection-badge[data-mode="warn"]').waitFor();
    await search.press('Escape');

    const tryDelete = () => page.evaluate(async folder => {
      const target = app.vault.getAbstractFileByPath(folder + '/Test.md');
      try { await app.vault.trash(target, false); return true; }
      catch (_) { return false; }
    }, folder);
    let deleting = tryDelete();
    const warning = page.locator('.modal').filter({hasText:'Du löschst Inhalte aus dem geschützten Ordner'});
    const warningText = warning.locator('.vtn-trash-warning');
    await warningText.waitFor();
    assert.equal(await warningText.evaluate(el => getComputedStyle(el).color), await warningText.evaluate(el => {
      const reference = el.ownerDocument.createElement('span');
      reference.style.color = 'var(--text-error)';
      el.appendChild(reference);
      const color = getComputedStyle(reference).color;
      reference.remove();
      return color;
    }));
    await warning.getByRole('button',{name:'Abbrechen'}).click();
    assert.equal(await deleting,false);
    deleting = tryDelete();
    await warning.getByRole('button',{name:'Trotzdem löschen'}).click();
    assert.equal(await deleting,true);

    await page.getByRole('button', { name: 'Weitere Aktionen der Übersicht' }).click();
    await page.getByText('Ordnerschutz …', { exact: true }).click();
    const dialog = page.locator('.modal').filter({ hasText: 'Geschützte Ordner' });
    const modalPicker = dialog.getByRole('combobox',{name:'Ordner wählen'});
    const dialogPending = dialog.locator('.pkm-folder-protection-pending');
    const folderGroup = dialog.getByRole('group',{name:folder,exact:true});
    const childGroup = dialog.getByRole('group',{name:child,exact:true});
    await modalPicker.selectOption(child);
    await dialogPending.getByRole('radio',{name:'Löschen blockieren'}).check();
    await dialogPending.waitFor({state:'hidden'});
    assert(await childGroup.getByRole('radio',{name:'Löschen blockieren'}).isChecked());
    await modalPicker.selectOption(folder);
    assert.equal(await dialogPending.getByRole('radio').count(),0);
    assert(await folderGroup.getByRole('radio',{name:'Vor Löschen warnen'}).isChecked());
    assert.equal(await dialog.getByRole('button',{name:'Bearbeiten'}).count(),0);
    await folderGroup.getByRole('radio',{name:'Löschen blockieren'}).check();
    await page.waitForFunction(path => app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path) === 'block', folder);
    await folderGroup.getByRole('radio',{name:'Vor Löschen warnen'}).check();
    await page.waitForFunction(path => app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path) === 'warn', folder);
    assert(await childGroup.getByRole('radio',{name:'Löschen blockieren'}).isChecked());
    const parentLayout = await folderGroup.evaluate(group => {
      const {x:choicesLeft} = group.getBoundingClientRect();
      const labels = group.querySelectorAll('label');
      return {
        choicesLeft,
        pathLeft:group.previousElementSibling.getBoundingClientRect().left,
        removeLeft:group.nextElementSibling.getBoundingClientRect().left,
        secondChoiceBelow:labels[1].getBoundingClientRect().top > labels[0].getBoundingClientRect().top
      };
    });
    assert(parentLayout.pathLeft < parentLayout.choicesLeft && parentLayout.choicesLeft < parentLayout.removeLeft);
    assert(parentLayout.secondChoiceBelow);
    await dialog.getByRole('button', {name:'Schutz aufheben · ' + child,exact:true}).click();
    await childGroup.waitFor({state:'detached'});
    await dialog.getByRole('button', {name:'Schutz aufheben · ' + folder,exact:true}).click();
    await folderGroup.waitFor({state:'detached'});
    assert.equal(await modalPicker.inputValue(),'');
    await modalPicker.selectOption(child);
    await dialogPending.waitFor();
    await dialog.locator('.pkm-dialog-close').click();
    await page.getByRole('button', { name: 'Weitere Aktionen der Übersicht' }).click();
    await page.getByText('Ordnerschutz …', { exact: true }).click();
    assert.equal(await modalPicker.inputValue(),'');
    assert.equal(await dialogPending.getByRole('radio').count(),0);
    assert.equal(await page.evaluate(path=>app.plugins.plugins['pkm-suite'].folderProtection.modeFor(path), child),undefined);
    await dialog.locator('.pkm-dialog-close').click();

    await search.fill(folder);
    await childResult.click({button:'right'});
    await menu.getByRole('menuitem',{name:'Ordner löschen',exact:true}).click();
    const deletion = page.locator('.modal').filter({hasText:'Ordner löschen?'});
    await deletion.getByText('PKM Suite entfernt Verknüpfungen in anderen Notizen nicht automatisch.',{exact:true}).waitFor();
    await deletion.getByRole('button',{name:'Abbrechen',exact:true}).click();
    await search.press('Escape');

    await page.evaluate(()=>{
      app.setting.open();
      app.setting.openTabById('pkm-suite');
    });
    const reopened=context.pages().find(tab=>tab!==page&&tab.url()==='about:blank')||page;
    await reopened.setViewportSize({width:1280,height:900});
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
