'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_LIST_TEST_VAULT;

test('Obsidian keeps repaired and new paragraphs inside their list items', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const original = [
      'Ordinary introduction', '', '6. First item', '', 'Detached paragraph', 'Wrapped line', '',
      '  Too little indentation', '', '7. Second item', '', '   Already correct', '',
      '10. Two digits', '', 'Another paragraph', '', '    - [ ] Nested task', '',
      '```md', '11. Code example', '', 'Example paragraph', '```', '',
      '- [ ] Separate task', '', 'Task paragraph', '', 'Ordinary conclusion', '',
    ].join('\n');
    await page.evaluate(async content => {
      const suite = app.plugins.plugins['pkm-suite'];
      await suite.collectionsStartup;
      suite.gettingStartedModal?.close();
      app.setting.close();
      app.workspace.detachLeavesOfType('visual-navigator-view');
      const file = await app.vault.create('Synthetic list paragraphs ' + Date.now() + '.md', content);
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
      app.workspace.setActiveLeaf(leaf, { focus: true });
      const last = leaf.view.editor.offsetToPos(content.indexOf('Ordinary conclusion'));
      leaf.view.editor.setSelection({ line: 2, ch: 0 }, last);
    }, original);

    const execute = id => page.evaluate(suffix => {
      const cmd = Object.keys(app.commands.commands).find(key => key.endsWith(':' + suffix));
      if (!cmd) throw new Error('Missing command ' + suffix);
      return app.commands.executeCommandById(cmd);
    }, id);
    assert.equal(await execute('indent-list-paragraphs'), true);
    const text = () => page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue());
    const expected = original.replace('\nDetached paragraph\nWrapped line', '\n   Detached paragraph\n   Wrapped line')
      .replace('\n  Too little indentation', '\n   Too little indentation')
      .replace('\nAnother paragraph', '\n    Another paragraph')
      .replace('\nTask paragraph', '\n  Task paragraph');
    assert.equal(await text(), expected);
    await execute('indent-list-paragraphs');
    assert.equal(await text(), expected);

    await page.evaluate(() => {
      const editor = app.workspace.activeLeaf.view.editor;
      const line = 11;
      editor.setCursor({ line, ch: editor.getLine(line).length });
    });
    assert.equal(await execute('insert-list-paragraph'), true);
    const editor = page.locator('.workspace-leaf.mod-active .cm-content').first();
    await editor.focus();
    await page.keyboard.insertText('New paragraph');
    assert.equal(await text(), expected.replace('   Already correct', '   Already correct\n\n   New paragraph'));

    await editor.press('Shift+Enter');
    await page.keyboard.insertText('Keyboard paragraph');
    assert.match(await text(), /New paragraph\n\n {3}Keyboard paragraph/);

    await page.evaluate(async () => {
      const leaf = app.workspace.activeLeaf;
      await leaf.view.save();
      const state = leaf.getViewState();
      await leaf.setViewState({ ...state, state: { ...state.state, mode: 'preview' } });
    });
    const visibleNote = page.locator('.markdown-preview-view:visible');
    for (const paragraph of ['Detached paragraph', 'Too little indentation', 'New paragraph', 'Keyboard paragraph', 'Another paragraph', 'Task paragraph']) {
      const element = visibleNote.locator('li > p').filter({ hasText: paragraph });
      await element.waitFor();
      assert.equal(await element.count(), 1);
    }
    await visibleNote.getByText('Ordinary conclusion', { exact: true }).waitFor();
    assert.equal(await visibleNote.locator('li').filter({ hasText: 'Ordinary conclusion' }).count(), 0);
  } finally {
    await browser.close();
  }
});

test('Shift+Enter aligns the first and wrapped rows of paragraphs in tabs and note dialogs', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 900, height: 1000 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const prose = 'Dies ist ein längerer Testtext für den Zeilenumbruch in der Liste. '.repeat(3).trimEnd();
    const first = 'Erster Listenpunkt. ' + prose;
    const after = 'Weiterer Absatz. ' + prose;
    const last = 'Nach zwei Leerzeilen. ' + prose;
    for (const modal of [false, true]) {
      await page.evaluate(async ({ first, modal }) => {
        const suite = app.plugins.plugins['pkm-suite'];
        await suite.collectionsStartup;
        const file = await app.vault.create('Synthetic list alignment ' + Date.now() + '.md',
          '1. ' + first + '\n2. Zweiter Listenpunkt.\n\nFreier Absatz.\n');
        if (modal) {
          const navigator = suite.getModule('visual-navigator');
          if (!navigator.openNoteInModal(file)) throw new Error('Could not open note dialog');
          await navigator.nativeEditorModal.mountTask;
          window.listAlignmentLeaf = navigator.nativeEditorModal.leaf;
        } else {
          window.listAlignmentLeaf = app.workspace.getLeaf(true);
        }
        const leaf = window.listAlignmentLeaf;
        await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
        leaf.view.editor.setCursor({ line: 0, ch: leaf.view.editor.getLine(0).length });
      }, { first, modal });
      const editor = page.locator(modal ? '.ovn-note-modal-container .cm-content:visible' : '.workspace-leaf.mod-active .cm-content').first();
      await editor.focus();
      await editor.press('Shift+Enter');
      await page.keyboard.insertText(after);
      await editor.press('Shift+Enter');
      await editor.press('Shift+Enter');
      await page.keyboard.insertText(last);

      const actual = await page.evaluate(() => window.listAlignmentLeaf.view.editor.getValue());
      assert.equal(actual, `1. ${first}\n\n   ${after}\n\n\n   ${last}\n2. Zweiter Listenpunkt.\n\nFreier Absatz.\n`);

      await page.waitForFunction(texts => {
        const cm = window.listAlignmentLeaf.view.editor.cm;
        const starts = texts.map(text => {
          const line = Array.from(cm.contentDOM.querySelectorAll('.cm-line')).find(row => row.textContent.includes(text));
          if (!line) return [];
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            if (!walker.currentNode.textContent.includes(text)) continue;
            const range = document.createRange();
            range.selectNodeContents(walker.currentNode);
            return Array.from(range.getClientRects(), rect => rect.left);
          }
          return [];
        });
        return starts.every(rows => rows.length > 1 && rows.every(x => Math.abs(x - starts[0][0]) < 0.8));
      }, ['Erster Listenpunkt.', 'Weiterer Absatz.', 'Nach zwei Leerzeilen.'], { timeout: 4000 });
      await editor.press('Enter');
      await page.keyboard.insertText('Eingefügter Listenpunkt.');
      const continued = await page.evaluate(() => window.listAlignmentLeaf.view.editor.getValue());
      assert.equal(continued, actual.replace('2. Zweiter Listenpunkt.',
        '2. Eingefügter Listenpunkt.\n3. Zweiter Listenpunkt.'));
      if (modal) await page.evaluate(() => app.plugins.plugins['pkm-suite'].getModule('visual-navigator').nativeEditorModal.close());
    }
  } finally {
    await browser.close();
  }
});

test('Enter continues bullets, nested tasks and numbered items with wider markers', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const fixtures = [
      ['* Text\n\n  Absatz\n', '* Text\n\n  Absatz\n* Neu\n'],
      ['- Liste\n  - [x] Aufgabe\n\n    Absatz\n- Außen\n', '- Liste\n  - [x] Aufgabe\n\n    Absatz\n  - [ ] Neu\n- Außen\n'],
      ['8. Text\n\n   Absatz\n9. Folgepunkt\n\n   Folgeabsatz\n10. Schluss\n',
       '8. Text\n\n   Absatz\n9. Neu\n10. Folgepunkt\n\n    Folgeabsatz\n11. Schluss\n']
    ];
    for (const [source, expected] of fixtures) {
      await page.evaluate(async content => {
        const file = await app.vault.create('Synthetic Enter continuation ' + Date.now() + '.md', content);
        const leaf = app.workspace.getLeaf(true);
        await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
        leaf.view.editor.setCursor(leaf.view.editor.offsetToPos(content.indexOf('Absatz') + 'Absatz'.length));
      }, source);
      await page.locator('.workspace-leaf.mod-active .cm-content').first().press('Enter');
      await page.keyboard.insertText('Neu');
      assert.equal(await page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue()), expected);
    }
  } finally {
    await browser.close();
  }
});

test('Enter continues the list at empty paragraphs and visible caret boundaries', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const fixtures = [
      { source: '1. Erster Punkt|\n2. Folgepunkt\n', shift: true, expected: '1. Erster Punkt\n\n2. Neu\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt|\n2. Folgepunkt\n', shift: true, typed: 'Absatz.', expected: '1. Erster Punkt\n\n   Absatz.\n2. Neu\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt\n\n   Absatz.|  \n2. Folgepunkt\n', expected: '1. Erster Punkt\n\n   Absatz.\n2. Neu\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt\n\n   **Absatz.|**\n2. Folgepunkt\n', expected: '1. Erster Punkt\n\n   **Absatz.**\n2. Neu\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt\n\n   Absatz.| Rest\n2. Folgepunkt\n', expected: '1. Erster Punkt\n\n   Absatz.\n2. NeuRest\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt\n\n   Absatz\nüber mehrere Zeilen.|\n2. Folgepunkt\n', expected: '1. Erster Punkt\n\n   Absatz\nüber mehrere Zeilen.\n2. Neu\n3. Folgepunkt\n' },
      { source: '1. Erster Punkt\n\nFreier Absatz.|\n', expected: '1. Erster Punkt\n\nFreier Absatz.\nNeu\n' }
    ];
    for (const { source, shift, typed, expected } of fixtures) {
      await page.evaluate(async ({ content, cursor }) => {
        const file = await app.vault.create('Synthetic Enter caret ' + Date.now() + '.md', content);
        const leaf = app.workspace.getLeaf(true);
        await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
        leaf.view.editor.setCursor(leaf.view.editor.offsetToPos(cursor));
      }, { content: source.replace('|', ''), cursor: source.indexOf('|') });
      const editor = page.locator('.workspace-leaf.mod-active .cm-content').first();
      if (shift) await editor.press('Shift+Enter');
      if (typed) await page.keyboard.type(typed);
      await editor.press('Enter');
      await page.keyboard.type('Neu');
      assert.equal(await page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue()), expected, source);
    }
  } finally {
    await browser.close();
  }
});

test('The editor context menu formats selected text in place', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    await page.evaluate(async () => {
      const note = await app.vault.create('Synthetic list menu ' + Date.now() + '.md',
        'Vorspann\n\nMarkierter Text mit **Fett**.\nZweite Zeile\n\nNachspann\n');
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({ type: 'markdown', state: { file: note.path, mode: 'source', source: false }, active: true });
      const editor = leaf.view.editor;
      editor.focus();
      editor.setSelection({ line: 2, ch: 0 }, { line: 4, ch: 0 });
    });
    const row = page.locator('.workspace-leaf.mod-active .cm-line').filter({ hasText: 'Markierter Text' });
    await row.click({ button: 'right', position: { x: 60, y: 8 } });
    const menu = page.locator('.menu:visible');
    await menu.getByText('Als Aufzählung formatieren', { exact: true }).waitFor({ timeout: 4000 });
    await menu.getByText('Als Aufgabenliste formatieren', { exact: true }).waitFor({ timeout: 4000 });
    await menu.getByText('Als nummerierte Liste formatieren', { exact: true }).click();
    assert.equal(await page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue()),
      'Vorspann\n\n1. Markierter Text mit **Fett**.\n2. Zweite Zeile\n\nNachspann\n');
  } finally {
    await browser.close();
  }
});

test('Two Enter presses end a list before a new list or a plain paragraph', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const cases = [
      { first: '1. Erster Punkt', next: '1. Neue Liste', tag: 'ol' },
      { first: '1. Erster Punkt', paragraph: true, next: '1. Neue Liste', tag: 'ol' },
      { first: '- Erster Punkt', next: '- Neue Liste', tag: 'ul' },
      { first: '- [x] Erste Aufgabe', next: '- [ ] Neue Aufgabe', tag: 'ul' },
      { first: '1. Erster Punkt', paragraph: true, next: 'Freier Text', tag: 'ol' }
    ];
    for (const { first, paragraph, next, tag } of cases) {
      await page.evaluate(async content => {
        const file = await app.vault.create('Synthetic list finish ' + Date.now() + '.md', content + '\n');
        const leaf = app.workspace.getLeaf(true);
        await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
        leaf.view.editor.setCursor({ line: 0, ch: content.length });
      }, first);
      const editor = page.locator('.workspace-leaf.mod-active .cm-content').first();
      if (paragraph) {
        await editor.press('Shift+Enter');
        await page.keyboard.type('Zugehöriger Absatz.');
      }
      await editor.press('Enter');
      await editor.press('Enter');
      await page.keyboard.type(next);
      const source = await page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue());
      assert.equal(source, `${first}${paragraph ? '\n\n   Zugehöriger Absatz.' : ''}\n\n<!-- -->\n${next}\n`);
      const separator = editor.locator('.lms-list-separator');
      assert.equal(await separator.evaluate(node => getComputedStyle(node).visibility), 'hidden');

      await page.evaluate(async () => {
        const leaf = app.workspace.activeLeaf;
        await leaf.view.save();
        const state = leaf.getViewState();
        await leaf.setViewState({ ...state, state: { ...state.state, mode: 'preview' } });
      });
      const lists = page.locator(`.markdown-preview-view:visible .el-${tag} > ${tag}`);
      const startsNewList = next !== 'Freier Text';
      await lists.nth(startsNewList ? 1 : 0).waitFor();
      assert.equal(await lists.count(), startsNewList ? 2 : 1);
      if (tag === 'ol' && startsNewList) assert.equal(await lists.nth(1).evaluate(list => list.start), 1);
      if (!startsNewList) await page.locator('.markdown-preview-view:visible .el-p > p').getByText(next, { exact: true }).waitFor();
    }
  } finally {
    await browser.close();
  }
});

test('Live Preview hides and protects the list separator while source mode can edit it', {
  skip: !endpoint || !vault,
  timeout: 30_000,
}, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
    await page.setViewportSize({ width: 1100, height: 900 });
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    const original = '1. Erste Liste\n\n<!-- -->\n1. Zweite Liste\n';
    await page.evaluate(async content => {
      const file = await app.vault.create('Synthetic list protection ' + Date.now() + '.md', content);
      const leaf = app.workspace.getLeaf(true);
      await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false }, active: true });
      leaf.view.editor.focus();
    }, original);

    const editor = page.locator('.workspace-leaf.mod-active .cm-content').first();
    const separator = editor.locator('.lms-list-separator');
    const text = () => page.evaluate(() => app.workspace.activeLeaf.view.editor.getValue());
    const cursor = (line, ch) => page.evaluate(pos => app.workspace.activeLeaf.view.editor.setCursor(pos), { line, ch });
    await cursor(2, 4);
    assert.equal(await separator.evaluate(node => getComputedStyle(node).visibility), 'hidden');
    await page.keyboard.type('X');
    await editor.press('Backspace');
    assert.equal(await text(), original);

    await cursor(3, 0);
    await editor.press('ArrowLeft');
    assert.notEqual(await page.evaluate(() => app.workspace.activeLeaf.view.editor.getCursor().line), 2);
    await cursor(3, 0);
    await editor.press('Backspace');
    await cursor(1, 0);
    await editor.press('Delete');
    await editor.press('Backspace');
    assert.equal(await text(), original);

    await cursor(1, 0);
    await page.keyboard.type('Zusatz');
    const withText = original.replace('Erste Liste\n\n', 'Erste Liste\nZusatz\n\n');
    assert.equal(await text(), withText);

    await editor.press('Control+a');
    await editor.press('Backspace');
    assert.equal((await text()).trim(), '');
    await editor.press('Control+z');
    assert.equal(await text(), withText);

    await page.evaluate(async () => {
      const leaf = app.workspace.activeLeaf;
      const state = leaf.getViewState();
      await leaf.setViewState({ ...state, state: { ...state.state, source: true } });
    });
    await cursor(3, 4);
    assert.equal(await separator.evaluate(node => getComputedStyle(node).visibility), 'visible');
    await page.keyboard.type('X');
    assert.equal(await text(), withText.replace('<!-- -->', '<!--X -->'));
  } finally {
    await browser.close();
  }
});
