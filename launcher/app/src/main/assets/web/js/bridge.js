/* Thin wrapper over window.Launcher (the Kotlin bridge) with a browser-preview fallback. */
(function () {
  'use strict';
  const L = window.Launcher;
  const native = !!L;
  const ART_BASE = 'https://appassets.androidplatform.net/icons/';
  const CONFIG_KEY = 'korodi_home_config';

  const parse = (s, fallback) => {
    try { const v = JSON.parse(s); return v == null ? fallback : v; } catch (e) { return fallback; }
  };

  // Browser-preview data so the UI can be developed on a PC.
  const MOCK_APPS = [
    ['com.plexapp.android', 'Plex', 'media', false, true],
    ['com.liskovsoft.smarttubetv.beta', 'SmartTube', 'media', false, true],
    ['org.xbmc.kodi', 'Kodi', 'media', false, true],
    ['com.retroarch', 'RetroArch', 'game', false, true],
    ['org.mupen64plusae.v3.fzurita', 'Mupen64Plus FZ', 'game', false, false],
    ['org.dolphinemu.dolphinemu', 'Dolphin', 'game', false, true],
    ['io.recompiled.redream', 'Redream', 'game', false, true],
    ['net.froemling.bombsquad', 'BombSquad', 'game', false, true],
    ['com.tailscale.ipn', 'Tailscale', 'other', false, true],
    ['io.github.sds100.keymapper', 'Key Mapper', 'other', false, false],
    ['com.aurora.store', 'Aurora Store', 'other', false, true],
    ['dev.imranr.obtainium', 'Obtainium', 'other', false, false],
    ['com.android.tv.settings', 'Settings', 'other', true, true],
    ['com.android.documentsui', 'Files', 'other', true, false],
    ['com.google.android.tv.remote.service', 'Android TV Remote Service', 'other', true, false],
    ['com.nvidia.inputviewer', 'Input View', 'other', true, false],
  ].map(([pkg, label, category, system, leanback]) => ({ package: pkg, label, category, system, leanback, hasBanner: false }));

  const bridge = {
    native,
    artVersion: Date.now(),

    apps() { return native ? parse(L.getApps(), []) : MOCK_APPS.slice(); },
    launch(pkg) {
      if (!native) { console.info('[preview] launch', pkg); return true; }
      return L.launch(pkg);
    },
    /** Deep-link a Plex item (play=true resumes, false opens details). False if Plex isn't installed. */
    openPlexItem(uri, play) {
      if (!native) { console.info('[preview] plex', uri, play ? 'play' : 'details'); return true; }
      return L.openPlexItem ? L.openPlexItem(uri || null, !!play) : L.launch('com.plexapp.android');
    },
    installUpdate() {
      if (!native) { console.info('[preview] install update'); return true; }
      return L.installUpdate ? L.installUpdate() : false;
    },
    keepScreenOn(on) { if (native && L.setKeepScreenOn) L.setKeepScreenOn(!!on); },
    appInfo(pkg) { if (native) L.openAppInfo(pkg); else console.info('[preview] app info', pkg); },
    settings(panel) { if (native) return L.openSettingsPanel(panel || 'settings'); console.info('[preview] settings', panel); return true; },

    device() {
      return native ? parse(L.getDeviceInfo(), {}) : { model: 'Browser preview', android: '–', launcherVersion: 'dev', ip: '192.168.1.50' };
    },
    network() {
      return native ? parse(L.getNetworkInfo(), {}) : {
        transport: 'ethernet', ip: '192.168.1.50', vpn: true,
        privateDnsActive: true, privateDnsHost: 'dns.quad9.net', privateDnsMode: 'hostname',
      };
    },

    /** {url, token} for the homelab API, or {} if unset. Browser preview returns {mock: true}. */
    homelab() {
      if (native) return parse(L.getHomelab ? L.getHomelab() : '{}', {});
      // Preview: localStorage 'korodi_home_api' = {"url": "...", "token": "..."} hits a real API.
      try {
        const real = parse(localStorage.getItem('korodi_home_api'), null);
        if (real && real.url && real.token) return real;
      } catch (e) { /* no storage */ }
      return { mock: true };
    },

    loadConfig() {
      if (native) return parse(L.getConfig(), {});
      try { return parse(localStorage.getItem(CONFIG_KEY), {}); } catch (e) { return {}; }
    },
    saveConfig(cfg) {
      const s = JSON.stringify(cfg);
      if (native) return L.setConfig(s);
      try { localStorage.setItem(CONFIG_KEY, s); } catch (e) { /* preview only */ }
      return true;
    },

    /** TV control through the Shield's own adb. Preview fakes a connected engine. */
    tv: (() => {
      const has = (m) => native && typeof L[m] === 'function';
      let mock = { state: 'idle', error: null, cec: null, timerEndsAt: null, message: null };
      const emit = (msg) => setTimeout(() => {
        const ev = Object.assign({}, mock, { message: msg || null });
        if (window.__launcher && window.__launcher.onTvState) window.__launcher.onTvState(ev);
      }, 250);
      return {
        state() { return has('getTvState') ? parse(L.getTvState(), { state: 'idle' }) : Object.assign({}, mock); },
        connect() {
          if (has('tvConnect')) return L.tvConnect();
          mock.state = 'authorizing'; emit();
          setTimeout(() => { mock.state = 'ready'; emit(); }, 900);
        },
        refresh() { if (has('tvRefresh')) L.tvRefresh(); else emit(); },
        key(name) { if (has('tvKey')) return L.tvKey(name); console.info('[preview] key', name); return true; },
        text(t) { if (has('tvText')) return L.tvText(t); console.info('[preview] text', t); return true; },
        action(name) {
          if (has('tvAction')) return L.tvAction(name);
          console.info('[preview] tv action', name);
          if (name === 'tv_off') emit('TV going to sleep');
          if (name === 'input_shield') { mock.cec = true; emit('Switched the TV to the Shield'); }
          return true;
        },
        sleepTimer(min) {
          if (has('tvSleepTimer')) return L.tvSleepTimer(min);
          mock.timerEndsAt = min > 0 ? Date.now() + min * 60000 : null;
          emit(min > 0 ? `Sleeping in ${min} min` : 'Sleep timer off');
          return true;
        },
      };
    })(),

    /** Phone remote server (runs in the launcher's foreground service). */
    remote: {
      info() {
        if (native && typeof L.getRemoteInfo === 'function') return parse(L.getRemoteInfo(), { running: false });
        return {
          running: true, port: 8790, clients: 0,
          urls: [{ url: 'http://192.168.1.50:8790', kind: 'lan' }, { url: 'http://100.101.12.34:8790', kind: 'tailnet' }],
          qrUrl: 'http://192.168.1.50:8790/#k=preview-token-0123456789abcdef',
          pin: '482913', pinExpiresAt: Date.now() + 600000,
        };
      },
      reset() {
        if (native && typeof L.remoteResetPairing === 'function') return L.remoteResetPairing();
        console.info('[preview] reset remote pairing');
        return true;
      },
    },

    iconUrl(pkg) { return `${ART_BASE}icon/${encodeURIComponent(pkg)}.png?v=${bridge.artVersion}`; },
    bannerUrl(pkg) { return `${ART_BASE}banner/${encodeURIComponent(pkg)}.png?v=${bridge.artVersion}`; },
  };

  window.KH = window.KH || {};
  window.KH.bridge = bridge;
})();
