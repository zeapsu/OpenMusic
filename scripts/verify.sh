#!/usr/bin/env bash
# Layer 1 Verify-First local gate mirroring .github/workflows/ci.yml.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_E2E="${OPENMUSIC_VERIFY_E2E:-0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --e2e)
      RUN_E2E=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 [--e2e]" >&2
      exit 2
      ;;
  esac
done

echo "==> [1/4] Rust format, clippy, and unit/integration tests"
cd "$ROOT_DIR"
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace

echo "==> [2/4] Python YuE2-3B worker lint and tests"
cd "$ROOT_DIR/services/yue2-worker"
uv run --locked --extra dev ruff check .
uv run --locked --extra dev pytest -q

echo "==> [3/4] Desktop/Web TypeScript typecheck, unit tests, and production builds"
cd "$ROOT_DIR/apps/desktop"
bun run typecheck
bun run test
bun run build
bun run build:electron

if [[ "$RUN_E2E" == "1" ]]; then
  echo "==> [4/4] Live End-to-End verification (Axum server + Playwright Studio)"
  E2E_DATA_DIR="$(mktemp -d)"
  SERVER_PID=""
  cleanup() {
    if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
      kill "$SERVER_PID" 2>/dev/null || true
      wait "$SERVER_PID" 2>/dev/null || true
    fi
    rm -rf "$E2E_DATA_DIR"
  }
  trap cleanup EXIT

  cd "$ROOT_DIR"
  cargo build --locked --bin openmusic-server

  E2E_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"

  OPENMUSIC_HOST=127.0.0.1 \
  OPENMUSIC_PORT="$E2E_PORT" \
  OPENMUSIC_DATA_DIR="$E2E_DATA_DIR" \
  OPENMUSIC_STATIC_DIR="$ROOT_DIR/apps/desktop/dist" \
  OPENMUSIC_STAGE_DELAY_MS=25 \
    "$ROOT_DIR/target/debug/openmusic-server" > "$E2E_DATA_DIR/server.log" 2>&1 &
  SERVER_PID=$!

  READY=0
  for _ in $(seq 1 40); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "openmusic-server exited early:" >&2
      cat "$E2E_DATA_DIR/server.log" >&2
      exit 1
    fi
    if curl -fsS "http://127.0.0.1:${E2E_PORT}/api/v1/health" > /dev/null 2>&1; then
      if kill -0 "$SERVER_PID" 2>/dev/null; then
        READY=1
        break
      fi
    fi
    sleep 0.25
  done

  if [[ "$READY" != "1" ]] || ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "openmusic-server failed readiness check on port ${E2E_PORT}:" >&2
    cat "$E2E_DATA_DIR/server.log" >&2
    exit 1
  fi

  cd "$ROOT_DIR/apps/desktop"
  OPENMUSIC_E2E_URL="http://127.0.0.1:${E2E_PORT}" bun run test:e2e
else
  echo "==> [4/4] Skipping live Playwright E2E (pass --e2e or set OPENMUSIC_VERIFY_E2E=1 to run)"
fi

echo "==> Layer 1 verification PASSED"
