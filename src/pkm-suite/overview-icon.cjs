'use strict';

const OVERVIEW_ICON = 'pkm-suite-overview';

// Obsidian wraps custom icon markup in a 100 × 100 viewBox.
const OVERVIEW_ICON_SVG = `
<g transform="scale(4.1666666667)" fill="none" stroke="currentColor"
   stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
  <rect x="2.5" y="3.5" width="19" height="17" rx="2.5"/>
  <path d="M7.5 3.5v17"/>
  <rect x="10.5" y="7" width="6.25" height="7.5" rx="1.25"/>
  <path d="M19.1 9.5V16a1.2 1.2 0 0 1-1.2 1.2H13"/>
  <path d="M12.5 9.75h2.25"/>
</g>`;

module.exports = { OVERVIEW_ICON, OVERVIEW_ICON_SVG };
