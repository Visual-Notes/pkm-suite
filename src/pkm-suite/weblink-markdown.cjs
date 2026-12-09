'use strict';

const { parseDocument, isMap } = require('yaml');

const descriptionKey = 'weblink-description';

function weblinkNoteMarkdown(address, description) {
  const value = description?.trim();
  const header = value ? `---\n${descriptionKey}: ${JSON.stringify(value)}\n---\n\n` : '';
  return `${header}> [!info] Weblink\n> [Webseite öffnen](<${address}>)\n`;
}

function editWeblinkDescription(markdown, description) {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const encoded = JSON.stringify(description);
  const opening = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(markdown);
  if (!opening) {
    const bom = markdown.startsWith('\uFEFF') ? '\uFEFF' : '';
    return [bom + '---', descriptionKey + ': ' + encoded, '---', '', markdown.slice(bom.length)].join(eol);
  }
  const rest = markdown.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?=\r?$)/m.exec(rest);
  if (!closing) throw Error('Invalid Weblink frontmatter');
  const yaml = rest.slice(0, closing.index);
  const document = parseDocument(yaml);
  if (document.errors.length || (document.contents && !isMap(document.contents)))
    throw Error('Invalid Weblink frontmatter');
  const value = document.get(descriptionKey, true);
  let updated;
  if (value?.range) {
    const [start, end] = value.range;
    const leading = yaml[start - 1] === ':' ? ' ' : '';
    const ending = /\r?\n$/.exec(yaml.slice(start, end))?.[0] ?? '';
    updated = yaml.slice(0, start) + leading + encoded + ending + yaml.slice(end);
  } else if (document.contents?.flow) {
    document.set(descriptionKey, description);
    updated = document.toString().replace(/\n/g, eol);
  } else {
    updated = yaml + descriptionKey + ': ' + encoded + eol;
  }
  return opening[0] + updated + rest.slice(closing.index);
}

function editWeblinkMarkdown(markdown, link, address, description) {
  const lines = markdown.split(/(\r?\n)/);
  if (address !== link.url) {
    const index = link.line * 2;
    const line = lines[index];
    const start = line.indexOf(link.rawAddress);
    if (start < 0) throw Error('Missing Weblink address');
    lines[index] = line.slice(0, start).replace(/<$/, '') + '<' + address + '>' +
      line.slice(start + link.rawAddress.length).replace(/^>/, '');
  }
  const updated = lines.join('');
  return description === (link.description ?? '') ? updated : editWeblinkDescription(updated, description);
}

module.exports = { descriptionKey, weblinkNoteMarkdown, editWeblinkMarkdown };
