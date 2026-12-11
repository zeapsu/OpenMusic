# OpenMusic YuE2 Worker

FastAPI inference worker for [`m-a-p/YuE2-3B`](https://huggingface.co/m-a-p/YuE2-3B) (+ [`m-a-p/YuE2-Vae`](https://huggingface.co/m-a-p/YuE2-Vae)).
The wire contract is in [`docs/api-contract.md`](../../docs/api-contract.md) ("Python Inference Worker Contract").

| Endpoint | Purpose |
|---|---|
| `GET /health` | `{status, mode, model_id, vae_id, cuda_available}` |
| `POST /plan` | Symbolic plan: ABC score, chords, BPM (`cot`: `full` / `melody` / `off`) |
| `POST /generate` | Full song: ABC + chords + BPM + base64 audio (FLAC in `cuda` / `mlx` mode, WAV in `mock`) |
| `POST /cover/transcribe` | Audio to melody-only ABC (SheetSage2 in `cuda` mode; `501` in `mlx` mode) |

Modes: `mock` (no GPU, CI), `cuda` (NVIDIA), `mlx` (Apple Silicon, quantized).

Default bind address is `127.0.0.1:8790`. The worker has no authentication, so keep it on loopback or a private network.

### Request handling and limits

- **Host check (DNS-rebinding protection).** Requests whose `Host` header is not `localhost`,
  `127.0.0.1`, `[::1]` (with or without `:port`), the `--host` bind address or a `--allowed-host`
  value get `400`. Add names with `--allowed-host NAME` (repeatable) or `YUE2_ALLOWED_HOSTS=a,b`,
  e.g. a Docker service name. In tests, pass `create_app(..., allowed_hosts=["testserver"])`.
- **Body limit.** Bodies over 36 MiB get `413`. Streamed bytes are counted, so chunked requests
  without `Content-Length` are limited too.
- **Validation errors (`422`).** `detail` is a list of `{type, loc, msg}`. The offending `input` is
  never echoed back.
- **Audio input.** `audio_base64` is bounded by length in the schema, then decoded exactly once in a
  worker thread. Invalid base64 or more than 25 MiB decoded gives `422`.
- **`cot="off"`.** `/generate` rejects a non-empty `abc_score` with `422`. `/plan` and `/generate`
  return `abc_score: ""` and `chords: []`.
- **Errors from inference.** Details are logged server-side (`logging.exception`); clients get a
  generic message, never file system paths.

## Mock mode (local dev / CI, no GPU)

Needs only Python >= 3.10. `torch` and `yue2` are never imported.

```bash
cd services/yue2-worker
uv run --with fastapi --with 'uvicorn[standard]' --with pydantic \
  python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode mock
# or: YUE2_WORKER_MODE=mock python -m openmusic_yue2_worker
# or, with the package installed: pip install -e . && openmusic-yue2-worker --mode mock
```

The mock engine is deterministic: the same `style`, `lyrics` and `seed` always give the same ABC and
byte-identical audio. It returns a 4 s, 48 kHz, 16-bit stereo WAV of chord pads, bass and a melody.
BPM comes from a `NN BPM` hint in `style`, otherwise from the hash (70-140).
`cot="full"` returns melody + chords, `"melody"` returns melody only (`chords: []`),
and `"off"` returns no score (`abc_score: ""`, `chords: []`). `/cover/transcribe` accepts PCM WAV only.

Smoke test:

```bash
curl -s localhost:8790/health
curl -s localhost:8790/plan -H 'content-type: application/json' \
  -d '{"style":"warm piano pop, 92 BPM","lyrics":"[Verse]\nhello","cot":"full","seed":42}'
```

### Tests and lint

```bash
uv run --locked --extra dev pytest -q
uv run --locked --extra dev ruff check .
```

## MLX mode (Apple Silicon, quantized YuE2-3B)

Runs [`ahmadw/YuE2-3B-MLX`](https://huggingface.co/ahmadw/YuE2-3B-MLX) natively on the Apple GPU:
no PyTorch, no CUDA. Needs an Apple Silicon Mac (arm64 macOS) and Python >= 3.10.

```bash
cd services/yue2-worker
uv sync --extra mlx          # mlx, numpy, tiktoken, huggingface-hub, soundfile
uv run --no-sync python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode mlx
# or: YUE2_WORKER_MODE=mlx uv run --no-sync python -m openmusic_yue2_worker
```

The first start downloads the pinned revision (`*.py` plus the chosen variant directory) to
`~/.cache/openmusic/YuE2-3B-MLX` and loads it; later starts use the local copy without network.
The `mlx` dependency is only resolved on arm64 macOS (platform marker), so Linux and CI
(`uv sync --extra dev`) never install it.

| Flag | Environment | Default |
|---|---|---|
| `--mlx-repo` | `YUE2_MLX_REPO` | `ahmadw/YuE2-3B-MLX` |
| `--mlx-variant` | `YUE2_MLX_VARIANT` | `8bit` (4.2 GB); `4bit` is 3.4 GB, `bf16` is 7.0 GB |
| `--mlx-revision` | `YUE2_MLX_REVISION` | `fe0a9050fd658257b486b880422d8872ee1f81e3` |
| `--mlx-model-dir` | `YUE2_MLX_MODEL_DIR` | `~/.cache/openmusic/YuE2-3B-MLX` |
| `--mlx-steps` | `YUE2_MLX_STEPS` | the model's own (32 flow-matching steps); allowed 1-128 |
| `--mlx-max-tokens` | `YUE2_MLX_MAX_TOKENS` | the model's own (9000); allowed 25-9000 |

`--mlx-max-tokens` caps the song length in codec frames of 40 ms each (e.g. `1500` is about 60 s),
which also bounds generation time and memory.

- **Remote code.** The repo's `generate.py`, `yue2_model.py` and `yue2_vae.py` are imported and executed.
  Keep `--mlx-revision` pinned. A cache that the worker downloaded is re-downloaded when the revision
  changes; a hand-made `--mlx-model-dir` (complete: the three `.py` files and the variant directory) is
  used as is.
- **Health.** `/health` reports `mode: "mlx"`, `cuda_available: false` and
  `model_id: "ahmadw/YuE2-3B-MLX:<variant>"`.
- **Scheduling.** Same as `cuda`: one job at a time, at most 4 queued (then `503`), a disconnected
  client gets `499` before any GPU time is spent, and an abandoned job keeps the slot until it
  finishes. All MLX work runs on one dedicated thread, because MLX streams are thread-local. An
  out-of-memory error from Metal returns `503`.
- **Audio.** `/generate` returns 16-bit 48 kHz stereo FLAC (about 20-35 MB for 5 minutes) when
  `soundfile` is available (it is in the `[mlx]` extra), otherwise 16-bit PCM WAV. Output over 64 MiB is
  refused.
- **`/cover/transcribe`.** Returns `501`: SheetSage2 is not wired for MLX. Pass a melody ABC score as
  `abc_score` to `/generate` instead.
- **Verification.** The engine is tested against a fake MLX pipeline only; no run against the real
  4.2 GB weights is part of the test suite. `generate_tokens` is assumed to return `(ids, truncated)`
  as in revision `fe0a9050`.

## CUDA mode (real YuE2-3B)

Requirements: Linux with an NVIDIA GPU with 24 GB VRAM, CUDA 12.x drivers, Python >= 3.10.

```bash
cd services/yue2-worker
uv venv && source .venv/bin/activate
uv sync --frozen --no-dev --extra cuda   # locked torch / transformers / ... (see uv.lock)

# The inference package ships as a wheel inside the (mutable) model repo. Pin the revision and
# verify the hash; its dependencies are already installed from uv.lock, hence --no-deps:
hf download m-a-p/YuE2-3B yue2_infer-0.1.5-py3-none-any.whl --revision 8f24312f187763b9854adeec87e437e2b03bbff1 --local-dir ./yue2-wheels
echo "8801e2c0d969db02df78d2994150b4ccd86077d87c24fdb8509b1f6f31462641  ./yue2-wheels/yue2_infer-0.1.5-py3-none-any.whl" | sha256sum --check --strict -
uv pip install --no-deps ./yue2-wheels/yue2_infer-0.1.5-py3-none-any.whl

python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode cuda
```

The wheel is not in `uv.lock`, so a later `uv sync` / `uv run` removes it again; start the worker with
`python -m ...` from the activated venv (or `uv run --no-sync`).

On startup the worker loads `YuE2Pipeline.from_pretrained("m-a-p/YuE2-3B", device="cuda", vae="m-a-p/YuE2-Vae")`
(weights are downloaded to the Hugging Face cache on first run, so set `HF_HOME` to a persistent volume).
It exits with an actionable error if PyTorch, a CUDA device or the `yue2` package is missing.
Requests are processed one at a time (GPU work runs in a worker thread behind a single-slot semaphore),
and CUDA out-of-memory returns `503`.

- **Queue.** At most 4 further requests wait for the GPU; the next one gets an immediate `503`.
- **Cancellation.** The GPU slot is owned by a background task and is released only after the GPU
  thread returns, so a client that disconnects mid-job cannot cause two jobs to overlap on the GPU.
- **Disconnects.** After a request wins the GPU slot, the worker checks whether the caller is still
  connected and skips inference if not (the slot is freed with no GPU time spent).
- **Audio.** `/generate` saves `song.flac` (24-bit FLAC), so a 3-5 minute 48 kHz stereo song is a few
  tens of MB instead of ~115 MB of float32 WAV. If a pipeline only produces float32 or 24-bit WAV, it is
  re-encoded to FLAC with `soundfile`. 16-bit PCM WAV is returned as is. Output over 64 MiB is refused.

#### `/cover/transcribe` (SheetSage2)

Uses the published [`m-a-p/SheetSage2`](https://huggingface.co/m-a-p/SheetSage2) Transformers
interface, loaded lazily on the first request and cached on the engine:

```python
model = AutoModel.from_pretrained("m-a-p/SheetSage2", trust_remote_code=True).eval().to("cuda")
result = model.transcribe("input.wav", melody_only=True)  # result["abc"] has no chord symbols
```

`trust_remote_code=True` runs Python from the model repo, so pin a revision outside development:
`--sheetsage-revision <commit>` (or `YUE2_SHEETSAGE_REVISION`); `--sheetsage-id` /
`YUE2_SHEETSAGE_ID` select another repo. Without `transformers` the endpoint returns `501`; if the model
cannot be loaded it returns `503` (details in the worker log). The SheetSage2 repo's own
`requirements.txt` pins older `transformers` / `numpy` than `yue2_infer`; this worker runs it on the
`yue2_infer` pins (see `pyproject.toml`), which has not been verified on a GPU host.

### Docker

```bash
docker build -f Dockerfile.cuda -t openmusic-yue2-worker \
  --build-arg YUE2_MODEL_REVISION=8f24312f187763b9854adeec87e437e2b03bbff1 \
  --build-arg YUE2_WHEEL_SHA256=8801e2c0d969db02df78d2994150b4ccd86077d87c24fdb8509b1f6f31462641 .
docker run --gpus all -p 127.0.0.1:8790:8790 -v hf-cache:/home/worker/.cache/huggingface openmusic-yue2-worker
```

Dependencies are installed with `uv sync --frozen --no-dev --extra cuda` from `uv.lock`. The
`yue2_infer` wheel comes from the model repo: `YUE2_MODEL_REVISION` pins the commit it is downloaded
from and `YUE2_WHEEL_SHA256` is checked with `sha256sum --check` (the build fails on a mismatch). If
`YUE2_WHEEL_SHA256` is unset the build prints a warning and installs the wheel unverified. The values
above were checked on 2026-11-29 for `yue2_infer` 0.1.5. The image has not been built in CI.

Inside the container the worker binds `0.0.0.0`; clients reaching it as `127.0.0.1:8790` (the
`-p 127.0.0.1:8790:8790` mapping) pass the Host check. For any other name, add
`-e YUE2_ALLOWED_HOSTS=<name>`.

### Known limitations

- No inference timeout: a hung `pipe(...)` call keeps the GPU slot, so later requests wait. A timeout
  would free the slot while the thread still holds the GPU, so none is applied. Supervise the process
  (restart on stalled `/generate`) instead.

### Unverified adapter assumptions

`RealYue2Engine` is written against the interface in the task spec and has only been exercised against a
fake pipeline (no GPU was available). Check these against the real `yue2_infer` and SheetSage2 packages on
a GPU host before relying on it:

- `pipe.plan(style=, lyrics=, cot=, seed=)` returns an object or dict with `abc` (or `abc_score`) and optionally `chords` / `bpm`.
- `pipe(style=, lyrics=, cot=, cfg_scale=, seed=, abc=)` returns a song with `save(path)` (`.flac` or `.wav`) and `save_artifacts(dir)`.
- `AutoModel.from_pretrained("m-a-p/SheetSage2", trust_remote_code=True).transcribe(path, melody_only=True)` returns a dict with `abc` (and no BPM field; BPM is read from the ABC `Q:` line, default 100).
