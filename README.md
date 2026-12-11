<img src="assets/icon.svg" width="64" height="64" alt="">

# OpenMusic

An open-source, Suno-style music generation studio powered by **[m-a-p/YuE2-3B](https://huggingface.co/m-a-p/YuE2-3B)** (`YuE2-3B` + `YuE2-Vae`), built around **symbolic planning, editable ABC scores, and versioned agentic editing**.

## Architecture (Pilot Stack)

See [docs/adr/0001-pilot-stack.md](docs/adr/0001-pilot-stack.md) for the pilot stack rationale (Axum Rust + Electron/Effect v4 vs. Zed GPUI and `@effect/ui`) and [docs/api-contract.md](docs/api-contract.md) for the wire contract.

- **`crates/openmusic-core`** — Pure-Rust domain models, panic-free ABC notation parser/validator, symbolic planner & agentic score transformer, and deterministic 48 kHz stereo DSP WAV synthesizer + waveform peak extractor.
- **`crates/openmusic-server`** — Axum 0.8 REST + SSE server, SQLite (`rusqlite` WAL) persistence, HTTP Range audio streaming, version lineage, and pluggable `InferenceEngine` (`synth` zero-GPU preview or `yue2` remote/local CUDA worker).
- **`services/yue2-worker`** — Python FastAPI inference sidecar wrapping `YuE2Pipeline` (`m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae`) with `--mode mock` for non-GPU development and `Dockerfile.cuda` for 24 GB NVIDIA GPUs.
- **`apps/desktop`** — Electron + Vite + React 19 + TypeScript + **Effect v4** (`Schema`-validated API & SSE client) studio UI with interactive Canvas waveform scrubbing, editable ABC score studio, chord progression timeline, version lineage tree, and A/B version comparison.

## Quick Start (Zero-GPU Local Studio)

### 1. Start the Axum Rust Backend
```bash
cargo run --bin openmusic-server
# Listens on http://127.0.0.1:8787 (synth preview engine enabled by default)
```

### 2. Start the Studio UI (Web or Electron)
```bash
cd apps/desktop
bun install
bun run dev        # Web studio on http://127.0.0.1:5173
# or:
bun run build && bun run build:electron && bun run desktop
```

### 3. Run Real Quantized `YuE2-3B` Locally on Apple Silicon (M1–M5, 16 GB+ Mac via MLX)

**Install `/Applications/OpenMusic.app` + `openmusic` CLI (one-time setup):**
```bash
./scripts/install-macos-app.sh
```
- **macOS App**: Open **`OpenMusic`** from `/Applications` or Spotlight — Electron automatically starts and supervises both the MLX YuE2-3B worker (`8bit`, cached at `~/.cache/openmusic/YuE2-3B-MLX/`) and `openmusic-server`, persists songs in `~/Library/Application Support/OpenMusic/data`, and stops both cleanly on `Cmd+Q`.
- **Terminal CLI**: Run `openmusic` from anywhere (symlinked to `~/.local/bin/openmusic`) to start both servers and open the Studio in your browser, or `openmusic --desktop` for the Electron window:
```bash
openmusic
# Optional: faster 16-step drafts or lighter 4bit variant (3.4 GB)
YUE2_MLX_VARIANT=4bit YUE2_MLX_STEPS=16 openmusic
```

### 4. Connect Real `m-a-p/YuE2-3B` Inference on an NVIDIA 24 GB CUDA GPU
```bash
# On GPU host (or locally with --mode mock):
cd services/yue2-worker
uv run python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode cuda

# Point Axum backend at the YuE2 worker:
OPENMUSIC_ENGINE=yue2 OPENMUSIC_YUE2_URL=http://127.0.0.1:8790 cargo run --bin openmusic-server
```

## Verification & CI/CD

OpenMusic follows a layered verification workflow inspired by [Anthropic's code review pipeline](https://claude.dev/blog/solving-code-review-at-anthropic/) (see [AGENTS.md](AGENTS.md) and [REVIEW.md](REVIEW.md)):

```bash
# Run Layer 1 verification (Rust fmt/clippy/test + Python ruff/pytest + TS typecheck/test/build)
./scripts/verify.sh

# Include live full-stack Playwright E2E against Axum server
./scripts/verify.sh --e2e

# Classify changed files by risk tier
python3 scripts/risk-classify.py AGENTS.md crates/openmusic-server/src/storage.rs
```
