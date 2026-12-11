<img src="assets/icon.svg" width="64" height="64" alt="OpenMusic icon">

# OpenMusic

OpenMusic is a local, open-source music generation studio in the style of Suno, built around [`m-a-p/YuE2-3B`](https://huggingface.co/m-a-p/YuE2-3B) and its symbolic planning. Each song has an editable ABC score (melody and chords) next to its audio. Every edit creates a new version in a lineage tree, which you can compare with earlier versions and branch again.

It supports three workflows:

- **Create.** Write a style prompt and lyrics, and choose how much the model plans first (`cot`): `full` plans melody and chords, `melody` plans the melody only, and `off` skips the score.
- **Cover.** Paste an ABC melody, and OpenMusic generates a new arrangement that follows it (`cot="melody"`).
- **Edit / Branch.** Change the ABC score, style or lyrics of any version to create a child version. You can add an edit instruction such as "transpose +2" or "+16 BPM". A deterministic, rule-based score planner applies it; no language model is involved.

OpenMusic runs on your own machine and ships no model weights. The YuE2 paths download them on first use.

![OpenMusic Studio showing Create panel, library, ABC score editor, chord progression, version lineage, and A/B waveform player](docs/media/studio-screenshot.png)

*Demo recording (44 s, playing an Apple Silicon YuE2-3B MLX track): [docs/media/openmusic-demo.mp4](docs/media/openmusic-demo.mp4)*

## Requirements

Choose one of three ways to run it:

| Path | What it runs | Requirements |
|---|---|---|
| **Apple Silicon (MLX)** | Quantized YuE2-3B ([`ahmadw/YuE2-3B-MLX`](https://huggingface.co/ahmadw/YuE2-3B-MLX)) on the Mac GPU | Apple Silicon Mac with 16 GB unified memory (the tested configuration), macOS 14 or later, Xcode Command Line Tools, Rust, [uv](https://docs.astral.sh/uv/), [Bun](https://bun.sh), and network access on first run |
| **Zero-GPU preview** | A deterministic Rust synthesizer that renders the ABC score to audio. It is instrumental only: no vocals and no model. | macOS or Linux, Rust, Bun |
| **NVIDIA CUDA** | Full `m-a-p/YuE2-3B` + `m-a-p/YuE2-Vae` | Linux, an NVIDIA GPU with 24 GB VRAM, CUDA 12.x drivers, and either Docker with GPU support or Python 3.11+ with uv; plus Rust and Bun for the server and studio |

Rust means a current stable toolchain from [rustup](https://rustup.rs). The locked dependencies need Rust 1.89 or later.

## Install

Clone this repository, then run the commands below from its root.

### Apple Silicon (MLX)

```bash
./scripts/install-macos-app.sh
```

The script does five things:

1. It builds `openmusic-server` in release mode.
2. It creates the worker's Python 3.12 environment with the MLX extras.
3. It builds the studio UI and the Electron shell.
4. It installs `/Applications/OpenMusic.app`.
5. It links the `openmusic` command to `~/.local/bin/openmusic`.

Make sure `~/.local/bin` is on your `PATH`.

The app and the command both run from this checkout, so don't move or delete it. After you pull changes, run the install script again. The launcher reuses existing builds instead of rebuilding them.

### Zero-GPU preview

```bash
cd apps/desktop
bun install
```

The server is built the first time you run it with `cargo run`.

### NVIDIA CUDA

The CUDA worker needs a separately installed inference wheel, pinned by revision and SHA-256. To install it without Docker, follow the steps in [services/yue2-worker/README.md](services/yue2-worker/README.md#cuda-mode-real-yue2-3b). The Docker image does the same steps for you:

```bash
cd services/yue2-worker
docker build -f Dockerfile.cuda -t openmusic-yue2-worker \
  --build-arg YUE2_MODEL_REVISION=8f24312f187763b9854adeec87e437e2b03bbff1 \
  --build-arg YUE2_WHEEL_SHA256=8801e2c0d969db02df78d2994150b4ccd86077d87c24fdb8509b1f6f31462641 .
```

Install the studio as in the zero-GPU path: `cd apps/desktop && bun install`.

## Quick Start

### Apple Silicon (MLX)

**App.** Open **OpenMusic** from Applications or Spotlight. It starts the MLX worker and `openmusic-server` on free local ports. Quitting with Cmd+Q stops both; closing the window does not quit the app.

- Songs: `~/Library/Application Support/OpenMusic/data`
- Logs: `~/Library/Logs/OpenMusic/openmusic.log`

**Terminal.**

```bash
openmusic              # worker on 127.0.0.1:8790, studio on http://127.0.0.1:8787, opened in your browser
openmusic --no-open    # same, without opening a browser tab
openmusic --desktop    # Electron window instead (free local ports)
```

Plain `openmusic` stores songs in `data/` inside this checkout. `openmusic --desktop` uses the same folder as the app. If the default ports are taken, set `OPENMUSIC_PORT` or `OPENMUSIC_WORKER_PORT`.

**First start.** The worker downloads the chosen variant from a pinned revision into `~/.cache/openmusic/YuE2-3B-MLX`. Later starts use that cache. The worker accepts no requests until the download and model load finish:

- `openmusic` gives up after about 10 minutes of waiting. If your connection is slow, run it again; a completed download stays cached.
- The app opens its window right away, but generation fails until the worker is ready. Check the log if it does.

**MLX options.** These environment variables apply when you start with `openmusic`. The app opened from Finder or Spotlight always uses the defaults.

| Variable | Default | Values |
|---|---|---|
| `YUE2_MLX_VARIANT` | `8bit` (4.2 GB) | `8bit`, `4bit` (3.4 GB), `bf16` (7.0 GB) |
| `YUE2_MLX_STEPS` | the model's own (32 flow-matching steps) | 1–128; fewer steps give faster drafts |
| `YUE2_MLX_MAX_TOKENS` | the model's own (9000) | 25–9000 codec frames of 40 ms each; caps song length |

```bash
YUE2_MLX_VARIANT=4bit YUE2_MLX_STEPS=16 openmusic
```

### Zero-GPU preview

This path needs no GPU and no model. The server renders each ABC score with a built-in synthesizer, so you can try every workflow. The audio is an instrumental sketch whose length follows the score, not YuE2 output.

```bash
cargo run --bin openmusic-server      # API on http://127.0.0.1:8787, data in ./data
```

In a second terminal:

```bash
cd apps/desktop
bun run dev        # studio on http://127.0.0.1:5173
# or, for the Electron window:
bun run desktop
```

### NVIDIA CUDA

Start the worker, then point the server at it:

```bash
docker run --gpus all -p 127.0.0.1:8790:8790 \
  -v hf-cache:/home/worker/.cache/huggingface openmusic-yue2-worker

OPENMUSIC_ENGINE=yue2 OPENMUSIC_YUE2_URL=http://127.0.0.1:8790 cargo run --bin openmusic-server
```

Then start the studio as in the zero-GPU path (`cd apps/desktop && bun run dev`). The model weights download into the mounted Hugging Face cache on the first start.

By default the server accepts only a loopback worker URL. For a worker on another host:

- On the server, also set `OPENMUSIC_ALLOW_REMOTE_YUE2=1`.
- On the worker, allow the hostname you reach it by, with `--allowed-host NAME` or `YUE2_ALLOWED_HOSTS`.

The worker has no authentication, so keep it on a private network.

## Limitations and current status

- **Apple Silicon (MLX):** tested on a 16 GB MacBook Air. Observed outputs vary with prompt length and settings—from short ~12–36 second clips up to ~1–2 minute tracks (58 s, 76 s, and 113 s measured on the default `8bit` variant; `4bit` uses less memory at 3.4 GB vs. 4.2 GB). Generation is slow on 16 GB Macs and does not reliably produce full multi-minute songs.
- **NVIDIA CUDA:** not yet tested on a real NVIDIA GPU. The worker has only been exercised against a fake pipeline, and CI does not build the Docker image.
- **Cover:** takes an ABC melody, not an audio file. The worker has an audio-to-melody endpoint (SheetSage2), but it works only in CUDA mode, is untested on a GPU, and the studio does not use it.
- **Zero-GPU preview:** a synthesizer for trying the workflows, not a music model.
- **Scope:** a single-user local studio. There is no multi-user authentication or cloud hosting, and no model weights are bundled.

## Contributing & architecture

- [docs/architecture.md](docs/architecture.md) — system architecture, data flow, configuration reference, and security boundaries
- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, testing, verification, and contribution guidelines

## License

MIT. See [LICENSE](LICENSE).
