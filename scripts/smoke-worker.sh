#!/usr/bin/env bash
# Checks the Worker's wiring (src/entry/worker.ts, which the unit tests can't load).
#   scripts/smoke-worker.sh          starts `wrangler dev`, checks it, and stops it
#   scripts/smoke-worker.sh <URL>    checks a Worker that is already running, such as the deployed one
set -euo pipefail

status_of() {
  curl --silent --output /dev/null --write-out '%{http_code}' "$@"
}

check() {
  local url="$1"
  curl --fail --silent --show-error "$url/health"
  # /mcp is open: tools/list answers without a token (ADR 0010).
  curl --fail --silent --show-error -X POST "$url/mcp" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q calculate_epf
  # A browser's preflight on /mcp must pass: the OAuth library no longer answers it (ADR 0010).
  curl --fail --silent --show-error --include -X OPTIONS "$url/mcp" \
    -H 'origin: https://inspector.example' -H 'access-control-request-method: POST' \
    | grep -qi '^access-control-allow-origin: \*'
  # /mcp/auth must refuse a request without a token, pointing at the OAuth metadata.
  test "$(status_of -X POST "$url/mcp/auth" -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')" = 401
  curl --fail --silent --show-error "$url/.well-known/oauth-protected-resource/mcp/auth"
}

if [ $# -ge 1 ]; then
  check "$1"
  exit 0
fi

port=8799
url="http://localhost:$port"
log="$(mktemp)"
WRANGLER_SEND_METRICS=false ./node_modules/.bin/wrangler dev --port "$port" >"$log" 2>&1 &
wrangler_pid=$!
trap 'status=$?; kill "$wrangler_pid" 2>/dev/null || true; [ "$status" -eq 0 ] || cat "$log"' EXIT

for _ in $(seq 1 30); do
  if curl --fail --silent "$url/health" >/dev/null; then break; fi
  sleep 1
done
check "$url"

# Local only, because each registration writes to KV: the sign-in limit is 5 a minute per IP
# (wrangler.jsonc), so the sixth registration must be refused.
for _ in 1 2 3 4 5 6; do
  status="$(status_of -X POST "$url/oauth/register" -H 'content-type: application/json' \
    -d '{"redirect_uris":["http://localhost:9999/callback"],"client_name":"smoke"}')"
done
test "$status" = 429

# Local only, because it spends 1,201 requests: the open /mcp allows 600 a minute per IP
# (wrangler.jsonc), and a misnamed binding would lift that limit without failing anything else.
# Windows follow the clock, so 1,201 requests put at least 601 in one minute whenever they start.
statuses="$(status_of -X POST "$url/mcp?n=[1-1201]" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}')"
[[ "$statuses" == *429* ]]
echo
echo "Worker smoke test passed."
