'use strict';

function openMobileWeblink(app, address) {
  let url;
  try { url = new URL(address); } catch (_) { return false; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
      url.username || url.password) return false;

  const viewer = app.internalPlugins?.getEnabledPluginById?.('webviewer');
  if (typeof viewer?.openUrl === 'function') {
    // On a phone the core Web Viewer delegates to Obsidian's in-app browser.
    viewer.openUrl(url.href, 'tab');
  } else {
    // Use Obsidian's normal external-link dispatch when Web Viewer is disabled.
    window.open(url.href);
  }
  return true;
}

module.exports = { openMobileWeblink };
