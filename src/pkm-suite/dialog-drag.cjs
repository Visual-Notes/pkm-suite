'use strict';

const HEADER = ':scope > .modal-header, :scope > .modal-title, .lms-modal-editor-toolbar, .tk-header, .ovn-filter-header';
const CONTROL = 'button, a, input, select, textarea, label, [role="button"], [role="tab"], [contenteditable="true"], .clickable-icon, .modal-close-button, .modal-header-button';

function attach(modal) {
  const element = modal.modalEl;
  const doc = element?.ownerDocument;
  const win = doc?.defaultView;
  if (!element?.isConnected || !win || doc.body.classList.contains('is-mobile')) return;

  let handle = [...element.querySelectorAll(HEADER)].find(header => header.getBoundingClientRect().height > 0);
  const ownHandle = !handle;
  if (ownHandle) {
    handle = doc.createElement('div');
    handle.className = 'pkm-dialog-drag-grip';
    handle.setAttribute('aria-hidden', 'true');
    element.prepend(handle);
  }

  const original = {
    position: element.style.position, left: element.style.left, top: element.style.top
  };
  const needsPosition = win.getComputedStyle(element).position === 'static';
  if (needsPosition) element.style.position = 'relative';
  const events = new win.AbortController();
  const options = {signal: events.signal};
  let drag = null;
  let moved = false;
  handle.classList.add('pkm-dialog-drag-handle');

  const geometry = () => {
    const rect = element.getBoundingClientRect();
    const style = win.getComputedStyle(element);
    return {
      left: parseFloat(style.left) || 0, top: parseFloat(style.top) || 0,
      minX: -rect.left, maxX: win.innerWidth - rect.right,
      minY: -rect.top, maxY: win.innerHeight - Math.min(rect.height, win.innerHeight) - rect.top
    };
  };
  const apply = (bounds, x, y) => {
    const dx = Math.max(bounds.minX, Math.min(bounds.maxX, x));
    const dy = Math.max(bounds.minY, Math.min(bounds.maxY, y));
    element.style.left = bounds.left + dx + 'px';
    element.style.top = bounds.top + dy + 'px';
  };
  const constrain = () => {
    if (moved && !drag && element.isConnected) apply(geometry(), 0, 0);
  };

  handle.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || event.isPrimary === false || event.target.closest(CONTROL)) return;
    drag = {id: event.pointerId, x: event.clientX, y: event.clientY, bounds: geometry()};
    element.classList.add('pkm-dialog-dragging');
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  }, options);

  handle.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    if (!moved) {
      moved = true;
      element.classList.add('pkm-dialog-moved');
    }
    apply(drag.bounds, event.clientX - drag.x, event.clientY - drag.y);
  }, options);

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, event => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      element.classList.remove('pkm-dialog-dragging');
      constrain();
    }, options);
  }
  win.addEventListener('resize', constrain, options);
  const resize = win.ResizeObserver ? new win.ResizeObserver(constrain) : null;
  resize?.observe(element);

  const close = modal.onClose;
  modal.onClose = function (...args) {
    events.abort();
    resize?.disconnect();
    handle.classList.remove('pkm-dialog-drag-handle');
    if (ownHandle) handle.remove();
    element.classList.remove('pkm-dialog-dragging', 'pkm-dialog-moved');
    if (moved) {
      element.style.left = original.left;
      element.style.top = original.top;
    }
    if (needsPosition) element.style.position = original.position;
    modal.onClose = close;
    return close?.apply(this, args);
  };
}

module.exports = {attach};
