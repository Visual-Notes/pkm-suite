'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_HEADING_TEST_VAULT;

test('Obsidian removes only full-heading bold in local editor transactions', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    assert.match(await page.title(), /Obsidian 1\.15\.1/);
    const original = '# **Alt**\n\n';
    await page.evaluate(async content => {
      app.plugins.plugins['pkm-suite'].gettingStartedModal?.close();
      const file = await app.vault.create('Synthetic headings ' + Date.now() + '.md', content);
      const leaf = app.workspace.getLeaf(true);
      await leaf.openFile(file);
      window.syntheticHeadingEditor = leaf.view.editor.cm;
    }, original);

    const editor = page.locator('.workspace-leaf.mod-active .cm-content').first();
    await editor.focus();
    await page.evaluate(() => {
      const cm = window.syntheticHeadingEditor;
      const at = cm.state.doc.length;
      cm.dispatch({ selection: { anchor: at } });
    });
    const text = () => page.evaluate(() => window.syntheticHeadingEditor.state.doc.toString());
    const pasted = [
      '## **Titel** ##', '## ***Kursiv***', '## **Einzelne** Wörter und **Stellen**',
      '**Normaler Absatz**', '\x60\x60\x60md', '# **Code**', '\x60\x60\x60', '<!--', '# **Kommentar**', '-->',
      '', '**Unterstrichene Überschrift**', '===', '', '',
    ].join('\n');
    await editor.evaluate((el, markdown) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', markdown);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, pasted);
    const expected = pasted.replace('**Titel**', 'Titel').replace('***Kursiv***', '*Kursiv*')
      .replace('**Unterstrichene Überschrift**', 'Unterstrichene Überschrift');
    await page.waitForFunction(value => window.syntheticHeadingEditor.state.doc.toString().includes(value), 'Normaler Absatz');
    assert.equal((await text()).trimEnd(), (original + expected).replace('Absatz**\n', 'Absatz**\n\n').replace('\x60\x60\x60\n<!--', '\x60\x60\x60\n\n<!--').trimEnd());

    await editor.press('Control+End');
    await editor.press('Enter');
    await page.keyboard.insertText('## **Getippt**');
    assert((await text()).includes('## Getippt'));

    await editor.press('Control+End');
    await editor.press('Enter');
    await editor.evaluate(el => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/html', '<h2><strong>HTML Titel</strong></h2><p><strong>HTML Absatz</strong></p>');
      clipboardData.setData('text/plain', 'HTML Titel\nHTML Absatz');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => window.syntheticHeadingEditor.state.doc.toString().includes('HTML Absatz'));
    assert.match(await text(), /## HTML Titel\s+\*\*HTML Absatz\*\*/);
    await editor.press('Control+End');
    await editor.press('Enter');
    await page.keyboard.insertText('## Tastatur');
    await page.evaluate(() => {
      const cm = window.syntheticHeadingEditor;
      const line = cm.state.doc.lineAt(cm.state.doc.toString().lastIndexOf('## Tastatur'));
      cm.dispatch({ selection: { anchor: line.from + 3, head: line.to } });
    });
    await editor.press('Control+b');
    assert.match(await text(), /\n## Tastatur(?:\n|$)/);
    await page.evaluate(() => {
      const cm = window.syntheticHeadingEditor;
      const line = cm.state.doc.lineAt(cm.state.doc.toString().lastIndexOf('## Tastatur'));
      cm.dispatch({ selection: { anchor: line.from + 3, head: line.from + 7 } });
    });
    await editor.press('Control+b');
    assert.match(await text(), /## \*\*Tast\*\*atur/);

    await page.evaluate(async () => {
      const leaf = app.workspace.activeLeaf;
      const state = leaf.getViewState();
      await leaf.setViewState({ ...state, state: { ...state.state, source: true } });
      window.syntheticHeadingEditor = leaf.view.editor.cm;
    });
    await editor.press('Control+End');
    await editor.press('Enter');
    await page.keyboard.insertText('## **Quellmodus**');
    assert((await text()).includes('## Quellmodus'));
    await editor.press('Control+z');
    assert(!(await text()).includes('Quellmodus'));


  } finally {
    await browser.close();
  }
});
