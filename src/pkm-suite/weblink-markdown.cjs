'use strict';

const descriptionKey = 'weblink-description';

function weblinkNoteMarkdown(address, description) {
  const value = description?.trim();
  const header = value ? `---\n${descriptionKey}: ${JSON.stringify(value)}\n---\n\n` : '';
  return `${header}> [!info] Weblink\n> [Webseite öffnen](<${address}>)\n`;
}

module.exports = { descriptionKey, weblinkNoteMarkdown };
