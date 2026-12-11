# Contributing to OpenMusic

This guide covers the architecture, local development, verification and review process. For what OpenMusic does and how to install it, see [README.md](README.md). Agents and reviewers should also read [AGENTS.md](AGENTS.md) and [REVIEW.md](REVIEW.md).

## Architecture

OpenMusic is split into four parts that talk over HTTP. [docs/adr/0001-pilot-stack.md](docs/adr/0001-pilot-stack.md) records why the pilot uses Axum and Electron rather than Zed GPUI or `@effect/ui`. [docs/api-contract.md](docs/api-contract.md) is the wire contract between all parts.

| Part | Location | Stack | Role |
|---|---|---|---|
| Core | `crates/openmusic-core` | Rust (edition 2024) | Domain types, ABC parser and validator, symbolic planner (rule-based score edits such as transposition, reharmonization and tempo changes), deterministic 48 kHz stereo WAV synthesizer, waveform peaks |
| Server | `crates/openmusic-server` | Rust, Axum 0.8, SQLite (`rusqlite`) | REST API under `/api/v1`, SSE job progress, HTTP Range audio streaming, version lineage, and the `InferenceEngine` (`synth` preview or `yue2` worker) |
| Worker | `services/yue2-worker` | Python 3.10+, FastAPI | Wraps YuE2-3B in three modes: `mock` (no GPU), `mlx` (Apple Silicon, [`ahmadw/YuE2-3B-MLX`](https://huggingface.co/ahmadw/YuE2-3B-MLX)) and `cuda` (NVIDIA, `m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae`). See [its README](services/yue2-worker/README.md). |
| Studio | `apps/desktop` | Electron, Vite, React 19, TypeScript, Effect v4 | Studio UI. It decodes every API response and SSE event with Effect `Schema`. It runs in a browser or as an Electron app. |

Request flow: the studio calls `openmusic-server`. With `OPENMUSIC_ENGINE=synth` (the default), the server renders audio itself. With `OPENMUSIC_ENGINE=yue2`, it forwards jobs to the worker at `OPENMUSIC_YUE2_URL`.

## Development setup

Install:

- [Rust](https://rustup.rs): current stable (the locked dependencies need 1.89 or later), with `rustfmt` and `clippy`
- [uv](https://docs.astral.sh/uv/)
- [Bun](https://bun.sh)
- `python3` and `curl`, which the scripts use

Then install the project dependencies. `scripts/verify.sh` does not install them for you.

```bash
(cd apps/desktop && bun install)
(cd services/yue2-worker && uv sync --locked --extra dev)
(cd apps/desktop && bunx playwright install chromium)   # only for the E2E suite
```

### Running locally

```bash
# Server: http://127.0.0.1:8787, synth engine, data in ./data
cargo run --bin openmusic-server

# Studio with hot reload: http://127.0.0.1:5173, proxies /api to OPENMUSIC_API_URL (default http://127.0.0.1:8787)
cd apps/desktop && bun run dev

# Electron window against the running server (builds the renderer and Electron shell first)
cd apps/desktop && bun run desktop

# Or let the server host the built studio on one port
(cd apps/desktop && bun run build)
OPENMUSIC_STATIC_DIR=apps/desktop/dist cargo run --bin openmusic-server
```

To exercise the `yue2` engine path without a GPU, run the worker in mock mode and point the server at it:

```bash
cd services/yue2-worker
uv run --locked python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode mock

# in another terminal, from the repo root
OPENMUSIC_ENGINE=yue2 OPENMUSIC_YUE2_URL=http://127.0.0.1:8790 cargo run --bin openmusic-server
```

On Apple Silicon, `scripts/dev-mlx.sh` (the `openmusic` command after `scripts/install-macos-app.sh`) runs the MLX worker and the server together. The README covers its options.

### Configuration

`openmusic-server` (`crates/openmusic-server/src/config.rs`):

| Variable | Default | Notes |
|---|---|---|
| `OPENMUSIC_HOST` | `127.0.0.1` | Bind address |
| `OPENMUSIC_PORT` | `8787` | Bind port |
| `OPENMUSIC_DATA_DIR` | `./data` | SQLite database and audio files |
| `OPENMUSIC_ENGINE` | `synth` | `synth` or `yue2` |
| `OPENMUSIC_YUE2_URL` | `http://127.0.0.1:8790` when the engine is `yue2` | HTTP(S) only, no credentials, query or fragment |
| `OPENMUSIC_ALLOW_REMOTE_YUE2` | unset | `1` allows a non-loopback worker URL |
| `OPENMUSIC_YUE2_TIMEOUT_SECS` | `900` | 5–3600 |
| `OPENMUSIC_STATIC_DIR` | unset | Serve a built studio (`apps/desktop/dist`) from the server |
| `OPENMUSIC_STAGE_DELAY_MS` | `180` | 0–5000; delay between progress stages |

Electron shell (`apps/desktop/electron/config.ts`, `apps/desktop/electron/main.ts`):

| Variable | Notes |
|---|---|
| `OPENMUSIC_API_URL` | Server URL, default `http://127.0.0.1:8787`. Must be plain `http` on `127.0.0.1` or `localhost`. Also the Vite proxy target. |
| `OPENMUSIC_DEV_URL` | Load the renderer from a running Vite dev server instead of the built `dist/` |
| `OPENMUSIC_AUTO_SPAWN=1` | Start `openmusic-server` as a child process |
| `OPENMUSIC_AUTO_SPAWN_MLX=1` | Start the MLX worker as a child process; a server started with `OPENMUSIC_AUTO_SPAWN=1` then uses the `yue2` engine |
| `OPENMUSIC_EPHEMERAL_PORTS=1` | Pick a free server port instead of 8787 |
| `OPENMUSIC_SERVER_BIN` | Server binary; default `target/release/openmusic-server`, then `target/debug/openmusic-server` |
| `OPENMUSIC_WORKER_DIR` | Worker directory; default `services/yue2-worker` |
| `OPENMUSIC_MLX_PYTHON_BIN` | Worker Python; default `services/yue2-worker/.venv/bin/python` |
| `OPENMUSIC_WORKER_PORT` | Worker port; a free port when unset |
| `OPENMUSIC_DATA_DIR` | Passed to the spawned server; default `<Electron userData>/data` |

Scripts:

- `scripts/dev-mlx.sh` reads `OPENMUSIC_PORT` (default `8787`), `OPENMUSIC_WORKER_PORT` (default `8790`), `OPENMUSIC_MLX_PYTHON` (default `3.12`) and the `YUE2_MLX_*` variables.
- `scripts/install-macos-app.sh` reads `OPENMUSIC_APP_DEST` (default `/Applications/OpenMusic.app`; must be an absolute path ending in `/OpenMusic.app`), `OPENMUSIC_BIN_DIR` (default `~/.local/bin`) and `OPENMUSIC_MLX_PYTHON` (default `3.12`).

Worker flags and `YUE2_*` variables are listed in [services/yue2-worker/README.md](services/yue2-worker/README.md).

## Verification

Run the local gate before you open a pull request and read its full output. It mirrors the CI checks:

```bash
./scripts/verify.sh          # Rust, Python worker, and studio checks
./scripts/verify.sh --e2e    # also the live Playwright suite (or set OPENMUSIC_VERIFY_E2E=1)
```

To run one subsystem at a time, use the same commands the script runs:

```bash
# Rust
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace

# Python worker
cd services/yue2-worker
uv run --locked --extra dev ruff check .
uv run --locked --extra dev pytest -q

# Studio
cd apps/desktop
bun run typecheck
bun run test
bun run build
bun run build:electron
```

`./scripts/verify.sh --e2e` builds `openmusic-server`, starts it on a free port with a temporary data directory, and runs `bun run test:e2e` against it in headless Chromium. Run on its own, `bun run test:e2e` starts its own server (`cargo run`) and studio (`vite preview`) on free ports.

The test suites run against the synth engine and a fake MLX/CUDA pipeline only. No test runs the real model weights.

### Risk tiers

`scripts/risk-classify.py` sorts changed files into risk tiers, following [REVIEW.md](REVIEW.md):

```bash
python3 scripts/risk-classify.py README.md crates/openmusic-server/src/storage.rs
git -c core.quotePath=false diff -z --no-renames --name-only main HEAD \
  | python3 scripts/risk-classify.py --stdin --nul      # add --json for machine-readable output
```

| Tier | Paths | Approvals reported |
|---|---|---|
| High | `.github/workflows/**`, `.github/actions/**`, `.github/CODEOWNERS`, `apps/desktop/electron/**`, `apps/desktop/vite.config.ts`, `crates/openmusic-server/src/{storage,engine,config,http}*`, `scripts/**` | 2 |
| Medium | `Cargo.toml`, `Cargo.lock`, `crates/**`, `services/yue2-worker/**`, `apps/desktop/**`, and any path not listed | 1 |
| Low | `docs/**`, `assets/**`, `*.md`, `.gitignore` | 0 |

High-risk changes need explicit human sign-off.

## CI and review

GitHub Actions run two workflows on pull requests to `main`:

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs Rust fmt, clippy, tests and a server build; Python worker ruff and pytest; studio typecheck, Vitest and builds; and the full-stack Playwright E2E suite. It also runs on pushes to `main` and in merge queues.
- [`.github/workflows/review-security.yml`](.github/workflows/review-security.yml) runs three jobs:
  - It reports the risk tier using the classifier from the base branch. It reports only; it does not block.
  - It runs static checks for insecure Electron flags, a missing `deny(clippy::unwrap_used, clippy::expect_used)`, GitHub expression injection in workflows, and shell calls in the worker.
  - It checks that `AGENTS.md`, `REVIEW.md` and `docs/api-contract.md` exist.

[`.github/CODEOWNERS`](.github/CODEOWNERS) still uses the placeholder team `@YOUR_ORG/openmusic-maintainers`. Replace it before you enable code-owner review in branch protection.

Before merging a significant change, get two independent reviews in fresh contexts: one for bugs and correctness, one for security and architecture. [REVIEW.md](REVIEW.md) defines the review format, severity tags (`Important`, `Nit`, `Pre-existing`) and the limit of three review-fix rounds. [AGENTS.md](AGENTS.md) describes the full layered process.

## Guidelines

- **Contract first.** A change to HTTP or SSE payloads updates [docs/api-contract.md](docs/api-contract.md), the Rust types in `crates/openmusic-core`, and the Effect `Schema` definitions in `apps/desktop/src/api/schema.ts` in the same change.
- **Rust.**
  - No `.unwrap()` or `.expect()` in production server code; return a typed `AppError`.
  - Use parameterized SQL only.
  - Validate IDs and filenames before touching disk, and keep artifacts inside `data_dir`.
  - Keep clippy (`-D warnings`) and `cargo fmt --check` clean.
- **Studio.**
  - Use strict TypeScript with no `any`.
  - Keep the Electron security baseline: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and a minimal preload bridge.
  - Decode all backend data with Effect `Schema`.
  - Clean up `AudioContext`, `EventSource` and animation frames when a component unmounts or the track changes.
- **Worker.**
  - Keep `torch`, `yue2` and `mlx` imports lazy so `mock` mode and the tests run without them.
  - Validate inputs with Pydantic.
  - Never pass prompt or lyric text to a shell.
- **No model weights in the repository.** `.gitignore` excludes common weight formats. Workers download weights at runtime (MLX from a pinned revision, CUDA into the Hugging Face cache).
- **Keep docs accurate.** If a change alters a command, endpoint, flag, environment variable or default, update the README, this file, [AGENTS.md](AGENTS.md) and [docs/api-contract.md](docs/api-contract.md) in the same change.
- **Commits.** Use Conventional Commit subjects as in the existing history (`feat(server): …`, `docs: …`). The body should explain what changed and why.

## License

MIT, as declared in [`Cargo.toml`](Cargo.toml).
