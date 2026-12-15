/*
 * D-pad spatial navigation.
 * - Focusable targets carry [data-nav]; their container's [data-zone] groups them.
 * - Moving into another zone returns to the element last focused there (if it lies in that direction).
 * - A scope (overlay root) confines navigation while an overlay is open.
 */
(function () {
  'use strict';
  const memory = new Map();       // zone -> last focused element
  let scope = null;               // root element or null for the active screen
  let screenRoot = document.body;

  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.hasAttribute || !el.hasAttribute('data-nav')) return;
    const zone = zoneOf(el);
    if (zone) memory.set(zone, el);
  });

  function zoneOf(el) {
    const z = el.closest('[data-zone]');
    return z ? z.dataset.zone : null;
  }

  function root() { return scope || screenRoot; }

  function candidates() {
    return [...root().querySelectorAll('[data-nav]')].filter((el) => !el.disabled && el.offsetParent !== null);
  }

  // Edge-based: the target must start past the source's midline in the direction of travel.
  // (Center deltas misfire because the focused element is lifted/scaled by its focus style.)
  function inDirection(dir, from, to) {
    const midX = from.left + from.width / 2;
    const midY = from.top + from.height / 2;
    switch (dir) {
      case 'right': return to.left >= midX && to.right > from.right;
      case 'left': return to.right <= midX && to.left < from.left;
      case 'down': return to.top >= midY && to.bottom > from.bottom;
      case 'up': return to.bottom <= midY && to.top < from.top;
      default: return false;
    }
  }

  function score(dir, from, to) {
    const fx = from.left + from.width / 2, fy = from.top + from.height / 2;
    const tx = to.left + to.width / 2, ty = to.top + to.height / 2;
    const horiz = dir === 'left' || dir === 'right';
    // Edge distance along the axis of travel, center offset across it (weighted).
    const along = horiz
      ? (dir === 'right' ? to.left - from.right : from.left - to.right)
      : (dir === 'down' ? to.top - from.bottom : from.top - to.bottom);
    const across = horiz ? Math.abs(ty - fy) : Math.abs(tx - fx);
    return Math.max(along, 0) + across * 2.2;
  }

  // Scroll only the element's own .scroll container (never the document/viewport).
  // Rects are in screen px; the stage is scaled, so convert deltas back to stage px.
  const SCROLL_MARGIN = 48;
  function reveal(el) {
    const sc = el.closest('.scroll');
    if (!sc) return;
    const scale = (window.KH && window.KH.stageScale) || 1;
    const r = el.getBoundingClientRect();
    const c = sc.getBoundingClientRect();
    // If the item would be fully visible with the page at the top, go to the top.
    const bottomInContent = (r.bottom - c.top) / scale + sc.scrollTop;
    if (bottomInContent + SCROLL_MARGIN <= c.height / scale) {
      if (sc.scrollTop > 0) sc.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    let delta = 0;
    if (r.top < c.top + SCROLL_MARGIN * scale) delta = (r.top - c.top) / scale - SCROLL_MARGIN;
    else if (r.bottom > c.bottom - SCROLL_MARGIN * scale) delta = (r.bottom - c.bottom) / scale + SCROLL_MARGIN;
    if (delta) sc.scrollTo({ top: Math.max(0, sc.scrollTop + delta), behavior: 'smooth' });
  }

  function focus(el, opts) {
    if (!el) return;
    el.focus({ preventScroll: true });
    if (!opts || opts.scroll !== false) reveal(el);
  }

  function move(dir) {
    const items = candidates();
    if (!items.length) return false;
    const cur = document.activeElement;
    if (!items.includes(cur)) { focus(items[0]); return true; }

    const from = cur.getBoundingClientRect();
    let best = null, bestScore = Infinity;
    for (const el of items) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      if (!inDirection(dir, from, r)) continue;
      const s = score(dir, from, r);
      if (s < bestScore) { bestScore = s; best = el; }
    }
    if (!best) return false;

    const curZone = zoneOf(cur), bestZone = zoneOf(best);
    if (bestZone && bestZone !== curZone) {
      const remembered = memory.get(bestZone);
      if (remembered && remembered.isConnected && items.includes(remembered)
          && inDirection(dir, from, remembered.getBoundingClientRect())) {
        best = remembered;
      }
    }
    focus(best);
    return true;
  }

  function focusFirst(container) {
    const el = (container || root()).querySelector('[data-nav]');
    focus(el);
    return el;
  }

  function focusKey(key, container) {
    if (!key) return null;
    const el = (container || root()).querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (el) focus(el, { scroll: true });
    return el;
  }

  window.KH = window.KH || {};
  window.KH.nav = {
    move,
    focus,
    focusFirst,
    focusKey,
    setScreen(el) { screenRoot = el; },
    setScope(el) { scope = el || null; },
    forgetZone(zone) { memory.delete(zone); },
  };
})();
