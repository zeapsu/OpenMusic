#!/usr/bin/env bash
# Build OpenMusic release artifacts, install /Applications/OpenMusic.app, and symlink `openmusic`
# into ~/.local/bin/openmusic for one-command terminal launch on Apple Silicon macOS.
set -euo pipefail

SCRIPT_PATH="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}")"
ROOT_DIR="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
APP_BUNDLE="${OPENMUSIC_APP_DEST:-/Applications/OpenMusic.app}"
BIN_DIR="${OPENMUSIC_BIN_DIR:-$HOME/.local/bin}"
PYTHON_VER="${OPENMUSIC_MLX_PYTHON:-3.12}"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "ERROR: install-macos-app.sh requires Apple Silicon macOS (Darwin arm64)." >&2
  exit 1
fi

# Guard against destructive OPENMUSIC_APP_DEST values (e.g. a directory like ~/Applications).
if [[ "$APP_BUNDLE" != /*/OpenMusic.app ]]; then
  echo "ERROR: OPENMUSIC_APP_DEST must be an absolute path ending with /OpenMusic.app (got: $APP_BUNDLE)." >&2
  exit 1
fi
if [[ -L "$APP_BUNDLE" ]]; then
  echo "ERROR: Refusing to replace symlink at $APP_BUNDLE." >&2
  exit 1
fi
if [[ -e "$APP_BUNDLE" ]]; then
  if [[ ! -d "$APP_BUNDLE" ]]; then
    echo "ERROR: Refusing to replace non-directory at $APP_BUNDLE." >&2
    exit 1
  fi
  EXISTING_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP_BUNDLE/Contents/Info.plist" 2>/dev/null || true)"
  if [[ "$EXISTING_ID" != "com.openmusic.studio" ]]; then
    echo "ERROR: Existing bundle at $APP_BUNDLE has CFBundleIdentifier='${EXISTING_ID:-<missing>}' (expected com.openmusic.studio)." >&2
    exit 1
  fi
fi

BIN_LINK="$BIN_DIR/openmusic"
if [[ -e "$BIN_LINK" && ! -L "$BIN_LINK" ]]; then
  echo "ERROR: Refusing to overwrite non-symlink file at $BIN_LINK." >&2
  exit 1
fi

echo "==> [1/5] Building release Rust server (openmusic-server)"
cd "$ROOT_DIR"
cargo build --release --locked --bin openmusic-server

echo "==> [2/5] Syncing Python $PYTHON_VER MLX worker environment"
cd "$ROOT_DIR/services/yue2-worker"
uv sync --python "$PYTHON_VER" --locked --extra mlx --extra dev

echo "==> [3/5] Building Desktop Studio web bundle & Electron shell"
cd "$ROOT_DIR/apps/desktop"
bun install --frozen-lockfile
# Ensure native Electron.app binary is present (Electron 45+ installs via install-electron).
bun x install-electron
bun run build
bun run build:electron

ELECTRON_BIN="$ROOT_DIR/apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -x "$ELECTRON_BIN" ]]; then
  echo "ERROR: Native Electron binary not found at $ELECTRON_BIN after install-electron." >&2
  exit 1
fi

echo "==> [4/5] Building OpenMusic.app icon & bundle at $APP_BUNDLE"
TMP_ICON_DIR="$(mktemp -d)"
APP_PARENT="$(dirname "$APP_BUNDLE")"
STAGED_APP=""
BACKUP_APP=""
cleanup() {
  rm -rf "$TMP_ICON_DIR"
  if [[ -n "$STAGED_APP" && -e "$STAGED_APP" ]]; then
    rm -rf "$STAGED_APP"
  fi
  # Restore backup if we moved the existing bundle aside and swap failed.
  if [[ -n "$BACKUP_APP" && -e "$BACKUP_APP" && ! -e "$APP_BUNDLE" ]]; then
    mv "$BACKUP_APP" "$APP_BUNDLE" 2>/dev/null || true
  fi
}
trap cleanup EXIT

ICONSET="$TMP_ICON_DIR/OpenMusic.iconset"
mkdir -p "$ICONSET"
BASE_PNG="$TMP_ICON_DIR/base.png"

if qlmanage -t -s 1024 -o "$TMP_ICON_DIR" "$ROOT_DIR/assets/icon.svg" > /dev/null 2>&1 \
   && [[ -f "$TMP_ICON_DIR/icon.svg.png" ]]; then
  mv "$TMP_ICON_DIR/icon.svg.png" "$BASE_PNG"
else
  python3 - "$BASE_PNG" <<'PY'
import struct, sys, zlib
size = 512
raw = bytearray()
for y in range(size):
    raw.append(0)
    for x in range(size):
        raw.extend((0xe1, 0x1d, 0x48, 0xff))
def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")
open(sys.argv[1], "wb").write(png)
PY
fi

for sz in 16 32 128 256 512; do
  sips -z "$sz" "$sz" "$BASE_PNG" --out "$ICONSET/icon_${sz}x${sz}.png" > /dev/null
  sz2=$((sz * 2))
  sips -z "$sz2" "$sz2" "$BASE_PNG" --out "$ICONSET/icon_${sz}x${sz}@2x.png" > /dev/null
done

ICNS_OUT="$TMP_ICON_DIR/OpenMusic.icns"
iconutil -c icns "$ICONSET" -o "$ICNS_OUT"

mkdir -p "$APP_PARENT"
STAGED_APP="$APP_PARENT/.OpenMusic.app.staging.$$"
mkdir -p "$STAGED_APP/Contents/MacOS" "$STAGED_APP/Contents/Resources"
cp "$ICNS_OUT" "$STAGED_APP/Contents/Resources/OpenMusic.icns"

cat > "$STAGED_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>OpenMusic</string>
  <key>CFBundleExecutable</key>
  <string>OpenMusic</string>
  <key>CFBundleIconFile</key>
  <string>OpenMusic</string>
  <key>CFBundleIdentifier</key>
  <string>com.openmusic.studio</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>OpenMusic</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

python3 - "$STAGED_APP/Contents/MacOS/OpenMusic" "$ROOT_DIR" "$ELECTRON_BIN" <<'PY'
import pathlib, shlex, sys

dest = pathlib.Path(sys.argv[1])
root = pathlib.Path(sys.argv[2]).resolve()
electron_bin = pathlib.Path(sys.argv[3]).resolve()

script = f"""#!/usr/bin/env bash
set -euo pipefail

LOG_DIR="$HOME/Library/Logs/OpenMusic"
mkdir -p "$LOG_DIR"
exec >> "$LOG_DIR/openmusic.log" 2>&1

echo "=== OpenMusic launch $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="

export OPENMUSIC_AUTO_SPAWN=1
export OPENMUSIC_AUTO_SPAWN_MLX=1
export OPENMUSIC_EPHEMERAL_PORTS=1
export OPENMUSIC_SERVER_BIN={shlex.quote(str(root / "target/release/openmusic-server"))}
export OPENMUSIC_WORKER_DIR={shlex.quote(str(root / "services/yue2-worker"))}
export OPENMUSIC_MLX_PYTHON_BIN={shlex.quote(str(root / "services/yue2-worker/.venv/bin/python"))}
export YUE2_MLX_VARIANT="${{YUE2_MLX_VARIANT:-8bit}}"

exec {shlex.quote(str(electron_bin))} {shlex.quote(str(root / "apps/desktop"))}
"""
dest.write_text(script, encoding="utf-8")
dest.chmod(0o755)
PY

if [[ -d "$APP_BUNDLE" ]]; then
  BACKUP_APP="$APP_PARENT/.OpenMusic.app.backup.$$"
  mv "$APP_BUNDLE" "$BACKUP_APP"
fi
mv "$STAGED_APP" "$APP_BUNDLE"
STAGED_APP=""
if [[ -n "$BACKUP_APP" && -e "$BACKUP_APP" ]]; then
  rm -rf "$BACKUP_APP"
  BACKUP_APP=""
fi

echo "==> [5/5] Symlinking terminal command into $BIN_LINK"
mkdir -p "$BIN_DIR"
ln -sfn "$ROOT_DIR/scripts/dev-mlx.sh" "$BIN_LINK"

echo
echo "Installed!"
echo "  macOS App : $APP_BUNDLE (open from Applications or Spotlight)"
echo "  CLI       : $BIN_LINK -> $ROOT_DIR/scripts/dev-mlx.sh"
echo "  Logs      : ~/Library/Logs/OpenMusic/openmusic.log"
echo "  Song Data : ~/Library/Application Support/OpenMusic/data"
