'use strict';

const assert=require('node:assert/strict');
const {stat}=require('node:fs/promises');
const {join}=require('node:path');
const test=require('node:test');

const endpoint=process.env.OBSIDIAN_TEST_CDP;
const vault=process.env.PKM_CLEANUP_TEST_VAULT;

test('Folder cleanup carries the same attachments from scan to trash review and excludes Bases', {skip:!endpoint||!vault}, async()=>{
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
      const unlinked=Array.from({length:8},(_,index)=>`unused-${index+1}.pdf`);
      for(const name of ['property.pdf','safe.pdf','second.pdf','orphan.pdf','canvas-only.pdf',...unlinked]){
        await app.vault.createBinary(folder+'/Loose/'+name,bytes);
      }
      const png=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
      await app.vault.createBinary(folder+'/Loose/cover.png',png.buffer);
      await app.vault.create(folder+'/Loose/Stand-alone.base','views: []');
      await app.vault.create(folder+'/Loose/Style.css','body {}');
      await app.vault.create(folder+'/Usage.canvas',JSON.stringify({nodes:[{
        id:'attachment',type:'file',file:folder+'/Loose/canvas-only.pdf',x:0,y:0,width:300,height:200
      }],edges:[]}));
      await app.vault.create(folder+'/Mixed.md',`---\ncover: "[[${folder}/Loose/cover.png]]"\nimported: "[[${folder}/Loose/property.pdf]]"\n---\n\n![[${folder}/Loose/safe.pdf]]\n`);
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
        const {FolderAttachmentsResultsModal}=module.constructor.__test;
        new FolderAttachmentsResultsModal(app,module,folder+'/Loose',false).open();
      },folder);
      const review=page.getByRole('button',{name:'Dateien ohne Verweis ansehen …',exact:true});
      await review.waitFor();
      const first=page.locator('.ovn-folder-scan-results').filter({has:review});
      await first.getByText('Dateien ohne Verweis in Notizen (10)',{exact:true}).press('Enter');
      await first.getByText(folder+'/Loose/orphan.pdf',{exact:true}).waitFor();
      assert.equal(await first.getByText('Stand-alone.base',{exact:true}).count(),0);
      assert.equal(await first.getByText('Style.css',{exact:true}).count(),0);
      await review.press('Enter');
      const dialog=page.locator('.ovn-folder-cleanup-modal').filter({hasText:folder+'/Loose'});
      await dialog.getByText('Dateien ohne Verweis in Notizen (10)',{exact:true}).waitFor();
      const proceed=dialog.getByRole('button',{name:'Weiter zur Bestätigung …'});
      assert.equal(await proceed.isEnabled(),false);
      const orphan=dialog.getByRole('checkbox',{name:folder+'/Loose/orphan.pdf',exact:true});
      assert.equal(await orphan.isChecked(),false);
      assert(await dialog.getByText(folder+'/Loose/canvas-only.pdf',{exact:true}).isVisible());
      assert.equal(await dialog.getByRole('checkbox',{name:folder+'/Loose/canvas-only.pdf',exact:true}).count(),0);
      assert.equal(await dialog.getByText(folder+'/Loose/Stand-alone.base',{exact:true}).count(),0);
      await orphan.press('Space');
      const mode=dialog.getByRole('checkbox',{name:/Verwendete Anhänge zusätzlich/});
      assert.equal(await mode.isChecked(),false);
      await mode.press('Space');
      await dialog.getByText('Geplante neue Ablage (4 Anhänge)',{exact:true}).press('Enter');
      assert(await dialog.getByText(folder+'/Loose/cover.png → '+folder+'/Linked media/cover.png',{exact:true}).isVisible());
      assert.equal(await orphan.isChecked(),true);
      await proceed.press('Enter');
      await dialog.getByText('Ausgewählt für den Papierkorb (1)',{exact:true}).waitFor();
      assert(await dialog.getByText(folder+'/Loose/orphan.pdf',{exact:true}).isVisible());
      assert.equal(await dialog.getByText(folder+'/Loose/unused-1.pdf',{exact:true}).count(),0);
      await dialog.getByRole('button',{name:'Bereinigung jetzt ausführen',exact:true}).press('Enter');
      await dialog.getByText('Bereinigung abgeschlossen',{exact:true}).waitFor();
      const files=await page.evaluate(async folder=>{
        const note=await app.vault.read(app.vault.getFileByPath(folder+'/Mixed.md'));
        const other=await app.vault.read(app.vault.getFileByPath(folder+'/Second.md'));
        return {note,other,baseKept:!!app.vault.getFileByPath(folder+'/Loose/Stand-alone.base'),
          styleKept:!!app.vault.getFileByPath(folder+'/Loose/Style.css'),
          canvasKept:!!app.vault.getFileByPath(folder+'/Loose/canvas-only.pdf'),
          uncheckedKept:!!app.vault.getFileByPath(folder+'/Loose/unused-1.pdf'),
          coverCopy:!!app.vault.getFileByPath(folder+'/Linked media/cover.png'),
          propertyCopy:!!app.vault.getFileByPath(folder+'/Linked media/property.pdf'),
          safeCopy:!!app.vault.getFileByPath(folder+'/Linked media/safe.pdf'),
          secondCopy:!!app.vault.getFileByPath(folder+'/Linked media/second.pdf'),
          remaining:['cover.png','property.pdf','safe.pdf','second.pdf','orphan.pdf'].filter(name=>app.vault.getFileByPath(folder+'/Loose/'+name))};
      },folder);
      assert(files.note.includes(`cover: "[[${folder}/Linked media/cover.png]]"`));
      assert(files.note.includes(`imported: "[[${folder}/Linked media/property.pdf]]"`));
      assert(files.note.includes(folder+'/Linked media/safe.pdf'));
      assert(files.other.includes(folder+'/Linked media/second.pdf'));
      assert(files.baseKept&&files.styleKept&&files.canvasKept&&files.uncheckedKept);
      assert(files.coverCopy&&files.propertyCopy&&files.safeCopy&&files.secondCopy);
      assert.deepEqual(files.remaining,[]);
      await dialog.getByRole('button',{name:'Schließen',exact:true}).press('Enter');
    }finally{
      await page.evaluate(value=>app.vault.setConfig('attachmentFolderPath',value),previous);
    }
  }finally{await browser.close();}
});

test('Folder cleanup moves an import and updates its relative links', {skip:!endpoint||!vault}, async()=>{
  assert((await stat(join(vault,'.synthetic-test-vault'))).isFile());
  const {chromium}=require('playwright');
  const browser=await chromium.connectOverCDP(endpoint);
  try{
    const page=browser.contexts()[0].pages().find(tab=>tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(()=>app.vault.adapter.basePath),vault);
    page.setDefaultTimeout(7500);
    const folder='Synthetic relative cleanup '+Date.now();
    const relative='Attachments/screenshot-'+Date.now()+'.jpg';
    const note=folder+'/FOTO-VIDEO/InOut Range und Timecode.md';
    const source=folder+'/IMPORT/'+relative;
    const destination=folder+'/FOTO-VIDEO/'+relative;
    const markdown=`[Bild](<${relative}>)\n\n![Bild](<${relative}>)\n`;
    const previous=await page.evaluate(async ({folder,source,note,markdown})=>{
      const last=app.vault.getConfig('attachmentFolderPath');
      app.vault.setConfig('attachmentFolderPath','./Attachments');
      for(const path of [folder,folder+'/IMPORT',folder+'/IMPORT/Attachments',folder+'/FOTO-VIDEO'])
        await app.vault.createFolder(path);
      await app.vault.createBinary(source,new Uint8Array([0xff,0xd8,0xff]).buffer);
      await app.vault.create(note,markdown);
      return last;
    },{folder,source,note,markdown});
    try{
      await page.waitForFunction(({note,relative,source})=>{
        const file=app.vault.getFileByPath(note);
        const cache=app.metadataCache.getFileCache(file);
        return cache?.links?.length&&cache?.embeds?.length&&app.metadataCache.getFirstLinkpathDest(relative,note)?.path===source;
      },{note,relative,source});
      await page.evaluate(folder=>{
        const module=app.plugins.plugins['pkm-suite'].getModule('visual-navigator');
        const {FolderCleanupModal}=module.constructor.__test;
        new FolderCleanupModal(app,module,folder+'/IMPORT/Attachments',false).open();
      },folder);
      const dialog=page.locator('.ovn-folder-cleanup-modal').filter({hasText:folder+'/IMPORT/Attachments'});
      await dialog.getByRole('checkbox',{name:/Verwendete Anhänge zusätzlich/}).press('Space');
      await dialog.getByText('Geplante neue Ablage (1 Anhänge)',{exact:true}).press('Enter');
      assert(await dialog.getByText(source+' → '+destination,{exact:true}).isVisible());
      await dialog.getByRole('button',{name:'Weiter zur Bestätigung …'}).press('Enter');
      await dialog.getByRole('button',{name:'Bereinigung jetzt ausführen',exact:true}).press('Enter');
      await dialog.getByText('Bereinigung abgeschlossen',{exact:true}).waitFor();
      const result=await page.evaluate(async ({note,relative,source})=>({
        text:await app.vault.read(app.vault.getFileByPath(note)),
        target:app.metadataCache.getFirstLinkpathDest('./'+relative,note)?.path,
        oldFileExists:!!app.vault.getFileByPath(source)
      }),{note,relative,source});
      assert.deepEqual(result,{text:markdown.replaceAll('<'+relative+'>' ,'<./'+relative+'>'),target:destination,oldFileExists:false});
      await dialog.getByRole('button',{name:'Schließen',exact:true}).press('Enter');
    }finally{
      await page.evaluate(value=>app.vault.setConfig('attachmentFolderPath',value),previous);
    }
  }finally{await browser.close();}
});
