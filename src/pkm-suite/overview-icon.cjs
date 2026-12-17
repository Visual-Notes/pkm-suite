'use strict';

const OVERVIEW_ICON = 'pkm-suite-overview';

// Obsidian wraps custom icon markup in a 100 × 100 viewBox.
const OVERVIEW_ICON_SVG = `
<g transform="scale(4.1666666667)" fill="none" stroke="currentColor"
   stroke-width="1.85" stroke-linecap="round">
  <path d="M3 5.5H21M9.5 12H21M3 18.5H21"/>
</g>`;

module.exports = { OVERVIEW_ICON, OVERVIEW_ICON_SVG };
