'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_ATTACH_TEST_VAULT;

test('Overview refuses ordinary moves into an attachment folder', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    page.setDefaultTimeout(5000);
    const suffix=Date.now();
    const source='Synthetic plain '+suffix+'.pdf';
    const target='Synthetic project '+suffix;
    const previous=await page.evaluate(async ({source,target})=>{
      const suite=app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.getModule('event-calendar')?.calendarModal?.close();
      const last=app.vault.getConfig('attachmentFolderPath');
      app.vault.setConfig('attachmentFolderPath','./Synthetic attachments');
      await app.vault.createFolder(target);
      await app.vault.createFolder(target+'/Synthetic attachments');
      await app.vault.createBinary(source,new TextEncoder().encode('%PDF-1.0').buffer);
      const overview=suite.getModule('vault-tree-navigator');
      await overview.activateView(true);
      overview.forEachView(view=>view.setFolderSectionExpanded(true));
      return last;
    },{source,target});
    try {
      const dropProblem=await page.evaluate(({source,target})=>{
        const overview=app.plugins.plugins['pkm-suite'].getModule('vault-tree-navigator');
        let problem;
        overview.forEachView(view=>{
          view.moveDragPath=source;
          try{problem=view.moveDropProblem(target+'/Synthetic attachments');}
          finally{view.moveDragPath=null;}
        });
        return problem;
      },{source,target});
      assert.match(dropProblem,/für Anhänge reserviert/);
      await page.locator('.vtn-file-row[data-file-path="'+source+'"]').click({button:'right'});
      await page.getByText('Verschieben nach …',{exact:true}).click();
      const dialog=page.locator('.vtn-move-dialog');
      const search=dialog.locator('.vtn-move-search');
      const submit=dialog.locator('.vtn-new-folder-submit');
      await search.fill(target+'/Synthetic attachments');
      const blocked=dialog.getByRole('treeitem',{name:new RegExp(target+'/Synthetic attachments.*Anhänge reserviert')});
      await blocked.click();
      assert(await submit.isDisabled());
      assert(await dialog.getByText('Dieser Ordner ist für Anhänge reserviert.',{exact:false}).isVisible());
      await search.fill(target);
      await dialog.getByRole('treeitem',{name:target,exact:true}).click();
      await submit.click();
      await page.waitForFunction(path=>!!app.vault.getAbstractFileByPath(path),target+'/'+source);
      assert.equal(await page.evaluate(path=>!!app.vault.getAbstractFileByPath(path),target+'/Synthetic attachments/'+source),false);
    } finally {
      await page.evaluate(value=>app.vault.setConfig('attachmentFolderPath',value),previous);
    }
  } finally {
    await browser.close();
  }
});
