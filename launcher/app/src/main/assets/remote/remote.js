/* Korodi Remote: phone web app served by the launcher on the Shield (port 8790). */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'korodi_remote_token';
  const MODE_KEY = 'korodi_remote_mode';
  const TAB_KEY = 'korodi_remote_tab';
  const SWIPE_STEP = 46;        // px of finger travel per D-pad step on the swipe pad
  const LONG_PRESS_MS = 550;
  const REPEAT_DELAY_MS = 400;  // client-side repeat, only used without the fast injector
  const REPEAT_EVERY_MS = 140;
  const REPEATABLE = new Set(['up', 'down', 'left', 'right', 'ff', 'rew', 'del']);

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };

  const st = {
    token: null,
    ws: null,
    authed: false,
    retry: 0,
    retryTimer: null,
    pingTimer: null,
    unpaired: false,
    hold: true,          // server can do real press-and-hold (fast injector running)
    tv: {},
    apps: null,
    timerPick: 0,
  };

  // ---- Token: from the QR link's #k=..., else what this browser saved before ----------------
  const m = location.hash.match(/[#&]k=([A-Za-z0-9_-]{20,})/);
  if (m) {
    st.token = m[1];
    store.set(TOKEN_KEY, st.token);
    history.replaceState(null, '', location.pathname);
  } else {
    st.token = store.get(TOKEN_KEY);
  }

  // ---- UI helpers ------------------------------------------------------------------------------
  let toastTimer = null;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  function buzz(ms) { if (navigator.vibrate) { try { navigator.vibrate(ms || 8); } catch (e) { /* ignore */ } } }

  function setStatus(text, cls) {
    $('status').textContent = text;
    $('dot').className = 'dot ' + (cls || '');
    $('main').classList.toggle('offline', cls !== 'ok');
  }

  function showPair(msg) {
    $('pair').hidden = false;
    $('main').hidden = true;
    $('tabs').hidden = true;
    $('kbd-btn').hidden = true;
    $('pair-err').textContent = msg || '';
    setStatus('Not paired', 'warn');
  }

  function showMain() {
    $('pair').hidden = true;
    $('main').hidden = false;
    $('tabs').hidden = false;
    $('kbd-btn').hidden = false;
  }

  // ---- Connection ------------------------------------------------------------------------------
  function send(obj) {
    if (st.ws && st.ws.readyState === 1 && st.authed) {
      st.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function connect() {
    if (!st.token) { showPair(); return; }
    if (st.ws && (st.ws.readyState === 0 || st.ws.readyState === 1)) return;
    clearTimeout(st.retryTimer);
    showMain();
    setStatus(st.retry ? 'Reconnecting…' : 'Connecting…', 'warn');
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    st.ws = ws;
    st.authed = false;
    // iOS can leave a socket stuck in CONNECTING forever (e.g. created while the home-screen
    // app is coming to the foreground). If it isn't authed within 5 s, drop it and retry.
    const watchdog = setTimeout(() => {
      if (st.ws === ws && !st.authed) {
        try { ws.close(); } catch (e) { /* ignore */ }
        forceRetry(ws);
      }
    }, 5000);

    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', k: st.token }));

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      switch (msg.t) {
        case 'hello':
          clearTimeout(watchdog);
          st.authed = true;
          st.retry = 0;
          st.hold = true;
          $('device').textContent = msg.device || 'Korodi Remote';
          setTv(msg.tv || {});
          setStatus('Connected', 'ok');
          clearInterval(st.pingTimer);
          st.pingTimer = setInterval(() => send({ t: 'ping' }), 20000);
          $('conn-note').textContent = `${msg.device || 'Shield'} · launcher ${msg.version || '?'} · ${location.host}`;
          if (currentTab() === 'apps') send({ t: 'apps' });
          break;
        case 'state':
          setTv(msg.tv || {});
          break;
        case 'apps':
          st.apps = msg.apps || [];
          renderApps();
          break;
        case 'np':
          setNowPlaying(msg.np);
          break;
        case 'opened': {
          const r = msg.r || {};
          toast(r.ok ? `Opened in ${r.opened}` : (r.error || 'Couldn\u2019t open that'));
          break;
        }
        case 'nohold':
          st.hold = false;
          break;
        case 'unpaired':
          st.unpaired = true;
          st.token = null;
          store.del(TOKEN_KEY);
          showPair('This phone isn’t paired (or was unpaired). Enter the code from the TV.');
          break;
        default:
          break;
      }
    };

    ws.onclose = () => {
      clearTimeout(watchdog);
      clearInterval(st.pingTimer);
      st.authed = false;
      forceRetry(ws);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  function forceRetry(ws) {
    if (st.ws !== ws) return;
    st.ws = null;
    if (!st.token || st.unpaired) return;
    setStatus('Reconnecting…', 'bad');
    const delay = Math.min(5000, 400 * Math.pow(2, st.retry++));
    clearTimeout(st.retryTimer);
    st.retryTimer = setTimeout(connect, delay);
  }

  // Phones freeze sockets in the background; reconnect as soon as the page is visible again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && st.token && !st.unpaired) {
      if (st.ws && st.ws.readyState === 0) { try { st.ws.close(); } catch (e) { /* ignore */ } st.ws = null; }
      if (!st.ws || st.ws.readyState > 1) { st.retry = 0; connect(); }
    }
  });
  window.addEventListener('online', () => { st.retry = 0; connect(); });

  // ---- TV state --------------------------------------------------------------------------------
  function setTv(tv) {
    st.tv = tv;
    const ready = tv.state === 'ready';
    const why = {
      idle: 'TV control isn’t enabled yet. On the TV: quick panel → Enable TV control.',
      off: 'Network debugging is off on the Shield, so buttons can’t be pressed.',
      authorizing: 'Accept the “Allow debugging” prompt on the TV.',
      error: tv.error || 'The Shield lost its control connection. Re-enable it in the quick panel.',
    }[tv.state] || '';
    $('banner').textContent = ready ? '' : why;
    $('banner').hidden = ready || !why;
    $('tv-note').textContent = ready ? '' : why;
    if (!(tv.timerEndsAt > Date.now())) st.timerPick = 0;
    renderTimer();
  }

  function fmtTime(ms) {
    const d = new Date(ms);
    let h = d.getHours();
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${String(d.getMinutes()).padStart(2, '0')} ${ap}`;
  }

  function renderTimer() {
    const end = st.tv.timerEndsAt;
    const on = end && end > Date.now();
    document.querySelectorAll('#timers .chip').forEach((c) => {
      const mins = Number(c.dataset.min);
      c.classList.toggle('on', on ? mins === st.timerPick : mins === 0);
    });
    $('timer-text').textContent = on
      ? `Sleeps at ${fmtTime(end)} · in ${Math.max(1, Math.round((end - Date.now()) / 60000))} min`
      : 'Pauses playback, then turns the TV off.';
  }
  setInterval(renderTimer, 15000);

  // ---- Keys (press-and-hold aware) ---------------------------------------------------------------
  function bindKey(el, key) {
    let repeatTimer = null;
    let active = false;

    const start = (e) => {
      e.preventDefault();
      if (active) return;
      active = true;
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      el.classList.add('pressed');
      buzz();
      if (st.hold) {
        send({ t: 'key', k: key, a: 'down' });
      } else {
        send({ t: 'key', k: key });
        if (REPEATABLE.has(key)) {
          repeatTimer = setTimeout(function tick() {
            send({ t: 'key', k: key });
            repeatTimer = setTimeout(tick, REPEAT_EVERY_MS);
          }, REPEAT_DELAY_MS);
        }
      }
    };
    const end = () => {
      if (!active) return;
      active = false;
      el.classList.remove('pressed');
      clearTimeout(repeatTimer);
      // If the server turned out not to support holds, the "up" doubles as the tap.
      if (st.hold) send({ t: 'key', k: key, a: 'up', tapIfNoHold: true });
    };
    el.addEventListener('pointerdown', start);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  document.querySelectorAll('[data-key]').forEach((el) => bindKey(el, el.dataset.key));

  // ---- Swipe pad ---------------------------------------------------------------------------------
  (function bindPad() {
    const pad = $('pad');
    const flash = $('pad-flash');
    let id = null, ox = 0, oy = 0, t0 = 0, moved = false, longPressed = false, longTimer = null, flashTimer = null;

    const show = (icon) => {
      flash.innerHTML = `<svg><use href="#i-${icon}"/></svg>`;
      flash.classList.add('show');
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => flash.classList.remove('show'), 120);
    };

    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      id = e.pointerId;
      try { pad.setPointerCapture(id); } catch (err) { /* ignore */ }
      ox = e.clientX; oy = e.clientY; t0 = Date.now(); moved = false; longPressed = false;
      clearTimeout(longTimer);
      longTimer = setTimeout(() => {
        if (moved) return;
        longPressed = true;
        buzz(20);
        send({ t: 'key', k: 'ok', a: 'down' });
        show('dpad');
      }, LONG_PRESS_MS);
    });

    pad.addEventListener('pointermove', (e) => {
      if (e.pointerId !== id || longPressed) return;
      const dx = e.clientX - ox;
      const dy = e.clientY - oy;
      if (Math.abs(dx) < SWIPE_STEP && Math.abs(dy) < SWIPE_STEP) return;
      moved = true;
      clearTimeout(longTimer);
      const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
      send({ t: 'key', k: dir });
      buzz(6);
      show(dir);
      // Move the origin one step along the dominant axis so long swipes produce several steps.
      if (dir === 'left' || dir === 'right') { ox += Math.sign(dx) * SWIPE_STEP; oy = e.clientY; } else { oy += Math.sign(dy) * SWIPE_STEP; ox = e.clientX; }
    });

    const end = (e) => {
      if (e.pointerId !== id) return;
      id = null;
      clearTimeout(longTimer);
      if (longPressed) {
        send({ t: 'key', k: 'ok', a: 'up', tapIfNoHold: true });
      } else if (!moved && Date.now() - t0 < 450) {
        send({ t: 'key', k: 'ok' });
        buzz();
        show('dpad');
      }
    };
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('contextmenu', (e) => e.preventDefault());
  })();

  // ---- Mode (D-pad / swipe) ----------------------------------------------------------------------
  function setMode(mode) {
    document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    $('dpad').hidden = mode !== 'dpad';
    $('pad').hidden = mode !== 'pad';
    store.set(MODE_KEY, mode);
  }
  document.querySelectorAll('.seg').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  setMode(store.get(MODE_KEY) === 'pad' ? 'pad' : 'dpad');

  // ---- Tabs --------------------------------------------------------------------------------------
  function currentTab() {
    const on = document.querySelector('.tabbtn.on');
    return on ? on.dataset.tab : 'remote';
  }
  function setTab(tab) {
    document.querySelectorAll('.tabbtn').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    ['remote', 'apps', 'tv'].forEach((t) => { $('tab-' + t).hidden = t !== tab; });
    store.set(TAB_KEY, tab);
    if (tab === 'apps') send({ t: 'apps' });
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.tabbtn').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  setTab(['remote', 'apps', 'tv'].includes(store.get(TAB_KEY)) ? store.get(TAB_KEY) : 'remote');

  // ---- Apps --------------------------------------------------------------------------------------
  function appButton(a) {
    const b = document.createElement('button');
    b.className = 'appbtn';
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = `/api/icon/${encodeURIComponent(a.package)}.png?k=${encodeURIComponent(st.token || '')}`;
    img.addEventListener('error', () => {
      const ph = document.createElement('span');
      ph.className = 'ph';
      ph.textContent = (a.label || '?').trim().charAt(0).toUpperCase();
      img.replaceWith(ph);
    });
    const lbl = document.createElement('span');
    lbl.className = 'lbl';
    lbl.textContent = a.label;
    b.append(img, lbl);
    b.addEventListener('click', () => {
      buzz();
      if (send({ t: 'launch', pkg: a.package })) {
        toast(`Opening ${a.label}`);
        setTab('remote');
      }
    });
    return b;
  }

  function renderApps() {
    const box = $('apps');
    box.textContent = '';
    const apps = st.apps || [];
    if (!apps.length) {
      const e = document.createElement('div');
      e.className = 'empty';
      e.textContent = 'No apps found.';
      box.append(e);
      return;
    }
    const favs = apps.filter((a) => a.fav);
    const rest = apps.filter((a) => !a.fav);
    const section = (title) => { const s = document.createElement('div'); s.className = 'section'; s.textContent = title; box.append(s); };
    if (favs.length) { section('Favorites'); favs.forEach((a) => box.append(appButton(a))); }
    if (rest.length) { section(favs.length ? 'All apps' : 'Apps'); rest.forEach((a) => box.append(appButton(a))); }
  }

  // ---- TV tab ------------------------------------------------------------------------------------
  document.querySelectorAll('[data-action]').forEach((b) => b.addEventListener('click', () => {
    buzz();
    if (st.tv.state !== 'ready') { toast('Enable TV control on the TV first'); return; }
    send({ t: 'action', v: b.dataset.action });
  }));

  document.querySelectorAll('#timers .chip').forEach((c) => c.addEventListener('click', () => {
    buzz();
    if (st.tv.state !== 'ready') { toast('Enable TV control on the TV first'); return; }
    const mins = Number(c.dataset.min);
    st.timerPick = mins;
    st.tv.timerEndsAt = mins ? Date.now() + mins * 60000 : null; // optimistic; server confirms
    renderTimer();
    send({ t: 'timer', m: mins });
  }));

  $('unpair').addEventListener('click', () => {
    if (!confirm('Unpair this phone? You’ll need a new code from the TV to use it again.')) return;
    store.del(TOKEN_KEY);
    st.token = null;
    st.unpaired = true;
    if (st.ws) st.ws.close();
    showPair('Unpaired.');
  });

  // ---- Keyboard ----------------------------------------------------------------------------------
  const kbdInput = $('kbd-input');
  let typed = '';

  function openKbd() {
    $('kbd').hidden = false;
    kbdInput.value = '';
    typed = '';
    kbdInput.focus();
  }
  function closeKbd() {
    kbdInput.blur();
    $('kbd').hidden = true;
  }
  $('kbd-btn').addEventListener('click', () => ($('kbd').hidden ? openKbd() : closeKbd()));
  $('kbd-close').addEventListener('click', closeKbd);

  function sendDeletes(n) { for (let i = 0; i < n; i++) send({ t: 'key', k: 'del' }); }

  // Mirror the phone field onto the TV: send what was added, Backspace for what was removed.
  // Works with autocorrect replacements too (common prefix diff).
  kbdInput.addEventListener('input', () => {
    const v = kbdInput.value;
    let p = 0;
    while (p < typed.length && p < v.length && typed[p] === v[p]) p++;
    sendDeletes(typed.length - p);
    const add = v.slice(p);
    if (add) send({ t: 'text', v: add });
    typed = v;
  });
  // Backspace on an empty field still deletes on the TV.
  kbdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && kbdInput.value === '') send({ t: 'key', k: 'del' });
  });
  $('kbd-form').addEventListener('submit', (e) => {
    e.preventDefault();
    send({ t: 'key', k: 'enter' });
    kbdInput.value = '';
    typed = '';
    buzz();
  });


  // ---- Now playing -------------------------------------------------------------------------------
  let np = null;
  function fmtDur(ms) {
    if (!(ms > 0)) return '';
    const t = Math.floor(ms / 1000);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }
  function setNowPlaying(item) {
    np = item || null;
    $('np').hidden = !np;
    if (!np) return;
    $('np-title').textContent = np.title || '';
    $('np-sub').textContent = np.subtitle || '';
    const art = $('np-art');
    art.classList.toggle('square', np.type === 'track');
    art.style.backgroundImage = np.art ? `url("${np.art}?k=${encodeURIComponent(st.token || '')}")` : '';
    renderNp();
  }
  function renderNp() {
    if (!np) return;
    const playing = np.state === 'playing';
    const st8 = $('np-state');
    st8.textContent = playing ? 'Playing on TV' : (np.state === 'buffering' ? 'Buffering' : 'Paused');
    st8.classList.toggle('paused', !playing);
    let p = np.progress || 0;
    if (playing && np.durationMs > 0) p += (Date.now() - np.at) / np.durationMs; // interpolate between polls
    p = Math.max(0, Math.min(1, p));
    $('np-fill').style.width = `${(p * 100).toFixed(2)}%`;
    $('np-pos').textContent = np.durationMs ? fmtDur(p * np.durationMs) : '';
    $('np-dur').textContent = np.durationMs ? fmtDur(np.durationMs) : '';
  }
  setInterval(renderNp, 1000);

  // ---- Send to TV --------------------------------------------------------------------------------
  $('send-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = $('send-url').value.trim();
    if (!/^https?:\/\//i.test(url)) { toast('Paste a link starting with http'); return; }
    if (send({ t: 'open', url })) { buzz(); $('send-url').value = ''; $('send-url').blur(); } else toast('Not connected');
  });
  $('shortcut-btn').addEventListener('click', () => {
    const help = $('shortcut-help');
    help.hidden = !help.hidden;
    $('sc-url').value = `${location.protocol}//${location.host}/api/open`;
    $('sc-auth').value = `Bearer ${st.token || ''}`;
  });
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => {
    const input = $(b.dataset.copy);
    // navigator.clipboard needs HTTPS; select + execCommand works on plain http in Safari.
    input.focus();
    input.setSelectionRange(0, input.value.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    input.blur();
    toast(ok ? 'Copied' : 'Select the text and copy it');
  }));

  // ---- Pairing -----------------------------------------------------------------------------------
  $('pin').addEventListener('input', () => {
    const v = $('pin').value.replace(/\D/g, '').slice(0, 6);
    $('pin').value = v;
    if (v.length === 6) $('pair-form').requestSubmit();
  });

  $('pair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = $('pin').value.trim();
    if (!/^\d{6}$/.test(pin)) { $('pair-err').textContent = 'Enter the 6-digit code from the TV.'; return; }
    $('pair-go').disabled = true;
    $('pair-err').textContent = '';
    try {
      const r = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
        cache: 'no-store',
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || !body.token) throw new Error(body.error || `Pairing failed (${r.status})`);
      st.token = body.token;
      st.unpaired = false;
      st.retry = 0;
      store.set(TOKEN_KEY, st.token);
      $('pin').value = '';
      buzz(20);
      connect();
    } catch (err) {
      $('pair-err').textContent = err.message || 'Couldn’t reach the TV.';
    } finally {
      $('pair-go').disabled = false;
    }
  });

  // ---- Go ----------------------------------------------------------------------------------------
  if (st.token) connect(); else showPair();
})();
