# Contributing to OpenMusic

This guide covers the architecture, local development, verification and review process. For what OpenMusic does and how to install it, see [README.md](README.md). Agents and reviewers should also read [AGENTS.md](AGENTS.md) and [REVIEW.md](REVIEW.md).

## Architecture & configuration

See [docs/architecture.md](docs/architecture.md) for the component breakdown, request/audio flow, environment variable reference, and security boundaries, plus [docs/adr/0001-pilot-stack.md](docs/adr/0001-pilot-stack.md) and [docs/api-contract.md](docs/api-contract.md).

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

On Apple Silicon, `scripts/dev-mlx.sh` (the `openmusic` command after `scripts/install-macos-app.sh`) runs the MLX worker and the server together. All server, Electron, and script environment variables are documented in [docs/architecture.md](docs/architecture.md#configuration-reference).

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

MIT. See [LICENSE](LICENSE).
