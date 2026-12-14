'use strict';

function menuBounds(popup) {
  const { ownerDocument: doc } = popup;
  const win = doc.defaultView;
  const style = win.getComputedStyle(popup);
  const number = value => Number.parseFloat(value) || 0;
  const left = number(style.marginLeft);
  const top = number(style.marginTop);
  const right = win.innerWidth - number(style.marginRight);
  const bottom = win.innerHeight - number(style.marginBottom);
  const { width, height } = popup.getBoundingClientRect();
  const gap = 8;
  return {
    left: left + gap,
    right: right - gap,
    bottom: bottom - gap,
    width,
    height,
    place(x, y) {
      // Fixed positioning adds the computed left/top margin to these offsets.
      popup.style.left = `${Math.max(left + gap, Math.min(x, right - gap - width)) - left}px`;
      popup.style.top = `${Math.max(top + gap, Math.min(y, bottom - gap - height)) - top}px`;
    },
  };
}

module.exports = { menuBounds };
