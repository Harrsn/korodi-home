<div align="center">

# Korodi Home

**A custom home screen for the NVIDIA SHIELD, with a homelab dashboard and a phone remote built in.**

![Korodi Home on a TV](docs/banner.jpg)

<!-- DEMO VIDEO: drag docs/demo.mp4 (or korodi-home-demo.mp4) into this README in GitHub's web editor,
     and GitHub replaces this comment with a playable video link (https://github.com/user-attachments/assets/...). -->

</div>

Korodi Home replaces the Android TV launcher on a SHIELD (or any Android TV 9+ box) with a fast, ad-free home screen you control. It shows what's on your Plex server and how your homelab is doing, and it lets any phone on your network act as a remote. No app store, no Google services, no account.

> Built for a de-Googled SHIELD Pro, but nothing here needs Google Play Services.

## Features

**On the TV**
- **Home screen:** Plex On Deck as a hero, with live network and NAS status widgets, favorites, and Continue watching / Recently added rows using real artwork from your server.
- **Plex deep links:** *Resume* starts playback in the Plex app on the exact episode; detail pages show seasons, episodes and cast.
- **All apps:** filters (media, games, network, other, hidden), search, and long-press OK to favorite, reorder, hide or open app info.
- **Now playing:** every active Plex stream in the house.
- **Ambient mode:** your library's backdrops as a slow-drifting screensaver, with the time and what's playing.
- **Quick panel** (Menu button): TV power, switch the TV's input to the SHIELD (HDMI-CEC), a sleep timer, network status, settings shortcuts and accent colors.
- **In-app updates** from your own server, always confirmed on screen by Android.

**On your phone** (no app to install)
- Scan the QR code on the TV, then add the page to your Home Screen.
- D-pad or swipe pad with **real press-and-hold**: hold a direction to scroll, hold OK to long-press.
- **Type on the TV** from your phone's keyboard, in any app.
- **Now playing** card with live progress, plus media keys.
- **Launch apps**, turn the TV off, set the sleep timer.
- **Send to TV:** share a YouTube link from your phone and it opens in SmartTube. An iOS Shortcut makes this a share-sheet button.

| | | |
|---|---|---|
| ![Home](docs/screenshots/home.jpg) | ![Rows](docs/screenshots/rows.jpg) | ![Detail page](docs/screenshots/detail.jpg) |
| ![All apps](docs/screenshots/apps.jpg) | ![Quick panel](docs/screenshots/quick-panel.jpg) | ![Ambient mode](docs/screenshots/ambient.jpg) |

![Phone remote](docs/phone-remote.jpg)

## How it works

```
 Phone (web app)  ── WebSocket :8790 ──►  SHIELD: Korodi Home launcher  ── HTTP (LAN / Tailscale) ──►  Homelab API (Docker)
                                          ├─ Web UI in a Kotlin shell (WebView + JS bridge)               ├─ Plex
                                          ├─ Remote server (HTTP + WebSocket, foreground service)         ├─ NAS (SMB / mount / DSM)
                                          └─ adb self-link → key injector (shell user, no root)           └─ Launcher updates
```

- **`launcher/`** is a small Android app (Kotlin). The UI is plain HTML/CSS/JS bundled in the APK and rendered in a WebView, so it's easy to restyle. A JS bridge exposes apps, launching, settings, device and network info. D-pad navigation is spatial and works across rows.
- **`api/`** is a FastAPI service you run next to Plex. It polls Plex and your NAS in the background and serves one `/v1/summary` call to the TV. Artwork is proxied with HMAC-signed URLs, so your Plex token never leaves the server.
- **Remote control without root.** Android doesn't let apps press keys in other apps. With *Network debugging* on, the launcher connects to the SHIELD's **own** adb (`127.0.0.1:5555`) after a one-time "Allow" prompt. It uses that connection to start a tiny key-injector process as the shell user, the same technique scrcpy uses, so key presses take milliseconds instead of a 250 ms `input` command.

## Requirements

- NVIDIA SHIELD TV (2017 / 2019 / Pro) or another Android TV device, Android 9+ with a working WebView
- A PC with [adb](https://developer.android.com/tools/releases/platform-tools)
- Optional, for the dashboard: a Linux box with Docker that can reach Plex (and your NAS)
- Optional: Tailscale, if the API isn't on the same LAN as the TV

## Install

### 1. Install the launcher

Grab the APK from [Releases](../../releases) (or [build it](#build)). On the SHIELD, enable **Developer options → Network debugging**, then from your PC:

```bash
adb connect <shield-ip>:5555
adb install -r korodi-home-<version>-release.apk
adb shell cmd package set-home-activity us.korodi.home/.MainActivity
adb shell input keyevent KEYCODE_HOME
```

To go back to your previous launcher, uninstall it (Android falls back to whatever launcher is left):

```bash
adb uninstall us.korodi.home
```

### 2. Run the homelab API (optional, but that's where the Plex and NAS features come from)

```bash
cd api
cp .env.example .env && chmod 600 .env
sed -i "s/^API_TOKEN=.*/API_TOKEN=$(openssl rand -hex 32)/" .env
sed -i "s/^ART_SIGNING_KEY=.*/ART_SIGNING_KEY=$(openssl rand -hex 32)/" .env
# set PLEX_URL and PLEX_TOKEN (and NAS_HOST if you want the NAS widget), then:
docker compose up -d --build
curl -s localhost:8787/healthz
```

See [`api/README.md`](api/README.md) for every setting, the NAS checks, and exposing it over Tailscale.

### 3. Point the launcher at the API

```bash
adb shell am start -n us.korodi.home/.MainActivity --es apiUrl "http://<api-host>:8787" --es apiToken "<API_TOKEN>"
```

### 4. Turn on TV control and the phone remote

1. On the TV, press **Menu** (or select the gear icon) to open the quick panel, choose **Enable TV control**, then check **Always allow** and choose **Allow**.
2. In the same panel, scan the **Phone remote** QR code with your phone, then *Add to Home Screen*. On iOS, the home-screen copy asks once for the 6-digit code shown on the TV.

## Security model

- **Phone remote:** nothing but the static page is reachable without the pairing token (32 random bytes, checked in constant time). PIN pairing codes expire after 10 minutes, work once, and are rate-limited. **Sign out all phones** rotates the token. The remote uses plain HTTP, because a home-screen web app can't trust a self-signed certificate, so use it on networks you trust, or over Tailscale.
- **Key injector:** listens on `127.0.0.1` only, and needs a per-launch secret passed via environment variable, so it isn't visible in the process list.
- **adb:** the launcher only ever connects to its own device. *Network debugging* still exposes adb on your LAN like it always does, and every other computer still has to be approved on screen.
- **Homelab API:** bearer token for data, signed URLs for artwork, CORS locked to the launcher's origin. Keep it on your LAN or tailnet. It isn't meant to face the internet.

## Development

**UI without a TV:** open `launcher/app/src/main/assets/web/index.html` in a desktop browser. It runs against built-in sample data; arrow keys move, Enter selects, Escape is Back.

**Live UI on the TV** (no reinstall):

```bash
cd launcher/app/src/main/assets/web && python -m http.server 5173 --bind 0.0.0.0
adb shell am start -n us.korodi.home/.MainActivity --es devUrl "http://<pc-ip>:5173/index.html"
adb shell am start -n us.korodi.home/.MainActivity --es devUrl reset   # back to the bundled UI
```

**Phone remote UI:** `launcher/app/src/main/assets/remote/` is served by the launcher on port 8790.

**API tests:** `cd api && pip install -r requirements-dev.txt && pytest -q`

**Logs:** `adb logcat -s KorodiHome KorodiHome.Bridge KorodiHome.Tv KorodiHome.Remote`

### Build

JDK 17+ and the Android SDK (platform 35, build-tools 35):

```bash
cd launcher
./gradlew assembleRelease
```

Without a `keystore.properties` the release build is signed with the debug key, which is fine for personal use. To sign with your own key, copy `keystore.properties.example` to `keystore.properties` and fill it in. Keep that keystore: Android only installs updates signed with the same key.

## Roadmap

- Samsung / LG TV network control (real TV volume, switching to any HDMI input)
- Phone remote: Plex search, "up next", editing favorites from the phone
- Weather / calendar strip

Ideas and PRs welcome. Open an issue first for anything big.

## Credits

Third-party libraries and fonts are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Not affiliated with or endorsed by NVIDIA, Plex, Google or Samsung; product names are trademarks of their owners.

## License

[MIT](LICENSE) © 2026 Harrison Korodi
