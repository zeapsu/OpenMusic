# OpenMusic Wire Contract (v1)

This document is the single source of truth shared between `crates/openmusic-core`, `crates/openmusic-server`, `services/yue2-worker`, and `apps/desktop`.

Base URL (default): `http://127.0.0.1:8787`

Security invariant: Both `openmusic-server` and `yue2-worker` validate the HTTP `Host` header against loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) plus any explicitly configured bind host to block DNS rebinding attacks.

## Core Domain Types

### `CotMode`
`"full" | "melody" | "off"` (matches `m-a-p/YuE2-3B` symbolic planning modes).
- `"full"`: Melody + chord symbolic plan (`abc_score` contains chords and melody).
- `"melody"`: Melody-only symbolic plan (recommended for covers; no chord symbols required).
- `"off"`: Direct audio generation without a symbolic plan. Explicitly supplying a non-empty `abc_score` with `cot="off"` is rejected (`400 Bad Request` on server, `422` on worker). Published tracks have `abc_score: ""` and `chords: []`. When branching a scored track with `cot="off"`, the parent's `abc_score` is NOT inherited.

### `TrackStatus`
`"queued" | "planning" | "semantic" | "synthesizing" | "decoding" | "ready" | "failed"`

### `GenerationMode`
`"create" | "cover" | "edit"`

### `Track`
```json
{
  "id": "trk_01j...",
  "parent_id": null,
  "root_id": "trk_01j...",
  "version": 1,
  "title": "Tonight Awake",
  "mode": "create",
  "status": "ready",
  "stage_message": "Complete",
  "progress": 1.0,
  "style": "Warm piano pop, expressive female voice, 92 BPM",
  "lyrics": "[Verse]\nNeon fades along the lane\n[Chorus]\nEvery road begins with you",
  "abc_score": "X:1\nT:Tonight Awake\nM:4/4\nL:1/8\nQ:1/4=92\nK:C\n\"C\"E2 G2 c2 G2 | \"Am\"A2 c2 e2 c2 | \"F\"F2 A2 c2 A2 | \"G\"G2 B2 d2 B2 |]",
  "chords": ["C", "Am", "F", "G"],
  "cot": "full",
  "cfg_scale": 1.0,
  "seed": 42,
  "bpm": 92,
  "duration_secs": 16.0,
  "sample_rate": 48000,
  "engine": "synth-preview",
  "audio_url": "/api/v1/tracks/trk_01j.../audio",
  "waveform": [0.12, 0.45, 0.88],
  "error": null,
  "created_at": "2026-11-29T20:00:00Z",
  "updated_at": "2026-11-29T20:00:03Z"
}
```

Notes:
- `waveform`: normalized array of `0.0..=1.0` peak amplitudes (128 bins) computed from decoded WAV or FLAC audio frames for Canvas waveform rendering.
- `audio_url`: `null` until `status === "ready"`.
- `parent_id`: `null` for root creations; references parent `Track.id` when branched via Edit or Cover revision.
- `root_id`: `id` of the root track in a version lineage tree.
- `chords`: bounded to at most 512 chord symbols (each max 32 chars).

## Backend REST & SSE Endpoints (`openmusic-server`)

### `GET /api/v1/health`
Returns server status, active engine info, and runtime feature flags:
```json
{
  "status": "ok",
  "version": "0.1.0",
  "engine": {
    "active": "synth-preview",
    "yue2_configured": false,
    "yue2_reachable": false,
    "yue2_url": null
  },
  "feature_flags": {
    "agentic_edit": true,
    "cover_mode": true,
    "ab_compare": true,
    "yue2_remote": false
  }
}
```

### `GET /api/v1/presets`
Returns curated YuE2-3B style + lyrics + ABC starter templates.
```json
{
  "presets": [
    {
      "id": "warm-piano-pop",
      "name": "Warm Piano Pop",
      "description": "Unhurried 88 BPM pop ballad with acoustic piano & light drums",
      "style": "...",
      "lyrics": "...",
      "cot": "full",
      "bpm": 88,
      "tags": ["Pop", "Piano", "Warm", "88 BPM"]
    }
  ]
}
```

### `GET /api/v1/tracks`
Lists tracks ordered by `created_at DESC`.
Response: `{ "tracks": Track[] }`

### `GET /api/v1/tracks/{id}`
Returns `{ "track": Track, "lineage": Track[] }` where `lineage` contains all versions sharing `root_id` ordered by `version ASC`.

### `POST /api/v1/tracks/generate`
Starts a new music generation job (`mode`: `"create"` or `"cover"`). Returns `202 Accepted` with `{ "track": Track }`, or `429 Too Many Requests` when the bounded job queue is full.
Request body:
```json
{
  "title": "Optional Title",
  "mode": "create",
  "style": "Warm piano pop, acoustic piano, 92 BPM",
  "lyrics": "[Verse]\n...",
  "cot": "full",
  "cfg_scale": 1.0,
  "seed": 42,
  "abc_score": null,
  "duration_hint_secs": 16
}
```
Validation rules:
- `title`: optional, max 200 chars.
- `style`: required, non-empty, max 1,000 chars.
- `lyrics`: required, non-empty, max 8,000 chars.
- `cfg_scale`: `0.5..=5.0` (default `1.0`).
- `duration_hint_secs`: optional `4..=300` (default `16` for synth preview).
- `abc_score`: rejected (`400`) when `cot === "off"` and non-empty; otherwise validated via ABC parser (supports multi-voice `V:` declarations and repeat barlines) before accepting (`400 Bad Request` on invalid ABC).

### `POST /api/v1/tracks/{id}/branch`
Creates a child version from an existing track (YuE2 **Edit / Agentic Edit** workflow). Preserves `root_id`, sets `parent_id = id`, increments `version`. Returns `202 Accepted` with `{ "track": Track }`, or `429 Too Many Requests` when the bounded job queue is full.
Request body:
```json
{
  "title": "Optional revised title",
  "style": "Jazz, tenor saxophone, upright bass, brushed drums",
  "lyrics": "[Verse]\n...",
  "abc_score": "X:1\n...",
  "cot": "full",
  "cfg_scale": 1.1,
  "seed": 42,
  "edit_instruction": "Optional agentic edit note (e.g. reharmonize to jazz & transpose +2, +16 BPM)"
}
```
Validation rules:
- `title`: optional, max 200 chars.
- `edit_instruction`: optional, max 1,000 chars.
- `cot === "off"`: explicit non-empty `abc_score` rejected (`400`); parent `abc_score` is NOT inherited.
- If `edit_instruction` is provided and `abc_score` is omitted (or equals parent) with `cot !== "off"`, the symbolic planner applies deterministic musical transformations (including signed relative tempo deltas like `+16 BPM`, modal-preserving transposition, jazz reharmonization, double-time/half-time).

### `POST /api/v1/abc/validate`
Validates an ABC notation string (including multi-voice `V:` scores and repeats) and extracts metadata without starting a generation job.
Request: `{ "abc_score": "X:1\n..." }`
Response (`200 OK`):
```json
{
  "valid": true,
  "bpm": 92,
  "key": "C",
  "meter": "4/4",
  "note_count": 16,
  "chords": ["C", "Am", "F", "G"],
  "estimated_duration_secs": 10.4,
  "errors": []
}
```

### `GET /api/v1/tracks/{id}/audio`
Streams the generated 48 kHz stereo audio (`audio/wav` or `audio/flac`) with full HTTP `Accept-Ranges: bytes` and `Range: bytes=start-end` (`206 Partial Content` / `416 Range Not Satisfiable`) support.

### `GET /api/v1/tracks/{id}/score.abc`
Returns `text/plain; charset=utf-8` of the track's ABC score (`Content-Disposition: attachment; filename="<id>.abc"`).

### `DELETE /api/v1/tracks/{id}`
Deletes a track (commits SQLite deletion first, then reclaims audio artifact; startup recovery sweeps orphaned artifacts) and broadcasts a `track_deleted` SSE event. Returns `204 No Content`.

### `GET /api/v1/events` (Server-Sent Events)
Streams real-time studio events as JSON:
- `event: track_update` -> `data: {"track": { ...Track... }}`
- `event: track_deleted` -> `data: {"id": "trk_..."}`
- `event: resync` -> `data: {"reason": "lagged"}` (emitted whenever a slow subscriber misses broadcast events so clients immediately reconcile via `GET /api/v1/tracks`)
- Periodic keep-alive comments (`: keep-alive`).

## Python Inference Worker Contract (`services/yue2-worker`)

Base URL (default): `http://127.0.0.1:8790`

- `GET /health` -> `{ "status": "ok", "mode": "cuda" | "mlx" | "mock", "model_id": "m-a-p/YuE2-3B" | "ahmadw/YuE2-3B-MLX:8bit", "vae_id": "m-a-p/YuE2-Vae", "cuda_available": bool }`
- `POST /plan` -> `{ "style", "lyrics", "cot", "seed" }` -> `{ "abc_score": "...", "chords": [...], "bpm": 92 }`
- `POST /generate` -> `{ "job_id", "style", "lyrics", "cot", "cfg_scale", "seed", "abc_score", "mode" }` -> `{ "job_id", "abc_score", "chords", "bpm", "duration_secs", "sample_rate", "audio_format": "flac" | "wav", "audio_base64": "..." }`
  - Prefers compact `flac` (or 16-bit PCM `wav`) over float32 WAV so full 3–5 minute 48 kHz stereo songs fit comfortably within transport limits. In `--mode mlx`, renders via `ahmadw/YuE2-3B-MLX` (`8bit` default, `4bit`/`bf16` optional) on Apple Silicon Metal and encodes compact 16-bit FLAC when `soundfile` is installed (falling back to 16-bit WAV).
  - Rejects `cot="off"` combined with non-empty `abc_score` (`422`), and returns `abc_score: ""`, `chords: []` for `cot="off"`.
  - Validation errors (`422`) return `{"detail": [{"type", "loc", "msg"}]}` (never echoing `input`).
  - Returns `503 Service Unavailable` when the bounded GPU waiter queue is saturated, or `499` if the caller disconnects before GPU inference begins.
  - Non-loopback hostnames must be explicitly allowlisted via `--allowed-host` or `YUE2_ALLOWED_HOSTS`.
- `POST /cover/transcribe` -> `{ "audio_base64": "...", "filename": "input.wav" }` -> `{ "melody_abc": "...", "bpm": 100, "note": "SheetSage2 transcription" }`
  - Uses `m-a-p/SheetSage2` Transformers interface (`model.transcribe(..., melody_only=True)`) in CUDA mode (configurable via `--sheetsage-id` / `YUE2_SHEETSAGE_ID` and `--sheetsage-revision` / `YUE2_SHEETSAGE_REVISION`). Returns `501 Not Implemented` in `--mode mlx` (paste a melody ABC score directly for covers).
