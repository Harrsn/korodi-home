#!/usr/bin/env bash
# Publish a launcher APK so the Shield's quick panel offers it as an update.
#   ./scripts/publish-launcher.sh /tmp/korodi-home-0.6.0-release.apk
set -euo pipefail

apk="${1:?usage: publish-launcher.sh <korodi-home-X.Y.Z-release.apk>}"
dir="$(cd "$(dirname "$0")/.." && pwd)/releases"
name="$(basename "$apk")"

[[ "$name" =~ ^korodi-home-([0-9]+\.[0-9]+\.[0-9]+)-release\.apk$ ]] || {
  echo "error: expected korodi-home-X.Y.Z-release.apk, got $name" >&2; exit 1; }
version="${BASH_REMATCH[1]}"

mkdir -p "$dir"
install -m 0644 "$apk" "$dir/$name"
sha="$(sha256sum "$dir/$name" | cut -d' ' -f1)"

tmp="$(mktemp "$dir/.latest.XXXXXX")"
printf '{"versionName":"%s","file":"%s","sha256":"%s"}\n' "$version" "$name" "$sha" > "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$dir/latest.json"

# Keep the three newest APKs.
ls -1t "$dir"/korodi-home-*-release.apk 2>/dev/null | tail -n +4 | xargs -r rm -f

echo "published $version ($sha)"
