"""Deterministic, stdlib-only music helpers used by the mock engine (no GPU, no numpy).

Everything here is a pure function of its inputs so the same (style, lyrics, seed)
always yields byte-identical ABC and WAV output.
"""

from __future__ import annotations

import hashlib
import io
import math
import re
import struct
import wave
from dataclasses import dataclass
from functools import lru_cache

SAMPLE_RATE = 48_000
DURATION_SECS = 4.0
MAX_AUDIO_CHORDS = 8

# key name -> (tonic pitch class, key signature {letter: accidental}, use flats)
_KEYS: dict[str, tuple[int, dict[str, int], bool]] = {
    "C": (0, {}, False),
    "G": (7, {"F": 1}, False),
    "D": (2, {"F": 1, "C": 1}, False),
    "F": (5, {"B": -1}, True),
}
_KEY_ORDER = ("C", "G", "D", "F")

# Progressions as (semitones above tonic, chord suffix).
_PROGRESSIONS: tuple[tuple[tuple[int, str], ...], ...] = (
    ((0, ""), (9, "m"), (5, ""), (7, "")),  # I vi IV V
    ((0, ""), (7, ""), (9, "m"), (5, "")),  # I V vi IV
    ((2, "m7"), (7, "7"), (0, "maj7"), (9, "m7")),  # ii V I vi
    ((9, "m"), (5, ""), (0, ""), (7, "")),  # vi IV I V
)

_SHARP_SPELL = (
    ("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
    ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0),
)  # fmt: skip
_FLAT_SPELL = (
    ("C", 0), ("D", -1), ("D", 0), ("E", -1), ("E", 0), ("F", 0),
    ("G", -1), ("G", 0), ("A", -1), ("A", 0), ("B", -1), ("B", 0),
)  # fmt: skip
_NOTE_SEMI = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

_BPM_IN_STYLE = re.compile(r"(\d{2,3})\s*bpm", re.IGNORECASE)
_Q_FIELD = re.compile(r"^Q:\s*(?:\d+/\d+\s*=\s*)?(\d{1,3})\s*$", re.MULTILINE)
_CHORD_SYMBOL = re.compile(r'"([A-G][#b]?[^"\s]*)"')
_CHORD_NAME = re.compile(r"^([A-G])([#b]?)(.*)$")


@dataclass(frozen=True)
class MockPlan:
    key: str
    bpm: int
    chords: tuple[str, ...]
    melody: tuple[tuple[int, ...], ...]  # one 4-note MIDI group per chord
    title: str


def _digest(*parts: str) -> bytes:
    h = hashlib.sha256()
    for part in parts:
        h.update(part.encode("utf-8"))
        h.update(b"\x00")
    return h.digest()


def _pitch_class(root: str, accidental: str) -> int:
    return (_NOTE_SEMI[root] + {"#": 1, "b": -1, "": 0}[accidental]) % 12


def chord_midi_notes(chord: str) -> list[int] | None:
    """Root-position chord tones around middle C, or None for unparseable symbols."""
    m = _CHORD_NAME.match(chord)
    if not m:
        return None
    root, acc, rest = m.groups()
    base = 60 + _pitch_class(root, acc)
    if rest.startswith("maj"):
        intervals = [0, 4, 7, 11]
    elif rest.startswith("dim"):
        intervals = [0, 3, 6]
    elif rest.startswith("m"):
        intervals = [0, 3, 7]
    else:
        intervals = [0, 4, 7]
    if len(intervals) == 3 and "7" in rest:
        intervals.append(10)
    return [base + i for i in intervals]


def _title_from_style(style: str) -> str:
    words = re.sub(r"[^A-Za-z0-9 ]", " ", style).split()
    return " ".join(words[:4])[:40] or "Untitled"


def make_plan(style: str, lyrics: str, seed: int) -> MockPlan:
    d = _digest("plan", style, lyrics, str(seed))
    key = _KEY_ORDER[d[1] % len(_KEY_ORDER)]
    tonic, _, flats = _KEYS[key]
    names = (
        ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
        if flats
        else ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
    )
    progression = _PROGRESSIONS[d[2] % len(_PROGRESSIONS)]
    chords = tuple(names[(tonic + off) % 12] + suffix for off, suffix in progression)

    m = _BPM_IN_STYLE.search(style)
    bpm = int(m.group(1)) if m and 40 <= int(m.group(1)) <= 220 else 70 + d[0] % 71

    melody = []
    for ci, chord in enumerate(chords):
        tones = chord_midi_notes(chord) or [60, 64, 67]
        pool = tones + [t + 12 for t in tones]
        melody.append(tuple(pool[d[3 + ci * 4 + j] % len(pool)] for j in range(4)))
    return MockPlan(key, bpm, chords, tuple(melody), _title_from_style(style))


def _abc_pitch(midi: int, keysig: dict[str, int], flats: bool, bar_state: dict) -> str:
    letter, acc = (_FLAT_SPELL if flats else _SHARP_SPELL)[midi % 12]
    octave = midi // 12 - 1
    pos = (letter, octave)
    current = bar_state.get(pos, keysig.get(letter, 0))
    prefix = ""
    if acc != current:
        prefix = {1: "^", -1: "_", 0: "="}[acc]
        bar_state[pos] = acc
    if octave >= 5:
        return prefix + letter.lower() + "'" * (octave - 5)
    return prefix + letter + "," * (4 - octave)


def format_abc(plan: MockPlan, *, include_chords: bool, include_melody: bool) -> str:
    _, keysig, flats = _KEYS[plan.key]
    lines = [
        "X:1",
        f"T:{plan.title}",
        "M:4/4",
        "L:1/8",
        f"Q:1/4={plan.bpm}",
        f"K:{plan.key}",
    ]
    if not include_melody:
        lines.append("z8 |]")
        return "\n".join(lines) + "\n"
    bars = []
    for chord, notes in zip(plan.chords, plan.melody, strict=True):
        state: dict = {}
        body = " ".join(_abc_pitch(n, keysig, flats, state) + "2" for n in notes)
        bars.append((f'"{chord}"' if include_chords else "") + body)
    lines.append(" | ".join(bars) + " |]")
    return "\n".join(lines) + "\n"


def parse_abc_chords(abc: str) -> list[str]:
    """Ordered unique chord symbols found in ``"..."`` annotations."""
    seen: dict[str, None] = {}
    for match in _CHORD_SYMBOL.finditer(abc):
        seen.setdefault(match.group(1), None)
    return list(seen)


def parse_abc_bpm(abc: str) -> int | None:
    m = _Q_FIELD.search(abc)
    if m and 1 <= int(m.group(1)) <= 400:
        return int(m.group(1))
    return None


# ---------------------------------------------------------------- audio


def _voice(freq: float, amp: float, pan: float, start: int, end: int):
    return (2 * math.pi * freq / SAMPLE_RATE, amp, math.sqrt(1 - pan), math.sqrt(pan), start, end)


def _midi_freq(midi: float) -> float:
    return 440.0 * 2 ** ((midi - 69) / 12)


@lru_cache(maxsize=32)
def render_wav(
    chords: tuple[str, ...],
    melody: tuple[tuple[int, ...], ...] | None = None,
) -> bytes:
    """Render ``DURATION_SECS`` of 48 kHz / 16-bit / stereo WAV: chord pad, bass, melody."""
    chords = chords[:MAX_AUDIO_CHORDS] or ("C",)
    total = int(SAMPLE_RATE * DURATION_SECS)
    seg = total // len(chords)

    voices = []
    for ci, chord in enumerate(chords):
        s, e = ci * seg, (ci + 1) * seg if ci < len(chords) - 1 else total
        tones = chord_midi_notes(chord) or [60, 64, 67]
        for k, midi in enumerate(tones):
            voices.append(_voice(_midi_freq(midi), 0.08, 0.35 + 0.1 * k, s, e))
        voices.append(_voice(_midi_freq(tones[0] - 24), 0.12, 0.25, s, e))
        if melody and ci < len(melody):
            notes = melody[ci]
            step = (e - s) // len(notes)
            for j, midi in enumerate(notes):
                ns = s + j * step
                voices.append(_voice(_midi_freq(midi + 12), 0.12, 0.7, ns, ns + step))

    attack = int(0.015 * SAMPLE_RATE)
    release = int(0.06 * SAMPLE_RATE)
    sin = math.sin
    pcm = []
    for i in range(total):
        left = right = 0.0
        for w, amp, gl, gr, s, e in voices:
            if i < s or i >= e:
                continue
            env = min(1.0, (i - s) / attack, (e - i) / release)
            x = (sin(w * i) + 0.4 * sin(2 * w * i)) * amp * env
            left += x * gl
            right += x * gr
        pcm.append(max(-32767, min(32767, int(left * 32767))))
        pcm.append(max(-32767, min(32767, int(right * 32767))))
    frames = struct.pack(f"<{len(pcm)}h", *pcm)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(frames)
    return buf.getvalue()


# ---------------------------------------------------------------- transcription


class InvalidWav(ValueError):
    pass


def validate_wav(raw: bytes) -> tuple[int, int, int]:
    """Return (channels, sample_rate, frames) or raise InvalidWav."""
    if len(raw) < 44 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise InvalidWav("input is not a RIFF/WAVE file")
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            channels, rate, frames = w.getnchannels(), w.getframerate(), w.getnframes()
    except (wave.Error, EOFError) as exc:
        raise InvalidWav(f"invalid or unsupported WAV data: {exc}") from exc
    if channels < 1 or rate < 1 or frames < 1:
        raise InvalidWav("WAV file contains no audio frames")
    return channels, rate, frames


def transcribe_melody(raw: bytes) -> tuple[str, int]:
    """Deterministic melody-only ABC (no chord symbols) derived from the audio bytes."""
    d = hashlib.sha256(raw).digest()
    bpm = 60 + d[0] % 81
    letters = "CDEFGABc"
    bars = [" ".join(letters[d[1 + b * 8 + n] % 8] for n in range(8)) for b in range(2)]
    header = ["X:1", "T:Transcribed Melody", "M:4/4", "L:1/8", f"Q:1/4={bpm}", "K:C"]
    abc = "\n".join([*header, " | ".join(bars) + " |]"])
    return abc + "\n", bpm
