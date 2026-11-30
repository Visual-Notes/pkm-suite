'use strict';

const catalogs = { de: require('./locale-de.cjs'), en: require('./locale-en.cjs') };

function selectLocale(language) {
  return /^de(?:[-_]|$)/i.test(language || '') ? 'de' : 'en';
}

function translate(locale, key, values = {}) {
  const message = catalogs[locale]?.[key] ?? catalogs.en[key];
  if (message === undefined) throw new Error(`Unknown PKM Suite translation: ${key}`);
  return message.replace(/\{(\w+)\}/g, (placeholder, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}

function createUiTranslator(getLanguage) {
  return (key, values) => translate(selectLocale(getLanguage?.() ?? 'de'), key, values);
}

// Shared services also run outside Obsidian in the test harness.
let hostLanguage;
function setHostLanguage(getLanguage) {
  hostLanguage = getLanguage;
}

const hostUiText = createUiTranslator(() => hostLanguage?.());

module.exports = { selectLocale, translate, createUiTranslator, setHostLanguage, hostUiText };
