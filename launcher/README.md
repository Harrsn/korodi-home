# Korodi Home: launcher

The Android TV app. A thin Kotlin shell hosts a WebView UI bundled in `app/src/main/assets/`:

| Path | What |
|---|---|
| `java/us/korodi/home/MainActivity.kt` | Home activity, WebView setup, key handling, adb config extras |
| `java/us/korodi/home/LauncherBridge.kt` | `window.Launcher` JS bridge: apps, launch, settings, device/network info, config, TV control |
| `java/us/korodi/home/TvControl.kt` | adb self-link (dadb), sleep timer, HDMI-CEC one-touch play, starts the key injector |
| `java/us/korodi/home/inject/Injector.java` | Key injector run via `app_process` as the shell user (listens on 127.0.0.1) |
| `java/us/korodi/home/remote/` | Phone remote: HTTP + WebSocket server (NanoHTTPD), pairing, foreground service |
| `java/us/korodi/home/HomelabArtHandler.kt` | Proxies and caches Plex artwork from the homelab API |
| `java/us/korodi/home/UpdateInstaller.kt` | In-app updates through `PackageInstaller` |
| `assets/web/` | TV UI: `js/app.js` (screens, state), `js/nav.js` (spatial D-pad navigation), `js/bridge.js` (native wrapper and browser mock) |
| `assets/remote/` | Phone remote web app |

## Config extras (over adb)

```bash
# Homelab API
adb shell am start -n us.korodi.home/.MainActivity --es apiUrl "http://<api-host>:8787" --es apiToken "<API_TOKEN>"
adb shell am start -n us.korodi.home/.MainActivity --es apiUrl reset

# Load the UI from your PC while developing
adb shell am start -n us.korodi.home/.MainActivity --es devUrl "http://<pc-ip>:5173/index.html"
adb shell am start -n us.korodi.home/.MainActivity --es devUrl reset
```

## Build

```bash
./gradlew assembleRelease     # app/build/outputs/apk/release/korodi-home-<version>-release.apk
```

Signing uses `keystore.properties` if present (see `keystore.properties.example`), otherwise the debug key.

## Notes

- The SHIELD reports a 960×540 CSS viewport. The UI is authored on a 1920×1080 stage and scaled to fit, and the WebView's own zoom is disabled.
- Mixed content is allowed so a plain-HTTP API on your LAN or tailnet works from the `https://appassets.androidplatform.net` origin. Artwork is fetched natively and served from that origin.
- If the TV doesn't support CEC volume, volume can't be controlled from the SHIELD: its HDMI output runs at fixed volume.
