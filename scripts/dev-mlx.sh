#!/usr/bin/env bash
# Launch OpenMusic locally on Apple Silicon (M1/M2/M3/M4/M5) with real MLX quantized YuE2-3B.
# Safe to symlink into ~/.local/bin/openmusic.
#
# Usage:
#   openmusic                                  # Default: 8bit (4.2 GB), opens Studio in browser
#   openmusic --desktop                        # Launch native Electron Studio window instead
#   openmusic --no-open                        # Start servers without auto-opening a browser tab
#   YUE2_MLX_VARIANT=4bit openmusic            # Lighter 4bit AR / 8bit NAR (3.4 GB)
#   YUE2_MLX_STEPS=16 openmusic                # Faster 16-step NAR flow matching
set -euo pipefail

SCRIPT_PATH="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}")"
ROOT_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
WORKER_PORT="${OPENMUSIC_WORKER_PORT:-8790}"
SERVER_PORT="${OPENMUSIC_PORT:-8787}"
VARIANT="${YUE2_MLX_VARIANT:-8bit}"
PYTHON_VER="${OPENMUSIC_MLX_PYTHON:-3.12}"
LAUNCH_DESKTOP=0
OPEN_BROWSER=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --desktop)
      LAUNCH_DESKTOP=1
      OPEN_BROWSER=0
      shift
      ;;
    --no-open)
      OPEN_BROWSER=0
      shift
      ;;
    -h|--help)
      sed -n '2,10p' "$SCRIPT_PATH" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $(basename "$0") [--desktop] [--no-open]" >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "ERROR: OpenMusic MLX launcher requires Apple Silicon macOS (Darwin arm64)." >&2
  exit 1
fi

if [[ "$LAUNCH_DESKTOP" == "1" ]]; then
  ELECTRON_BIN="$ROOT_DIR/apps/desktop/node_modules/.bin/electron"
  if [[ ! -x "$ELECTRON_BIN" || ! -f "$ROOT_DIR/apps/desktop/dist-electron/main.cjs" ]]; then
    echo "Desktop app is not built yet. Run: $ROOT_DIR/scripts/install-macos-app.sh" >&2
    exit 1
  fi
  exec env \
    OPENMUSIC_AUTO_SPAWN=1 \
    OPENMUSIC_AUTO_SPAWN_MLX=1 \
    OPENMUSIC_EPHEMERAL_PORTS=1 \
    OPENMUSIC_WORKER_DIR="$ROOT_DIR/services/yue2-worker" \
    YUE2_MLX_VARIANT="$VARIANT" \
    "$ELECTRON_BIN" "$ROOT_DIR/apps/desktop"
fi

check_port_free() {
  local port="$1"
  local label="$2"
  if ! python3 - "$port" <<'PY'
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("127.0.0.1", port))
except OSError:
    sys.exit(1)
finally:
    s.close()
PY
  then
    echo "ERROR: $label port 127.0.0.1:${port} is already in use. Stop the existing process or set OPENMUSIC_PORT / OPENMUSIC_WORKER_PORT." >&2
    exit 1
  fi
}

check_port_free "$WORKER_PORT" "MLX worker"
check_port_free "$SERVER_PORT" "OpenMusic server"

SERVER_BIN=""
if [[ -x "$ROOT_DIR/target/release/openmusic-server" ]]; then
  SERVER_BIN="$ROOT_DIR/target/release/openmusic-server"
elif [[ -x "$ROOT_DIR/target/debug/openmusic-server" ]]; then
  SERVER_BIN="$ROOT_DIR/target/debug/openmusic-server"
else
  echo "==> [1/3] Building OpenMusic Rust server"
  (cd "$ROOT_DIR" && cargo build --locked --bin openmusic-server)
  SERVER_BIN="$ROOT_DIR/target/debug/openmusic-server"
fi

if [[ ! -f "$ROOT_DIR/apps/desktop/dist/index.html" ]]; then
  echo "==> Building Studio web bundle"
  (cd "$ROOT_DIR/apps/desktop" && bun install --frozen-lockfile && bun run build)
fi

echo "==> [1/2] Starting MLX YuE2-3B worker (variant=$VARIANT) on http://127.0.0.1:${WORKER_PORT}"
echo "    (Cached weights load from ~/.cache/openmusic/YuE2-3B-MLX in ~8s; first run downloads automatically)"

WORKER_PID=""
SERVER_PID=""
cleanup() {
  for pid in "$SERVER_PID" "$WORKER_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  for pid in "$SERVER_PID" "$WORKER_PID"; do
    if [[ -n "$pid" ]]; then
      for _ in $(seq 1 30); do
        if ! kill -0 "$pid" 2>/dev/null; then
          break
        fi
        sleep 0.1
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT INT TERM

cd "$ROOT_DIR/services/yue2-worker"
VENV_PYTHON="$ROOT_DIR/services/yue2-worker/.venv/bin/python"
if [[ -x "$VENV_PYTHON" ]] && "$VENV_PYTHON" -c "import mlx.core, fastapi, uvicorn" 2>/dev/null; then
  YUE2_WORKER_MODE=mlx \
  YUE2_MLX_VARIANT="$VARIANT" \
    "$VENV_PYTHON" -m openmusic_yue2_worker --host 127.0.0.1 --port "$WORKER_PORT" --mode mlx &
else
  YUE2_WORKER_MODE=mlx \
  YUE2_MLX_VARIANT="$VARIANT" \
    uv run --python "$PYTHON_VER" --locked --extra mlx \
      python -m openmusic_yue2_worker --host 127.0.0.1 --port "$WORKER_PORT" --mode mlx &
fi
WORKER_PID=$!

echo "==> Waiting for MLX worker to finish loading weights into Metal..."
READY=0
for _ in $(seq 1 600); do
  if ! kill -0 "$WORKER_PID" 2>/dev/null; then
    echo "ERROR: MLX worker exited before becoming ready." >&2
    exit 1
  fi
  HEALTH_JSON="$(curl --max-time 2 -fsS "http://127.0.0.1:${WORKER_PORT}/health" 2>/dev/null || true)"
  if [[ -n "$HEALTH_JSON" ]] && printf '%s' "$HEALTH_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("status")=="ok" and d.get("mode")=="mlx" else 1)' 2>/dev/null; then
    if kill -0 "$WORKER_PID" 2>/dev/null; then
      READY=1
      break
    fi
  fi
  sleep 1
done

if [[ "$READY" != "1" ]] || ! kill -0 "$WORKER_PID" 2>/dev/null; then
  echo "ERROR: Timed out waiting for MLX worker on port ${WORKER_PORT}." >&2
  exit 1
fi

echo "==> [2/2] Starting OpenMusic Studio on http://127.0.0.1:${SERVER_PORT}"
cd "$ROOT_DIR"
OPENMUSIC_HOST=127.0.0.1 \
OPENMUSIC_PORT="$SERVER_PORT" \
OPENMUSIC_ENGINE=yue2 \
OPENMUSIC_YUE2_URL="http://127.0.0.1:${WORKER_PORT}" \
OPENMUSIC_STATIC_DIR="$ROOT_DIR/apps/desktop/dist" \
  "$SERVER_BIN" &
SERVER_PID=$!

if [[ "$OPEN_BROWSER" == "1" ]]; then
  for _ in $(seq 1 40); do
    if curl --max-time 1 -fsS "http://127.0.0.1:${SERVER_PORT}/api/v1/health" > /dev/null 2>&1; then
      open "http://127.0.0.1:${SERVER_PORT}" 2>/dev/null || true
      break
    fi
    sleep 0.25
  done
fi

wait "$SERVER_PID"
