# REVIEW.md — Code & Security Review Contract

Inspired by Anthropic's layered review model (*"How the Claude Code team does code review"*), this file defines what matters in OpenMusic reviews so automated reviewers catch real bugs with low noise and fast convergence.

## Output Format (Mandatory)

1. **Start every review with a one-line count summary**:
   - e.g. `Summary: 2 Important, 0 Nit, 1 Pre-existing.`
   - If clean, state plainly: `Summary: 0 Important, 0 Nit, 0 Pre-existing — nothing to fix.`
2. **Require concrete evidence**: Every finding MUST cite an exact `file:line` (or `file:Lstart-Lend`), the failure mechanism, and a minimal fix. Never guess from a symbol name without reading the implementation.
3. **Tag severity strictly**:
   - `Important`: Real bug, data corruption, crash/panic, race condition, memory/handle leak, broken contract, security vulnerability, or failing verification. **Blocks merge.**
   - `Nit`: Minor clarity/maintainability issue. **Capped at 2 per review.** Drop pure style, formatting, diagnostics, or cleanup comments (linters handle those).
   - `Pre-existing`: Real bug noticed outside the diff; report separately so it is not misattributed to the author.
4. **Flag the class of bug**: If a pattern is broken in multiple places (e.g., unchecked path joins or unclosed SSE streams), report the entire class with all affected locations in one finding so the author fixes every instance in one pass.

## What Failure Looks Like by Subsystem

- **`crates/openmusic-core` (Domain, ABC Parser & DSP Synth)**:
  - Failure = panics on malformed ABC notation, NaN/Inf/clipping audio samples, invalid WAV RIFF headers, division by zero on 0-BPM or empty scores, or drift from `docs/api-contract.md`.
- **`crates/openmusic-server` (Axum API, SQLite, Storage, Engine)**:
  - Failure = panics in request handlers, SQL injection, path traversal outside `data_dir`, broken HTTP `Range` responses (wrong `Content-Range`/`206` status), SSRF via arbitrary worker URLs, deadlocked mutexes held across `.await`, leaked background tasks/channels on client disconnect, or inconsistent job status transitions.
- **`services/yue2-worker` (Python Inference Worker)**:
  - Failure = command injection, blocking the async event loop with synchronous GPU/file work without thread offload, importing `torch`/`yue2` eagerly in mock mode, unhandled OOM/timeout leaving jobs stuck, or malformed artifact output.
- **`apps/desktop` (Electron + React + Effect v4)**:
  - Failure = Electron sandbox escape (`nodeIntegration: true`, `contextIsolation: false`, unsanitized `shell.openExternal`, arbitrary IPC file access), broken Effect `Schema` decoding vs backend JSON, leaked `AudioContext`/`EventSource`/timers, playback errors on missing/pending tracks, or broken Create/Edit/Branch flows.
- **`.github/workflows/**` & `scripts/**` (CI/CD & Tooling)**:
  - Failure = command injection from untrusted PR inputs (`github.event.pull_request.title`), overly broad `permissions`, unpinned or silently passing checks (`|| true` hiding failures), or drift between `scripts/verify.sh` and CI.
- **Docs (`AGENTS.md`, `docs/api-contract.md`)**:
  - Failure = **it lies** (documented endpoint, CLI flag, or command does not match actual code).

## Paths to Skip

Do not waste tokens reviewing generated/lock/vendored files:
- `**/target/**`, `**/node_modules/**`, `**/dist/**`, `**/dist-electron/**`, `**/__pycache__/**`, `**/.venv/**`
- `Cargo.lock`, `bun.lock`, `package-lock.json`, `uv.lock`
- Generated test fixtures / binary `.wav` / `.flac` artifacts

## Convergence Rules

- **Verify before posting**: Confirm each candidate finding against the actual code and call sites; discard speculative or false-positive findings.
- **Diff-only on re-review**: After Round 1, review only the fix diff and any code directly affected by it. Do not re-raise previously resolved findings.
- **Round cap = 3**: If a change still has `Important` findings after 3 review-fix rounds, stop iterating and escalate for an architectural rethink.

## Risk Tiers (Layer 5)

| Tier | Paths | Human Approval |
|---|---|---|
| **High** | `.github/workflows/**`, `.github/actions/**`, `.github/CODEOWNERS`, `apps/desktop/electron/**`, `apps/desktop/vite.config.ts`, `crates/openmusic-server/src/storage*`, `crates/openmusic-server/src/engine*`, `crates/openmusic-server/src/config*`, `crates/openmusic-server/src/http*`, `scripts/**` | Required (explicit sign-off) |
| **Medium** | `crates/**`, `services/yue2-worker/**`, `apps/desktop/src/**` | 1 reviewer or author after green CI + AI/Security review |
| **Low** | `docs/**`, `*.md`, `assets/**` | Auto-eligible after green CI + AI review |
