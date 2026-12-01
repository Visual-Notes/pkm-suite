'use strict';

function normalizeTag(value) {
  if (typeof value !== 'string') return null;
  const tag = value.trim().replace(/^#/, '');
  if (!tag || /\s|[,;:#\[\]{}()]/u.test(tag) || tag.startsWith('/') ||
      tag.endsWith('/') || tag.includes('//') || tag.split('/').some(p => p === '.' || p === '..') ||
      !/[^\p{N}\/]/u.test(tag)) return null;
  return tag;
}

function tagsFromProperty(raw) {
  if (raw == null) return { valid: true, tags: [] };
  // Obsidian accepts both YAML arrays and the legacy scalar form. When
  // adding/removing, normalize to an array but preserve every unrelated field.
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/u) : null;
  if (!values || values.some(v => typeof v !== 'string')) return { valid: false, tags: [] };
  const result = new Map();
  for (const value of values) {
    if (!value.trim()) continue;
    const tag = normalizeTag(value);
    if (!tag) return { valid: false, tags: [] };
    const key = tag.toLocaleLowerCase();
    if (!result.has(key)) result.set(key, tag);
  }
  return { valid: true, tags: [...result.values()] };
}

module.exports = { normalizeTag, tagsFromProperty };
