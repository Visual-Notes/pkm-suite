'use strict';

const assert=require('node:assert/strict');
const {stat}=require('node:fs/promises');
const {join}=require('node:path');
const test=require('node:test');

const endpoint=process.env.OBSIDIAN_TEST_CDP;
const vault=process.env.PKM_CLEANUP_TEST_VAULT;

test('Folder cleanup isolates an attachment with an unverifiable link', {skip:!endpoint||!vault}, async()=>{
  assert((await stat(join(vault,'.synthetic-test-vault'))).isFile());
  const {chromium}=require('playwright');
  const browser=await chromium.connectOverCDP(endpoint);
  try{
    const page=browser.contexts()[0].pages().find(tab=>tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(()=>app.vault.adapter.basePath),vault);
    assert.match(await page.title(),/Obsidian 1\.15\.1/);
    page.setDefaultTimeout(7500);
    const folder='Synthetic cleanup '+Date.now();
    const previous=await page.evaluate(async folder=>{
      const suite=app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      const last=app.vault.getConfig('attachmentFolderPath');
      app.vault.setConfig('attachmentFolderPath','./Linked media');
      await app.vault.createFolder(folder);
      await app.vault.createFolder(folder+'/Loose');
      const bytes=new TextEncoder().encode('%PDF-1.0').buffer;
      for(const name of ['unsafe.pdf','safe.pdf','second.pdf','orphan.pdf']){
        await app.vault.createBinary(folder+'/Loose/'+name,bytes);
      }
      await app.vault.create(folder+'/Mixed.md',`---\nimported: "[[${folder}/Loose/unsafe.pdf]]"\n---\n\n![[${folder}/Loose/safe.pdf]]\n`);
      await app.vault.create(folder+'/Second.md',`![[${folder}/Loose/second.pdf]]\n`);
      return last;
    },folder);
    try{
      await page.waitForFunction(folder=>{
        const file=app.vault.getFileByPath(folder+'/Mixed.md');
        const cache=app.metadataCache.getFileCache(file);
        return cache?.embeds?.length&&cache?.frontmatterLinks?.length&&app.metadataCache.getFileCache(app.vault.getFileByPath(folder+'/Second.md'))?.embeds?.length;
      },folder);
      await page.evaluate(folder=>{
        const module=app.plugins.plugins['pkm-suite'].getModule('visual-navigator');
        const {FolderCleanupModal}=module.constructor.__test;
        new FolderCleanupModal(app,module,folder+'/Loose',false).open();
      },folder);
      const dialog=page.locator('.ovn-folder-cleanup-modal').filter({hasText:folder+'/Loose'});
      const proceed=dialog.getByRole('button',{name:'Weiter zur Bestätigung …'});
      await proceed.waitFor();
      assert(await proceed.isEnabled());
      await dialog.getByText('Übersprungene Anhänge (1)',{exact:true}).click();
      assert(await dialog.getByText(folder+'/Loose/unsafe.pdf',{exact:false}).first().isVisible());
      await proceed.click();
      await dialog.getByRole('button',{name:'Bereinigung jetzt ausführen',exact:true}).click();
      await dialog.getByText('Bereinigung abgeschlossen',{exact:true}).waitFor();
      const files=await page.evaluate(async folder=>{
        const note=await app.vault.read(app.vault.getFileByPath(folder+'/Mixed.md'));
        const other=await app.vault.read(app.vault.getFileByPath(folder+'/Second.md'));
        return {note,other,unsafe:!!app.vault.getFileByPath(folder+'/Loose/unsafe.pdf'),
          safeCopy:!!app.vault.getFileByPath(folder+'/Linked media/safe.pdf'),
          secondCopy:!!app.vault.getFileByPath(folder+'/Linked media/second.pdf'),
          remaining:['safe.pdf','second.pdf','orphan.pdf'].filter(name=>app.vault.getFileByPath(folder+'/Loose/'+name))};
      },folder);
      assert(files.note.includes(folder+'/Loose/unsafe.pdf'));
      assert(files.note.includes(folder+'/Linked media/safe.pdf'));
      assert(files.other.includes(folder+'/Linked media/second.pdf'));
      assert(files.unsafe&&files.safeCopy&&files.secondCopy);
      assert.deepEqual(files.remaining,[]);
      await dialog.getByRole('button',{name:'Schließen',exact:true}).click();
    }finally{
      await page.evaluate(value=>app.vault.setConfig('attachmentFolderPath',value),previous);
    }
  }finally{await browser.close();}
});
