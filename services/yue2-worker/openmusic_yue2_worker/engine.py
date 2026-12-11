"""Inference engines: a zero-GPU mock, the real YuE2-3B CUDA engine and the Apple Silicon MLX one.

``torch``, ``yue2`` and ``sheetsage2`` are imported lazily, and only by the CUDA engine (or the
safe ``detect_cuda`` probe). ``mlx``, ``numpy``, ``huggingface_hub`` and ``soundfile`` are
imported lazily, and only by the MLX engine. This module therefore imports cleanly on machines
without PyTorch, CUDA or MLX.
"""

from __future__ import annotations

import abc
import asyncio
import base64
import importlib
import importlib.util
import io
import logging
import sys
import tempfile
import wave
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import mockmusic
from .schemas import (
    DEFAULT_MLX_REPO,
    DEFAULT_MLX_REVISION,
    DEFAULT_MLX_VARIANT,
    DEFAULT_MODEL_ID,
    DEFAULT_SHEETSAGE_ID,
    DEFAULT_VAE_ID,
    MAX_RESPONSE_AUDIO_BYTES,
    GenerateRequest,
    GenerateResponse,
    PlanRequest,
    PlanResponse,
    TranscribeResponse,
    decode_audio_base64,
)

logger = logging.getLogger(__name__)

_WAV_MAGIC = b"RIFF"
_FLAC_MAGIC = b"fLaC"
# Preference order: compact FLAC before WAV.
_AUDIO_SUFFIXES = (".flac", ".wav")
DEFAULT_MAX_WAITERS = 4

# Async callback reporting whether the HTTP caller has gone away (Request.is_disconnected).
DisconnectCheck = Callable[[], Awaitable[bool]]


class EngineError(Exception):
    """An error with an HTTP status code that the API layer returns to the caller."""

    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def detect_cuda() -> bool:
    """True if PyTorch is importable and sees a CUDA device. Never raises."""
    try:
        import torch  # noqa: PLC0415 - lazy by design
    except ImportError:
        return False
    try:
        return bool(torch.cuda.is_available())
    except Exception:  # noqa: BLE001 - broken driver installs must not crash /health
        return False


class Yue2Engine(abc.ABC):
    mode: str
    model_id: str
    vae_id: str

    async def startup(self) -> None:  # noqa: B027 - optional hook
        """Load models. Called once from the FastAPI lifespan."""

    async def shutdown(self) -> None:  # noqa: B027 - optional hook
        """Release resources."""

    @abc.abstractmethod
    def cuda_available(self) -> bool: ...

    @abc.abstractmethod
    async def plan(
        self, req: PlanRequest, is_disconnected: DisconnectCheck | None = None
    ) -> PlanResponse: ...

    @abc.abstractmethod
    async def generate(
        self, req: GenerateRequest, is_disconnected: DisconnectCheck | None = None
    ) -> GenerateResponse: ...

    @abc.abstractmethod
    async def transcribe(
        self,
        audio_base64: str,
        filename: str,
        is_disconnected: DisconnectCheck | None = None,
    ) -> TranscribeResponse:
        """Transcribe base64 audio. Decoding happens off the event loop, exactly once."""


def _decode_audio(audio_base64: str) -> bytes:
    """Blocking base64 decode + bounds check; failures become HTTP 422."""
    try:
        return decode_audio_base64(audio_base64)
    except ValueError as exc:
        raise EngineError(422, str(exc)) from exc


# ------------------------------------------------------------------ mock


class MockYue2Engine(Yue2Engine):
    """Deterministic stand-in: ABC + chords from hashing the inputs, short WAV from stdlib."""

    mode = "mock"

    def __init__(self, model_id: str = DEFAULT_MODEL_ID, vae_id: str = DEFAULT_VAE_ID) -> None:
        self.model_id = model_id
        self.vae_id = vae_id

    def cuda_available(self) -> bool:
        return False  # the mock never touches torch or the GPU

    @staticmethod
    def _abc_for(plan: mockmusic.MockPlan, cot: str) -> tuple[str, list[str]]:
        if cot == "full":
            return mockmusic.format_abc(plan, include_chords=True, include_melody=True), list(
                plan.chords
            )
        if cot == "melody":
            return mockmusic.format_abc(plan, include_chords=False, include_melody=True), []
        return "", []  # cot="off": no symbolic plan at all

    async def plan(
        self, req: PlanRequest, is_disconnected: DisconnectCheck | None = None
    ) -> PlanResponse:
        plan = mockmusic.make_plan(req.style, req.lyrics, req.seed)
        abc_score, chords = self._abc_for(plan, req.cot)
        return PlanResponse(abc_score=abc_score, chords=chords, bpm=plan.bpm)

    async def generate(
        self, req: GenerateRequest, is_disconnected: DisconnectCheck | None = None
    ) -> GenerateResponse:
        return await asyncio.to_thread(self._generate_sync, req)

    def _generate_sync(self, req: GenerateRequest) -> GenerateResponse:
        plan = mockmusic.make_plan(req.style, req.lyrics, req.seed)
        if req.abc_score is not None:
            abc_score = req.abc_score
            chords = mockmusic.parse_abc_chords(abc_score)
            bpm = mockmusic.parse_abc_bpm(abc_score) or plan.bpm
        else:
            abc_score, chords = self._abc_for(plan, req.cot)
            bpm = plan.bpm
        audio_chords = tuple(chords) if chords else plan.chords
        melody = plan.melody if audio_chords == plan.chords else None
        wav = mockmusic.render_wav(audio_chords, melody)
        return GenerateResponse(
            job_id=req.job_id,
            abc_score=abc_score,
            chords=chords,
            bpm=bpm,
            duration_secs=mockmusic.DURATION_SECS,
            sample_rate=mockmusic.SAMPLE_RATE,
            audio_format="wav",
            audio_base64=base64.b64encode(wav).decode("ascii"),
        )

    async def transcribe(
        self,
        audio_base64: str,
        filename: str,
        is_disconnected: DisconnectCheck | None = None,
    ) -> TranscribeResponse:
        return await asyncio.to_thread(self._transcribe_sync, audio_base64)

    @staticmethod
    def _transcribe_sync(audio_base64: str) -> TranscribeResponse:
        audio = _decode_audio(audio_base64)
        try:
            mockmusic.validate_wav(audio)
        except mockmusic.InvalidWav as exc:
            raise EngineError(422, str(exc)) from exc
        abc_score, bpm = mockmusic.transcribe_melody(audio)
        return TranscribeResponse(
            melody_abc=abc_score,
            bpm=bpm,
            note="Mock transcription (deterministic, not SheetSage2)",
        )


# ------------------------------------------------------------------ real


def _get(obj: Any, *names: str) -> Any:
    """First non-None attribute or dict key among ``names``."""
    for name in names:
        value = obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)
        if value is not None:
            return value
    return None


def _audio_info(path: Path) -> tuple[float, int]:
    """(duration_secs, sample_rate): stdlib ``wave`` first, ``soundfile`` for FLAC/float WAV."""
    try:
        with wave.open(str(path), "rb") as w:
            return w.getnframes() / w.getframerate(), w.getframerate()
    except (wave.Error, EOFError):
        import soundfile  # noqa: PLC0415 - only needed for FLAC / non-PCM output

        info = soundfile.info(str(path))
        return float(info.duration), int(info.samplerate)


def _find_audio(root: Path, artifacts: Path) -> Path | None:
    """The mixed song: top-level ``song.flac`` before ``song.wav``, then artifacts as fallback.

    Artifacts (stems etc.) must never shadow the song, so they are only searched last.
    """
    for suffix in _AUDIO_SUFFIXES:
        candidate = root / f"song{suffix}"
        if candidate.is_file():
            return candidate
    for suffix in _AUDIO_SUFFIXES:
        found = sorted(p for p in artifacts.rglob(f"*{suffix}") if p.is_file())
        if found:
            return found[0]
    return None


def _is_compact_wav(path: Path) -> bool:
    """True for 16-bit (or narrower) integer PCM WAV, which stdlib ``wave`` can parse."""
    try:
        with wave.open(str(path), "rb") as w:
            return w.getsampwidth() <= 2
    except (wave.Error, EOFError):
        return False  # float32 / 24-bit extensible WAV and anything else non-standard


def _compact_audio(path: Path) -> bytes:
    """Bytes of ``path``, re-encoded to FLAC when it is a large (float32 / 24-bit) WAV.

    A 3-5 minute 48 kHz stereo float32 WAV is ~70-120 MB; FLAC keeps it within transport limits.
    """
    with path.open("rb") as f:
        magic = f.read(4)
    if magic == _WAV_MAGIC and not _is_compact_wav(path):
        try:
            import soundfile  # noqa: PLC0415 - provided by the [cuda] extra
        except ImportError:
            logger.warning("soundfile is not installed; returning the uncompressed WAV")
        else:
            flac = path.with_name(path.stem + ".compact.flac")
            data, rate = soundfile.read(str(path), dtype="float32", always_2d=True)
            soundfile.write(str(flac), data, rate, format="FLAC", subtype="PCM_24")
            return flac.read_bytes()
    return path.read_bytes()


class _SerializedAcceleratorEngine(Yue2Engine):
    """Shared single-slot scheduler for engines that own one accelerator (CUDA GPU, Apple GPU).

    Accelerator work is synchronous, so every call runs in a worker thread behind a single-slot
    semaphore: one job at a time, the event loop stays free. At most ``max_waiters`` further
    requests may queue; beyond that callers get an immediate 503. The slot is owned by a
    background task and only released once the worker thread has returned, so cancelling or
    abandoning a request can never let a second job start on a still-busy accelerator.
    """

    _oom_label = "CUDA"

    def __init__(self, max_waiters: int = DEFAULT_MAX_WAITERS) -> None:
        self._gpu = asyncio.Semaphore(1)
        self._max_waiters = max_waiters
        self._waiting = 0
        self._jobs: set[asyncio.Future[Any]] = set()
        self._closing = False

    async def _drain_jobs(self) -> None:
        """Stop admitting new jobs and wait for all in-flight accelerator jobs to finish."""
        self._closing = True
        while self._jobs:
            pending = list(self._jobs)
            await asyncio.gather(*pending, return_exceptions=True)

    async def _offload(self, fn: Callable[..., Any], *args: Any) -> Any:
        """Run blocking ``fn`` off the event loop. Engines with thread affinity override this."""
        return await asyncio.to_thread(fn, *args)

    @staticmethod
    def _is_oom(exc: BaseException) -> bool:
        return type(exc).__name__ == "OutOfMemoryError"

    @staticmethod
    def _free_gpu_memory() -> None:
        """Release cached accelerator memory after an out-of-memory error (blocking)."""

    async def _run_gpu(
        self, fn: Callable[..., Any], *args: Any, is_disconnected: DisconnectCheck | None = None
    ) -> Any:
        if self._closing:
            raise EngineError(503, "worker is shutting down")
        if self._gpu.locked() and self._waiting >= self._max_waiters:
            raise EngineError(503, "worker busy: the GPU queue is full; retry later")
        self._waiting += 1
        try:
            await self._gpu.acquire()  # cancelling while queued holds no slot
        finally:
            self._waiting -= 1
        if self._closing:
            self._gpu.release()
            raise EngineError(503, "worker is shutting down")
        # There is no await between acquiring the slot and handing it to the job, so a
        # cancellation can never strand the semaphore. The job releases it.
        job = asyncio.ensure_future(self._gpu_job(fn, args, is_disconnected))
        self._jobs.add(job)  # strong reference so an abandoned job is not garbage collected
        job.add_done_callback(self._job_done)
        # shield: if our caller is cancelled the job (and the slot) keeps running to completion.
        return await asyncio.shield(job)

    def _job_done(self, job: asyncio.Future[Any]) -> None:
        self._jobs.discard(job)
        if not job.cancelled():
            job.exception()  # mark retrieved; the caller may be gone

    async def _gpu_job(
        self,
        fn: Callable[..., Any],
        args: tuple[Any, ...],
        is_disconnected: DisconnectCheck | None,
    ) -> Any:
        """Runs with the GPU slot held; the slot is released only after the thread finished."""
        try:
            # Checked after the slot is ours and before any GPU time is spent.
            if is_disconnected is not None and await is_disconnected():
                raise EngineError(499, "client disconnected before inference started")
            try:
                return await self._offload(fn, *args)
            except EngineError:
                raise
            except Exception as exc:  # noqa: BLE001 - map GPU failures to HTTP errors
                if self._is_oom(exc):
                    logger.exception("%s out of memory", self._oom_label)
                    await self._free_gpu_memory_safely()
                    raise EngineError(
                        503, f"{self._oom_label} out of memory; retry later"
                    ) from exc
                # Details (possibly local paths) go to the log only, never to the HTTP client.
                logger.exception("YuE2 inference failed")
                raise EngineError(500, "YuE2 inference failed; see the worker logs") from exc
        finally:
            self._gpu.release()

    async def _free_gpu_memory_safely(self) -> None:
        try:
            await self._offload(self._free_gpu_memory)
        except Exception:  # noqa: BLE001 - best effort; the original OOM is what matters
            logger.exception("failed to free GPU memory after OOM")


class RealYue2Engine(_SerializedAcceleratorEngine):
    """Wraps ``YuE2Pipeline`` from the ``yue2_infer`` wheel (24 GB NVIDIA GPU).

    Scheduling (single slot, bounded queue, cancellation safety) lives in the base class.
    """

    mode = "cuda"

    def __init__(
        self,
        model_id: str = DEFAULT_MODEL_ID,
        vae_id: str = DEFAULT_VAE_ID,
        *,
        sheetsage_id: str = DEFAULT_SHEETSAGE_ID,
        sheetsage_revision: str | None = None,
        max_waiters: int = DEFAULT_MAX_WAITERS,
    ) -> None:
        super().__init__(max_waiters)
        self.model_id = model_id
        self.vae_id = vae_id
        self.sheetsage_id = sheetsage_id
        self.sheetsage_revision = sheetsage_revision
        self._pipe: Any = None
        self._sheetsage: Any = (
            None  # transformers AutoModel, loaded once on first /cover/transcribe
        )

    def cuda_available(self) -> bool:
        return detect_cuda()

    def load(self) -> None:
        """Blocking model load; raises RuntimeError with an actionable message."""
        if not detect_cuda():
            raise RuntimeError(
                "--mode cuda requires PyTorch with a visible CUDA device "
                "(install the [cuda] extra and run on an NVIDIA GPU), or use --mode mock"
            )
        try:
            yue2 = importlib.import_module("yue2")
        except ImportError as exc:
            raise RuntimeError(
                "the 'yue2' package (yue2_infer wheel from m-a-p/YuE2-3B) is not installed; "
                "see README.md"
            ) from exc
        self._pipe = yue2.YuE2Pipeline.from_pretrained(
            self.model_id, device="cuda", vae=self.vae_id
        )

    async def startup(self) -> None:
        await asyncio.to_thread(self.load)

    async def shutdown(self) -> None:
        await self._drain_jobs()
        self._pipe = None
        self._sheetsage = None

    def _require_pipe(self) -> Any:
        if self._pipe is None:
            raise EngineError(503, "YuE2 pipeline is not loaded")
        return self._pipe

    @staticmethod
    def _free_gpu_memory() -> None:
        torch = importlib.import_module("torch")
        torch.cuda.empty_cache()

    async def plan(
        self, req: PlanRequest, is_disconnected: DisconnectCheck | None = None
    ) -> PlanResponse:
        return await self._run_gpu(self._plan_sync, req, is_disconnected=is_disconnected)

    def _plan_sync(self, req: PlanRequest) -> PlanResponse:
        pipe = self._require_pipe()
        planned = pipe.plan(style=req.style, lyrics=req.lyrics, cot=req.cot, seed=req.seed)
        if req.cot == "off":  # no symbolic plan, whatever the pipeline hands back
            return PlanResponse(
                abc_score="", chords=[], bpm=int(round(_get(planned, "bpm") or 100))
            )
        abc_score = _get(planned, "abc", "abc_score") or ""
        chords = list(_get(planned, "chords") or mockmusic.parse_abc_chords(abc_score))
        bpm = _get(planned, "bpm") or mockmusic.parse_abc_bpm(abc_score) or 100
        return PlanResponse(abc_score=abc_score, chords=chords, bpm=int(round(bpm)))

    async def generate(
        self, req: GenerateRequest, is_disconnected: DisconnectCheck | None = None
    ) -> GenerateResponse:
        return await self._run_gpu(self._generate_sync, req, is_disconnected=is_disconnected)

    def _generate_sync(self, req: GenerateRequest) -> GenerateResponse:
        pipe = self._require_pipe()
        # Output paths are fixed names inside a private temp dir; no request string is
        # ever used in a path or a shell command.
        with tempfile.TemporaryDirectory(prefix="yue2-") as tmp:
            root = Path(tmp)
            song = pipe(
                style=req.style,
                lyrics=req.lyrics,
                cot=req.cot,
                cfg_scale=req.cfg_scale,
                seed=req.seed,
                abc=req.abc_score,
            )
            # FLAC, not float32 WAV: a 3-5 min 48 kHz stereo song stays well under the limits.
            song.save(str(root / "song.flac"))
            artifacts = root / "artifacts"
            artifacts.mkdir()
            song.save_artifacts(str(artifacts))

            audio_path = _find_audio(root, artifacts)
            if audio_path is None:
                raise EngineError(500, "YuE2 produced no audio file")
            audio = _compact_audio(audio_path)
            if len(audio) > MAX_RESPONSE_AUDIO_BYTES:
                raise EngineError(500, "YuE2 produced audio larger than the transport limit")
            duration, sample_rate = _audio_info(audio_path)

            abc_score = req.abc_score or _get(song, "abc", "abc_score")
            if not abc_score and req.cot != "off":
                abc_files = sorted(artifacts.rglob("*.abc"))
                abc_score = abc_files[0].read_text(encoding="utf-8") if abc_files else ""

        if req.cot == "off":  # no symbolic plan: the contract returns an empty score
            abc_score, chords = "", []
        else:
            chords = list(_get(song, "chords") or mockmusic.parse_abc_chords(abc_score))
        bpm = _get(song, "bpm") or mockmusic.parse_abc_bpm(abc_score or "") or 100
        return GenerateResponse(
            job_id=req.job_id,
            abc_score=abc_score or "",
            chords=chords,
            bpm=int(round(bpm)),
            duration_secs=duration,
            sample_rate=sample_rate,
            audio_format="flac" if audio[:4] == _FLAC_MAGIC else "wav",
            audio_base64=base64.b64encode(audio).decode("ascii"),
        )

    async def transcribe(
        self,
        audio_base64: str,
        filename: str,
        is_disconnected: DisconnectCheck | None = None,
    ) -> TranscribeResponse:
        # Fail fast (501) when the dependency is missing, instead of queueing behind a generation.
        await asyncio.to_thread(self._require_transformers)
        # Decode once, off the event loop and before taking a GPU slot.
        audio = await asyncio.to_thread(_decode_audio, audio_base64)
        return await self._run_gpu(self._transcribe_sync, audio, is_disconnected=is_disconnected)

    @staticmethod
    def _require_transformers() -> tuple[Any, Any]:
        try:
            return importlib.import_module("transformers"), importlib.import_module("torch")
        except ImportError as exc:
            raise EngineError(
                501,
                "SheetSage2 needs the 'transformers' package, so /cover/transcribe is "
                "unavailable. Install it or supply the melody ABC directly.",
            ) from exc

    def _load_sheetsage(self) -> Any:
        """Load ``m-a-p/SheetSage2`` once (Transformers remote code) and cache it."""
        if self._sheetsage is not None:
            return self._sheetsage
        transformers, torch = self._require_transformers()
        try:
            # trust_remote_code executes modeling code from the model repo: pin a revision
            # (--sheetsage-revision / YUE2_SHEETSAGE_REVISION) outside of development.
            model = transformers.AutoModel.from_pretrained(
                self.sheetsage_id,
                trust_remote_code=True,
                revision=self.sheetsage_revision,
            )
            self._sheetsage = model.eval().to("cuda" if torch.cuda.is_available() else "cpu")
        except Exception as exc:  # noqa: BLE001 - network / gating / incompatible deps
            logger.exception("failed to load %s", self.sheetsage_id)
            raise EngineError(503, "SheetSage2 could not be loaded; see the worker logs") from exc
        return self._sheetsage

    def _transcribe_sync(self, audio: bytes) -> TranscribeResponse:
        if audio[:4] == _WAV_MAGIC:
            suffix = ".wav"
        elif audio[:4] == _FLAC_MAGIC:
            suffix = ".flac"
        else:
            raise EngineError(422, "unsupported audio container (expected WAV or FLAC)")
        model = self._load_sheetsage()
        with tempfile.TemporaryDirectory(prefix="sheetsage-") as tmp:
            path = Path(tmp) / f"input{suffix}"
            path.write_bytes(audio)
            result = model.transcribe(str(path), melody_only=True)
        melody_abc = _get(result, "abc", "melody_abc")
        if not melody_abc:
            raise EngineError(500, "SheetSage2 returned no melody")
        bpm = _get(result, "bpm") or mockmusic.parse_abc_bpm(melody_abc) or 100
        return TranscribeResponse(
            melody_abc=melody_abc, bpm=int(round(bpm)), note="SheetSage2 transcription"
        )


# ------------------------------------------------------------------ mlx (Apple Silicon)

MLX_VARIANTS = ("8bit", "4bit", "bf16")
MLX_SAMPLE_RATE = 48_000
_MLX_PKG_NAME = "_openmusic_yue2_mlx_pkg"
_MLX_MODULE_NAME = f"{_MLX_PKG_NAME}.generate"
# Written inside each revision-scoped cache dir to confirm download completion for that pin.
_MLX_REVISION_MARKER = ".openmusic-revision"
_MLX_CODE_FILES = ("generate.py", "yue2_model.py", "yue2_vae.py")
_MLX_VARIANT_FILES = (
    "config.json",
    "model.safetensors",
    "qwen.tiktoken",
    "vae.safetensors",
    "vae_config.json",
    "yue2_generation_config.json",
)


def _mlx_cache_complete(cache_dir: Path, variant: str) -> bool:
    return all((cache_dir / name).is_file() for name in _MLX_CODE_FILES) and all(
        (cache_dir / variant / name).is_file() for name in _MLX_VARIANT_FILES
    )


def _slug(text: str) -> str:
    return "".join(c if c.isalnum() or c in "._-" else "_" for c in text).strip("._") or "default"


def _load_private_module(
    full_name: str, path: Path, local_imports: dict[str, Any] | None = None
) -> Any:
    import builtins  # noqa: PLC0415

    spec = importlib.util.spec_from_file_location(full_name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    if local_imports:
        real_import = builtins.__import__

        def _scoped_import(
            name: str,
            globals_: Any = None,
            locals_: Any = None,
            fromlist: tuple[str, ...] = (),
            level: int = 0,
        ) -> Any:
            if level == 0 and name in local_imports:
                return local_imports[name]
            return real_import(name, globals_, locals_, fromlist, level)

        scoped_builtins = dict(vars(builtins))
        scoped_builtins["__import__"] = _scoped_import
        module.__dict__["__builtins__"] = scoped_builtins
    # Registered before exec: dataclasses look up their module in sys.modules.
    sys.modules[full_name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(full_name, None)
        raise
    return module


def _load_mlx_generate_module(cache_dir: Path) -> Any:
    """Import ``<cache_dir>/{yue2_model,yue2_vae,generate}.py`` under a private namespace.

    Never mutates ``sys.path`` and never registers top-level ``yue2_model`` / ``yue2_vae`` in
    ``sys.modules``, so concurrent threads and unrelated imports remain completely isolated.
    """
    import types  # noqa: PLC0415

    for name in (_MLX_MODULE_NAME, f"{_MLX_PKG_NAME}.yue2_model", f"{_MLX_PKG_NAME}.yue2_vae"):
        sys.modules.pop(name, None)
    pkg = types.ModuleType(_MLX_PKG_NAME)
    pkg.__path__ = [str(cache_dir)]
    sys.modules[_MLX_PKG_NAME] = pkg
    yue2_model = _load_private_module(
        f"{_MLX_PKG_NAME}.yue2_model", cache_dir / "yue2_model.py"
    )
    yue2_vae = _load_private_module(f"{_MLX_PKG_NAME}.yue2_vae", cache_dir / "yue2_vae.py")
    return _load_private_module(
        _MLX_MODULE_NAME,
        cache_dir / "generate.py",
        local_imports={"yue2_model": yue2_model, "yue2_vae": yue2_vae},
    )


class MlxYue2Engine(_SerializedAcceleratorEngine):
    """Quantized YuE2-3B on Apple Silicon through the pure-MLX ``ahmadw/YuE2-3B-MLX`` pipeline.

    Scheduling is shared with the CUDA engine. MLX streams are thread-local, so unlike the CUDA
    engine every call (load, inference, cache clearing) runs on one dedicated worker thread.
    """

    mode = "mlx"
    _oom_label = "Metal"

    def __init__(
        self,
        model_id: str = DEFAULT_MLX_REPO,
        vae_id: str = DEFAULT_VAE_ID,
        *,
        variant: str = DEFAULT_MLX_VARIANT,
        revision: str = DEFAULT_MLX_REVISION,
        model_dir: str | Path | None = None,
        steps: int | None = None,
        max_semantic_tokens: int | None = None,
        max_waiters: int = DEFAULT_MAX_WAITERS,
    ) -> None:
        if variant not in MLX_VARIANTS:
            raise ValueError(f"unknown MLX variant {variant!r}; expected one of {MLX_VARIANTS}")
        if steps is not None and not 1 <= steps <= 128:
            raise ValueError(f"MLX steps must be between 1 and 128, got {steps}")
        if max_semantic_tokens is not None and not 25 <= max_semantic_tokens <= 9000:
            raise ValueError(
                f"MLX max semantic tokens must be between 25 and 9000, got {max_semantic_tokens}"
            )
        super().__init__(max_waiters)
        self.mlx_repo = model_id
        self.variant = variant
        self.revision = revision
        self.model_dir = Path(model_dir) if model_dir else None
        self.steps = steps
        self.max_semantic_tokens = max_semantic_tokens
        self.model_id = f"{model_id}:{variant}"
        self.vae_id = vae_id
        self._pipe: tuple[Any, Any] | None = None  # (Yue2Pipeline, generate module)
        self._executor: ThreadPoolExecutor | None = None
        self._closed = False

    def cuda_available(self) -> bool:
        return False  # Apple GPU via Metal; CUDA is never involved

    # -- single worker thread (MLX streams are thread-local)

    async def _offload(self, fn: Callable[..., Any], *args: Any) -> Any:
        if self._closed:
            raise EngineError(503, "worker is shutting down")
        if self._executor is None:
            self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="yue2-mlx")
        return await asyncio.get_running_loop().run_in_executor(self._executor, fn, *args)

    @staticmethod
    def _is_oom(exc: BaseException) -> bool:
        if isinstance(exc, MemoryError):
            return True
        text = str(exc).lower()
        return isinstance(exc, RuntimeError) and any(
            hint in text
            for hint in ("out of memory", "outofmemory", "insufficient memory", "metal::malloc")
        )

    @staticmethod
    def _free_gpu_memory() -> None:
        mx = importlib.import_module("mlx.core")
        clear = getattr(mx, "clear_cache", None) or getattr(
            getattr(mx, "metal", None), "clear_cache", None
        )
        if clear is not None:
            clear()

    def _release_cache(self) -> None:
        try:
            self._free_gpu_memory()
        except Exception:  # noqa: BLE001 - housekeeping must never fail a finished job
            logger.exception("failed to clear the MLX cache")

    # -- loading

    def _cache_dir(self) -> Path:
        if self.model_dir is not None:
            return self.model_dir
        key = f"{_slug(self.mlx_repo)}@{_slug(self.revision)}"
        return Path.home() / ".cache" / "openmusic" / "YuE2-3B-MLX" / key

    def _expected_marker(self) -> str:
        return f"{self.mlx_repo}@{self.revision}"

    def _cache_is_usable(self, cache_dir: Path) -> bool:
        if not _mlx_cache_complete(cache_dir, self.variant):
            return False
        marker = cache_dir / _MLX_REVISION_MARKER
        if self.model_dir is not None:
            # An explicitly provided local directory may be hand-populated without a marker.
            return not marker.is_file() or (
                marker.read_text(encoding="utf-8").strip()
                in (self.revision, self._expected_marker())
            )
        # Managed default cache requires an exact marker match so code & weights never mix.
        return (
            marker.is_file()
            and marker.read_text(encoding="utf-8").strip() == self._expected_marker()
        )

    def load(self) -> None:
        """Blocking model load (runs on the MLX thread); raises RuntimeError with the fix."""
        try:
            importlib.import_module("mlx.core")
        except ImportError as exc:
            raise RuntimeError(
                "--mode mlx requires the 'mlx' package on Apple Silicon macOS "
                "(install the [mlx] extra, e.g. `uv sync --extra mlx`), or use --mode mock"
            ) from exc
        cache_dir = self._cache_dir()
        if not self._cache_is_usable(cache_dir):
            self._download(cache_dir)
        module = _load_mlx_generate_module(cache_dir)
        pipe = module.Yue2Pipeline(cache_dir / self.variant, log=logger.info)
        self._pipe = (pipe, module)

    def _download(self, cache_dir: Path) -> None:
        try:
            hub = importlib.import_module("huggingface_hub")
        except ImportError as exc:
            raise RuntimeError(
                "the 'huggingface_hub' package is required to download the MLX weights "
                "(install the [mlx] extra) or pass --mlx-model-dir with a complete local copy"
            ) from exc
        logger.info(
            "downloading %s@%s (%s) to %s", self.mlx_repo, self.revision, self.variant, cache_dir
        )
        cache_dir.mkdir(parents=True, exist_ok=True)
        hub.snapshot_download(
            repo_id=self.mlx_repo,
            revision=self.revision,
            allow_patterns=["*.py", f"{self.variant}/*"],
            local_dir=str(cache_dir),
        )
        (cache_dir / _MLX_REVISION_MARKER).write_text(
            self._expected_marker() + "\n", encoding="utf-8"
        )

    async def startup(self) -> None:
        self._closing = False
        self._closed = False
        await self._offload(self.load)

    def _release_pipeline_on_thread(self) -> None:
        self._pipe = None
        self._release_cache()

    async def shutdown(self) -> None:
        await self._drain_jobs()
        if self._executor is not None and not self._closed:
            try:
                await self._offload(self._release_pipeline_on_thread)
            except Exception:  # noqa: BLE001 - best-effort Metal cleanup on shutdown
                logger.exception("failed to release MLX pipeline on shutdown")
        self._pipe = None
        self._closed = True
        executor, self._executor = self._executor, None
        if executor is not None:
            executor.shutdown(wait=True)

    def _require_pipe(self) -> tuple[Any, Any]:
        if self._pipe is None:
            raise EngineError(503, "YuE2 MLX pipeline is not loaded")
        return self._pipe

    # -- endpoints

    async def plan(
        self, req: PlanRequest, is_disconnected: DisconnectCheck | None = None
    ) -> PlanResponse:
        return await self._run_gpu(self._plan_sync, req, is_disconnected=is_disconnected)

    def _plan_sync(self, req: PlanRequest) -> PlanResponse:
        pipe, gen = self._require_pipe()
        if req.cot == "off":  # no symbolic plan to compute
            return PlanResponse(abc_score="", chords=[], bpm=100)
        try:
            prefix = gen.token_prefix(pipe.tokenizer, req.style, req.lyrics, req.cot)
            abc_ids, truncated = gen.generate_tokens(
                pipe.model, prefix, pipe.abc_sampling, req.seed, "abc"
            )
            abc_score = pipe.tokenizer.decode(abc_ids)
        finally:
            self._release_cache()
        if truncated:
            logger.warning("ABC plan hit the token limit and may be incomplete")
        return PlanResponse(
            abc_score=abc_score,
            chords=mockmusic.parse_abc_chords(abc_score),
            bpm=mockmusic.parse_abc_bpm(abc_score) or 100,
        )

    async def generate(
        self, req: GenerateRequest, is_disconnected: DisconnectCheck | None = None
    ) -> GenerateResponse:
        return await self._run_gpu(self._generate_sync, req, is_disconnected=is_disconnected)

    def _semantic_sampling(self, pipe: Any, gen: Any) -> Any:
        cap = self.max_semantic_tokens
        if cap is None:
            return None
        base = pipe.semantic_sampling
        return gen.Sampling(
            **{**base.__dict__, "max_tokens": cap, "min_tokens": min(base.min_tokens, cap)}
        )

    def _generate_sync(self, req: GenerateRequest) -> GenerateResponse:
        pipe, gen = self._require_pipe()
        np = importlib.import_module("numpy")
        try:
            audio, info = pipe(
                req.style,
                req.lyrics,
                cot=req.cot,
                seed=req.seed,
                abc=req.abc_score,
                cfg_scale=req.cfg_scale,
                semantic_sampling=self._semantic_sampling(pipe, gen),
                steps=self.steps,
            )
            samples = np.clip(np.array(audio, dtype=np.float32), -1.0, 1.0)
        finally:
            self._release_cache()
        if samples.ndim != 2 or samples.shape[0] == 0:
            raise EngineError(500, "YuE2 produced no audio")
        audio_bytes, audio_format = self._encode_audio(gen, samples)
        if len(audio_bytes) > MAX_RESPONSE_AUDIO_BYTES:
            raise EngineError(500, "YuE2 produced audio larger than the transport limit")

        if req.cot == "off":  # no symbolic plan: the contract returns an empty score
            abc_score = ""
        else:
            abc_score = req.abc_score or info.get("abc") or ""
        return GenerateResponse(
            job_id=req.job_id,
            abc_score=abc_score,
            chords=mockmusic.parse_abc_chords(abc_score),
            bpm=mockmusic.parse_abc_bpm(abc_score) or 100,
            duration_secs=float(samples.shape[0]) / MLX_SAMPLE_RATE,
            sample_rate=MLX_SAMPLE_RATE,
            audio_format=audio_format,
            audio_base64=base64.b64encode(audio_bytes).decode("ascii"),
        )

    @staticmethod
    def _encode_audio(gen: Any, samples: Any) -> tuple[bytes, str]:
        """16-bit FLAC (~20-35 MB for 5 min) when soundfile is available, else 16-bit PCM WAV."""
        try:
            soundfile = importlib.import_module("soundfile")
        except (ImportError, OSError):  # missing package or missing libsndfile
            soundfile = None
        if soundfile is not None:
            buf = io.BytesIO()
            soundfile.write(buf, samples, MLX_SAMPLE_RATE, format="FLAC", subtype="PCM_16")
            return buf.getvalue(), "flac"
        logger.warning("soundfile is not installed; returning uncompressed 16-bit WAV")
        with tempfile.TemporaryDirectory(prefix="yue2-mlx-") as tmp:
            path = Path(tmp) / "song.wav"
            gen.write_wav(path, samples)
            return path.read_bytes(), "wav"

    async def transcribe(
        self,
        audio_base64: str,
        filename: str,
        is_disconnected: DisconnectCheck | None = None,
    ) -> TranscribeResponse:
        raise EngineError(
            501,
            "Audio-to-ABC cover transcription is not yet wired for --mode mlx; "
            "paste a melody ABC score directly or use SheetSage2.",
        )


def build_engine(
    mode: str,
    model_id: str,
    vae_id: str,
    *,
    sheetsage_id: str = DEFAULT_SHEETSAGE_ID,
    sheetsage_revision: str | None = None,
    mlx_repo: str = DEFAULT_MLX_REPO,
    mlx_variant: str = DEFAULT_MLX_VARIANT,
    mlx_revision: str = DEFAULT_MLX_REVISION,
    mlx_model_dir: str | Path | None = None,
    mlx_steps: int | None = None,
    mlx_max_tokens: int | None = None,
) -> Yue2Engine:
    if mode == "mock":
        return MockYue2Engine(model_id, vae_id)
    if mode == "cuda":
        return RealYue2Engine(
            model_id, vae_id, sheetsage_id=sheetsage_id, sheetsage_revision=sheetsage_revision
        )
    if mode == "mlx":  # MLX has its own repo setting; model_id is the CUDA/mock repo
        return MlxYue2Engine(
            mlx_repo,
            vae_id,
            variant=mlx_variant,
            revision=mlx_revision,
            model_dir=mlx_model_dir,
            steps=mlx_steps,
            max_semantic_tokens=mlx_max_tokens,
        )
    raise ValueError(f"unknown worker mode {mode!r}; expected 'mock', 'cuda' or 'mlx'")
