"""Strict Pydantic v2 models for the worker wire contract (docs/api-contract.md)."""

from __future__ import annotations

import base64
import binascii
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

DEFAULT_MODEL_ID = "m-a-p/YuE2-3B"
DEFAULT_VAE_ID = "m-a-p/YuE2-Vae"
DEFAULT_SHEETSAGE_ID = "m-a-p/SheetSage2"
# Apple Silicon MLX port (--mode mlx): weights + the pure-MLX `generate.py` pipeline, pinned.
DEFAULT_MLX_REPO = "ahmadw/YuE2-3B-MLX"
DEFAULT_MLX_VARIANT = "8bit"
DEFAULT_MLX_REVISION = "fe0a9050fd658257b486b880422d8872ee1f81e3"

CotMode = Literal["full", "melody", "off"]
GenerationMode = Literal["create", "cover", "edit"]
AudioFormat = Literal["wav", "flac"]
WorkerMode = Literal["cuda", "mlx", "mock"]
MlxVariant = Literal["8bit", "4bit", "bf16"]

MAX_STYLE_CHARS = 1000
MAX_LYRICS_CHARS = 8000
MAX_ABC_CHARS = 50_000
MAX_AUDIO_BYTES = 25 * 1024 * 1024
# Rendered songs returned by /generate (96 MiB raw -> 128 MiB base64, within Rust's 160 MiB cap,
# accommodating up to 360 s of 48 kHz stereo PCM16 WAV fallback or full-length FLAC).
MAX_RESPONSE_AUDIO_BYTES = 96 * 1024 * 1024
# Longest base64 text that can still decode to MAX_AUDIO_BYTES (+ padding).
MAX_AUDIO_BASE64_CHARS = ((MAX_AUDIO_BYTES + 2) // 3) * 4
MAX_SEED = 2**63 - 1

JOB_ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$"
FILENAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,254}$"


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def _require_text(value: str, field: str) -> str:
    if not value.strip():
        raise ValueError(f"{field} must not be blank")
    return value


class HealthResponse(StrictModel):
    status: Literal["ok"] = "ok"
    mode: WorkerMode
    model_id: str = DEFAULT_MODEL_ID
    vae_id: str = DEFAULT_VAE_ID
    cuda_available: bool


class PlanRequest(StrictModel):
    style: str = Field(min_length=1, max_length=MAX_STYLE_CHARS)
    lyrics: str = Field(min_length=1, max_length=MAX_LYRICS_CHARS)
    cot: CotMode = "full"
    seed: int = Field(default=42, ge=0, le=MAX_SEED)

    @field_validator("style")
    @classmethod
    def _style_not_blank(cls, v: str) -> str:
        return _require_text(v, "style")

    @field_validator("lyrics")
    @classmethod
    def _lyrics_not_blank(cls, v: str) -> str:
        return _require_text(v, "lyrics")


class PlanResponse(StrictModel):
    abc_score: str
    chords: list[str]
    bpm: int = Field(ge=1, le=400)


class GenerateRequest(PlanRequest):
    job_id: str = Field(pattern=JOB_ID_PATTERN)
    cfg_scale: float = Field(default=1.0, ge=0.5, le=5.0)
    abc_score: str | None = Field(default=None, min_length=1, max_length=MAX_ABC_CHARS)
    mode: GenerationMode = "create"

    @field_validator("abc_score")
    @classmethod
    def _abc_clean(cls, v: str | None) -> str | None:
        if v is None:
            return v
        _require_text(v, "abc_score")
        if "\x00" in v:
            raise ValueError("abc_score must not contain NUL bytes")
        return v

    @model_validator(mode="after")
    def _no_abc_without_plan(self) -> GenerateRequest:
        # YuE2's protocol rejects an ABC score when the symbolic plan is switched off.
        if self.cot == "off" and self.abc_score is not None:
            raise ValueError("abc_score must be omitted when cot is 'off'")
        return self


class GenerateResponse(StrictModel):
    job_id: str
    abc_score: str
    chords: list[str]
    bpm: int = Field(ge=1, le=400)
    duration_secs: float = Field(ge=0.0)
    sample_rate: int = Field(gt=0)
    audio_format: AudioFormat
    audio_base64: str


class TranscribeRequest(StrictModel):
    # Only an O(1) length bound is checked here. The base64 text is decoded exactly once, in a
    # worker thread (see decode_audio_base64), never on the event loop.
    audio_base64: str = Field(min_length=1, max_length=MAX_AUDIO_BASE64_CHARS)
    filename: str = Field(pattern=FILENAME_PATTERN)


class TranscribeResponse(StrictModel):
    melody_abc: str
    bpm: int = Field(ge=1, le=400)
    note: str


def decode_audio_base64(text: str) -> bytes:
    """Decode and bound-check ``audio_base64``. Blocking: call it from a worker thread."""
    try:
        raw = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("audio_base64 is not valid base64") from exc
    if not raw:
        raise ValueError("audio_base64 decodes to zero bytes")
    if len(raw) > MAX_AUDIO_BYTES:
        raise ValueError(f"audio_base64 decodes to more than {MAX_AUDIO_BYTES} bytes (25 MiB)")
    return raw
