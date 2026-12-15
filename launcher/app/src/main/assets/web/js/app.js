/* Korodi Home — Phase 2 UI. Vanilla JS, no build step. */
(function () {
  'use strict';
  const { bridge, nav, icon, homelab } = window.KH;
  const hl = homelab.state;
  const $ = (id) => document.getElementById(id);

  // ---- Constants ----------------------------------------------------------------------
  const ACCENTS = [
    { color: '#7CC4FF', name: 'Blue' },
    { color: '#6EE7A0', name: 'Green' },
    { color: '#F5B83D', name: 'Amber' },
    { color: '#B79CFF', name: 'Violet' },
  ];
  // First-run favorites, matched by package or package prefix, in this order.
  const DEFAULT_FAVORITES = [
    'com.plexapp.android', 'com.liskovsoft.smarttubetv', 'org.xbmc.kodi', 'com.retroarch',
    'com.tailscale.ipn', 'com.aurora.store', 'com.android.tv.settings',
  ];
  const NETWORK_PKGS = ['com.tailscale.ipn', 'com.celzero.bravedns', 'com.wireguard.android', 'net.mullvad', 'com.nextdns'];
  const KEEP_SYSTEM = new Set(['com.android.tv.settings', 'com.android.documentsui', 'com.google.android.documentsui']);
  const KEYMAPPER_PKGS = ['io.github.sds100.keymapper', 'io.github.sds100.keymapper.debug'];
  const AMBIENT_CHOICES = [0, 2, 5, 10];
  const AMBIENT_SLIDE_MS = 20000;
  const AMBIENT_MAX_MS = 60 * 60 * 1000;   // after this, let the system screensaver/sleep take over
  const MAX_RECENTS = 12;
  const MAX_FAVORITES = 15;
  const LONG_PRESS_MS = 600;
  const FILTERS = [
    ['all', 'All'], ['media', 'Media'], ['games', 'Games'], ['network', 'Network'], ['other', 'Other'], ['hidden', 'Hidden'],
  ];

  // ---- State --------------------------------------------------------------------------
  const state = {
    screen: 'home',
    apps: [],
    byPkg: new Map(),
    cfg: null,
    filter: 'all',
    query: '',
    overlay: null,   // { type: 'panel' | 'menu', originKey, pkg, ctx }
    moving: null,    // package being reordered in favorites
    detail: null,    // { stack: [ratingKey], data, error, from: {screen, key} }
    tv: { state: 'idle' }, // TvControl state from native
    tvTimerPick: 0,  // last sleep-timer chip chosen (minutes)
    remote: null,    // last phone-remote info shown in the panel
  };

  // ---- Utils --------------------------------------------------------------------------
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const matchesPkg = (pkg, prefix) => pkg === prefix || pkg.startsWith(prefix + '.');

  function relTime(t) {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} hr ago`;
    const d = Math.round(h / 24);
    return d === 1 ? 'yesterday' : `${d} days ago`;
  }

  function dnsName(host) {
    if (!host) return null;
    const h = host.toLowerCase();
    if (h.includes('quad9')) return 'Quad9';
    if (h.includes('nextdns')) return 'NextDNS';
    if (h.includes('cloudflare') || h.includes('one.one.one.one')) return 'Cloudflare';
    if (h === 'dns.google') return 'Google';
    if (h.includes('adguard')) return 'AdGuard';
    if (h.includes('mullvad')) return 'Mullvad';
    return host;
  }

  function fmtBytes(b) {
    if (b == null) return '?';
    if (b >= 1e12) return `${(b / 1e12).toFixed(1)} TB`;
    if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
    return `${Math.round(b / 1e6)} MB`;
  }

  function agoSec(epochSec) {
    return epochSec ? relTime(epochSec * 1000) : 'never';
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  // ---- Config -------------------------------------------------------------------------
  function loadConfig() {
    const c = bridge.loadConfig() || {};
    const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    return {
      favorites: Array.isArray(c.favorites) ? arr(c.favorites) : null,
      hidden: arr(c.hidden),
      shown: arr(c.shown),
      recents: Array.isArray(c.recents)
        ? c.recents.filter((r) => r && typeof r.pkg === 'string' && typeof r.t === 'number')
        : [],
      accent: ACCENTS.some((a) => a.color === c.accent) ? c.accent : ACCENTS[0].color,
      ambientMinutes: AMBIENT_CHOICES.includes(c.ambientMinutes) ? c.ambientMinutes : 5,
    };
  }

  function save() {
    if (!bridge.saveConfig(state.cfg)) toast("Couldn't save settings");
  }

  function applyAccent() {
    document.documentElement.style.setProperty('--accent', state.cfg.accent);
  }

  // ---- Apps model ---------------------------------------------------------------------
  function refreshApps() {
    state.apps = bridge.apps();
    state.byPkg = new Map(state.apps.map((a) => [a.package, a]));
    if (state.cfg.favorites === null) {
      const seeded = [];
      for (const prefix of DEFAULT_FAVORITES) {
        const hit = state.apps.find((a) => matchesPkg(a.package, prefix));
        if (hit && !seeded.includes(hit.package)) seeded.push(hit.package);
      }
      state.cfg.favorites = seeded;
      save();
    }
  }

  function uiCategory(app) {
    if (NETWORK_PKGS.some((p) => matchesPkg(app.package, p))) return 'network';
    if (app.category === 'game') return 'games';
    if (app.category === 'media') return 'media';
    return 'other';
  }
  const CATEGORY_LABEL = { media: 'Media', games: 'Games', network: 'Network', other: 'App' };

  const defaultHidden = (app) => app.system && !KEEP_SYSTEM.has(app.package);
  const isHidden = (app) =>
    state.cfg.hidden.includes(app.package) || (defaultHidden(app) && !state.cfg.shown.includes(app.package));
  const isFavorite = (pkg) => state.cfg.favorites.includes(pkg);
  const installedFavorites = () => state.cfg.favorites.map((p) => state.byPkg.get(p)).filter(Boolean);
  const installedRecents = () =>
    state.cfg.recents.map((r) => ({ app: state.byPkg.get(r.pkg), t: r.t })).filter((r) => r.app);
  const findKeyMapper = () => KEYMAPPER_PKGS.map((p) => state.byPkg.get(p)).find(Boolean) || null;

  // ---- Actions ------------------------------------------------------------------------
  function launchApp(pkg) {
    const app = state.byPkg.get(pkg);
    if (!bridge.launch(pkg)) {
      toast(`Couldn't open ${app ? app.label : pkg}`);
      return;
    }
    state.cfg.recents = [{ pkg, t: Date.now() }, ...state.cfg.recents.filter((r) => r.pkg !== pkg)].slice(0, MAX_RECENTS);
    save();
  }

  function plexPackage() {
    const app = state.apps.find((a) => matchesPkg(a.package, 'com.plexapp.android'));
    return app ? app.package : null;
  }

  function openPlex(uri, play) {
    const pkg = plexPackage();
    if (!pkg || !bridge.openPlexItem(uri, play)) { toast('Plex isn\u2019t installed'); return; }
    state.cfg.recents = [{ pkg, t: Date.now() }, ...state.cfg.recents.filter((r) => r.pkg !== pkg)].slice(0, MAX_RECENTS);
    save();
  }

  function toggleFavorite(pkg, on) {
    const favs = state.cfg.favorites.filter((p) => p !== pkg);
    if (on) {
      if (favs.length >= MAX_FAVORITES) { toast(`Favorites are full (${MAX_FAVORITES})`); return; }
      favs.push(pkg);
    }
    state.cfg.favorites = favs;
    save();
    toast(on ? 'Added to favorites' : 'Removed from favorites');
  }

  function setHidden(pkg, hide) {
    const app = state.byPkg.get(pkg);
    state.cfg.hidden = state.cfg.hidden.filter((p) => p !== pkg);
    state.cfg.shown = state.cfg.shown.filter((p) => p !== pkg);
    if (hide && !(app && defaultHidden(app))) state.cfg.hidden.push(pkg);
    if (!hide && app && defaultHidden(app)) state.cfg.shown.push(pkg);
    save();
    toast(hide ? 'Hidden. Find it under All apps › Hidden' : 'Shown in All apps');
  }

  function moveFavorite(delta) {
    const favs = state.cfg.favorites;
    const i = favs.indexOf(state.moving);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= favs.length) return;
    [favs[i], favs[j]] = [favs[j], favs[i]];
    save();
    renderHome();
    nav.focusKey(`fav:${state.moving}`);
  }

  function endMove() {
    const pkg = state.moving;
    state.moving = null;
    renderHome();
    nav.focusKey(`fav:${pkg}`);
  }

  // ---- Rendering: shared --------------------------------------------------------------
  function appArt(app, preferBanner, cls) {
    if (preferBanner && app.hasBanner) {
      return `<img class="banner ${cls || ''}" alt="" src="${esc(bridge.bannerUrl(app.package))}" data-fallback="icon" data-pkg-art="${esc(app.package)}">`;
    }
    return `<img class="icon ${cls || ''}" alt="" src="${esc(bridge.iconUrl(app.package))}" data-fallback="none" data-letter="${esc(((app.label || '?').trim()[0] || '?').toUpperCase())}">`;
  }

  // Broken artwork: banner -> icon -> hidden.
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (img.dataset.fallback === 'icon' && img.dataset.pkgArt) {
      img.dataset.fallback = 'none';
      img.className = 'icon';
      img.src = bridge.iconUrl(img.dataset.pkgArt);
    } else if (img.dataset.letter && img.classList.contains('icon')) {
      // No icon: lettered placeholder keeps the tile layout intact.
      const ph = document.createElement('span');
      ph.className = 'icon-ph ' + img.className.replace(/\bicon\b/, '').trim();
      ph.setAttribute('aria-hidden', 'true');
      ph.textContent = img.dataset.letter;
      img.replaceWith(ph);
    } else {
      img.style.visibility = 'hidden';
    }
  }, true);

  function withPreservedScroll(screenEl, fn) {
    const sc = screenEl.querySelector('.scroll');
    const top = sc ? sc.scrollTop : 0;
    fn();
    const sc2 = screenEl.querySelector('.scroll');
    if (sc2) sc2.scrollTop = top;
  }

  function transportLabel(net) {
    return net.transport === 'ethernet' ? 'Ethernet' : net.transport === 'wifi' ? 'Wi-Fi'
      : net.transport === 'none' ? 'Offline' : 'Network';
  }

  // ---- Rendering: Home ----------------------------------------------------------------
  function chipsHtml() {
    const net = bridge.network();
    const vpnLabel = state.byPkg.has('com.tailscale.ipn') ? 'Tailscale' : 'VPN';
    const dns = net.privateDnsActive ? dnsName(net.privateDnsHost) || 'Private DNS' : 'DNS';
    const transport = transportLabel(net);
    return `
      <div class="chip"><span class="dot ${net.vpn ? 'ok' : ''}"></span>${esc(vpnLabel)}<span class="val">${net.vpn ? 'Connected' : 'Off'}</span></div>
      <div class="chip">${icon('shield', { size: 20, color: '#9AA3B2' })}${esc(dns)}<span class="val">${net.privateDnsActive ? 'DoT' : 'Default'}</span></div>
      <div class="chip"><span class="dot ${net.transport !== 'none' ? 'ok' : 'warn'}"></span>${transport}<span class="val">${esc(net.ip || 'No IP')}</span></div>`;
  }

  function networkWidgetHtml() {
    const net = bridge.network();
    const dev = bridge.device();
    const online = net.transport && net.transport !== 'none';
    return `
      <div class="widget-head">
        <div class="widget-ico" style="background: rgba(183,156,255,0.12)">${icon('network', { color: '#B79CFF' })}</div>
        <div style="flex:1;min-width:0">
          <div class="widget-title">Network</div>
          <div class="widget-sub">${esc(dev.model || 'Shield')} · ${esc(transportLabel(net))}</div>
        </div>
        <div class="widget-status ${online ? 'ok' : ''}">${online ? 'Online' : 'Offline'}</div>
      </div>
      <div class="cells">
        <div class="cell"><span class="k">IP</span><span class="v">${esc(net.ip || '—')}</span></div>
        <div class="cell"><span class="k">DNS</span><span class="v">${esc(net.privateDnsActive ? (dnsName(net.privateDnsHost) || 'Private') : 'Default')}</span></div>
        <div class="cell"><span class="k">Tailnet</span><span class="v">${net.vpn ? 'Up' : 'Off'}</span></div>
      </div>`;
  }

  function pendingWidgetHtml(title, sub, ico, tint, color, note, statusText, extraCls) {
    return `
      <div class="widget ${extraCls || ''}">
        <div class="widget-head">
          <div class="widget-ico" style="background:${tint}">${icon(ico, { color })}</div>
          <div style="flex:1;min-width:0">
            <div class="widget-title">${esc(title)}</div>
            <div class="widget-sub">${esc(sub)}</div>
          </div>
          <div class="widget-status">${esc(statusText || 'Not connected')}</div>
        </div>
        <div class="widget-note">${esc(note)}</div>
      </div>`;
  }

  function plexData() {
    return (hl.data && hl.data.plex) || null;
  }

  function progressHtml(p) {
    if (p == null) return '';
    const pct = Math.max(2, Math.round(p * 100));
    return `<div class="progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>`;
  }

  function plexHeroHtml(item) {
    const art = homelab.art(item.backdrop);
    return `
      <div class="hero plex" data-zone="hero">
        <div class="hero-art">${art
          ? `<img class="backdrop" alt="" src="${esc(art)}" data-fallback="none">`
          : icon('play', { size: 96, color: '#2A3346' })}</div>
        <div class="hero-body">
          <div class="eyebrow">On Deck · Plex</div>
          <h1 class="hero-title">${esc(item.title)}</h1>
          ${item.subtitle ? `<div class="hero-meta">${esc(item.subtitle)}</div>` : ''}
          ${progressHtml(item.progress)}
          <div class="hero-actions">
            <button class="pill primary" data-nav data-action="plex" data-uri="${esc(item.uri || '')}" data-play="1" data-key="hero:resume">${icon('play', { size: 20 })}Resume in Plex</button>
            <button class="pill" data-nav data-action="detail" data-rk="${esc(item.showKey || item.ratingKey)}" data-key="hero:details">${icon('info', { size: 20 })}Details</button>
            <button class="pill round" data-nav data-action="apps" data-key="hero:apps" aria-label="All apps">${icon('grid', { size: 22 })}</button>
          </div>
        </div>
      </div>`;
  }

  const plexHeroActive = () => { const p = plexData(); return !!(p && p.onDeck && p.onDeck.length); };

  function heroHtml() {
    if (plexHeroActive()) return plexHeroHtml(plexData().onDeck[0]);
    const recents = installedRecents();
    const r = recents[0];
    if (!r) {
      return `
        <div class="hero" data-zone="hero">
          <div class="hero-art">${icon('grid', { size: 120, color: '#2A3346', strokeWidth: 1.2 })}</div>
          <div class="hero-body">
            <div class="eyebrow">Welcome home</div>
            <h1 class="hero-title">Korodi Home</h1>
            <div class="hero-meta">Open an app and it'll show up here.</div>
            <div class="hero-actions">
              <button class="pill primary" data-nav data-action="apps" data-key="hero:apps">${icon('grid', { size: 20 })}All apps</button>
              <button class="pill" data-nav data-action="settings" data-panel="settings" data-key="hero:settings">${icon('gear', { size: 20 })}Settings</button>
            </div>
          </div>
        </div>`;
    }
    const a = r.app;
    return `
      <div class="hero" data-zone="hero">
        <div class="hero-art">${appArt(a, true)}</div>
        <div class="hero-body">
          <div class="eyebrow">Jump back in</div>
          <h1 class="hero-title">${esc(a.label)}</h1>
          <div class="hero-meta">Opened ${esc(relTime(r.t))} · ${CATEGORY_LABEL[uiCategory(a)]}</div>
          <div class="hero-actions">
            <button class="pill primary" data-nav data-action="launch" data-pkg="${esc(a.package)}" data-ctx="hero" data-key="hero:open">${icon('play', { size: 20 })}Open</button>
            <button class="pill" data-nav data-action="info" data-pkg="${esc(a.package)}" data-key="hero:info">${icon('info', { size: 20 })}App info</button>
            <button class="pill round" data-nav data-action="apps" data-key="hero:apps" aria-label="All apps">${icon('grid', { size: 22 })}</button>
          </div>
        </div>
      </div>`;
  }

  function favoritesHtml() {
    const favs = installedFavorites();
    const tiles = favs.map((a) => `
      <button class="tile ${state.moving === a.package ? 'moving' : ''}" data-nav data-action="launch"
        data-pkg="${esc(a.package)}" data-ctx="fav" data-key="fav:${esc(a.package)}">
        ${appArt(a, false)}
        <span class="name">${esc(a.label)}</span>
      </button>`).join('');
    const hint = state.moving ? 'Left / Right to move · OK to drop' : 'Hold OK for options';
    return `
      <section class="row">
        <div class="row-head"><h2>Favorites</h2><span class="hint">${hint}</span></div>
        <div class="tiles" data-zone="favorites">
          ${tiles}
          <button class="tile dashed" data-nav data-action="apps" data-key="fav:__all">
            ${icon('grid', { size: 32, color: '#9AA3B2' })}
            <span class="name">All apps</span>
          </button>
        </div>
      </section>`;
  }

  function recentsHtml() {
    const rest = installedRecents().slice(plexHeroActive() ? 0 : 1, plexHeroActive() ? 5 : 6);
    if (!rest.length) return '';
    const cards = rest.map(({ app: a, t }) => `
      <button class="card" data-nav data-action="launch" data-pkg="${esc(a.package)}" data-ctx="recent" data-key="recent:${esc(a.package)}" aria-label="${esc(a.label)}, opened ${esc(relTime(t))}">
        <span class="art">${appArt(a, true)}</span>
        <span class="cap">${esc(a.label)}</span>
      </button>`).join('');
    return `
      <section class="row">
        <div class="row-head"><h2>Recently used</h2><span class="hint">Hold OK to remove</span></div>
        <div class="cards" data-zone="recents">${cards}</div>
      </section>`;
  }

  const STATE_LABEL = { playing: 'Playing', paused: 'Paused', buffering: 'Buffering' };

  function nowPlayingHtml() {
    const list = (hl.data && hl.data.nowPlaying) || [];
    if (!list.length) return '';
    const cards = list.slice(0, 3).map((s) => {
      const poster = homelab.art(s.poster);
      const who = [s.user, s.player].filter(Boolean).join(' · ');
      const tag = s.transcode === 'transcode' ? 'Transcoding' : s.transcode === 'copy' ? 'Direct stream' : 'Direct play';
      return `
      <button class="np" data-nav data-action="detail" data-rk="${esc(s.type === 'episode' && s.showKey ? s.showKey : s.ratingKey)}" data-key="np:${esc(s.sessionKey)}"
        aria-label="${esc(s.user || 'Someone')} is ${esc((STATE_LABEL[s.state] || 'playing').toLowerCase())} ${esc(s.title)}">
        <span class="np-art ${s.type === 'track' ? 'square' : ''}">${poster ? `<img alt="" src="${esc(poster)}" data-fallback="none">` : icon('play', { size: 36, color: '#2A3346' })}</span>
        <span class="np-body">
          <span class="np-state ${esc(s.state)}">${icon(s.state === 'paused' ? 'pause' : 'play', { size: 14 })}${STATE_LABEL[s.state] || 'Playing'}</span>
          <span class="np-title">${esc(s.title)}</span>
          ${s.subtitle ? `<span class="np-sub">${esc(s.subtitle)}</span>` : ''}
          <span class="np-who">${esc(who)}</span>
          ${progressHtml(s.progress)}
          <span class="np-tag">${tag}</span>
        </span>
      </button>`;
    }).join('');
    return `
      <section class="row">
        <div class="row-head"><h2>Now playing</h2><span class="hint">${list.length} stream${list.length === 1 ? '' : 's'} on Plex</span></div>
        <div class="np-row" data-zone="np">${cards}</div>
      </section>`;
  }

  function continueHtml() {
    const p = plexData();
    const deck = p && p.onDeck ? p.onDeck.slice(1, 6) : [];
    if (!deck.length) return '';
    const cards = deck.map((it) => {
      const art = homelab.art(it.backdrop);
      return `
      <button class="card deck" data-nav data-action="plex" data-uri="${esc(it.uri || '')}" data-play="1" data-key="deck:${esc(it.ratingKey)}" aria-label="${esc(it.title)}${it.subtitle ? ', ' + esc(it.subtitle) : ''}">
        <span class="art">${art ? `<img class="banner" alt="" src="${esc(art)}" data-fallback="none">` : icon('play', { size: 48, color: '#2A3346' })}${progressHtml(it.progress)}</span>
        <span class="cap">${esc(it.title)}${it.subtitle ? `<span class="capsub">${esc(it.subtitle)}</span>` : ''}</span>
      </button>`;
    }).join('');
    return `
      <section class="row">
        <div class="row-head"><h2>Continue watching</h2><span class="hint">Plex</span></div>
        <div class="cards" data-zone="deck">${cards}</div>
      </section>`;
  }

  function recentlyAddedHtml() {
    const p = plexData();
    const items = p && p.recentlyAdded ? p.recentlyAdded.slice(0, 16) : [];
    if (!items.length) return '';
    const posters = items.map((it) => {
      const art = homelab.art(it.poster);
      return `
      <button class="poster" data-nav data-action="detail" data-rk="${esc(it.ratingKey)}" data-key="ra:${esc(it.ratingKey)}" aria-label="${esc(it.title)}${it.subtitle ? ', ' + esc(it.subtitle) : ''}">
        <span class="img">${art ? `<img alt="" src="${esc(art)}" loading="lazy" data-fallback="none">` : icon('play', { size: 40, color: '#2A3346' })}</span>
        <span class="t">${esc(it.title)}</span>
        <span class="s">${esc(it.subtitle || '')}</span>
      </button>`;
    }).join('');
    return `
      <section class="row">
        <div class="row-head"><h2>Recently added</h2><span class="hint">Plex</span></div>
        <div class="posters" data-zone="added">${posters}</div>
      </section>`;
  }

  function source(name) {
    const src = hl.data && hl.data.sources ? hl.data.sources[name] : null;
    return src || { enabled: false, ok: false };
  }

  /** Shared states for homelab widgets that have no data to show. */
  function homelabPlaceholder(name) {
    if (!hl.configured) return 'Set the homelab API URL to connect.';
    if (!hl.data) return hl.error ? `Homelab API: ${hl.error}` : 'Connecting to the homelab API\u2026';
    const src = source(name);
    if (!src.enabled) return 'Not configured on the homelab API.';
    if (!src.ok && src.error) return src.error;
    return 'Waiting for first update\u2026';
  }

  const NAS_STATUS = {
    connected: ['Connected', 'ok'],
    degraded: ['Degraded', 'warn'],
    stale: ['Mount hung', 'warn'],
    not_mounted: ['Not mounted', 'warn'],
    unreachable: ['Unreachable', 'bad'],
  };

  function nasWidgetHtml() {
    const nas = hl.data && hl.data.nas;
    const src = source('nas');
    if (!nas) {
      return pendingWidgetHtml('Synology NAS', 'smb://media', 'server', 'rgba(124,196,255,0.12)', '#7CC4FF',
        homelabPlaceholder('nas'), hl.configured && hl.data && src.enabled ? (src.error ? 'Error' : 'Waiting') : 'Not connected', 'tall');
    }
    const stale = !src.ok || !hl.ok;
    const [label, cls] = stale ? ['Stale', 'warn'] : (NAS_STATUS[nas.status] || ['Unknown', '']);
    const dsm = nas.dsm;
    const m = nas.mount || {};
    const smb = nas.smb || {};
    const pct = m.totalBytes ? Math.round((m.usedBytes / m.totalBytes) * 100) : null;
    const sub = [dsm && dsm.model, nas.host, dsm && dsm.temperatureC != null ? `${dsm.temperatureC}°C` : null]
      .filter(Boolean).join(' · ');
    const share = (m.source || '').replace(/^\/\//, '') || 'share';
    return `
      <div class="widget tall">
        <div class="widget-head">
          <div class="widget-ico" style="background: rgba(124,196,255,0.12)">${icon('server', { color: '#7CC4FF' })}</div>
          <div style="flex:1;min-width:0">
            <div class="widget-title">${esc(nas.name || 'NAS')}</div>
            <div class="widget-sub">${esc(sub)}</div>
          </div>
          <div class="widget-status ${cls}">${label}</div>
        </div>
        <div class="checks">
          <div class="check"><span class="dot ${smb.reachable ? 'ok' : 'bad'}"></span><span class="k">SMB</span><span class="v">${smb.reachable ? `Reachable · ${smb.latencyMs} ms` : 'No answer on :' + esc(smb.port || 445)}</span></div>
          <div class="check"><span class="dot ${m.mounted && !m.error ? 'ok' : m.mounted ? 'warn' : 'bad'}"></span><span class="k">Mount</span><span class="v">${m.mounted ? (m.error ? 'Not responding' : esc(share)) : 'Not mounted on the API host'}</span></div>
        </div>
        ${pct != null ? `
        <div class="meter">
          <div class="meter-row"><span>${fmtBytes(m.usedBytes)} used</span><span>${fmtBytes(m.freeBytes)} free of ${fmtBytes(m.totalBytes)}</span></div>
          <div class="meter-bar ${pct >= 90 ? 'hot' : ''}"><span style="width:${pct}%"></span></div>
        </div>` : ''}
      </div>`;
  }

  function renderHome() {
    const el = $('home');
    withPreservedScroll(el, () => {
      el.innerHTML = `
        <div class="scroll"><div class="home-inner">
          <header class="topbar">
            <div class="clock-wrap"><div class="clock" id="clock"></div><div class="date" id="date"></div></div>
            <div class="top-actions" data-zone="top">
              <div id="chips" style="display:flex;gap:14px">${chipsHtml()}</div>
              <button class="icon-btn" data-nav data-action="search" data-key="top:search" aria-label="Search apps">${icon('search', { size: 22, color: '#F2F4F8' })}</button>
              <button class="icon-btn ${availableUpdate() ? 'has-badge' : ''}" data-nav data-action="panel" data-key="top:panel" aria-label="${availableUpdate() ? 'Quick panel, update available' : 'Quick panel'}">${icon('gear', { size: 22, color: '#F2F4F8' })}</button>
            </div>
          </header>
          <div class="hero-row">
            ${heroHtml()}
            <div class="widgets">
              <div class="widget" id="w-network">${networkWidgetHtml()}</div>
              ${nasWidgetHtml()}
            </div>
          </div>
          ${nowPlayingHtml()}
          ${favoritesHtml()}
          ${continueHtml()}
          ${recentlyAddedHtml()}
          ${recentsHtml()}
        </div></div>`;
    });
    tickClock();
  }

  function refreshStatus() {
    if (state.screen !== 'home') return;
    const chips = $('chips');
    const w = $('w-network');
    if (chips) chips.innerHTML = chipsHtml();
    if (w) w.innerHTML = networkWidgetHtml();
  }

  function defaultHomeFocus() {
    const favs = installedFavorites();
    return nav.focusKey(favs.length ? `fav:${favs[0].package}` : 'hero:open')
      || nav.focusKey('hero:apps')
      || nav.focusFirst($('home'));
  }

  // ---- Rendering: All apps ------------------------------------------------------------
  function renderApps() {
    const el = $('apps');
    el.innerHTML = `
      <div class="scroll"><div class="apps-inner">
        <header class="apps-head" data-zone="apps-head">
          <button class="icon-btn" data-nav data-action="home" data-key="apps:back" aria-label="Back to home">${icon('back', { size: 22, color: '#F2F4F8' })}</button>
          <h1>All apps</h1>
          <span class="count" id="apps-count"></span>
          <div class="search">
            <label for="apps-q" class="sr-only">Search apps</label>
            ${icon('search', { size: 22, color: '#9AA3B2' })}
            <input id="apps-q" type="search" data-nav data-key="apps:search" placeholder="Search apps"
              autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" value="${esc(state.query)}">
          </div>
        </header>
        <div class="filters" role="group" aria-label="Filter apps" data-zone="filters" id="apps-filters"></div>
        <div class="grid" role="list" data-zone="grid" id="apps-grid"></div>
        <footer class="legend">
          <span><kbd>OK</kbd>Open</span>
          <span><kbd>Hold OK</kbd>Favorite · Hide · App info</span>
          <span><kbd>Back</kbd>Home</span>
        </footer>
      </div></div>`;
    const input = $('apps-q');
    input.addEventListener('input', () => { state.query = input.value; renderAppsGrid(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); nav.focusFirst($('apps-grid')) || nav.focusFirst($('apps-filters')); }
    });
    renderAppsFilters();
    renderAppsGrid();
  }

  function filteredApps(filter) {
    const q = state.query.trim().toLowerCase();
    return state.apps.filter((a) => {
      const hidden = isHidden(a);
      if (filter === 'hidden') { if (!hidden) return false; } else {
        if (hidden) return false;
        if (filter !== 'all' && uiCategory(a) !== filter) return false;
      }
      return !q || a.label.toLowerCase().includes(q) || a.package.toLowerCase().includes(q);
    });
  }

  function renderAppsFilters() {
    const box = $('apps-filters');
    if (!box) return;
    box.innerHTML = FILTERS.map(([id, label]) => {
      const n = filteredApps(id).length;
      const on = state.filter === id;
      return `<button class="filter ${on ? 'on' : ''}" data-nav data-action="filter" data-filter="${id}" data-key="filter:${id}" aria-pressed="${on}">${label}<span class="n">${n}</span></button>`;
    }).join('');
  }

  function renderAppsGrid() {
    const grid = $('apps-grid');
    if (!grid) return;
    const list = filteredApps(state.filter);
    const count = $('apps-count');
    if (count) count.textContent = `${state.apps.filter((a) => !isHidden(a)).length} installed`;
    if (!list.length) {
      grid.innerHTML = `<div class="empty">${state.query ? 'No apps match that search.' : 'Nothing here.'}</div>`;
    } else {
      grid.innerHTML = list.map((a) => `
        <button class="app ${isHidden(a) ? 'is-hidden' : ''}" role="listitem" data-nav data-action="launch"
          data-pkg="${esc(a.package)}" data-ctx="apps" data-key="app:${esc(a.package)}">
          ${isFavorite(a.package) ? `<span class="badge" aria-label="Favorite">${icon('star', { size: 16 })}</span>` : ''}
          ${appArt(a, false)}
          <span class="txt"><span class="name" style="display:block">${esc(a.label)}</span><span class="sub" style="display:block">${CATEGORY_LABEL[uiCategory(a)]} · ${esc(a.package)}</span></span>
        </button>`).join('');
    }
    renderAppsFilters();
  }

  // ---- Overlays -----------------------------------------------------------------------
  function mountOverlay(html, focusSel) {
    const root = $('overlay-root');
    root.innerHTML = html;
    const ov = root.firstElementChild;
    requestAnimationFrame(() => ov.classList.add('open'));
    const dialog = ov.querySelector('[role="dialog"]');
    nav.setScope(dialog);
    const target = focusSel ? dialog.querySelector(focusSel) : null;
    nav.focus(target || dialog.querySelector('[data-nav]'), { scroll: false });
  }

  function closeOverlay(restoreFocus) {
    const ov = state.overlay;
    if (!ov) return;
    state.overlay = null;
    nav.setScope(null);
    const root = $('overlay-root');
    const el = root.firstElementChild;
    if (el) {
      el.classList.remove('open');
      setTimeout(() => { if (!state.overlay) root.innerHTML = ''; }, 200);
    }
    if (restoreFocus !== false) {
      const screen = $(state.screen);
      if (!nav.focusKey(ov.originKey, screen)) {
        if (state.screen === 'home') defaultHomeFocus(); else nav.focusFirst(screen);
      }
    }
  }

  function semverGt(a, b) {
    const pa = String(a || '').split('.').map(Number);
    const pb = String(b || '').split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    }
    return false;
  }

  /** {versionName} when the API has a newer launcher than this one, else null. */
  function availableUpdate() {
    const rel = hl.data && hl.data.launcher;
    const cur = bridge.device().launcherVersion;
    return rel && rel.versionName && semverGt(rel.versionName, cur) ? rel : null;
  }

  function homelabStatusHtml() {
    if (!hl.configured) return '<span class="dot"></span>Not set';
    if (hl.ok) return `<span class="dot ok"></span>Updated ${esc(relTime(hl.fetchedAt))}`;
    return `<span class="dot warn"></span>${esc(hl.error || 'Connecting')}`;
  }


  // ---- TV control (quick panel) -------------------------------------------------------
  const TV_TIMERS = [0, 15, 30, 60, 90];
  const TV_STATUS = {
    idle: ['Not set up', ''],
    off: ['Network debugging off', 'warn'],
    authorizing: ['Waiting for Allow on screen…', 'warn'],
    ready: ['Ready', 'ok'],
    error: ['Not connected', 'bad'],
  };

  function fmtClockTime(ms) {
    const t = new Date(ms);
    let h = t.getHours();
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${String(t.getMinutes()).padStart(2, '0')} ${ap}`;
  }

  function tvTimerText() {
    const end = state.tv && state.tv.timerEndsAt;
    if (!end || end <= Date.now()) return 'Pauses playback, then turns the TV off.';
    const mins = Math.max(1, Math.round((end - Date.now()) / 60000));
    return `Sleeps at ${fmtClockTime(end)} · in ${mins} min`;
  }

  function tvSectionInner() {
    const tv = state.tv || { state: 'idle' };
    const ready = tv.state === 'ready';
    const [label, cls] = TV_STATUS[tv.state] || TV_STATUS.idle;
    const timerOn = !!(tv.timerEndsAt && tv.timerEndsAt > Date.now());
    const pick = timerOn ? state.tvTimerPick : 0;
    let setup = '';
    if (tv.state === 'off') {
      setup = `<p class="tv-help">Turn on <b>Network debugging</b> in Developer options, then press Enable.</p>
        <div class="hero-actions">
          <button class="pill primary" data-nav data-action="settings" data-panel="developer" data-key="panel:tv:dev">${icon('code', { size: 20 })}Developer options</button>
          <button class="pill" data-nav data-action="tv-connect" data-key="panel:tv:connect">${icon('reload', { size: 20 })}Enable</button>
        </div>`;
    } else if (!ready) {
      const why = tv.state === 'authorizing'
        ? 'Pick <b>Always allow from this computer</b>, then <b>Allow</b>.'
        : (tv.error ? esc(tv.error) + '.' : 'Lets the launcher press buttons for you: TV power, input switching, a sleep timer and (soon) your phone remote.');
      setup = `<p class="tv-help">${why}</p>
        <div class="hero-actions">
          <button class="pill primary" data-nav data-action="tv-connect" data-key="panel:tv:connect">${icon('remote', { size: 20 })}${tv.state === 'authorizing' ? 'Waiting…' : 'Enable TV control'}</button>
        </div>`;
    }
    return `
      <div class="section-label">TV</div>
      <div class="status-row"><span>TV control</span><span class="v"><span class="dot ${cls}"></span>${label}</span></div>
      ${setup}
      ${ready ? `
      <div class="tv-controls">
        <button class="pill" data-nav data-action="tv-act" data-act="tv_off" data-key="panel:tv:off">${icon('power', { size: 20 })}TV off</button>
        <button class="pill" data-nav data-action="tv-act" data-act="input_shield" data-key="panel:tv:input">${icon('input', { size: 20 })}Switch to Shield</button>
      </div>
      <div class="tv-timer">
        <div class="tv-timer-head">${icon('moon', { size: 20, color: '#9AA3B2' })}<span>Sleep timer</span><span class="tv-timer-text" id="tv-timer-text">${tvTimerText()}</span></div>
        <div class="chips">
          ${TV_TIMERS.map((m) => `<button class="chip-btn ${m === pick ? 'on' : ''}" data-nav data-action="tv-timer" data-minutes="${m}"
            data-key="panel:tv:timer:${m}" aria-pressed="${m === pick}">${m ? `${m} min` : 'Off'}</button>`).join('')}
        </div>
      </div>` : ''}`;
  }

  /** Re-render the TV section in place, keeping focus on the same control if it still exists. */
  function updateTvSection() {
    const el = $('tv-section');
    if (!el) return;
    const active = document.activeElement;
    const hadFocus = el.contains(active);
    const key = hadFocus && active.dataset ? active.dataset.key : null;
    el.innerHTML = tvSectionInner();
    if (hadFocus) {
      const dialog = el.closest('[role="dialog"]');
      if (!(key && nav.focusKey(key, el))) nav.focus(el.querySelector('[data-nav]') || dialog.querySelector('[data-nav]'));
    }
  }

  function tvAct(act) {
    if (!state.tv || state.tv.state !== 'ready') {
      toast('Enable TV control first');
      return;
    }
    bridge.tv.action(act);
  }

  // ---- Phone remote pairing (quick panel) ---------------------------------------------
  function qrSvg(text) {
    if (typeof window.qrcode !== 'function' || !text) return '';
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
  }

  function remoteSectionInner() {
    const r = bridge.remote.info();
    state.remote = r;
    if (!r || !r.running) {
      return `<div class="section-label">Phone remote</div>
        <p class="tv-help">The remote server isn’t running. Reload the launcher, or check that port 8790 is free.</p>`;
    }
    const lan = (r.urls || []).find((u) => u.kind === 'lan');
    const tail = (r.urls || []).find((u) => u.kind === 'tailnet');
    const n = r.clients || 0;
    return `
      <div class="section-label">Phone remote</div>
      <div class="remote-pair">
        <div class="qr" aria-label="QR code to open the phone remote">${qrSvg(r.qrUrl)}</div>
        <div class="remote-info">
          <p class="tv-help">Scan with your phone’s camera, then choose <b>Add to Home Screen</b>.</p>
          <div class="remote-addr">${esc(lan ? lan.url.replace('http://', '') : '')}</div>
          ${tail ? `<div class="remote-sub">Tailscale: ${esc(tail.url.replace('http://', ''))}</div>` : ''}
          <div class="remote-pin-label">Pairing code</div>
          <div class="remote-pin">${esc(String(r.pin || '').replace(/(\d{3})(\d{3})/, '$1 $2'))}</div>
          <div class="remote-sub" id="remote-clients">${n ? `${n} phone${n === 1 ? '' : 's'} connected` : 'No phones connected'}</div>
        </div>
      </div>
      <div class="hero-actions">
        <button class="pill" data-nav data-action="remote-reset" data-key="panel:remote:reset">${icon('close', { size: 20 })}Sign out all phones</button>
      </div>`;
  }

  function updateRemoteSection() {
    const el = $('remote-section');
    if (!el) return;
    const active = document.activeElement;
    const key = el.contains(active) && active.dataset ? active.dataset.key : null;
    el.innerHTML = remoteSectionInner();
    if (key) nav.focusKey(key, el);
  }

  function openPanel() {
    const originKey = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    closeOverlay(false);
    state.overlay = { type: 'panel', originKey };
    const net = bridge.network();
    const dev = bridge.device();
    const km = findKeyMapper();
    const shortcuts = [
      ['display', 'Display', 'display'], ['sound', 'Sound', 'sound'], ['network', 'Network', 'wifi'],
      ['apps', 'Apps', 'apps'], ['developer', 'Developer', 'code'], ['settings', 'All settings', 'gear'],
    ];
    const dnsVal = net.privateDnsActive ? esc(net.privateDnsHost || 'On')
      : (net.privateDnsMode === 'off' ? 'Off' : 'Automatic');
    const transport = net.transport === 'ethernet' ? 'Ethernet' : net.transport === 'wifi' ? 'Wi-Fi' : (net.transport || 'Unknown');
    mountOverlay(`
      <div class="overlay">
        <div class="scrim"></div>
        <aside class="panel" role="dialog" aria-modal="true" aria-labelledby="panel-title" data-zone="panel">
          <div class="scroll"><div class="panel-inner">
          <div class="panel-head">
            <div><h1 id="panel-title">Quick panel</h1><p>Korodi Home v${esc(dev.launcherVersion || '?')}${dev.devUrl ? ' (dev UI)' : ''} · Back closes</p></div>
            <button class="icon-btn" data-nav data-action="close" data-key="panel:close" aria-label="Close quick panel">${icon('close', { size: 22, color: '#F2F4F8' })}</button>
          </div>
          <div class="tv-section" id="tv-section">${tvSectionInner()}</div>
          <div class="tv-section" id="remote-section">${remoteSectionInner()}</div>
          <div>
            <div class="section-label">Status</div>
            <div class="status-list">
              <div class="status-row"><span>${state.byPkg.has('com.tailscale.ipn') ? 'Tailscale' : 'VPN'}</span><span class="v"><span class="dot ${net.vpn ? 'ok' : ''}"></span>${net.vpn ? 'Connected' : 'Off'}</span></div>
              <div class="status-row"><span>Private DNS</span><span class="v">${dnsVal}</span></div>
              <div class="status-row"><span>Network</span><span class="v">${esc(transport)} · ${esc(net.ip || 'No IP')}</span></div>
              <div class="status-row"><span>Homelab API</span><span class="v">${homelabStatusHtml()}</span></div>
            </div>
          </div>
          <div>
            <div class="section-label">Shortcuts</div>
            <div class="shortcuts">
              ${shortcuts.map(([panel, label, ic]) => `
                <button class="shortcut" data-nav data-action="settings" data-panel="${panel}" data-key="panel:${panel}">
                  ${icon(ic, { size: 24, color: '#C9D1DC' })}<span>${label}</span>
                </button>`).join('')}
            </div>
          </div>
          <div>
            <div class="section-label">Accent</div>
            <div class="swatches">
              ${ACCENTS.map((a) => `<button class="swatch ${a.color === state.cfg.accent ? 'on' : ''}" style="background:${a.color}"
                data-nav data-action="accent" data-color="${a.color}" data-key="panel:accent:${a.color}"
                aria-label="${a.name} accent" aria-pressed="${a.color === state.cfg.accent}"></button>`).join('')}
            </div>
          </div>
          <div>
            <div class="section-label">Ambient mode after</div>
            <div class="chips">
              ${AMBIENT_CHOICES.map((m) => `<button class="chip-btn ${m === state.cfg.ambientMinutes ? 'on' : ''}" data-nav data-action="ambient-set"
                data-minutes="${m}" data-key="panel:amb:${m}" aria-pressed="${m === state.cfg.ambientMinutes}">${m ? `${m} min` : 'Off'}</button>`).join('')}
            </div>
          </div>
          <div class="hero-actions" style="margin-top:auto">
            ${availableUpdate() ? `<button class="pill primary" data-nav data-action="update" data-key="panel:update">${icon('reload', { size: 20 })}Update to ${esc(availableUpdate().versionName)}</button>` : ''}
            <button class="pill" data-nav data-action="ambient-now" data-key="panel:ambient">${icon('display', { size: 20 })}Ambient</button>
            <button class="pill" data-nav data-action="reload" data-key="panel:reload">${icon('reload', { size: 20 })}Reload UI</button>
            ${km ? `<button class="pill" data-nav data-action="launch" data-pkg="${esc(km.package)}" data-ctx="panel" data-key="panel:keymapper">${icon('remote', { size: 20 })}Key Mapper</button>` : ''}
          </div>
          </div></div>
        </aside>
      </div>`, '#tv-section [data-nav]');
    bridge.tv.refresh();
  }

  function openMenu(pkg, ctx, originKey) {
    const app = state.byPkg.get(pkg);
    if (!app) return;
    closeOverlay(false);
    state.overlay = { type: 'menu', originKey, pkg, ctx };
    const items = [['open', 'Open', 'play']];
    if (ctx === 'fav' && installedFavorites().length > 1) items.push(['move', 'Move', 'right']);
    items.push(isFavorite(pkg) ? ['unfav', 'Remove from favorites', 'starOff'] : ['fav', 'Add to favorites', 'star']);
    if (ctx === 'recent' || ctx === 'hero') items.push(['forget', 'Remove from recents', 'clock']);
    items.push(isHidden(app) ? ['unhide', 'Show in All apps', 'eye'] : ['hide', 'Hide from All apps', 'eyeOff']);
    items.push(['info', 'App info', 'info']);
    mountOverlay(`
      <div class="overlay">
        <div class="scrim"></div>
        <div class="menu-wrap">
          <div class="menu" role="dialog" aria-modal="true" aria-labelledby="menu-title" data-zone="menu">
            <div class="menu-head">
              <img alt="" src="${esc(bridge.iconUrl(pkg))}" data-fallback="none">
              <div style="min-width:0"><h2 id="menu-title">${esc(app.label)}</h2><p>${esc(pkg)}</p></div>
            </div>
            ${items.map(([id, label, ic]) => `
              <button class="menu-item" data-nav data-action="menu" data-opt="${id}" data-key="menu:${id}">
                ${icon(ic, { size: 22 })}${label}
              </button>`).join('')}
          </div>
        </div>
      </div>`);
  }

  function runMenu(opt) {
    const ov = state.overlay;
    if (!ov || ov.type !== 'menu') return;
    const { pkg, originKey } = ov;
    closeOverlay(false);
    switch (opt) {
      case 'open': launchApp(pkg); break;
      case 'move':
        state.moving = pkg;
        renderHome();
        nav.focusKey(`fav:${pkg}`);
        return;
      case 'fav': toggleFavorite(pkg, true); break;
      case 'unfav': toggleFavorite(pkg, false); break;
      case 'forget':
        state.cfg.recents = state.cfg.recents.filter((r) => r.pkg !== pkg);
        save();
        toast('Removed from recents');
        break;
      case 'hide': setHidden(pkg, true); break;
      case 'unhide': setHidden(pkg, false); break;
      case 'info': bridge.appInfo(pkg); break;
      default: break;
    }
    rerender(originKey);
  }

  // ---- Detail screen (Plex item pages) ---------------------------------------------------
  const TYPE_LABEL = { movie: 'Movie', show: 'TV show', season: 'Season', episode: 'Episode', track: 'Music' };

  function fmtRuntime(ms) {
    if (!ms) return null;
    const m = Math.round(ms / 60000);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
  }

  /** The On Deck episode for a show (from the summary), if Plex has one queued. */
  function upNextFor(showKey) {
    const deck = (plexData() && plexData().onDeck) || [];
    return deck.find((it) => it.showKey && String(it.showKey) === String(showKey)) || null;
  }

  function openDetail(ratingKey, fromKey) {
    if (!ratingKey) return;
    if (!state.detail || state.screen !== 'detail') {
      state.detail = { stack: [], data: null, error: null, from: { screen: state.screen, key: fromKey || null } };
    }
    state.detail.stack.push({ key: String(ratingKey), focus: null });
    loadDetail();
  }

  async function loadDetail() {
    const d = state.detail;
    const top = d.stack[d.stack.length - 1];
    d.data = null;
    d.error = null;
    showScreen('detail');
    try {
      const data = await homelab.item(top.key);
      if (state.detail !== d || d.stack[d.stack.length - 1] !== top) return; // navigated away meanwhile
      d.data = data;
    } catch (e) {
      if (state.detail !== d) return;
      d.error = e.message || String(e);
    }
    renderDetail();
    if (!nav.focusKey(top.focus, $('detail'))) nav.focusFirst($('detail'));
  }

  function detailBack() {
    const d = state.detail;
    if (!d) return false;
    d.stack.pop();
    if (d.stack.length) { loadDetail(); return true; }
    const from = d.from;
    state.detail = null;
    showScreen(from.screen === 'detail' ? 'home' : from.screen, from.key);
    return true;
  }

  function detailActionsHtml(it) {
    const btns = [];
    if (it.type === 'show') {
      const next = upNextFor(it.ratingKey);
      if (next) {
        btns.push(`<button class="pill primary" data-nav data-action="plex" data-uri="${esc(next.uri || '')}" data-play="1" data-key="d:play">${icon('play', { size: 20 })}Resume ${esc(next.subtitle ? next.subtitle.split(' · ').slice(0, 2).join(' · ') : '')}</button>`);
      }
      btns.push(`<button class="pill ${next ? '' : 'primary'}" data-nav data-action="plex" data-uri="${esc(it.uri || '')}" data-play="0" data-key="d:open">${icon('grid', { size: 20 })}Open in Plex</button>`);
    } else if (it.type === 'season') {
      const next = it.children.find((c) => c.progress) || it.children.find((c) => !c.watched);
      if (next) btns.push(`<button class="pill primary" data-nav data-action="plex" data-uri="${esc(next.uri || '')}" data-play="1" data-key="d:play">${icon('play', { size: 20 })}${next.progress ? 'Resume' : 'Play'} E${esc(next.index)}</button>`);
      if (it.show && it.show.ratingKey) btns.push(`<button class="pill" data-nav data-action="detail" data-rk="${esc(it.show.ratingKey)}" data-key="d:show">${icon('back', { size: 20 })}${esc(it.show.title || 'Show')}</button>`);
    } else {
      btns.push(`<button class="pill primary" data-nav data-action="plex" data-uri="${esc(it.uri || '')}" data-play="1" data-key="d:play">${icon('play', { size: 20 })}${it.progress ? 'Resume' : 'Play'}</button>`);
      btns.push(`<button class="pill" data-nav data-action="plex" data-uri="${esc(it.uri || '')}" data-play="0" data-key="d:open">${icon('grid', { size: 20 })}Open in Plex</button>`);
      if (it.type === 'episode' && it.show && it.show.ratingKey) {
        btns.push(`<button class="pill" data-nav data-action="detail" data-rk="${esc(it.show.ratingKey)}" data-key="d:show">${icon('back', { size: 20 })}${esc(it.show.title || 'Show')}</button>`);
      }
    }
    return btns.join('');
  }

  function detailChildrenHtml(it) {
    if (!it.children || !it.children.length) return '';
    if (it.type === 'show') {
      const posters = it.children.map((c) => {
        const art = homelab.art(c.poster);
        const done = c.leafCount && c.viewedLeafCount >= c.leafCount;
        return `
        <button class="poster" data-nav data-action="detail" data-rk="${esc(c.ratingKey)}" data-key="d:child:${esc(c.ratingKey)}" aria-label="${esc(c.title)}">
          <span class="img">${art ? `<img alt="" src="${esc(art)}" loading="lazy" data-fallback="none">` : `<span class="season-num">${esc(c.index != null ? c.index : '')}</span>`}
            ${done ? `<span class="watched-badge">${icon('check', { size: 16 })}</span>` : ''}</span>
          <span class="t">${esc(c.title)}</span>
          <span class="s">${c.leafCount != null ? `${c.viewedLeafCount || 0} of ${c.leafCount} watched` : ''}</span>
        </button>`;
      }).join('');
      return `<section class="row"><div class="row-head"><h2>Seasons</h2><span class="hint">${it.children.length}</span></div>
        <div class="posters" data-zone="d-children">${posters}</div></section>`;
    }
    const eps = it.children.map((c) => {
      const art = homelab.art(c.still);
      return `
      <button class="ep" data-nav data-action="plex" data-uri="${esc(c.uri || '')}" data-play="1" data-key="d:child:${esc(c.ratingKey)}" aria-label="Episode ${esc(c.index)}, ${esc(c.title)}">
        <span class="ep-art">${art ? `<img alt="" src="${esc(art)}" loading="lazy" data-fallback="none">` : icon('play', { size: 32, color: '#2A3346' })}
          ${c.watched ? `<span class="watched-badge">${icon('check', { size: 16 })}</span>` : ''}
          ${progressHtml(c.progress)}</span>
        <span class="ep-title">${esc(c.index != null ? `${c.index}. ` : '')}${esc(c.title)}</span>
        <span class="ep-meta">${esc([fmtRuntime(c.durationMs), c.airDate].filter(Boolean).join(' · '))}</span>
        ${c.summary ? `<span class="ep-sum">${esc(c.summary)}</span>` : ''}
      </button>`;
    }).join('');
    return `<section class="row"><div class="row-head"><h2>Episodes</h2><span class="hint">${it.viewedLeafCount || 0} of ${it.leafCount || it.children.length} watched</span></div>
      <div class="eps" data-zone="d-children">${eps}</div></section>`;
  }

  function renderDetail() {
    const el = $('detail');
    const d = state.detail;
    if (!d) { el.innerHTML = ''; return; }
    if (!d.data) {
      el.innerHTML = `
        <div class="d-empty">
          ${d.error ? `<div class="d-msg">${esc(d.error)}</div>
            <button class="pill" data-nav data-action="detail-back" data-key="d:back">${icon('back', { size: 20 })}Back</button>`
          : '<div class="d-msg">Loading\u2026</div>'}
        </div>`;
      return;
    }
    const it = d.data;
    const bg = homelab.art(it.backdrop);
    const poster = homelab.art(it.type === 'episode' ? it.still || it.poster : it.poster);
    // Episodes and seasons: the show name goes up top, the episode/season name is the headline.
    const sub = (it.subtitle || '').split(' · ');
    let eyebrow = TYPE_LABEL[it.type] || 'Plex';
    let title = it.title;
    if (it.type === 'episode') {
      eyebrow = [(it.show && it.show.title) || it.title, sub.slice(0, 2).join(' · ')].filter(Boolean).join(' · ');
      title = sub.slice(2).join(' · ') || it.title;
    } else if (it.type === 'season') {
      eyebrow = (it.show && it.show.title) || it.title;
      title = it.subtitle || it.title;
    }
    const meta = [
      it.year,
      it.contentRating,
      it.type === 'movie' || it.type === 'episode' ? fmtRuntime(it.durationMs) : null,
      it.type === 'show' && it.leafCount ? `${it.leafCount} episodes` : null,
      it.rating ? `\u2605 ${Number(it.rating).toFixed(1)}` : null,
    ].filter(Boolean);
    const cast = (it.cast || []).slice(0, 8).map((c) => {
      const ph = homelab.art(c.photo);
      return `<div class="cast"><span class="cast-ph">${ph ? `<img alt="" src="${esc(ph)}" loading="lazy" data-fallback="none">` : esc((c.name || '?').charAt(0))}</span>
        <span class="cast-n">${esc(c.name)}</span><span class="cast-r">${esc(c.role || '')}</span></div>`;
    }).join('');
    withPreservedScroll(el, () => {
      el.innerHTML = `
        <div class="d-bg">${bg ? `<img alt="" src="${esc(bg)}" data-fallback="none">` : ''}</div>
        <div class="d-scrim"></div>
        <div class="scroll"><div class="d-inner">
          <div class="d-head">
            <div class="d-poster ${it.type === 'episode' ? 'wide' : ''}">${poster ? `<img alt="" src="${esc(poster)}" data-fallback="none">` : icon('play', { size: 64, color: '#2A3346' })}</div>
            <div class="d-info">
              <div class="eyebrow">${esc(eyebrow)}</div>
              <h1 class="d-title">${esc(title)}</h1>
              ${meta.length ? `<div class="d-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('')}</div>` : ''}
              ${it.genres && it.genres.length ? `<div class="d-genres">${it.genres.map((g) => `<span>${esc(g)}</span>`).join('')}</div>` : ''}
              ${it.tagline ? `<div class="d-tagline">${esc(it.tagline)}</div>` : ''}
              ${it.summary ? `<p class="d-summary">${esc(it.summary)}</p>` : ''}
              ${it.directors && it.directors.length ? `<div class="d-credit">Directed by ${esc(it.directors.join(', '))}</div>` : ''}
              ${it.progress ? `<div class="d-progress">${progressHtml(it.progress)}<span>${Math.round(it.progress * 100)}% watched</span></div>` : ''}
              <div class="hero-actions" data-zone="d-actions">${detailActionsHtml(it)}</div>
            </div>
          </div>
          ${detailChildrenHtml(it)}
          ${cast ? `<section class="row"><div class="row-head"><h2>Cast</h2></div><div class="cast-row">${cast}</div></section>` : ''}
        </div></div>`;
    });
  }

  // ---- Screens ------------------------------------------------------------------------
  function rerender(focusKey) {
    if (state.screen === 'detail') {
      renderDetail();
      if (!nav.focusKey(focusKey, $('detail'))) nav.focusFirst($('detail'));
      return;
    }
    if (state.screen === 'home') {
      renderHome();
      if (!nav.focusKey(focusKey, $('home'))) defaultHomeFocus();
    } else {
      withPreservedScroll($('apps'), () => { renderAppsGrid(); });
      if (!nav.focusKey(focusKey, $('apps'))) nav.focusFirst($('apps-grid')) || nav.focusFirst($('apps'));
    }
  }

  function showScreen(name, focusKey) {
    state.screen = name;
    $('home').hidden = name !== 'home';
    $('apps').hidden = name !== 'apps';
    $('detail').hidden = name !== 'detail';
    nav.setScreen($(name));
    if (name === 'detail') {
      renderDetail();
      if (!nav.focusKey(focusKey, $('detail'))) nav.focusFirst($('detail'));
    } else if (name === 'home') {
      renderHome();
      if (!nav.focusKey(focusKey, $('home'))) defaultHomeFocus();
    } else {
      renderApps();
      if (!nav.focusKey(focusKey, $('apps'))) nav.focusFirst($('apps-grid')) || nav.focusFirst($('apps'));
    }
  }

  function goHomeTop() {
    const sc = $('home').querySelector('.scroll');
    if (sc) sc.scrollTo({ top: 0, behavior: 'smooth' });
    defaultHomeFocus();
  }

  function back() {
    if (state.moving) { endMove(); return; }
    if (state.overlay) { closeOverlay(); return; }
    if (state.screen === 'detail') { detailBack(); return; }
    if (state.screen === 'apps') {
      if (state.query) {
        state.query = '';
        const input = $('apps-q');
        if (input) input.value = '';
        renderAppsGrid();
        return;
      }
      showScreen('home');
      return;
    }
    goHomeTop();
  }

  // ---- Input --------------------------------------------------------------------------
  function activate(el) {
    if (!el || !el.dataset) return;
    const d = el.dataset;
    switch (d.action) {
      case 'launch': launchApp(d.pkg); break;
      case 'info': bridge.appInfo(d.pkg); break;
      case 'plex': openPlex(d.uri || null, d.play === '1'); break;
      case 'detail': {
        if (state.screen === 'detail' && state.detail && state.detail.stack.length) {
          state.detail.stack[state.detail.stack.length - 1].focus = d.key;
        }
        openDetail(d.rk, d.key);
        break;
      }
      case 'detail-back': detailBack(); break;
      case 'update': {
        if (!bridge.installUpdate()) toast('Set the homelab API first');
        closeOverlay();
        break;
      }
      case 'apps': state.filter = 'all'; showScreen('apps'); break;
      case 'home': showScreen('home'); break;
      case 'search':
        state.filter = 'all';
        showScreen('apps', 'apps:search');
        break;
      case 'panel': openPanel(); break;
      case 'close': closeOverlay(); break;
      case 'settings': bridge.settings(d.panel); break;
      case 'filter':
        state.filter = d.filter;
        renderAppsGrid();
        nav.focusKey(`filter:${d.filter}`);
        break;
      case 'accent':
        state.cfg.accent = d.color;
        save();
        applyAccent();
        document.querySelectorAll('.swatch').forEach((s) => {
          const on = s.dataset.color === d.color;
          s.classList.toggle('on', on);
          s.setAttribute('aria-pressed', String(on));
        });
        break;
      case 'reload': location.reload(); break;
      case 'tv-connect': bridge.tv.connect(); break;
      case 'remote-reset': {
        bridge.remote.reset();
        updateRemoteSection();
        toast('All phones signed out. Scan the new QR code to pair again.');
        break;
      }
      case 'tv-act': tvAct(d.act); break;
      case 'tv-timer': {
        if (!state.tv || state.tv.state !== 'ready') { toast('Enable TV control first'); break; }
        state.tvTimerPick = Number(d.minutes);
        // Show it immediately; native confirms (or reverts) a moment later via onTvState.
        state.tv = Object.assign({}, state.tv, { timerEndsAt: state.tvTimerPick ? Date.now() + state.tvTimerPick * 60000 : null });
        updateTvSection();
        bridge.tv.sleepTimer(state.tvTimerPick);
        break;
      }
      case 'ambient-set': {
        state.cfg.ambientMinutes = Number(d.minutes);
        save();
        document.querySelectorAll('.chip-btn[data-action="ambient-set"]').forEach((c) => {
          const on = Number(c.dataset.minutes) === state.cfg.ambientMinutes;
          c.classList.toggle('on', on);
          c.setAttribute('aria-pressed', String(on));
        });
        toast(state.cfg.ambientMinutes ? `Ambient mode after ${state.cfg.ambientMinutes} min idle` : 'Ambient mode off');
        break;
      }
      case 'ambient-now': closeOverlay(false); startAmbient(); break;
      case 'menu': runMenu(d.opt); break;
      default: break;
    }
  }

  function longPress(el) {
    if (!el || !el.dataset || !el.dataset.pkg) return;
    if (el.dataset.ctx === 'panel') return;
    openMenu(el.dataset.pkg, el.dataset.ctx, el.dataset.key);
  }

  let pressTimer = null;
  let pressFired = false;
  let pressEl = null;

  document.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    const inInput = active && active.tagName === 'INPUT';
    const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];

    if (state.moving) {
      e.preventDefault();
      if (dir === 'left') moveFavorite(-1);
      else if (dir === 'right') moveFavorite(1);
      else if ((e.key === 'Enter' || e.key === 'Escape') && !e.repeat) endMove();
      return;
    }

    if (dir) {
      if (inInput && (dir === 'left' || dir === 'right')) return; // caret movement
      e.preventDefault();
      nav.move(dir); // focusing the target blurs the input (and dismisses the IME)
      return;
    }

    if (e.key === 'Escape') { e.preventDefault(); back(); return; }

    if (e.key === 'Enter' && !inInput) {
      e.preventDefault();
      if (e.repeat || pressEl) return;
      if (!active || !active.hasAttribute('data-nav')) return;
      pressEl = active;
      pressFired = false;
      clearTimeout(pressTimer);
      if (active.dataset.pkg && active.dataset.ctx !== 'panel') {
        pressTimer = setTimeout(() => { pressFired = true; longPress(pressEl); }, LONG_PRESS_MS);
      }
    }
  });

  document.addEventListener('keyup', (e) => {
    if (e.key !== 'Enter' || !pressEl) return;
    e.preventDefault();
    clearTimeout(pressTimer);
    const el = pressEl;
    pressEl = null;
    if (!pressFired && document.activeElement === el) activate(el);
  });

  window.addEventListener('blur', () => { clearTimeout(pressTimer); pressEl = null; });

  // Mouse / touch (browser preview, or a paired mouse).
  document.addEventListener('click', (e) => {
    if (e.detail === 0) return; // keyboard-synthesized; handled above
    const el = e.target.closest('[data-nav], .scrim');
    if (!el) return;
    if (el.classList.contains('scrim')) { closeOverlay(); return; }
    if (el.tagName === 'INPUT') return;
    activate(el);
  });
  document.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('[data-nav]');
    if (el && el.dataset.pkg) { e.preventDefault(); longPress(el); }
  });

  // ---- Clock & stage ------------------------------------------------------------------
  function tickClock() {
    if (state.remote && state.remote.pinExpiresAt && Date.now() > state.remote.pinExpiresAt && $('remote-section')) updateRemoteSection();
    const tt = $('tv-timer-text');
    if (tt) tt.textContent = tvTimerText();
    const c = $('clock');
    const d = $('date');
    if (!c || !d) return;
    const now = new Date();
    let h = now.getHours();
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    c.innerHTML = `${h}:${String(now.getMinutes()).padStart(2, '0')}<small>${ampm}</small>`;
    d.textContent = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function fitStage() {
    const vp = $('viewport');
    const w = vp.clientWidth || window.innerWidth;
    const h = vp.clientHeight || window.innerHeight;
    const s = Math.min(w / 1920, h / 1080);
    window.KH.stageScale = s;
    $('stage').style.transform = `translate(${(w - 1920 * s) / 2}px, ${(h - 1080 * s) / 2}px) scale(${s})`;
  }

  // ---- Homelab polling ----------------------------------------------------------------
  let homelabSig = null;
  function homelabSignature() {
    const d = hl.data || {};
    return JSON.stringify([
      hl.configured, hl.ok, !!hl.error,
      d.plex, d.nas && { ...d.nas, smb: d.nas.smb && d.nas.smb.reachable }, d.launcher && d.launcher.versionName,
      (d.nowPlaying || []).map((n) => [n.sessionKey, n.state, n.progress && Math.round(n.progress * 100)]),
      d.sources && Object.values(d.sources).map((x) => [x.ok, x.error]),
    ]);
  }

  async function refreshHomelab() {
    if (!hl.configured || document.hidden) return;
    await homelab.refresh();
    const sig = homelabSignature();
    if (sig === homelabSig) return;
    homelabSig = sig;
    if (ambient) { updateAmbientInfo(); return; }
    if (state.screen === 'home' && !state.overlay && !state.moving) {
      const key = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
      rerender(key);
    }
  }

  // ---- Ambient mode -------------------------------------------------------------------
  let ambient = null;          // { el, layers, slides, idx, front, timer, maxTimer, driftTimer }
  let lastInput = Date.now();

  function ambientSlides() {
    const d = hl.data || {};
    const seen = new Set();
    const out = [];
    const add = (it, label) => {
      const url = it && homelab.art(it.backdrop);
      if (!url || seen.has(url)) return;
      seen.add(url);
      out.push({ url, title: it.title, subtitle: it.subtitle, label });
    };
    (d.nowPlaying || []).forEach((it) => add(it, 'Now playing'));
    const rest = [];
    ((d.plex && d.plex.onDeck) || []).forEach((it) => rest.push([it, 'On Deck']));
    ((d.plex && d.plex.recentlyAdded) || []).forEach((it) => rest.push([it, 'Recently added']));
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    rest.forEach(([it, label]) => add(it, label));
    return out;
  }

  function ambientNowPlayingHtml() {
    const list = ((hl.data && hl.data.nowPlaying) || []).filter((s) => s.state !== 'paused').slice(0, 2);
    return list.map((s) => `
      <div class="amb-np">${icon('play', { size: 16 })}<span><b>${esc(s.user || 'Someone')}</b> is watching <b>${esc(s.title)}</b>${s.player ? ` · ${esc(s.player)}` : ''}</span></div>`).join('');
  }

  function updateAmbientInfo() {
    if (!ambient) return;
    const np = ambient.el.querySelector('.amb-nowplaying');
    if (np) np.innerHTML = ambientNowPlayingHtml();
    const fresh = ambientSlides();
    if (fresh.length) ambient.slides = fresh;
  }

  function ambientClock() {
    if (!ambient) return;
    const now = new Date();
    let h = now.getHours();
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    ambient.el.querySelector('.amb-time').innerHTML = `${h}:${String(now.getMinutes()).padStart(2, '0')}<small>${ampm}</small>`;
    ambient.el.querySelector('.amb-date').textContent = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function showSlide(i) {
    if (!ambient || !ambient.slides.length) return;
    const slide = ambient.slides[i % ambient.slides.length];
    const img = new Image();
    img.onload = () => {
      if (!ambient) return;
      const next = ambient.layers[ambient.front ^ 1];
      const cur = ambient.layers[ambient.front];
      next.style.backgroundImage = `url("${slide.url}")`;
      next.classList.remove('on');
      void next.offsetWidth; // restart the drift animation
      next.classList.add('on');
      cur.classList.remove('on');
      ambient.front ^= 1;
      const cap = ambient.el.querySelector('.amb-caption');
      cap.innerHTML = `<span class="amb-label">${esc(slide.label)}</span><span class="amb-title">${esc(slide.title)}</span>${slide.subtitle ? `<span class="amb-sub">${esc(slide.subtitle)}</span>` : ''}`;
    };
    img.onerror = () => { if (ambient) { ambient.idx += 1; setTimeout(() => showSlide(ambient && ambient.idx), 500); } };
    img.src = slide.url;
  }

  function startAmbient() {
    if (ambient) return;
    const el = document.createElement('div');
    el.id = 'ambient';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Ambient mode, press any button to exit');
    el.innerHTML = `
      <div class="amb-layer"></div><div class="amb-layer"></div>
      <div class="amb-scrim"></div>
      <div class="amb-nowplaying"></div>
      <div class="amb-bottom">
        <div class="amb-clock"><div class="amb-time"></div><div class="amb-date"></div></div>
        <div class="amb-caption"></div>
      </div>`;
    $('stage').appendChild(el);
    ambient = { el, layers: [...el.querySelectorAll('.amb-layer')], slides: ambientSlides(), idx: 0, front: 0 };
    el.querySelector('.amb-nowplaying').innerHTML = ambientNowPlayingHtml();
    ambientClock();
    requestAnimationFrame(() => el.classList.add('open'));
    showSlide(0);
    ambient.timer = setInterval(() => { ambient.idx += 1; showSlide(ambient.idx); ambientClock(); }, AMBIENT_SLIDE_MS);
    ambient.clockTimer = setInterval(ambientClock, 10000);
    // Shift the text a few px every minute so nothing sits still on the panel for an hour.
    ambient.driftTimer = setInterval(() => {
      el.querySelector('.amb-bottom').style.transform = `translate(${Math.round(Math.random() * 24 - 12)}px, ${Math.round(Math.random() * 16 - 8)}px)`;
    }, 60000);
    bridge.keepScreenOn(true);
    ambient.maxTimer = setTimeout(() => {
      // Hand the screen back to the system's own screensaver/sleep timers.
      bridge.keepScreenOn(false);
      clearInterval(ambient.timer);
    }, AMBIENT_MAX_MS);
  }

  function stopAmbient() {
    if (!ambient) return false;
    const a = ambient;
    ambient = null;
    clearInterval(a.timer); clearInterval(a.clockTimer); clearInterval(a.driftTimer); clearTimeout(a.maxTimer);
    bridge.keepScreenOn(false);
    a.el.classList.remove('open');
    setTimeout(() => a.el.remove(), 600);
    lastInput = Date.now();
    const active = document.activeElement;
    if (!active || !active.hasAttribute || !active.hasAttribute('data-nav')) {
      if (state.screen === 'home') defaultHomeFocus(); else nav.focusFirst($(state.screen));
    }
    refreshHomelab();
    return true;
  }

  // Any key wakes from ambient and is swallowed, so the first press never launches anything.
  window.addEventListener('keydown', (e) => {
    lastInput = Date.now();
    if (ambient) { e.preventDefault(); e.stopImmediatePropagation(); stopAmbient(); }
  }, true);
  ['click', 'touchstart', 'wheel'].forEach((t) => window.addEventListener(t, () => { lastInput = Date.now(); if (ambient) stopAmbient(); }, true));

  function checkIdle() {
    const mins = state.cfg && state.cfg.ambientMinutes;
    if (!mins || ambient || document.hidden || state.screen !== 'home' || state.overlay || state.moving) return;
    if (Date.now() - lastInput >= mins * 60000) startAmbient();
  }

  // ---- Native hooks -------------------------------------------------------------------
  window.__launcher = {
    onBack() { if (!stopAmbient()) back(); },
    onPause() { stopAmbient(); },
    onRemoteState(s) {
      const el = $('remote-clients');
      const n = (s && s.clients) || 0;
      if (el) el.textContent = n ? `${n} phone${n === 1 ? '' : 's'} connected` : 'No phones connected';
      if (n && state.remote && state.remote.clients === 0) toast('Phone remote connected');
      if (state.remote) state.remote.clients = n;
    },
    onTvState(s) {
      if (!s) return;
      const prev = state.tv || {};
      state.tv = s;
      if (s.message) toast(s.message);
      const same = prev.state === s.state && prev.error === s.error && prev.timerEndsAt === s.timerEndsAt;
      if (!same) updateTvSection();
    },
    onUpdateStatus(s) {
      const msg = {
        checking: 'Checking for an update\u2026',
        downloading: `Downloading ${s.message || 'update'}\u2026`,
        verifying: 'Verifying the download\u2026',
        installing: 'Installing \u2014 confirm on screen',
        installed: 'Updated',
        current: 'Already up to date',
        permission: s.message,
        error: `Update failed: ${s.message || 'unknown error'}`,
      }[s.state];
      if (msg) toast(msg);
    },
    onHome() {
      if (stopAmbient()) return;
      state.moving = null;
      closeOverlay(false);
      if (state.screen !== 'home') showScreen('home');
      else { renderHome(); goHomeTop(); }
      refreshHomelab();
    },
    onResume() {
      lastInput = Date.now();
      refreshApps();
      const key = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
      if (state.overlay) return;
      rerender(key);
      refreshHomelab();
    },
    onAppsChanged() {
      bridge.artVersion = Date.now();
      refreshApps();
      if (!state.overlay) {
        const key = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
        rerender(key);
      }
      toast('App list updated');
    },
    onMenu() {
      if (stopAmbient()) return;
      if (state.moving) return;
      if (state.overlay && state.overlay.type === 'panel') closeOverlay();
      else openPanel();
    },
  };

  // ---- Boot ---------------------------------------------------------------------------
  function boot() {
    state.cfg = loadConfig();
    applyAccent();
    refreshApps();
    fitStage();
    window.addEventListener('resize', fitStage);
    homelab.load();
    homelabSig = homelabSignature();
    showScreen('home');
    refreshHomelab();
    setInterval(refreshHomelab, 15000);
    setInterval(checkIdle, 15000);
    // Tick the clock every 10s.
    state.tv = bridge.tv.state();
    setInterval(tickClock, 10000);
    setInterval(refreshStatus, 30000);
  }

  if (document.fonts && document.fonts.ready) {
    // Fonts are local (font-display: block); don't let a stuck font load block boot.
    Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]).then(boot);
  } else {
    boot();
  }
})();
