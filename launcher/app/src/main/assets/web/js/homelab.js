/* Client for korodi-home-api (/v1/summary + signed art URLs). */
(function () {
  'use strict';
  const { bridge } = window.KH;
  const TIMEOUT_MS = 8000;

  const state = {
    configured: false,
    url: null,
    data: null,        // last good summary
    ok: false,
    error: null,
    fetchedAt: null,   // ms, last successful fetch
    inflight: null,
  };

  function load() {
    const cfg = bridge.homelab() || {};
    if (cfg.mock) {
      state.configured = true;
      state.url = 'mock';
      state.mock = true;
      return;
    }
    state.configured = !!(cfg.url && cfg.token);
    state.url = cfg.url || null;
    state.token = cfg.token || null;
  }

  async function refresh() {
    if (!state.configured) return state;
    if (state.inflight) return state.inflight;
    state.inflight = (async () => {
      try {
        const body = state.mock ? mockSummary() : await fetchSummary();
        state.data = body;
        state.ok = true;
        state.error = null;
        state.fetchedAt = Date.now();
      } catch (e) {
        state.ok = false;
        state.error = e && e.message ? e.message : String(e);
      } finally {
        state.inflight = null;
      }
      return state;
    })();
    return state.inflight;
  }

  async function fetchSummary() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(`${state.url}/v1/summary`, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (r.status === 401) throw new Error('API rejected the token');
      if (!r.ok) throw new Error(`API returned HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('API timed out');
      if (e instanceof TypeError) throw new Error('API unreachable');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Full Plex item for the detail screen: metadata, cast, seasons or episodes. */
  async function item(ratingKey) {
    if (state.mock) return mockItem(ratingKey);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(`${state.url}/v1/plex/item/${encodeURIComponent(ratingKey)}`, {
        headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store', signal: ctrl.signal,
      });
      if (r.status === 404) throw new Error('Not found on Plex');
      if (!r.ok) throw new Error(`API returned HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('API timed out');
      if (e instanceof TypeError) throw new Error('API unreachable');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function mockItem(key) {
    const base = { poster: null, backdrop: null, uri: null, cast: [
      { name: 'Maya Lindqvist', role: 'Ines', photo: null }, { name: 'Theo Okafor', role: 'Conductor', photo: null },
      { name: 'Rosa Imai', role: 'Wren', photo: null }, { name: 'Daniel Ferro', role: 'The Inspector', photo: null }],
      genres: ['Drama', 'Mystery', 'Sci-Fi'], contentRating: 'TV-MA', rating: 8.7, studio: 'Harbor Light' };
    if (String(key).startsWith('season')) {
      return { ...base, ratingKey: key, type: 'season', title: 'Northern Line', subtitle: 'Season 2', showKey: 'Northern Line',
        show: { ratingKey: 'Northern Line', title: 'Northern Line' }, year: 2025, leafCount: 10, viewedLeafCount: 3,
        summary: 'The night crew of a failing rail line uncover a timetable that shouldn\u2019t exist.',
        children: Array.from({ length: 10 }, (_, i) => ({ ratingKey: `ep${i + 1}`, type: 'episode', index: i + 1,
          title: ['Last Train Out', 'Junction', 'Signal Box', 'The Long Platform', 'Points North', 'Overnight', 'Sidings', 'Dead Reckoning', 'Terminus', 'Home Line'][i],
          subtitle: `S2 · E${i + 1}`, still: null, watched: i < 3, progress: i === 3 ? 0.42 : null, durationMs: 3000000,
          summary: 'An episode summary from Plex goes here, kept to a couple of lines on the card.', uri: null })) };
    }
    if (key === 'Signal Fire' || key === 'movie') {
      return { ...base, ratingKey: key, type: 'movie', title: 'Signal Fire', subtitle: '2016', year: 2016, durationMs: 6960000,
        progress: 0.71, viewOffsetMs: 4900000, contentRating: 'PG-13', rating: 8.1, tagline: 'Some signals were never meant to be answered.',
        summary: 'A radio operator on a remote island picks up a broadcast from a ship that sank forty years ago.',
        genres: ['Drama', 'Sci-Fi'], directors: ['June Halvorsen'], children: [] };
    }
    return { ...base, ratingKey: key, type: 'show', title: String(key), subtitle: '2022', year: 2022, leafCount: 19, viewedLeafCount: 13,
      tagline: null, summary: 'A rail crew keeps a forgotten night line running, and finds out why it was forgotten.',
      showKey: key, children: [1, 2].map((n) => ({ ratingKey: `season${n}`, type: 'season', index: n, title: `Season ${n}`,
        subtitle: `${n === 1 ? 9 : 10} episodes`, poster: null, watched: n === 1, leafCount: n === 1 ? 9 : 10, viewedLeafCount: n === 1 ? 9 : 3 })) };
  }

  /** Absolute URL for a relative /v1/art path from the API. */
  // On the Shield, artwork is fetched by the native shell and served from the page's own https
  // origin (the WebView would auto-upgrade http images on an https page and they'd fail).
  const ART_PROXY = 'https://appassets.androidplatform.net/homelab/art/';
  const b64url = (str) => btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  function art(rel) {
    if (!rel || state.mock) return null;
    if (window.Launcher) return ART_PROXY + b64url(rel);
    return `${state.url}${rel}`;
  }

  // Browser preview data, shaped exactly like /v1/summary.
  function mockSummary() {
    const now = Date.now() / 1000;
    const item = (title, subtitle, type, progress) => ({ ratingKey: title, showKey: type === 'movie' ? null : title, uri: null, type, title, subtitle, progress, poster: null, backdrop: null });
    return {
      version: 'mock', generatedAt: now,
      sources: {
        plex: { enabled: true, ok: true, error: null, updatedAt: now - 20 },
        nas: { enabled: true, ok: true, error: null, updatedAt: now - 10 },
        sessions: { enabled: true, ok: true, error: null, updatedAt: now - 5 },
      },
      plex: {
        onDeck: [
          item('Northern Line', 'S2 · E4 · The Long Platform', 'episode', 0.42),
          item('Quiet Harbor', 'S2 · E1 · Low Water', 'episode', 0.12),
          item('Signal Fire', '2016', 'movie', 0.71),
        ],
        recentlyAdded: ['Glass Orchard', 'Paper Moons', 'The Last Lighthouse', 'Static Bloom', 'Ember Road', 'Night Ferry', 'Copper Valley', 'Low Tide']
          .map((t, i) => item(t, i % 2 ? 'Season 1' : '2024', i % 2 ? 'season' : 'movie', null)),
      },
      nowPlaying: [
        { ...item('Northern Line', 'S2 · E5 · Points North', 'episode', 0.31), sessionKey: '1', user: 'alex', player: 'SHIELD Android TV', state: 'playing', transcode: 'direct play' },
        { ...item('Midnight Drive', 'Neon Coast · Afterglow', 'track', 0.6), sessionKey: '2', user: 'sam', player: 'iPhone', state: 'paused', transcode: 'copy' },
      ],
      nas: {
        name: 'Synology NAS', host: '192.168.1.40', status: 'connected',
        smb: { reachable: true, latencyMs: 2.4, port: 445 },
        mount: { mounted: true, source: '//192.168.1.40/media', fstype: 'cifs', error: null,
          totalBytes: 7.99e12, usedBytes: 5.62e12, freeBytes: 2.37e12 },
        dsm: null, dsmError: null,
      },
      launcher: { versionName: '9.9.9', sha256: 'mock', size: 340000 },
    };
  }

  window.KH = window.KH || {};
  window.KH.homelab = { state, load, refresh, art, item };
})();
