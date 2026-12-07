'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_CALENDAR_TEST_VAULT;

test('The desktop calendar counts events in the selected month, week or day', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    page.setDefaultTimeout(7500);
    const folder = 'Synthetic calendar count ' + Date.now();
    const previous = await page.evaluate(async folder => {
      const suite = app.plugins.plugins['pkm-suite'];
      app.setting.close();
      suite.gettingStartedModal?.close();
      if (!suite.getModule('event-calendar')) await suite.startModule('event-calendar');
      const plugin = suite.getModule('event-calendar');
      plugin.calendarModal?.close();
      const previous = {folder:plugin.settings.folder,initialView:plugin.settings.initialView};
      plugin.settings.folder = folder;
      plugin.settings.initialView = 'dayGridMonth';
      await plugin.ensureFolder();
      const dates = [
        ['Previous month','2027-04-30','2027-04-30'],
        ['Month boundary','2027-04-30','2027-05-01'],
        ['Ends at midnight','2027-05-11T18:00','2027-05-12T00:00'],
        ['Overnight','2027-05-11T23:00','2027-05-12T01:00'],
        ['All day','2027-05-12','2027-05-12'],
        ['Timed','2027-05-12T12:00','2027-05-12T13:00'],
        ['Sunday','2027-05-16','2027-05-16'],
        ['Next week','2027-05-18','2027-05-18'],
        ['Later in May','2027-05-25','2027-05-25'],
        ['Next month','2027-06-01','2027-06-01']
      ];
      for (const [title,start,end] of dates) {
        await app.vault.create(folder + '/' + title + '.md',
          `---\ncalendar: event\ntitle: "${title}"\nstart: "${start}"\nend: "${end}"\nall_day: ${start.length === 10}\n---\n`);
      }
      await plugin.openCalendarModal();
      plugin.calendarModal.panel.calendar.gotoDate('2027-05-12');
      return previous;
    }, folder);

    try {
      const dialog = page.locator('.ec-calendar-modal');
      const count = text => dialog.locator('.tk-status').getByText(text, {exact:true}).waitFor();
      await count('8 Termine');
      await dialog.locator('.tk-nav-next').press('Enter');
      await count('1 Termin');
      await dialog.locator('.tk-nav-prev').press('Enter');
      await count('8 Termine');

      await page.evaluate(() => app.plugins.plugins['pkm-suite'].getModule('event-calendar')
        .calendarModal.panel.calendar.gotoDate('2027-05-12'));
      await dialog.locator('button[data-view="timeGridWeek"]').press('Enter');
      await count('5 Termine');
      await dialog.locator('button[data-view="timeGridDay"]').press('Enter');
      await count('3 Termine');
      await dialog.locator('.tk-nav-next').press('Enter');
      await count('0 Termine');

      await page.evaluate(async folder => {
        await app.vault.create(folder + '/Added.md',
          '---\ncalendar: event\ntitle: Added\nstart: "2027-05-13"\nend: "2027-05-13"\nall_day: true\n---\n');
      }, folder);
      await count('1 Termin');
      assert(await dialog.locator('.tk-event-label').getByText('Added', {exact:true}).isVisible());
    } finally {
      await page.evaluate(previous => {
        const plugin = app.plugins.plugins['pkm-suite'].getModule('event-calendar');
        plugin.calendarModal?.close();
        Object.assign(plugin.settings, previous);
      }, previous);
    }
  } finally { await browser.close(); }
});
