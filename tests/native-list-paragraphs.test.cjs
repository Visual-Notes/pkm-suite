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
    await page.keyboard.insertText('Soft break');
    assert.match(await text(), /New paragraph {2}\n {3}Soft break/);

    await page.evaluate(async () => {
      const leaf = app.workspace.activeLeaf;
      await leaf.view.save();
      const state = leaf.getViewState();
      await leaf.setViewState({ ...state, state: { ...state.state, mode: 'preview' } });
    });
    const visibleNote = page.locator('.markdown-preview-view:visible');
    for (const paragraph of ['Detached paragraph', 'Too little indentation', 'New paragraph', 'Another paragraph', 'Task paragraph']) {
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
