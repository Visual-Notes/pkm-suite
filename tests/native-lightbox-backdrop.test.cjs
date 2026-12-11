'use strict';

const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const endpoint = process.env.OBSIDIAN_TEST_CDP;
const vault = process.env.PKM_LIGHTBOX_TEST_VAULT;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=';
const noteSelector = '.ovn-note-modal-container';
const viewerSelector = '.lms-image-lightbox-container';

test('the note backdrop stays visible throughout the image viewer exit', { skip: !endpoint || !vault }, async () => {
  assert((await stat(join(vault, '.synthetic-test-vault'))).isFile());
  const { chromium } = require('playwright');
  const browser = await chromium.connectOverCDP(endpoint);
  const page = browser.contexts()[0].pages().find(tab => tab.url().startsWith('app://obsidian.md/index'));
  const name = 'Synthetic lightbox ' + Date.now();
  try {
    assert.equal(await page.evaluate(() => app.vault.adapter.basePath), vault);
    await page.setViewportSize({ width: 1200, height: 900 });
    page.setDefaultTimeout(5000);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(async ({ name, png }) => {
      const suite = app.plugins.plugins['pkm-suite'];
      suite.gettingStartedModal?.close();
      const visual = suite.getModule('visual-navigator');
      visual.nativeEditorModal?.close();
      const picture = await app.vault.createBinary(name + '.png', Uint8Array.from(atob(png), char => char.charCodeAt(0)).buffer);
      const note = await app.vault.create(name + '.md', '> [!LMS-GRID]\n> ![[' + picture.name + ']]\n');
      visual.openNoteInModal(note);
    }, { name, png });

    const note = page.locator(noteSelector);
    const viewer = page.locator(viewerSelector);
    const thumbnail = note.locator('[data-callout="lms-grid"] img').first();
    await thumbnail.waitFor();
    await page.waitForFunction(selector => {
      const backdrop = document.querySelector(selector);
      return backdrop?.getAnimations().every(animation => animation.playState === 'finished');
    }, noteSelector + ' > .modal-bg');

    const readBackdrop = locator => locator.evaluate(el => {
      const style = getComputedStyle(el);
      return { opacity: style.opacity, color: style.backgroundColor, visibility: style.visibility };
    });
    const noteBackdrop = note.locator(':scope > .modal-bg');
    const before = await readBackdrop(noteBackdrop);
    assert.equal(before.visibility, 'visible');
    assert(Number(before.opacity) > 0);
    for (const mode of ['window', 'fixed']) {
      await page.evaluate(mode => {
        const module = app.plugins.plugins['pkm-suite'].getModule('line-margin-selector');
        module.settings.lightbox = { ...module.settings.lightbox, mode, widthPercent: 70 };
      }, mode);
      await thumbnail.click();
      await viewer.locator('[data-lightbox-size="' + mode + '"] .lms-image-lightbox-picture').waitFor();
      assert.deepEqual(await readBackdrop(noteBackdrop), before, mode + ' parent while open');
      assert.equal((await readBackdrop(viewer.locator(':scope > .modal-bg'))).opacity, '0', mode + ' viewer backdrop');

      const exit = await viewer.locator('.lms-lightbox-close').evaluate((button, noteSelector) => {
        const viewer = button.closest('.modal-container');
        const modal = button.closest('.modal');
        const note = document.querySelector(noteSelector + ' > .modal-bg');
        const frames = [];
        button.click();
        return new Promise(resolve => {
          const sample = () => {
            const style = getComputedStyle(note);
            frames.push({
              opacity: style.opacity, color: style.backgroundColor, visibility: style.visibility,
              viewerOpacity: viewer.isConnected ? Number(getComputedStyle(modal).opacity) : 0,
            });
            if (viewer.isConnected) requestAnimationFrame(sample);
            else resolve(frames);
          };
          sample();
        });
      }, noteSelector);
      assert(exit.some(frame => frame.viewerOpacity > 0 && frame.viewerOpacity < 1));
      for (const { viewerOpacity, ...backdrop } of exit) assert.deepEqual(backdrop, before, mode + ' parent during exit');
    }
  } finally {
    await page.evaluate(async name => {
      const suite = app.plugins.plugins['pkm-suite'];
      for (const lightbox of suite.getModule('line-margin-selector').lightboxes || []) lightbox.close();
      suite.getModule('visual-navigator').nativeEditorModal?.close();
      for (const extension of ['md', 'png']) {
        const file = app.vault.getFileByPath(name + '.' + extension);
        if (file) await app.vault.delete(file);
      }
    }, name);
    await browser.close();
  }
});
