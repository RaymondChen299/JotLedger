#!/usr/bin/env bash
# Isolated smoke test: ephemeral local D1/R2 only. Never uses --remote or wrangler.local.toml.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP_DIR="$(mktemp -d /tmp/jotledger-smoke-XXXXXX)"
DEV_PID=""
cleanup() {
  if [ -n "$DEV_PID" ]; then kill "$DEV_PID" 2>/dev/null || true; wait "$DEV_PID" 2>/dev/null || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
CONFIG="wrangler.toml"
export WRANGLER_SEND_METRICS=false

echo "==> applying migrations to ephemeral DB ($TMP_DIR)"
CI=true wrangler d1 migrations apply jotledger_d1 --local --persist-to "$TMP_DIR" --config "$CONFIG" >"$TMP_DIR/migrate.log" 2>&1 \
  || { cat "$TMP_DIR/migrate.log"; exit 1; }
grep -q "0006_stepup_auth.sql" "$TMP_DIR/migrate.log" || { echo "0006 migration missing"; cat "$TMP_DIR/migrate.log"; exit 1; }
grep -q "0007_token_lifecycle.sql" "$TMP_DIR/migrate.log" || { echo "0007 migration missing"; cat "$TMP_DIR/migrate.log"; exit 1; }
grep -q "0008_session_version.sql" "$TMP_DIR/migrate.log" || { echo "0008 migration missing"; cat "$TMP_DIR/migrate.log"; exit 1; }

echo "==> starting wrangler dev on port $PORT (default mode)"
wrangler dev --local --persist-to "$TMP_DIR" --config "$CONFIG" --port "$PORT" \
  --compatibility-date 2025-12-01 \
  --var AUTH_MODE:single --var SINGLE_USER_ID:smoke --var SINGLE_USER_EMAIL:smoke@example.com \
  --var SETTINGS_ENCRYPTION_KEY:smoke-test-key-not-real >"$TMP_DIR/dev.log" 2>&1 &
DEV_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then READY=1; break; fi
  kill -0 "$DEV_PID" 2>/dev/null || { echo "wrangler dev exited"; cat "$TMP_DIR/dev.log"; exit 1; }
  sleep 1
done
[ "${READY:-0}" = "1" ] || { echo "dev server did not become ready"; cat "$TMP_DIR/dev.log"; exit 1; }

echo "==> running default smoke tests"
SMOKE_BASE="http://127.0.0.1:$PORT" node scripts/smoke-test.mjs || { RC=$?; grep -i "mcp tool failed" "$TMP_DIR/dev.log" | head -3; exit $RC; }

kill "$DEV_PID" 2>/dev/null || true; wait "$DEV_PID" 2>/dev/null || true; DEV_PID=""

PORT2="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
echo "==> starting wrangler dev on port $PORT2 (step-up passcode mode)"
wrangler dev --local --persist-to "$TMP_DIR" --config "$CONFIG" --port "$PORT2" \
  --compatibility-date 2025-12-01 \
  --var AUTH_MODE:single --var SINGLE_USER_ID:smoke-stepup --var SINGLE_USER_EMAIL:stepup@example.com \
  --var SETTINGS_ENCRYPTION_KEY:smoke-test-key-not-real \
  --var SESSION_SECRET:smoke-session-secret-0123456789abcdef \
  --var STEPUP_PASSCODE_ENABLED:true >"$TMP_DIR/dev-stepup.log" 2>&1 &
DEV_PID=$!

READY=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT2/api/health" >/dev/null 2>&1; then READY=1; break; fi
  kill -0 "$DEV_PID" 2>/dev/null || { echo "wrangler dev (stepup) exited"; cat "$TMP_DIR/dev-stepup.log"; exit 1; }
  sleep 1
done
[ "$READY" = "1" ] || { echo "stepup dev server did not become ready"; cat "$TMP_DIR/dev-stepup.log"; exit 1; }

echo "==> running step-up smoke tests"
SMOKE_BASE="http://127.0.0.1:$PORT2" node scripts/smoke-stepup.mjs
