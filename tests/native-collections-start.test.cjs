'use strict';

const assert = require('node:assert/strict');
const { stat, copyFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_COLLECTIONS_TEST_VAULT;
const assets = process.env.PKM_COLLECTIONS_UPDATE_ASSETS;
const version = require('../manifest.json').version;

test(assets ? 'Collections opens after upgrading an existing vault' : 'Collections opens on first installation',
  { skip: !endpoint || !vault }, async () => {
    assert((await stat(join(vault,'.synthetic-test-vault'))).isFile());
    const {chromium}=require('playwright');
    const browser=await chromium.connectOverCDP(endpoint);
    try {
      const page=browser.contexts()[0].pages().find(tab=>tab.url().startsWith('app://obsidian.md/index'));
      page.setDefaultTimeout(7500);
      assert.equal(await page.evaluate(()=>app.vault.adapter.basePath),vault);
      assert.match(await page.title(),/Obsidian 1\.15\.1/);
      const trust=page.getByRole('button',{name:'Dem Ersteller vertrauen und Erweiterungen aktivieren'});
      if(await trust.count())await trust.click();
      await page.waitForFunction(()=>app.plugins.plugins['pkm-suite']?.getModule('visual-navigator'));
      let notePath;
      if(assets){
        notePath='Synthetic upgrade note '+Date.now()+'.md';
        await page.evaluate(async ({version,notePath})=>{
          const suite=app.plugins.plugins['pkm-suite'];
          if(suite.manifest.version===version)throw Error('Upgrade fixture requires the prior plugin version');
          suite.gettingStartedModal?.close();
          suite.getModule('event-calendar')?.calendarModal?.close();
          app.setting.close();
          const note=await app.vault.create(notePath,'# Synthetic upgrade test');
          await app.workspace.getLeaf('tab').openFile(note);
          app.workspace.detachLeavesOfType('visual-navigator-view');
          await app.plugins.unloadPlugin('pkm-suite');
          await suite.cleanupPromise;
        },{version,notePath});
        for(const file of ['main.js','manifest.json','styles.css']){
          await copyFile(join(assets,file),join(vault,'.obsidian/plugins/pkm-suite',file));
        }
        await page.evaluate(async()=>{
          await app.plugins.loadManifests();
          await app.plugins.loadPlugin('pkm-suite');
        });
      }
      await page.waitForFunction(version=>{
        const suite=app.plugins.plugins['pkm-suite'];
        return suite?.manifest.version===version && suite.collectionsIntroduced?.();
      },version);
      assert.equal(await page.evaluate(()=>app.loadLocalStorage('pkm-suite-collections-introduced-version')),version);
      const contents=page.locator('.workspace-leaf-content[data-type="visual-navigator-view"]:visible');
      await contents.waitFor();
      assert.equal(await contents.count(),1);
      const button=page.getByRole('button',{name:'Sammlungen',exact:true});
      await button.waitFor();
      const bounds=await button.evaluate(el=>({
        left:el.getBoundingClientRect().left,
        rowLeft:el.parentElement.getBoundingClientRect().left,
        otherLeft:el.nextElementSibling.getBoundingClientRect().left,
        right:el.getBoundingClientRect().right,
        hidden:el.querySelector('.vtn-open-collections-label').hidden,
        open:el.getAttribute('aria-expanded')
      }));
      assert(Math.abs(bounds.left-bounds.rowLeft)<1,JSON.stringify(bounds));
      assert(bounds.otherLeft>=bounds.right);
      assert.equal(bounds.hidden,true);
      assert.equal(bounds.open,'true');
      if(notePath){
        assert(await page.evaluate(path=>app.workspace.getLeavesOfType('markdown').some(leaf=>leaf.view.file?.path===path),notePath));
      }

      // Without a successful opening, the accessible button also retains a visible label.
      await page.evaluate(async()=>{
        const suite=app.plugins.plugins['pkm-suite'];
        const navigator=suite.getModule('visual-navigator');
        suite.gettingStartedModal?.close();
        app.workspace.detachLeavesOfType('visual-navigator-view');
        suite.collectionsIntroducedVersion=undefined;
        app.saveLocalStorage('pkm-suite-collections-introduced-version','1.0.0');
        const activate=navigator.activateView;
        navigator.activateView=async()=>undefined;
        try{await suite.showCollectionsAfterInstall();}
        finally{navigator.activateView=activate;}
        app.workspace.trigger('pkm-suite:collections-introduced');
      });
      assert(await button.locator('.vtn-open-collections-label').isVisible());
      assert.equal(await button.getAttribute('aria-expanded'),'false');
      await page.evaluate(async()=>{
        const suite=app.plugins.plugins['pkm-suite'];
        await suite.showCollectionsAfterInstall();
        app.workspace.detachLeavesOfType('visual-navigator-view');
        await suite.showCollectionsAfterInstall();
      });
      assert.equal(await contents.count(),0);
    } finally {
      await browser.close();
    }
  });
