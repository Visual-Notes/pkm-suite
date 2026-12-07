'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_OVERVIEW_TEST_VAULT;

test('Overview groups five desktop actions and keeps its section bars at the bottom during search', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    page.setDefaultTimeout(7500);
    await page.setViewportSize({width:1280,height:900});
    const prefix = 'Synthetic pane ' + Date.now();
    const previous = await page.evaluate(async prefix => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      if (!suite.getModule('event-calendar')) await suite.startModule('event-calendar');
      const overview = suite.getModule('vault-tree-navigator');
      const calendar = suite.getModule('event-calendar');
      const previous = {trash:app.vault.getConfig('trashOption'),section:overview.settings.sectionExpanded,
        active:overview.settings.sectionActive,pinned:overview.settings.pinnedExpanded,
        calendarEnabled:suite.storage.data.preferences.calendarEnabled,openMode:calendar.settings.openMode,
        collectionsOpen:overview.suiteCollectionsOpen(document),
        dockWidth:app.workspace.leftSplit.containerEl.getBoundingClientRect().width};
      suite.storage.data.preferences.calendarEnabled = true;
      calendar.settings.openMode = 'modal';
      calendar.suiteCalendarChanged();
      app.vault.setConfig('trashOption', 'local');
      await app.vault.create(prefix + ' single.md', '# Test');
      for (let i=0;i<34;i++) await app.vault.create(prefix + ' group ' + i + '.md', '# Test');
      await overview.activateView(true);
      overview.settings.sectionExpanded={pinned:false,folders:true,search:false,trash:false};
      overview.settings.sectionActive='folders';
      overview.forEachView(view=>{
        view.searchInput.value='';
        view.onSearchChanged(true);
        view.applySectionStates();
      });
      return previous;
    }, prefix);

    try {
      const root=page.locator('.vtn-root').first();
      await root.waitFor();
      const toolbar=root.locator('.vtn-title-buttons');
      const calendar=toolbar.getByRole('button',{name:'Kalender öffnen'});
      const buttons=toolbar.getByRole('button');
      assert.equal(await buttons.count(),5);
      assert(await buttons.nth(0).evaluate(button=>button.classList.contains('vtn-open-collections')));
      assert(await buttons.nth(1).evaluate(button=>Boolean(button.querySelector('svg.lucide-calendar-days'))));
      assert(await buttons.nth(2).evaluate(button=>button.classList.contains('vtn-category-manager-icon')));
      assert(await buttons.nth(4).evaluate(button=>button.classList.contains('vtn-overview-actions')));
      assert.equal(await root.locator('.vtn-calendar-section').count(),0);
      if(previous.collectionsOpen){
        await buttons.nth(0).click();
        await page.waitForFunction(()=>app.workspace.getLeavesOfType('visual-navigator-view').length===0);
      }
      const geometry=()=>root.evaluate(root=>{
        const bounds=root.getBoundingClientRect();
        const dock=root.closest('.mod-left-split');
        const items=[...root.querySelectorAll('.vtn-title-buttons button:not([hidden])')].map(button=>button.getBoundingClientRect());
        return {width:bounds.width,dockMin:parseFloat(getComputedStyle(dock).minWidth),
          insets:[items[0].left-bounds.left,bounds.right-items.at(-1).right],
          gaps:items.slice(1).map((rect,i)=>rect.left-items[i].right),
          heights:items.map(rect=>rect.height),widths:items.map(rect=>rect.width),tops:items.map(rect=>rect.top)};
      });
      await page.evaluate(()=>app.workspace.leftSplit.setSize(195));
      const narrow=await geometry();
      const buttonSide=narrow.widths[1];
      assert(narrow.dockMin>195 && narrow.width>=narrow.dockMin-1,JSON.stringify(narrow));
      assert(narrow.tops.every(top=>top===narrow.tops[0]),JSON.stringify(narrow));
      assert(narrow.heights.every(height=>height===buttonSide) && narrow.widths.every(width=>width===buttonSide),JSON.stringify(narrow));
      assert(narrow.insets.every(inset=>inset>=0) && Math.abs(narrow.insets[0]-narrow.insets[1])<1,JSON.stringify(narrow));
      await page.evaluate(()=>app.workspace.leftSplit.setSize(410));
      const wide=await geometry();
      assert(wide.gaps[0]>narrow.gaps[0],JSON.stringify({narrow,wide}));
      assert.deepEqual(wide.gaps.slice(1),narrow.gaps.slice(1));
      assert.deepEqual(wide.insets,narrow.insets);
      await calendar.press('Enter');
      await page.locator('.ec-calendar-modal').waitFor();
      await page.evaluate(()=>app.plugins.plugins['pkm-suite'].getModule('event-calendar').calendarModal.close());

      const explorer=root.locator('.vtn-folder-section-toggle');
      assert.equal(await explorer.getAttribute('aria-expanded'), 'true');
      assert.equal(await root.getByText(/\d+ Ordner · \d+ Notizen · \d+ Anhänge/).count(),0);
      await root.locator('.vn-vtn-section-info-trigger').press('Enter');
      const popover=page.locator('.vn-vtn-section-info-popup');
      await popover.waitFor();
      const divider=popover.locator('hr');
      assert(await divider.isVisible());
      assert.match(await divider.evaluate(line=>line.nextElementSibling.textContent), /\d+ Ordner · \d+ Notizen · \d+ Anhänge/);
      const spacing=await divider.evaluate(line=>{
        const style=getComputedStyle(line);
        return [style.marginTop, style.marginBottom, style.borderTopWidth].map(parseFloat);
      });
      assert(spacing.every(distance=>distance>0));
      await popover.press('Escape');

      const search=root.locator('.vtn-search');
      const results=root.locator('.vtn-result');
      let baseline;
      for(const [suffix, expected] of [['zero',0],['single',1],['group',34]]){
        await search.fill(prefix+' '+suffix);
        await page.waitForFunction(count=>{
          const root=document.querySelector('.vtn-root.is-searching');
          if(!root || root.querySelectorAll('.vtn-result').length!==count)return false;
          return count>0 || Boolean(root.querySelector('.vtn-results .vtn-empty'));
        },expected);
        assert.equal(await results.count(),expected);
        assert.equal(await explorer.getAttribute('aria-expanded'), 'false');
        const layout=await root.evaluate(root=>{
          const bounds=root.getBoundingClientRect();
          const bars=[...root.querySelectorAll(':scope > :is(.vtn-pinned-section,.vtn-folder-section,.vtn-trash-section):not([hidden])')]
            .map(el=>el.getBoundingClientRect());
          const scroll=root.querySelector('.vtn-search-scroll');
          return {tops:bars.map(rect=>rect.top), gaps:bars.slice(1).map((rect,i)=>rect.top-bars[i].bottom),
            bottomGap:bounds.bottom-bars.at(-1).bottom,scrollable:scroll.scrollHeight>scroll.clientHeight};
        });
        assert.equal(layout.tops.length,3);
        assert(Math.abs(layout.bottomGap)<1,JSON.stringify(layout));
        assert(layout.gaps.every(gap=>Math.abs(gap)<1),JSON.stringify(layout));
        if(baseline)assert.deepEqual(layout.tops,baseline);
        else baseline=layout.tops;
        if(expected===34)assert(layout.scrollable);
      }
      await search.press('Escape');
      assert.equal(await search.inputValue(),'');
      assert.equal(await explorer.getAttribute('aria-expanded'), 'true');
    } finally {
      await page.evaluate(async previous=>{
        const suite=app.plugins.plugins['pkm-suite'];
        const overview=suite.getModule('vault-tree-navigator');
        const calendar=suite.getModule('event-calendar');
        calendar.calendarModal?.close();
        calendar.settings.openMode=previous.openMode;
        suite.storage.data.preferences.calendarEnabled=previous.calendarEnabled;
        calendar.suiteCalendarChanged();
        if(previous.collectionsOpen && !overview.suiteCollectionsOpen(document))await suite.openCollectionsOnly(document);
        if(previous.dockWidth>0)app.workspace.leftSplit.setSize(previous.dockWidth);
        app.vault.setConfig('trashOption', previous.trash);
        overview.settings.sectionExpanded=previous.section;
        overview.settings.sectionActive=previous.active;
        overview.settings.pinnedExpanded=previous.pinned;
        overview.forEachView(view=>view.applySectionStates());
      },previous);
    }
  } finally { await browser.close(); }
});
