# Korodi Home API

Homelab data for the Korodi Home launcher:

- **Plex:** On Deck, Recently Added, active sessions (Now playing), and item details (seasons, episodes, cast). Every item carries a deep link that opens it in the Plex app.
- **NAS connection:** SMB reachability, the host's CIFS mount of the share, and space used. Synology DSM details (model, temperature, volume health) are optional.
- **Launcher updates:** serves the newest APK from `releases/` to the in-app updater.

Collectors poll in the background and cache their results, so `/v1/summary` answers instantly. A dead upstream never blocks the TV; it keeps showing the last good data, marked stale.

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /healthz` | none | Liveness |
| `GET /v1/summary` | `Authorization: Bearer $API_TOKEN` | Everything the home screen renders |
| `POST /v1/refresh` | Bearer | Poll all sources now |
| `GET /v1/plex/item/{ratingKey}` | Bearer | Detail page data |
| `GET /v1/art?p=&w=&h=&exp=&sig=` | HMAC signature | Resized Plex artwork. The Plex token never leaves this host |
| `GET /v1/launcher/latest`, `/v1/launcher/apk` | Bearer | In-app updates |

## Install

```bash
cp .env.example .env && chmod 600 .env
sed -i "s/^API_TOKEN=.*/API_TOKEN=$(openssl rand -hex 32)/" .env
sed -i "s/^ART_SIGNING_KEY=.*/ART_SIGNING_KEY=$(openssl rand -hex 32)/" .env
```

Set `PLEX_URL` and `PLEX_TOKEN` in `.env`. If Plex runs in Docker on the same host, you can read the token straight from its config:

```bash
docker exec plex sh -c 'grep -o "PlexOnlineToken=\"[^\"]*\"" "/config/Library/Application Support/Plex Media Server/Preferences.xml"'
```

Then:

```bash
docker compose up -d --build
docker compose logs --tail=20        # expect: up: plex=True nas=...
curl -s -H "Authorization: Bearer $(grep ^API_TOKEN .env | cut -d= -f2)" localhost:8787/v1/summary | python3 -m json.tool | head -40
```

The container binds to `127.0.0.1:8787`. Expose it to the TV in one of these ways:
- **LAN:** change the port mapping in `compose.yaml` to `"8787:8787"`.
- **Tailscale:** `sudo tailscale serve --bg --tcp=8787 tcp://127.0.0.1:8787`, then use `http://<tailnet-ip>:8787` on the TV. Use `--tcp`, not `--http`: HTTP mode routes by hostname and returns 404 for the bare IP. If the SHIELD runs Tailscale alongside Private DNS, turn off **Use Tailscale DNS** in its Tailscale app.

## NAS widget

Set `NAS_HOST` (and optionally `NAS_NAME`). Mount the share on the Docker host at `/mnt/nas`. Compose binds it read-only with `rslave` propagation, so remounts show up without restarting the container.

| `status` | Meaning |
|---|---|
| `connected` | SMB answers and `/mnt/nas` is a live CIFS mount |
| `not_mounted` | NAS is up but the share isn't mounted on the host |
| `stale` | Mounted, but the mount doesn't respond (a hung CIFS mount) |
| `unreachable` | Nothing answers on `NAS_HOST:445` |
| `degraded` | DSM (if configured) reports a volume or disk that isn't normal |

For DSM details, set `DSM_URL`, `DSM_USER` and `DSM_PASS`. Use a read-only DSM account.

## Plex deep links

Items carry `uri: plex://server://<machineIdentifier>/com.plexapp.plugins.library/library/metadata/<ratingKey>`. The launcher sends this to `com.plexapp.android` as `ACTION_VIEW` with `android.intent.extra.START_PLAYBACK`: `true` to resume, `false` to open the details page. If Plex rejects it, the launcher just opens Plex.

## Publishing launcher updates

```bash
scripts/publish-launcher.sh /path/to/korodi-home-1.2.3-release.apk
```

The script copies the APK into `releases/`, writes `releases/latest.json` (version, file, sha256) and keeps the three newest APKs. The TV shows a dot on the gear icon when a newer version is available, then downloads it, checks the hash and package, and hands it to Android's installer, which asks for confirmation on screen.

## Development

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt
pytest -q
```
