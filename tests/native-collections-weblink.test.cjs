'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_COLLECTIONS_TEST_VAULT;

test('Expanding a group uses the row grid and existing Weblinks open in the native form', {skip:!endpoint || !vault}, async () => {
  assert((await stat(join(vault,'.synthetic-test-vault'))).isFile());
  const {chromium} = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath),vault);
    await page.setViewportSize({width:1280,height:900});
    page.setDefaultTimeout(7500);
    for (const close of await page.locator('.ovn-create-weblink-modal:visible .pkm-dialog-close').all()) await close.click();
    const suffix = Date.now();
    const prefix = 'Synthetic collection ' + suffix;
    const source = 'Synthetic Weblinks ' + suffix;
    const destination = 'Synthetic Weblink destination ' + suffix;
    const oldTitle = 'Existing Weblink ' + suffix;
    const newTitle = 'Edited Weblink ' + suffix;
    const path = source + '/' + oldTitle + '.md';
    const newPath = destination + '/' + newTitle + '.md';
    const original = '---\n# Keep this comment\ntags: [example]\nweblink-description: "Original description" # Keep this too\n---\n\n> [!info] Weblink\n> [Webseite öffnen](<https://example.com/>)\n\nKeep this paragraph and [[Unrelated note]].\n';
    await page.evaluate(async ({prefix,source,destination,path,original}) => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      await suite.collectionsStartup;
      await app.vault.createFolder(source);
      await app.vault.createFolder(destination);
      await app.vault.create(path,original);
      const navigator = suite.getModule('visual-navigator');
      const group = navigator.store.add('node',prefix+' A');
      const collection = navigator.store.add('collection',prefix+' links',group.id);
      navigator.store.add('collection',prefix+' spare',group.id);
      navigator.store.add('node',prefix+' B');
      navigator.store.addNote(collection.id,path);
      navigator.store.data.expanded = navigator.store.data.expanded.filter(id=>id!==group.id);
      await navigator.commit();
      await navigator.activateView({mainWorkspace:true});
    },{prefix,source,destination,path,original});
    const tree = page.locator('.ovn-tree:visible').first();
    const first = tree.locator('.ovn-container').filter({hasText:prefix+' A'});
    await first.click({trial:true});
    const heightBetweenHeaders = () => tree.evaluate((tree,prefix)=>{
      const top = suffix => [...tree.querySelectorAll('.ovn-container-name')]
        .find(label=>label.textContent===prefix+suffix).closest('.ovn-container-branch').getBoundingClientRect().top;
      return top(' B') - top(' A');
    },prefix);
    const before = await heightBetweenHeaders();
    await first.click();
    const children = first.locator('xpath=../..').locator(':scope > .ovn-container-child-group');
    await children.waitFor();
    const rowHeight = await children.evaluate(group=>[...group.children].reduce((height,row)=>
      height+row.getBoundingClientRect().height+10,0));
    const after = await heightBetweenHeaders();
    assert(Math.abs(after-before-rowHeight)<0.5, JSON.stringify({after,before,rowHeight}));
    const insets = await children.evaluate(group => {
      const branch = group.parentElement;
      const header = branch.firstElementChild.getBoundingClientRect();
      return {
        afterHeader: group.firstElementChild.getBoundingClientRect().top - header.bottom,
        beforeFrame: branch.getBoundingClientRect().bottom - group.lastElementChild.getBoundingClientRect().bottom,
      };
    });
    assert.deepEqual(insets, {afterHeader: 2, beforeFrame: 8});

    await tree.locator('.ovn-container').filter({hasText:prefix+' links'}).click();
    const card = page.locator('.ovn-weblink-card').filter({hasText:oldTitle});
    await card.click({button:'right'});
    await page.locator('.ovn-action-menu').getByRole('menuitem',{name:'Weblink bearbeiten',exact:true}).click();
    const dialog = page.locator('.ovn-create-weblink-modal:visible');
    assert.equal(await dialog.locator('.modal-title').innerText(),'Weblink bearbeiten');
    const title = dialog.locator('.vnt-note-title-input');
    const address = dialog.getByLabel('Webadresse',{exact:false});
    const description = dialog.getByLabel('Beschreibung (optional)',{exact:true});
    assert.equal(await title.inputValue(),oldTitle);
    assert.equal(await address.inputValue(),'https://example.com/');
    assert.equal(await description.inputValue(),'Original description');
    assert(await dialog.getByRole('treeitem',{name:source,exact:true}).evaluate(el=>el.getAttribute('aria-selected')==='true'));
    await title.fill(newTitle);
    await address.fill('example.org/new');
    await description.fill('Neue Beschreibung\nzweite Zeile');
    await dialog.locator('.vnt-note-search').fill(destination);
    await dialog.getByRole('treeitem',{name:destination,exact:true}).click();
    await dialog.getByRole('button',{name:'Speichern',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    await page.locator('.ovn-weblink-card').filter({hasText:newTitle}).waitFor();
    const updated = await page.evaluate(async ({path,newPath})=>{
      if(app.vault.getAbstractFileByPath(path))throw Error('Old file still exists');
      const file=app.vault.getAbstractFileByPath(newPath);
      if(!file)throw Error('Weblink not found in the selected folder');
      return app.vault.read(file);
    },{path,newPath});
    assert.equal(updated, original.replace('https://example.com/','https://example.org/new')
      .replace('"Original description"','"Neue Beschreibung\\nzweite Zeile"'));

    await page.locator('.ovn-weblink-card').filter({hasText:newTitle}).click({button:'right'});
    await page.locator('.ovn-action-menu').getByRole('menuitem',{name:'Weblink bearbeiten',exact:true}).click();
    assert.equal(await address.inputValue(),'https://example.org/new');
    const concurrent = updated + '\nChanged independently.\n';
    await page.evaluate(({path,text}) => app.vault.modify(app.vault.getAbstractFileByPath(path),text),
      {path:newPath,text:concurrent});
    await address.fill('example.net');
    await dialog.getByRole('button',{name:'Speichern',exact:true}).click();
    await dialog.getByText('Die Weblink-Datei wurde in der Zwischenzeit geändert. Öffne das Formular erneut.',{exact:true}).waitFor();
    assert.equal(await page.evaluate(path => app.vault.read(app.vault.getAbstractFileByPath(path)),newPath),concurrent);
    await dialog.getByRole('button',{name:'Abbrechen',exact:true}).click();
  } finally {await browser.close();}
});
