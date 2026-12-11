# OpenMusic — Agent & Engineering Guide

OpenMusic is an open-source, Suno-style music generation studio powered by **[YuE2-3B](https://huggingface.co/m-a-p/YuE2-3B)** (`m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae`). Its distinguishing capability is **symbolic planning & editable ABC scores** (`cot="full" | "melody" | "off"`), enabling Create, Cover, and iterative Agentic/Manual Score Editing with full version lineage.

## Pilot Stack & Architecture

See [docs/architecture.md](docs/architecture.md) for the canonical component breakdown, data flow, and configuration reference, [docs/adr/0001-pilot-stack.md](docs/adr/0001-pilot-stack.md) for the pilot stack rationale, and [docs/api-contract.md](docs/api-contract.md) for the wire contract.

## Goals & Non-Goals

**Goals**
- End-to-end working music generation studio out of the box on macOS/Linux without requiring a 24 GB CUDA GPU locally (via deterministic Rust ABC-to-WAV DSP synthesis), while seamlessly switching to real `m-a-p/YuE2-3B` inference when configured.
- First-class support for YuE2's workflow: **Create**, **Cover** (`cot="melody"` + ABC melody), and **Edit / Branch** (edit ABC score, style, or lyrics to create child versions).
- Strict API decoupling so experimental frontends (Zed GPUI, `@effect/ui`) can connect to `openmusic-server` without touching backend or ML code.
- Continuous, multi-layered verification inspired by Anthropic's code review pipeline (see [REVIEW.md](REVIEW.md)).

**Non-Goals (Pilot)**
- Multi-tenant auth, billing, or public cloud hosting.
- Bundling multi-gigabyte model weights inside this repository.
- Shipping a separate GPUI binary in the pilot (the workspace is structured so `crates/openmusic-gpui` can be added directly against `openmusic-core` and `openmusic-server`).

## Engineering Conventions

1. **Contract-first boundaries**: Any change to HTTP/SSE payloads must update [docs/api-contract.md](docs/api-contract.md), Rust structs in `crates/openmusic-core`, and Effect `Schema` definitions in `apps/desktop/src/api/schema.ts` in the same change.
2. **Rust (`crates/`)**:
   - No `.unwrap()` or `.expect()` in production server handlers (return typed `AppError` with proper HTTP status codes).
   - Parameterized SQL queries only; never interpolate user strings into SQL or filesystem paths.
   - Validate IDs/filenames before touching disk; keep all audio artifacts under the configured `data_dir` with canonical containment checks.
   - Keep `cargo clippy --workspace --all-targets -- -D warnings` and `cargo fmt --check` clean.
3. **Electron & TypeScript (`apps/desktop/`)**:
   - Strict TypeScript (`strict: true`, no `any` escapes).
   - Electron security baseline: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, minimal `contextBridge` API, strict URL validation, no remote code execution.
   - Use **Effect v4** (`effect`) `Schema` to decode all backend responses and SSE events at the boundary.
   - Clean up `AudioContext`, `EventSource`, and `requestAnimationFrame` handles on unmount/track switch.
4. **Python Worker (`services/yue2-worker/`)**:
   - Keep `torch` / `yue2` imports lazy so tests and `--mock` mode run cleanly on machines without CUDA/PyTorch.
   - Validate all user inputs (`cot`, `cfg_scale`, `seed`, `abc`, path safety) via Pydantic models.
   - Never execute shell commands with unsanitized prompt/lyrics strings.
5. **Keep docs fresh**: If a change alters commands, endpoints, or conventions listed here, update `AGENTS.md` and `docs/api-contract.md` in the same diff.

## Verification Loop (Required Before Claiming Done)

Follow [REVIEW.md](REVIEW.md) for review rules, severity tagging, and convergence caps.

### Layer 1 — Local Verify-First Gate
Run the unified verification script and inspect its full output:
```bash
./scripts/verify.sh
```
Or run subsystem checks individually:
- **Rust**: `cargo fmt --all -- --check && cargo clippy --locked --workspace --all-targets -- -D warnings && cargo test --locked --workspace`
- **Python Worker**: `cd services/yue2-worker && uv run --locked --extra dev ruff check . && uv run --locked --extra dev pytest -q`
- **Desktop/Web**: `cd apps/desktop && bun run typecheck && bun run test && bun run build && bun run build:electron`
- **Live E2E**: `./scripts/verify.sh --e2e` (starts `openmusic-server` on an ephemeral free port and verifies Create, Playback/WAV streaming, ABC Edit/Branch, Cover, Delete, and SSE progress in headless Chromium)

### Layer 2 & 3 — Fresh-Context AI Code & Security Review
- Before merging significant changes, run **two independent reviewers in fresh contexts**:
  1. Bug & correctness review against `REVIEW.md`
  2. Security & architecture review against `REVIEW.md`
- Verify every finding with `file:line` evidence before acting; drop style/cleanup nits.
- Fix the **class** of bug (not just one line) and cap re-review loops at **3 rounds**.

### Layer 4 — Risk-Based Governance & CI
- Run `git -c core.quotePath=false diff -z --no-renames --name-only <base> <head> | python3 scripts/risk-classify.py --stdin --nul` to see the risk tier (`low`, `medium`, `high`).
- High-risk paths (`.github/workflows/**`, `.github/actions/**`, `.github/CODEOWNERS`, `apps/desktop/electron/**`, `apps/desktop/vite.config.ts`, `crates/openmusic-server/src/storage*`, `crates/openmusic-server/src/engine*`, `crates/openmusic-server/src/config*`, `crates/openmusic-server/src/http*`, `scripts/**`) always require explicit human sign-off.
