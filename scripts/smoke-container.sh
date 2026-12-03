#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: scripts/smoke-container.sh IMAGE}
work=$(mktemp -d)
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# Let Docker choose an unused port, and only expose it on the local host.
container=$(docker run -d --rm -p 127.0.0.1::8080 "$image")
address=$(docker port "$container" 8080/tcp)
base="http://$address"

curl --fail --silent --show-error --retry 20 --retry-connrefused --retry-delay 1 \
  -D "$work/index.headers" -o "$work/index.html" "$base/"
grep -Fq '<div id="root"></div>' "$work/index.html"
grep -iq '^cache-control: no-cache' "$work/index.headers"

test "$(docker exec "$container" id -u)" != 0
asset=$(grep -oE 'src="/assets/[^" ]+\.js"' "$work/index.html" | head -n 1 | cut -d '"' -f 2)
test -n "$asset"
curl --fail --silent --show-error -D "$work/asset.headers" -o "$work/asset.js" "$base$asset"
test -s "$work/asset.js"
grep -iq '^content-type: application/javascript' "$work/asset.headers"
grep -iq '^cache-control: .*immutable' "$work/asset.headers"

curl --fail --silent --show-error -o "$work/fallback.html" "$base/example-route"
cmp "$work/index.html" "$work/fallback.html"
status=$(curl --silent --show-error -o /dev/null -w '%{http_code}' "$base/assets/does-not-exist.js")
test "$status" = 404
printf 'Container smoke test passed: %s\n' "$image"
