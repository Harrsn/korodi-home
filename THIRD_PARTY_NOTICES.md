# Third-party notices

Korodi Home bundles or depends on the following. Thanks to their authors.

## Launcher (Android)

| Component | License | Use |
|---|---|---|
| [AndroidX](https://developer.android.com/jetpack/androidx) (core-ktx, activity-ktx, webkit) | Apache-2.0 | App shell, WebView asset loader |
| [dadb](https://github.com/mobile-dev-inc/dadb) | Apache-2.0 | adb protocol client (connects to the device's own adb) |
| [Okio](https://github.com/square/okio) (via dadb) | Apache-2.0 | I/O |
| [NanoHTTPD](https://github.com/NanoHttpd/nanohttpd) + websocket | BSD-3-Clause | Phone remote HTTP/WebSocket server |
| [Kotlin stdlib](https://kotlinlang.org) | Apache-2.0 | Runtime |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase | MIT | Pairing QR code (`assets/web/js/qrcode.js`) |
| [Inter](https://rsms.me/inter/) | SIL OFL 1.1 | UI font (`assets/web/fonts/`, license included) |
| [Space Grotesk](https://github.com/floriankarsten/space-grotesk) | SIL OFL 1.1 | Display font (`assets/web/fonts/`, license included) |

## API (Python)

| Component | License |
|---|---|
| [FastAPI](https://fastapi.tiangolo.com) / Starlette | MIT / BSD-3-Clause |
| [Uvicorn](https://www.uvicorn.org) | BSD-3-Clause |
| [HTTPX](https://www.python-httpx.org) | BSD-3-Clause |
| [Pydantic](https://docs.pydantic.dev) / pydantic-settings | MIT |

The key-injection approach (an `app_process` helper running as the shell user) follows the technique popularized by [scrcpy](https://github.com/Genymobile/scrcpy) (Apache-2.0); no scrcpy code is included.
