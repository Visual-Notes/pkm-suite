'use strict';

let groupId = 0;

function addWeblinkDisplay(parent, text, value, onChange) {
  const group = parent.createEl('fieldset', {cls: 'pkm-weblink-display'});
  const name = 'pkm-weblink-display-' + (++groupId);
  group.createEl('legend', {text: text('weblink.display')});
  for (const mode of ['card', 'inline']) {
    const label = group.createEl('label');
    const radio = label.createEl('input', {type: 'radio'});
    radio.name = name;
    radio.checked = value === mode;
    radio.addEventListener('change', () => {
      onChange(mode);
    });
    label.createSpan({text: mode === 'card' ? text('weblink.card') : text('weblink.inline')});
  }
}

module.exports = {addWeblinkDisplay};
