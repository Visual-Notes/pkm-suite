'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_CALENDAR_TEST_VAULT;

test('Month, week and day colors, calendar settings and event notes in Obsidian', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const context = browser.contexts()[0];
    const page = context.pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({width:1280,height:900});
    page.setDefaultTimeout(7000);
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    const suffix = Date.now();
    const [plain, green, created] = ['Plain', 'Green', 'New'].map(name => name + ' ' + suffix);

    await page.evaluate(async ({ plain, green, suffix }) => {
      const suite = app.plugins.plugins['pkm-suite'];
      if (suite.failure) throw Error(suite.failure);
      suite.gettingStartedModal?.close();
      if (!suite.getModule('event-calendar')) await suite.setCalendar(true);
      const module = suite.getModule('event-calendar');
      module.settings.folder = 'Synthetic calendar ' + suffix;
      module.settings.monthEventColor = '';
      module.calendarModal?.close();
      const now = new Date();
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map(value => String(value).padStart(2, '0')).join('-');
      const folder = await module.ensureFolder();
      for (const [title, extra] of [[plain, ''], [green, 'calendar_color: green\n']]) {
        await app.vault.create(folder + '/' + title + '.md',
          `---\ncalendar: event\ntitle: "${title}"\nstart: "${date}T12:00"\nend: "${date}T13:00"\nall_day: false\n${extra}---\n\nOriginal body\n`);
      }
      module.settings.initialView = 'dayGridMonth';
      app.setting.open();
      app.setting.openTabById('pkm-suite');
    }, { plain, green, suffix });

    const settings = context.pages().find(tab => tab !== page && tab.url() === 'about:blank') || page;
    await settings.setViewportSize({width:1280,height:900});
    settings.setDefaultTimeout(7000);
    await settings.locator('.pkm-suite-settings-content').waitFor();
    await settings.getByRole('button', { name: 'Kalender', exact: true }).click();
    const field = settings.getByLabel('Grundfarbe für Termine', { exact: true });
    assert.equal(await field.getAttribute('placeholder'), 'Automatisch');
    const picker = settings.getByLabel('Termin-Grundfarbe wählen', { exact: true });
    assert.match(await picker.inputValue(), /^#[0-9a-f]{6}$/i);
    await picker.fill('#bddbec');
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].storage.readModule('event-calendar')?.monthEventColor === '#bddbec');
    assert.equal(await field.inputValue(), '#bddbec');
    await field.fill('#e5f3ff');
    await field.press('Enter');
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].storage.readModule('event-calendar')?.monthEventColor === '#e5f3ff');
    assert.equal(await picker.inputValue(), '#e5f3ff');
    await field.fill('#ff00');
    await field.press('Enter');
    assert.equal(await field.inputValue(), '#e5f3ff');
    await page.evaluate(async () => {
      app.setting.close();
      await app.plugins.plugins['pkm-suite'].getModule('event-calendar').openCalendarModal();
    });

    const monthEvent = title => page.locator('.tk-month-event').filter({ hasText: title });
    const color = el => el.evaluate(node => getComputedStyle(node).backgroundColor);
    await monthEvent(plain).waitFor();
    await page.waitForFunction(() => document.querySelector('.tk-calendar')?.style.getPropertyValue('--tk-month-event-custom') === '#e5f3ff');
    assert.equal(await color(monthEvent(plain)), 'rgb(229, 243, 255)');
    assert.notEqual(await color(monthEvent(green)), await color(monthEvent(plain)));
    const greenTint = await color(monthEvent(green));
    const weekEvent = title => page.locator('.tk-week-event').filter({ hasText: title });
    await page.locator('button[data-view="timeGridWeek"]').click();
    await weekEvent(plain).waitFor();
    assert.equal(await color(weekEvent(plain)), 'rgb(229, 243, 255)');
    assert.equal(await color(weekEvent(green)), greenTint);
    await page.locator('button[data-view="timeGridDay"]').click();
    const dayEvent = title => page.locator('.tk-event').filter({ hasText: title });
    await dayEvent(plain).waitFor();
    assert.equal(await color(dayEvent(plain)), 'rgb(229, 243, 255)');
    assert.equal(await color(dayEvent(green)), greenTint);
    await page.locator('button[data-view="dayGridMonth"]').click();
    await monthEvent(plain).waitFor();

    const today = page.locator('.tk-calendar [role=cell].tk-today-day').first();
    assert.equal(await today.evaluate(node => getComputedStyle(node).outlineWidth), '1px');

    await monthEvent(green).click();
    await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
    const palette = page.getByRole('group', { name: 'Terminfarbe' });
    assert(await palette.getByRole('radio', { name: 'Grün', exact: true }).isChecked());
    await palette.getByRole('radio', { name: 'Standard', exact: true }).check();
    await page.getByRole('button', { name: 'Speichern', exact: true }).click();
    await palette.waitFor({ state: 'detached' });
    await page.waitForFunction(title => [...document.querySelectorAll('.tk-month-event')]
      .some(el => el.textContent.includes(title) && !el.classList.contains('tk-event-color-green')), green);
    const changed = await page.evaluate(title => app.vault.read(app.vault.getMarkdownFiles().find(file => file.basename === title)), green);
    assert.doesNotMatch(changed, /^calendar_color:/m);
    assert.match(changed, /Original body/);
    assert.equal(await color(monthEvent(green)), 'rgb(229, 243, 255)');

    await page.evaluate(() => app.plugins.plugins['pkm-suite'].getModule('event-calendar').noteModal?.close());
    const upload = page.locator('.ec-event-edit-modal input[type=file]');
    const attach = page.getByRole('button', { name: 'Bild oder PDF einfügen', exact: true });
    const asset = name => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.0\nSynthetic') });
    const noteTitle = page.getByLabel('Titel', { exact: true });
    await page.evaluate(() => app.vault.setConfig('attachmentFolderPath', './Test Media'));
    await page.locator('.tk-add').click();
    await noteTitle.fill('Discard ' + suffix);
    const gaps = await page.locator('.tk-event-desktop').evaluate(form => {
      const body = form.querySelector('.pkm-dialog-body') || form;
      const blocks = [...body.children].filter(el=>el.matches('.tk-field,.tk-event-dates,.tk-checkbox,.tk-event-colors,.tk-attach-row'));
      return blocks.slice(1).map((block,index) => block.getBoundingClientRect().top-blocks[index].getBoundingClientRect().bottom);
    });
    assert.equal(gaps.length,5);
    assert(gaps.every(gap=>gap>=18),JSON.stringify(gaps));
    assert.deepEqual(await palette.locator('.tk-event-color-swatch').first().evaluate(el=>[el.offsetWidth,getComputedStyle(el).borderRadius]),[42,'50%']);
    assert.equal(await page.getByRole('button',{name:'Löschen',exact:true}).count(),0);
    assert(await attach.isEnabled());
    await upload.setInputFiles(asset('discard-' + suffix + '.pdf'));
    await page.getByRole('button', { name: 'Abbrechen', exact: true }).click();
    assert.equal(await page.evaluate(title => app.vault.getFiles().some(file => file.path.includes(title)), 'discard-' + suffix), false);

    await page.locator('.tk-add').click();
    const recoveryTitle='Retry '+suffix;
    await noteTitle.fill(recoveryTitle);
    await upload.setInputFiles([asset('retry-first-'+suffix+'.pdf'),asset('retry-second-'+suffix+'.pdf')]);
    await page.evaluate(suffix=>{
      const vault=app.vault, createBinary=vault.createBinary;
      vault.createBinary=async function(path,...args){
        if(path.endsWith('retry-second-'+suffix+'.pdf')){
          vault.createBinary=createBinary;
          throw Error('Synthetic attachment write error');
        }
        return createBinary.call(this,path,...args);
      };
    },suffix);
    await page.getByRole('button',{name:'Speichern',exact:true}).click();
    await page.locator('.ec-event-edit-modal .tk-form-status').filter({hasText:'Synthetic attachment write error'}).waitFor();
    assert.equal(await page.evaluate(title=>app.vault.getFiles().some(file=>file.basename===title||file.name.startsWith('retry-first-'+title.slice(6))),recoveryTitle),false);
    await page.getByRole('button',{name:'Speichern',exact:true}).click();
    await palette.waitFor({state:'detached'});
    assert(await page.evaluate(title=>app.vault.getMarkdownFiles().some(file=>file.basename===title),recoveryTitle));

    await page.locator('.tk-add').click();
    await upload.setInputFiles([asset('included-' + suffix + '.pdf'), asset('retained-' + suffix + '.pdf'), asset('removed-' + suffix + '.pdf')]);
    await page.getByRole('button', { name: 'Anhang removed-' + suffix + '.pdf entfernen' }).click();
    await noteTitle.fill(created);
    const purple = palette.getByRole('radio', { name: 'Violett', exact: true });
    await purple.check();
    await page.getByRole('button', { name: 'Speichern', exact: true }).click();
    await palette.waitFor({ state: 'detached' });
    const result = await page.evaluate(async ({title,suffix})=>{
      const note=app.vault.getMarkdownFiles().find(file=>file.basename===title);
      return {
        content:await app.vault.read(note),
        included:!!app.vault.getAbstractFileByPath(note.parent.path+'/Test Media/included-'+suffix+'.pdf'),
        removed:app.vault.getFiles().some(file=>file.name==='removed-'+suffix+'.pdf')
      };
    },{title:created,suffix});
    assert.match(result.content, /^calendar_color: "?purple"?$/m);
    assert.match(result.content, /^!.*included-\d+\.pdf/m);
    assert.equal(result.included,true);
    assert.equal(result.removed,false);
    const assetPaths = await page.evaluate(async ({title,suffix})=>{
      const note=app.vault.getMarkdownFiles().find(file=>file.basename===title);
      const parent=note.parent.path+'/Test Media/';
      const retained=parent+'retained-'+suffix+'.pdf';
      await app.vault.create('Synthetic canvas '+suffix+'.canvas',JSON.stringify({nodes:[
        {id:'sample',type:'file',file:retained,x:0,y:0,width:200,height:200}
      ],edges:[]}));
      return {included:parent+'included-'+suffix+'.pdf',retained};
    },{title:created,suffix});
    await monthEvent(created).click();
    await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
    const deleteEvent=page.getByRole('button',{name:'Löschen',exact:true});
    await deleteEvent.click();
    const confirmation=page.locator('.ovn-notes-trash-modal');
    const confirmTrash=confirmation.getByRole('button',{name:'In den Papierkorb',exact:true});
    await confirmation.getByText('Der Termin kann erst gelöscht werden', {exact:false}).waitFor();
    assert(await confirmTrash.isDisabled());
    assert.equal(await confirmation.getByRole('checkbox').count(),0);
    await confirmation.getByRole('button',{name:'Abbrechen',exact:true}).click();
    assert(await deleteEvent.isVisible());
    assert(await page.evaluate(title=>app.vault.getMarkdownFiles().some(file=>file.basename===title),created));

    const removeCanvas=()=>page.evaluate(suffix=>app.vault.trash(app.vault.getAbstractFileByPath('Synthetic canvas '+suffix+'.canvas'),false),suffix);
    await removeCanvas();
    await deleteEvent.click();
    await confirmTrash.click({trial:true});
    await page.evaluate(async ({path,suffix})=>{
      await app.vault.create('Synthetic canvas '+suffix+'.canvas',
        JSON.stringify({nodes:[{id:'sample',type:'file',file:path,x:0,y:0,width:200,height:200}],edges:[]}));
    },{path:assetPaths.retained,suffix});
    await confirmTrash.click();
    await confirmation.getByText('Die Anhänge oder ihre Verknüpfungen haben sich geändert.',{exact:false}).waitFor();
    assert(await page.evaluate(title=>app.vault.getMarkdownFiles().some(file=>file.basename===title),created));
    await confirmation.getByRole('button',{name:'Schließen',exact:true}).click();
    await removeCanvas();

    const protectedFolder=assetPaths.included.slice(0,assetPaths.included.lastIndexOf('/'));
    await page.evaluate(path=>app.plugins.plugins['pkm-suite'].folderProtection.setMode(path,'warn'),protectedFolder);
    await deleteEvent.click();
    await confirmTrash.click();
    const guardDialog=page.locator('.modal').filter({hasText:'Du löschst Inhalte aus dem geschützten Ordner'});
    await guardDialog.getByRole('button',{name:'Abbrechen',exact:true}).click();
    assert(await page.evaluate(title=>app.vault.getMarkdownFiles().some(file=>file.basename===title),created));
    await confirmation.getByRole('button',{name:'Schließen',exact:true}).click();

    await deleteEvent.click();
    await confirmTrash.click();
    await guardDialog.getByRole('button',{name:'Trotzdem löschen',exact:true}).click();
    await monthEvent(created).waitFor({state:'detached'});
    await page.waitForFunction(paths=>Object.values(paths).every(path=>!app.vault.getAbstractFileByPath(path)),assetPaths);
    const allInTrash=await page.evaluate(async paths=>{
      const {files}=await app.vault.adapter.list('.trash');
      return Object.values(paths).every(path=>files.some(file=>file.endsWith('/'+path.split('/').pop())));
    },assetPaths);
    assert.equal(allInTrash,true);
    await page.evaluate(path=>app.plugins.plugins['pkm-suite'].folderProtection.setMode(path,null),protectedFolder);
    await page.evaluate(() => {
      const suite = app.plugins.plugins['pkm-suite'];
      suite.getModule('event-calendar').calendarModal?.close();
      app.setting.open();
      app.setting.openTabById('pkm-suite');
      suite.settingPage.section = 'event-calendar';
      suite.settingPage.display();
    });
    const reopenedSettings = context.pages().find(tab => tab !== page && tab.url() === 'about:blank') || page;
    await reopenedSettings.setViewportSize({width:1280,height:900});
    const reset = reopenedSettings.getByLabel('Grundfarbe für Termine', { exact: true });
    assert.equal(await reset.inputValue(), '#e5f3ff');
    await reopenedSettings.getByLabel('Automatische Terminfarbe wiederherstellen', { exact: true }).click();
    await page.waitForFunction(() => app.plugins.plugins['pkm-suite'].storage.readModule('event-calendar')?.monthEventColor === '');
    assert.equal(await reset.inputValue(), '');
    await page.evaluate(async () => {
      app.setting.close();
      await app.plugins.plugins['pkm-suite'].getModule('event-calendar').openCalendarModal();
    });
    await page.waitForFunction(() => document.querySelector('.tk-calendar')?.style.getPropertyValue('--tk-month-event-custom') === '');
    assert.match(await color(monthEvent(plain)), /^color\(srgb /);

  } finally {
    await browser.close();
  }
});
