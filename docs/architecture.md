# OpenMusic Architecture

This document is the single technical reference for OpenMusic's components, data flow, runtime configuration, and security boundaries.

Related design documents:

- [docs/adr/0001-pilot-stack.md](adr/0001-pilot-stack.md) — why the pilot uses Rust/Axum + Electron/Effect v4 rather than Zed GPUI or `@effect/ui`
- [docs/api-contract.md](api-contract.md) — HTTP and SSE wire contract between the studio, server, and worker
- [services/yue2-worker/README.md](../services/yue2-worker/README.md) — worker CLI flags, `YUE2_*` environment variables, and CUDA/MLX setup details

## Components

OpenMusic is split into four decoupled layers communicating over local HTTP:

| Layer | Location | Stack | Role |
|---|---|---|---|
| Domain & DSP core | `crates/openmusic-core` | Rust (edition 2024) | Domain types, panic-free ABC notation parser/validator/chord extractor, deterministic rule-based score planner (transposition, reharmonization, tempo edits), 48 kHz stereo WAV synthesizer, waveform peak extraction |
| Backend server | `crates/openmusic-server` | Rust, Axum 0.8, SQLite (`rusqlite` WAL) | REST API under `/api/v1`, SSE job progress streaming, HTTP Range audio streaming, version lineage tree, pluggable `InferenceEngine` (`synth` preview or `yue2` worker) |
| Inference worker | `services/yue2-worker` | Python 3.11+, FastAPI | Wraps `YuE2Pipeline` in three modes: `mock` (no GPU), `mlx` (Apple Silicon quantized [`ahmadw/YuE2-3B-MLX`](https://huggingface.co/ahmadw/YuE2-3B-MLX)), and `cuda` (NVIDIA `m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae`) |
| Desktop / Web studio | `apps/desktop` | Electron, Vite, React 19, TypeScript, Effect v4 | Studio UI with Effect `Schema` boundary decoding for HTTP/SSE, Canvas waveform player, editable ABC score & chord timeline, version tree, and A/B comparison |

## Request & Audio Flow

1. **Client to server.** The studio (browser or Electron) calls `openmusic-server` over `/api/v1/*` and subscribes to SSE job progress events.
2. **Engine dispatch.**
   - `OPENMUSIC_ENGINE=synth` (default): `openmusic-server` plans/validates the ABC score with `openmusic-core` and synthesizes a deterministic 48 kHz stereo WAV directly in Rust.
   - `OPENMUSIC_ENGINE=yue2`: `openmusic-server` forwards generation jobs to the FastAPI worker at `OPENMUSIC_YUE2_URL` (`mlx`, `cuda`, or `mock` mode).
3. **Persistence & playback.** Track metadata and parent/child version lineage live in SQLite under `OPENMUSIC_DATA_DIR`, alongside generated audio files served with HTTP Range support.
4. **Desktop supervision.** When launched via `/Applications/OpenMusic.app` or `openmusic --desktop`, the Electron main process (`apps/desktop/electron/main.ts`) spawns and supervises both the MLX worker and `openmusic-server` on ephemeral loopback ports, persists data in `~/Library/Application Support/OpenMusic/data`, and terminates both cleanly on `Cmd+Q`.

## Configuration Reference

### `openmusic-server` (`crates/openmusic-server/src/config.rs`)

| Variable | Default | Notes |
|---|---|---|
| `OPENMUSIC_HOST` | `127.0.0.1` | Bind address |
| `OPENMUSIC_PORT` | `8787` | Bind port |
| `OPENMUSIC_DATA_DIR` | `./data` | SQLite database and audio files |
| `OPENMUSIC_ENGINE` | `synth` | `synth` or `yue2` |
| `OPENMUSIC_YUE2_URL` | `http://127.0.0.1:8790` when `engine=yue2` | HTTP(S) only; no credentials, query, or fragment |
| `OPENMUSIC_ALLOW_REMOTE_YUE2` | unset | Set to `1` to allow a non-loopback worker URL |
| `OPENMUSIC_YUE2_TIMEOUT_SECS` | `900` | Allowed range: `5..=3600` |
| `OPENMUSIC_STATIC_DIR` | unset | Serve a built studio (`apps/desktop/dist`) directly from the server |
| `OPENMUSIC_STAGE_DELAY_MS` | `180` | Allowed range: `0..=5000`; delay between progress stages |

### Electron shell (`apps/desktop/electron/config.ts`, `apps/desktop/electron/main.ts`)

| Variable | Notes |
|---|---|
| `OPENMUSIC_API_URL` | Server URL, default `http://127.0.0.1:8787`. Must be plain `http` on `127.0.0.1` or `localhost`. Also used as the Vite dev proxy target. |
| `OPENMUSIC_DEV_URL` | Load the renderer from a running Vite dev server instead of the built `dist/` |
| `OPENMUSIC_AUTO_SPAWN=1` | Start `openmusic-server` as a supervised child process |
| `OPENMUSIC_AUTO_SPAWN_MLX=1` | Start the MLX worker as a supervised child process; a spawned server then runs with `OPENMUSIC_ENGINE=yue2` |
| `OPENMUSIC_EPHEMERAL_PORTS=1` | Allocate a free loopback port instead of `8787` |
| `OPENMUSIC_SERVER_BIN` | Server binary path; defaults to `target/release/openmusic-server`, then `target/debug/openmusic-server` |
| `OPENMUSIC_WORKER_DIR` | Worker directory; defaults to `services/yue2-worker` |
| `OPENMUSIC_MLX_PYTHON_BIN` | Worker Python executable; defaults to `services/yue2-worker/.venv/bin/python` |
| `OPENMUSIC_WORKER_PORT` | Worker port; allocates a free port when unset |
| `OPENMUSIC_DATA_DIR` | Forwarded to the spawned server; defaults to `<Electron userData>/data` |

### Launcher scripts

- `scripts/dev-mlx.sh` reads `OPENMUSIC_PORT` (default `8787`), `OPENMUSIC_WORKER_PORT` (default `8790`), `OPENMUSIC_MLX_PYTHON` (default `3.12`), and the `YUE2_MLX_*` worker variables.
- `scripts/install-macos-app.sh` reads `OPENMUSIC_APP_DEST` (default `/Applications/OpenMusic.app`; must be an absolute path ending in `/OpenMusic.app`), `OPENMUSIC_BIN_DIR` (default `~/.local/bin`), and `OPENMUSIC_MLX_PYTHON` (default `3.12`).

Worker flags and `YUE2_*` environment variables are documented in [services/yue2-worker/README.md](../services/yue2-worker/README.md).

## Security & Operational Boundaries

- **Loopback by default.** Both `openmusic-server` (for `OPENMUSIC_YUE2_URL`) and Electron (for `OPENMUSIC_API_URL` / `OPENMUSIC_DEV_URL`) reject non-loopback origins unless explicitly opted in on the server (`OPENMUSIC_ALLOW_REMOTE_YUE2=1`). The worker enforces `Host`-header allowlisting (`--allowed-host` / `YUE2_ALLOWED_HOSTS`) to prevent DNS rebinding.
- **Filesystem containment.** `openmusic-server` validates track IDs and filenames, uses parameterized SQL queries only, and enforces canonical containment within `OPENMUSIC_DATA_DIR`.
- **Electron hardening.** Browser windows enforce `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, minimal `contextBridge` exposure, permission denial on the default session, and navigation guards.
- **No bundled weights.** Model weights are excluded by `.gitignore` and downloaded on demand at runtime (`~/.cache/openmusic/YuE2-3B-MLX` for MLX, Hugging Face cache for CUDA).
