# ADR 0001: Pilot Stack Decision (Axum Rust + Electron/Effect v4 vs GPUI & `@effect/ui`)

- **Status**: Accepted (Pilot)
- **Date**: 2026-11-29

## Context

OpenMusic is an open-source, Suno-style music generation studio built around **YuE2-3B** (`m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae`). We want:
1. A fast, reliable backend suited for long-running async music generation jobs, SSE progress streaming, SQLite persistence, ABC score parsing/synthesis, and Range-capable audio streaming.
2. A pilot desktop/web frontend that ships end-to-end with strong automated verification & CI/CD, while keeping the door open to compare **Zed's GPUI** and **Effect UI (`@effect/ui`)** against the exact same backend.

## Decision

### 1. Backend: **Rust + Axum 0.8** (`crates/openmusic-core`, `crates/openmusic-server`) — **YES**
Choosing Axum Rust for the backend is the strongest architectural foundation for OpenMusic:
- **Frontend agnostic**: Exposes a versioned HTTP/JSON + SSE + HTTP Range audio API (`docs/api-contract.md`). Electron, a web browser, a future Zed GPUI native client, or an `@effect/ui` experiment all talk to the exact same server.
- **Clean ML boundary**: Keeps PyTorch / CUDA / `yue2_infer` isolated inside a thin Python sidecar (`services/yue2-worker`) communicating over HTTP, avoiding Python GIL/packaging issues in the core app server.
- **Zero-GPU local studio**: `openmusic-core` includes a pure-Rust ABC parser and deterministic 48 kHz stereo DSP synthesizer (`SynthMockEngine`), so every feature (Create, Cover, ABC Edit, Version Branching, Waveform Playback, E2E CI) works natively on macOS/Linux without a 24 GB NVIDIA GPU, and flips to `YuE2-3B` via one environment variable (`OPENMUSIC_ENGINE=yue2`, `OPENMUSIC_YUE2_URL=...`).

### 2. Pilot Frontend: **Electron + Vite + React 19 + TypeScript + Effect v4** (`apps/desktop`)
We evaluated three frontend options on 2026-11-29:

| Option | Strengths | Current Tradeoffs / Risks | Verdict |
|---|---|---|---|
| **Electron + Vite + React + Effect v4** | Native Web Audio API (`AudioContext`, real-time waveform/scrubbing), effortless interactive ABC score & chord UI, `effect` v4.1.7 stable on npm for `Schema`-validated API/SSE client, **full Playwright headless E2E in Linux/macOS CI**, works as both desktop app and browser UI. | Higher memory footprint than native Rust UI. | **Pilot** |
| **Zed GPUI (`gpui-component` 0.11.0)** | Native 120 fps Metal/Vulkan GPU rendering, tiny memory footprint, shares Rust `openmusic-core` directly. | `gpui-component` 0.11.0 pins `gpui-pre = 0.3.14`; audio playback + waveform scrubbing require bespoke `rodio`/custom paint pipelines; headless UI E2E testing in Linux CI without GPU is brittle. | **Next Experiment (`crates/openmusic-gpui`)** |
| **Effect UI (`@effect/ui` from `Effect-TS/ui`)** | Pure Elm Architecture on Effect v4 (`Schema` models, `SubscriptionRef` reactivity, host-agnostic DOM + OpenTUI). | Not yet published to npm (`404 Not Found` on registry; snapshot-only via `pkg.pr.new`), early API churn. | **Next Experiment (`apps/exp-effect-ui`)** |

## Consequences

- **Immediate**: We get a high-craft, fully tested Suno-style studio with real audio playback, editable ABC scores, version lineage, Effect v4 typed client/schemas, Electron packaging, and green headless E2E CI.
- **Future comparison**: Because `openmusic-core` (Rust domain + ABC + DSP) and `openmusic-server` (Axum API) are completely decoupled from `apps/desktop`, building a `crates/openmusic-gpui` or `apps/exp-effect-ui` frontend later requires **zero backend changes** and enables a true apples-to-apples UX/performance comparison.
