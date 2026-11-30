'use strict';

const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join, relative } = require('node:path');
const test = require('node:test');
const { parse } = require('acorn');
const de = require('../src/pkm-suite/locale-de.cjs');
const en = require('../src/pkm-suite/locale-en.cjs');
const { createUiTranslator } = require('../src/pkm-suite/localization.cjs');

const sourceRoot = join(__dirname, '../src/pkm-suite');
const placeholderNames = text => Array.from(text.matchAll(/\{(\w+)\}/g), match => match[1]).sort();

function* visit(node, parent = null) {
  if (!node?.type) return;
  yield [node, parent];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) yield* visit(child, node);
    } else if (value?.type) {
      yield* visit(value, node);
    }
  }
}

function* sources(folder) {
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    if (item.name === 'vendor' || /^locale-/.test(item.name)) continue;
    const path = join(folder, item.name);
    if (item.isDirectory()) yield* sources(path);
    else if (item.name.endsWith('.cjs')) {
      let text = readFileSync(path, 'utf8');
      if (item.name === 'event-calendar.cjs') {
        // The preceding FullCalendar bundle ships its own language packs.
        const boundary = text.indexOf('/** Offline date and event model;');
        assert.ok(boundary > 0);
        text = text.slice(boundary);
      }
      yield [relative(sourceRoot, path), text];
    }
  }
}

function directStrings(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node?.type === 'ConditionalExpression') return [...directStrings(node.consequent), ...directStrings(node.alternate)];
  return [];
}

test('both languages define the same messages and arguments for all literal translation keys', () => {
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  for (const key of Object.keys(de)) {
    assert.ok(de[key].trim() && en[key].trim(), key);
    assert.deepEqual(placeholderNames(de[key]), placeholderNames(en[key]), key);
  }

  const missing = [];
  for (const [file, source] of sources(sourceRoot)) {
    for (const [node] of visit(parse(source, { ecmaVersion: 'latest', locations: true }))) {
      if (node.type !== 'CallExpression' || node.callee.name !== 'uiText') continue;
      for (const key of directStrings(node.arguments[0])) {
        if (!Object.hasOwn(en, key)) missing.push(`${file}:${node.loc.start.line} ${key}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('German catalog placeholders and both category creation labels stay localized', () => {
  const expected = {
    en: ['New main category', 'New subcategory for KÜCHE {cat}', 'Add', 'Show all'],
    de: ['Neue Hauptkategorie', 'Neue Unterkategorie für KÜCHE {cat}', 'Anlegen', 'Alle anzeigen'],
  };
  for (const locale of ['de-AT', 'en', 'fr']) {
    const text = createUiTranslator(() => locale);
    assert.deepEqual([
      text('ui.new-main-category'),
      text('ui.new-subcategory-for', { name: 'KÜCHE {cat}' }),
      text('ui.settling'),
      text('ui.show-all-of-them'),
    ], expected[locale === 'de-AT' ? 'de' : 'en']);
  }
});

test('direct UI calls and attributes do not reintroduce German presentation literals', () => {
  const german = /[äöüß]|\b(?:Neue[nmrs]?|Notiz(?:en)?|Ordner|Katalog|Auswahl|Bearbeiten|Anlegen|Unterkategor\w*|Hauptkategor\w*|Eigenschaften|Wiederherstellen|keine[nmrs]?|ausgewählt|Papierkorb|auswählen|Entfernen|Ersetzen|Anhang|Schließen|schreiben|kopieren|aufklappen|einklappen)\b/i;
  const displayCalls = new Set(['Notice', 'setTitle', 'setName', 'setDesc', 'setPlaceholder', 'setButtonText', 'renderAdd', 'setCmgrAccessibleName']);
  const displayProperties = new Set(['placeholder', 'textContent', 'aria-label', 'ariaLabel', 'alt']);
  const failures = [];
  for (const [file, source] of sources(sourceRoot)) {
    for (const [node, parent] of visit(parse(source, { ecmaVersion: 'latest', locations: true }))) {
      let strings = [];
      if ((node.type === 'CallExpression' || node.type === 'NewExpression') &&
        displayCalls.has(node.callee.name ?? node.callee.property?.name)) {
        const position = ['renderAdd', 'setCmgrAccessibleName'].includes(node.callee.name ?? node.callee.property?.name) ? 1 : 0;
        strings = directStrings(node.arguments[position]);
      } else if (node.type === 'Property' && displayProperties.has(node.key.name ?? node.key.value)) {
        strings = directStrings(node.value);
      } else if (node.type === 'AssignmentExpression' && displayProperties.has(node.left.property?.name)) {
        strings = directStrings(node.right);
      } else if (node.type === 'CallExpression' && node.callee.property?.name === 'setAttribute' &&
        displayProperties.has(node.arguments[0]?.value)) {
        strings = directStrings(node.arguments[1]);
      }
      for (const value of strings) {
        if (german.test(value)) failures.push(`${file}:${node.loc.start.line} ${value}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});
