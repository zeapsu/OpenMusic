from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import subprocess
import sys
import threading
import types
import wave
from pathlib import Path

import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from openmusic_yue2_worker import app as app_module
from openmusic_yue2_worker import engine as engine_module
from openmusic_yue2_worker import mockmusic
from openmusic_yue2_worker.app import create_app
from openmusic_yue2_worker.engine import (
    EngineError,
    MlxYue2Engine,
    MockYue2Engine,
    RealYue2Engine,
)
from openmusic_yue2_worker.schemas import (
    DEFAULT_MLX_REPO,
    DEFAULT_MLX_REVISION,
    DEFAULT_MLX_VARIANT,
    MAX_AUDIO_BASE64_CHARS,
    MAX_AUDIO_BYTES,
    GenerateRequest,
    PlanRequest,
    TranscribeRequest,
)

STYLE = "Warm piano pop, expressive female voice, 92 BPM"
LYRICS = "[Verse]\nNeon fades along the lane\n[Chorus]\nEvery road begins with you"


@pytest.fixture(scope="module")
def client() -> TestClient:
    # TestClient sends `Host: testserver`, which is only accepted because it is configured.
    return TestClient(create_app("mock", allowed_hosts=["testserver"]))


def plan_body(**over):
    return {"style": STYLE, "lyrics": LYRICS, "cot": "full", "seed": 42, **over}


def gen_body(**over):
    return {
        "job_id": "job_1",
        "style": STYLE,
        "lyrics": LYRICS,
        "cot": "full",
        "cfg_scale": 1.0,
        "seed": 42,
        "abc_score": None,
        "mode": "create",
        **over,
    }


def decode_wav(b64: str) -> wave.Wave_read:
    return wave.open(io.BytesIO(base64.b64decode(b64)), "rb")


def wav_b64(chords=("C", "Am")) -> str:
    return base64.b64encode(mockmusic.render_wav(chords)).decode()


# ---------------------------------------------------------------- health


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {
        "status": "ok",
        "mode": "mock",
        "model_id": "m-a-p/YuE2-3B",
        "vae_id": "m-a-p/YuE2-Vae",
        "cuda_available": False,
    }


def test_unknown_mode_rejected():
    with pytest.raises(ValueError, match="unknown worker mode"):
        create_app("tpu")


def test_mock_mode_never_imports_torch_or_yue2(client):
    client.get("/health")
    client.post("/generate", json=gen_body())
    assert "torch" not in sys.modules
    assert "yue2" not in sys.modules
    assert "mlx" not in sys.modules


# ---------------------------------------------------------------- plan


def test_plan_full(client):
    r = client.post("/plan", json=plan_body())
    assert r.status_code == 200
    data = r.json()
    assert data["bpm"] == 92  # taken from the style text
    assert data["abc_score"].startswith("X:1\n")
    assert "Q:1/4=92" in data["abc_score"]
    assert len(data["chords"]) == 4
    assert mockmusic.parse_abc_chords(data["abc_score"]) == data["chords"]
    assert mockmusic.parse_abc_bpm(data["abc_score"]) == 92


def test_plan_melody_has_no_chords(client):
    data = client.post("/plan", json=plan_body(cot="melody")).json()
    assert data["chords"] == []
    assert '"' not in data["abc_score"]
    assert "K:" in data["abc_score"] and "|]" in data["abc_score"]


def test_plan_off_has_no_symbolic_plan(client):
    data = client.post("/plan", json=plan_body(cot="off")).json()
    assert data["chords"] == []
    assert data["abc_score"] == ""


def test_plan_is_deterministic_and_seed_sensitive(client):
    a = client.post("/plan", json=plan_body()).json()
    b = client.post("/plan", json=plan_body()).json()
    c = client.post("/plan", json=plan_body(seed=43)).json()
    assert a == b
    assert a["abc_score"] != c["abc_score"]


def test_plan_bpm_without_hint_is_in_range(client):
    data = client.post("/plan", json=plan_body(style="ambient drone")).json()
    assert 70 <= data["bpm"] <= 140


def test_abc_accidentals_are_valid_per_bar():
    # Every key must produce parseable ABC with the right header fields.
    seen_keys = set()
    for seed in range(40):
        p = mockmusic.make_plan("x", "y", seed)
        seen_keys.add(p.key)
        abc = mockmusic.format_abc(p, include_chords=True, include_melody=True)
        lines = abc.strip().split("\n")
        assert lines[:2] == ["X:1", f"T:{p.title}"]
        assert lines[-1].endswith("|]")
        assert lines[-1].count("|") == 4  # 3 bar lines + the closing |]
    assert seen_keys == {"C", "G", "D", "F"}


# ---------------------------------------------------------------- generate


@pytest.mark.parametrize("cot", ["full", "melody", "off"])
def test_generate_all_cot_modes_return_valid_wav(client, cot):
    r = client.post("/generate", json=gen_body(cot=cot))
    assert r.status_code == 200
    data = r.json()
    assert data["job_id"] == "job_1"
    assert data["audio_format"] == "wav"
    assert data["sample_rate"] == 48000
    assert data["duration_secs"] == 4.0
    if cot == "off":
        assert data["abc_score"] == ""
    else:
        assert data["abc_score"].startswith("X:1\n")
    with decode_wav(data["audio_base64"]) as w:
        assert w.getnchannels() == 2
        assert w.getframerate() == 48000
        assert w.getsampwidth() == 2
        assert w.getnframes() == 48000 * 4
        frames = w.readframes(w.getnframes())
    assert any(frames), "audio must not be silent"
    if cot == "full":
        assert data["chords"]
    else:
        assert data["chords"] == []


def test_generate_is_deterministic(client):
    a = client.post("/generate", json=gen_body()).json()
    b = client.post("/generate", json=gen_body()).json()
    c = client.post("/generate", json=gen_body(seed=7)).json()
    assert a == b
    assert a["audio_base64"] != c["audio_base64"]


def test_generate_matches_plan(client):
    p = client.post("/plan", json=plan_body()).json()
    g = client.post("/generate", json=gen_body()).json()
    assert (p["abc_score"], p["chords"], p["bpm"]) == (g["abc_score"], g["chords"], g["bpm"])


def test_generate_uses_supplied_abc(client):
    abc = 'X:1\nT:Edit\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n"Em"E2 G2 B2 G2 | "Am"A2 c2 e2 c2 |]\n'
    data = client.post("/generate", json=gen_body(abc_score=abc, mode="edit")).json()
    assert data["abc_score"] == abc
    assert data["chords"] == ["Em", "Am"]
    assert data["bpm"] == 120
    with decode_wav(data["audio_base64"]) as w:
        assert w.getnchannels() == 2 and w.getframerate() == 48000


def test_generate_samples_do_not_clip(client):
    data = client.post("/generate", json=gen_body()).json()
    with decode_wav(data["audio_base64"]) as w:
        raw = w.readframes(w.getnframes())
    import array

    samples = array.array("h")
    samples.frombytes(raw)
    assert max(abs(s) for s in samples) < 32767


# ---------------------------------------------------------------- transcribe


def test_transcribe_valid_wav(client):
    body = {"audio_base64": wav_b64(), "filename": "input.wav"}
    r = client.post("/cover/transcribe", json=body)
    assert r.status_code == 200
    data = r.json()
    assert data["melody_abc"].startswith("X:1\n")
    assert '"' not in data["melody_abc"]  # melody only, no chords
    assert 60 <= data["bpm"] <= 140
    assert mockmusic.parse_abc_bpm(data["melody_abc"]) == data["bpm"]
    assert data["note"]
    assert client.post("/cover/transcribe", json=body).json() == data


def test_transcribe_different_audio_differs(client):
    def post(chords):
        body = {"audio_base64": wav_b64(chords), "filename": "a.wav"}
        return client.post("/cover/transcribe", json=body)

    a, b = post(("C",)), post(("F",))
    assert a.json()["melody_abc"] != b.json()["melody_abc"]


def test_transcribe_rejects_invalid_base64(client):
    r = client.post("/cover/transcribe", json={"audio_base64": "not base64!!", "filename": "a.wav"})
    assert r.status_code == 422


def test_transcribe_rejects_non_wav_bytes(client):
    b64 = base64.b64encode(b"definitely not a wav file" * 10).decode()
    r = client.post("/cover/transcribe", json={"audio_base64": b64, "filename": "a.wav"})
    assert r.status_code == 422
    assert "RIFF" in r.json()["detail"]


def test_transcribe_rejects_truncated_wav_header(client):
    b64 = base64.b64encode(b"RIFF" + b"\x00" * 4 + b"WAVE" + b"junk" * 20).decode()
    r = client.post("/cover/transcribe", json={"audio_base64": b64, "filename": "a.wav"})
    assert r.status_code == 422


def test_transcribe_rejects_empty_wav(client):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
    b64 = base64.b64encode(buf.getvalue()).decode()
    r = client.post("/cover/transcribe", json={"audio_base64": b64, "filename": "a.wav"})
    assert r.status_code == 422


def test_transcribe_rejects_oversize_audio(client):
    raw = b"\x00" * (MAX_AUDIO_BYTES + 1)
    r = client.post(
        "/cover/transcribe",
        json={"audio_base64": base64.b64encode(raw).decode(), "filename": "big.wav"},
    )
    assert r.status_code == 422
    assert "25 MiB" in str(r.json()["detail"])


def test_transcribe_accepts_max_size_boundary_in_schema():
    ok = TranscribeRequest(
        audio_base64=base64.b64encode(b"\x00" * MAX_AUDIO_BYTES).decode(), filename="a.wav"
    )
    assert len(engine_module.decode_audio_base64(ok.audio_base64)) == MAX_AUDIO_BYTES


@pytest.mark.parametrize("filename", ["../evil.wav", "a/b.wav", "", ".hidden.wav", "x" * 300])
def test_transcribe_rejects_unsafe_filename(client, filename):
    r = client.post("/cover/transcribe", json={"audio_base64": wav_b64(), "filename": filename})
    assert r.status_code == 422


def test_body_size_limit_content_length(client, monkeypatch):
    monkeypatch.setattr(app_module, "MAX_BODY_BYTES", 100)
    r = client.post("/plan", json=plan_body())
    assert r.status_code == 413


# ---------------------------------------------------------------- validation (422)


@pytest.mark.parametrize(
    "path,make,over",
    [
        ("/plan", plan_body, {"style": ""}),
        ("/plan", plan_body, {"style": "   "}),
        ("/plan", plan_body, {"style": "x" * 1001}),
        ("/plan", plan_body, {"lyrics": ""}),
        ("/plan", plan_body, {"lyrics": "x" * 8001}),
        ("/plan", plan_body, {"cot": "all"}),
        ("/plan", plan_body, {"seed": -1}),
        ("/plan", plan_body, {"seed": 1.5}),
        ("/plan", plan_body, {"seed": "42"}),
        ("/plan", plan_body, {"surprise": 1}),
        ("/generate", gen_body, {"cfg_scale": 0.49}),
        ("/generate", gen_body, {"cfg_scale": 5.01}),
        ("/generate", gen_body, {"job_id": "../etc/passwd"}),
        ("/generate", gen_body, {"job_id": ""}),
        ("/generate", gen_body, {"mode": "remix"}),
        ("/generate", gen_body, {"abc_score": ""}),
        ("/generate", gen_body, {"abc_score": "X:1\x00"}),
        ("/generate", gen_body, {"cot": None}),
    ],
)
def test_validation_errors(client, path, make, over):
    r = client.post(path, json=make(**over))
    assert r.status_code == 422, r.text


@pytest.mark.parametrize("path", ["/plan", "/generate", "/cover/transcribe"])
def test_missing_body_fields(client, path):
    assert client.post(path, json={}).status_code == 422


@pytest.mark.parametrize(
    "style,lyrics,cfg",
    [("x" * 1000, "y" * 8000, 0.5), ("a", "b", 5.0)],
)
def test_bounds_inclusive(client, style, lyrics, cfg):
    r = client.post("/generate", json=gen_body(style=style, lyrics=lyrics, cfg_scale=cfg))
    assert r.status_code == 200


def test_cfg_scale_accepts_integer_json(client):
    assert client.post("/generate", json=gen_body(cfg_scale=2)).status_code == 200


# ---------------------------------------------------------------- real engine (fake pipeline)


class FakeSong:
    def save(self, path):
        with open(path, "wb") as f:
            f.write(mockmusic.render_wav(("C", "G")))

    def save_artifacts(self, directory):
        # A stem that sorts before song.wav must never be returned as the song.
        with open(f"{directory}/accompaniment.wav", "wb") as f:
            f.write(mockmusic.render_wav(("F",)))
        with open(f"{directory}/score.abc", "w", encoding="utf-8") as f:
            f.write('X:1\nQ:1/4=100\nK:C\n"C"C2 |]\n')


class FakePipe:
    def __init__(self):
        self.calls = []

    def plan(self, **kw):
        self.calls.append(("plan", kw))
        return {"abc": 'X:1\nQ:1/4=88\nK:C\n"C"C2 |]\n', "bpm": 88}

    def __call__(self, **kw):
        self.calls.append(("gen", kw))
        return FakeSong()


def test_real_engine_with_fake_pipeline():
    engine = RealYue2Engine()
    engine._pipe = FakePipe()
    plan = asyncio.run(engine.plan(PlanRequest(style="s", lyrics="l", cot="full", seed=3)))
    assert (plan.bpm, plan.chords) == (88, ["C"])
    req = GenerateRequest(job_id="j", style="s", lyrics="l", cot="melody", seed=3, cfg_scale=1.5)
    out = asyncio.run(engine.generate(req))
    assert engine._pipe.calls[-1][1] == {
        "style": "s", "lyrics": "l", "cot": "melody", "cfg_scale": 1.5, "seed": 3, "abc": None,
    }  # fmt: skip
    assert out.chords == ["C"] and out.bpm == 100 and out.audio_format == "wav"
    assert out.sample_rate == 48000 and out.duration_secs == 4.0
    assert base64.b64decode(out.audio_base64) == mockmusic.render_wav(("C", "G"))
    with decode_wav(out.audio_base64) as w:
        assert w.getnchannels() == 2


def test_real_engine_without_pipeline_is_503():
    engine = RealYue2Engine()
    with pytest.raises(EngineError) as exc:
        asyncio.run(engine.plan(PlanRequest(style="s", lyrics="l")))
    assert exc.value.status_code == 503


def test_real_engine_oom_maps_to_503():
    class OutOfMemoryError(RuntimeError):
        pass

    class OomPipe:
        def plan(self, **kw):
            raise OutOfMemoryError("CUDA out of memory")

    engine = RealYue2Engine()
    engine._pipe = OomPipe()
    engine._free_gpu_memory = staticmethod(lambda: None)  # no torch in test env
    with pytest.raises(EngineError) as exc:
        asyncio.run(engine.plan(PlanRequest(style="s", lyrics="l")))
    assert exc.value.status_code == 503


def test_cuda_mode_fails_fast_without_gpu_stack():
    # In CI/dev there is no CUDA, so startup must raise a clear error instead of hanging.
    engine = RealYue2Engine()
    if engine.cuda_available():
        pytest.skip("CUDA is available here")
    with pytest.raises(RuntimeError, match="--mode mock"):
        with TestClient(create_app("cuda")):
            pass


def _loaded_real_engine() -> RealYue2Engine:
    engine = RealYue2Engine()
    engine._pipe = FakePipe()
    engine.load = lambda: None  # lifespan startup: pipeline already injected
    return engine


def test_audio_format_follows_magic_bytes_and_wave_fallback(tmp_path):
    from openmusic_yue2_worker.engine import _audio_info

    wav = tmp_path / "song.wav"
    wav.write_bytes(mockmusic.render_wav(("C",)))
    assert _audio_info(wav) == (4.0, 48000)


# ================================================================ Round 1 review fixes
#
# 1. DNS rebinding: Host validation
# 2. Streaming body limit, safe 422 handler, sanitized engine errors
# 3. Cancellation-safe GPU slot, bounded waiters, disconnect check
# 4. base64 decoded once, off the event loop
# 5. Compact audio, cot="off", SheetSage2 Transformers interface

# ---------------------------------------------------------------- 1. Host validation


@pytest.fixture(scope="module")
def strict_app():
    return create_app("mock")  # no extra allowed hosts


def host_get(app, host: str, path: str = "/health"):
    with TestClient(app) as c:
        return c.get(path, headers={"Host": host})


@pytest.mark.parametrize(
    "host",
    [
        "localhost",
        "localhost:8790",
        "LocalHost:8790",
        "127.0.0.1",
        "127.0.0.1:8790",
        "[::1]",
        "[::1]:8790",
        "[0:0:0:0:0:0:0:1]:8790",
        "localhost.",
    ],
)
def test_loopback_hosts_are_accepted(strict_app, host):
    assert host_get(strict_app, host).status_code == 200


@pytest.mark.parametrize(
    "host",
    [
        "evil.example",
        "evil.example:8790",
        "localhost.evil.example",
        "127.0.0.1.evil.example",
        "evil.example:8790@localhost",
        "localhost@evil.example",
        "localhost:abc",
        "localhost:0",
        "localhost:99999",
        "localhost:80:80",
        "::1",  # unbracketed IPv6 is not a valid Host value
        "[::1",
        "[::1]x",
        "[::1]:",
        "[localhost]",
        "127.0.0.2",
        "0.0.0.0",
        "testserver",
        "",
    ],
)
def test_foreign_or_malformed_hosts_are_rejected(strict_app, host):
    r = host_get(strict_app, host)
    assert r.status_code == 400, host
    assert r.json() == {"detail": "invalid host header"}


def test_host_rejected_before_any_endpoint_runs(strict_app):
    with TestClient(strict_app) as c:
        r = c.post("/generate", json=gen_body(), headers={"Host": "evil.example"})
    assert r.status_code == 400 and "audio_base64" not in r.text


def test_testserver_requires_explicit_configuration():
    assert host_get(create_app("mock"), "testserver").status_code == 400
    assert (
        host_get(create_app("mock", allowed_hosts=["testserver"]), "testserver").status_code == 200
    )


def test_configured_allowed_hosts_with_ports_and_ipv6():
    app = create_app("mock", allowed_hosts=["worker.internal", "10.0.0.5:8790", "[::2]", "fe80::3"])
    for host in ("worker.internal:8790", "10.0.0.5", "[::2]:8790", "[fe80::3]"):
        assert host_get(app, host).status_code == 200, host
    assert host_get(app, "other.internal").status_code == 400


def test_invalid_allowed_host_config_fails_fast():
    with pytest.raises(ValueError, match="invalid allowed host"):
        create_app("mock", allowed_hosts=["bad host"])


def _asgi_headers(*pairs):
    return [(k.encode(), v.encode()) for k, v in pairs]


def run_asgi(app, headers, chunks=(b"",), path="/plan", method="POST"):
    """Drive an ASGI app directly; returns (status, body_bytes, bytes_the_app_received)."""
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": headers,
        "server": ("127.0.0.1", 8790),
        "client": ("127.0.0.1", 1),
        "scheme": "http",
        "root_path": "",
    }
    pending = list(chunks)
    consumed = 0

    async def receive():
        nonlocal consumed
        if pending:
            chunk = pending.pop(0)
            consumed += len(chunk)
            return {"type": "http.request", "body": chunk, "more_body": bool(pending)}
        await asyncio.sleep(3600)  # client idle after the body

    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return status, body, consumed


def test_missing_host_header_is_rejected(strict_app):
    status, _, _ = run_asgi(strict_app, _asgi_headers(), method="GET", path="/health")
    assert status == 400


def test_duplicate_host_headers_are_rejected(strict_app):
    headers = _asgi_headers(("host", "localhost"), ("host", "evil.example"))
    status, _, _ = run_asgi(strict_app, headers, method="GET", path="/health")
    assert status == 400


def test_single_valid_host_header_via_raw_asgi(strict_app):
    status, _, _ = run_asgi(
        strict_app, _asgi_headers(("host", "[::1]:8790")), method="GET", path="/health"
    )
    assert status == 200


# ---------------------------------------------------------------- 2. body size / 422 / errors


def test_body_limit_counts_streamed_bytes_without_content_length(client, monkeypatch):
    monkeypatch.setattr(app_module, "MAX_BODY_BYTES", 1000)

    def chunks():  # httpx sends generators with Transfer-Encoding: chunked, no Content-Length
        for _ in range(20):
            yield b" " * 100

    r = client.post("/plan", content=chunks(), headers={"content-type": "application/json"})
    assert r.status_code == 413
    assert r.json() == {"detail": "request body too large"}


def test_body_limit_stops_reading_a_lying_content_length():
    app = create_app("mock", allowed_hosts=["testserver"])
    saved = app_module.MAX_BODY_BYTES
    app_module.MAX_BODY_BYTES = 1000
    try:
        headers = _asgi_headers(
            ("host", "localhost"), ("content-type", "application/json"), ("content-length", "10")
        )
        chunks = [b" " * 400] * 10  # 4000 bytes actually streamed, Content-Length says 10
        status, body, consumed = run_asgi(app, headers, chunks=chunks)
    finally:
        app_module.MAX_BODY_BYTES = saved
    assert status == 413, body
    assert consumed < 4000  # the stream was abandoned as soon as the limit was crossed


def test_body_limit_allows_bodies_at_the_limit(client, monkeypatch):
    raw = json.dumps(plan_body()).encode()
    monkeypatch.setattr(app_module, "MAX_BODY_BYTES", len(raw))
    r = client.post("/plan", content=raw, headers={"content-type": "application/json"})
    assert r.status_code == 200
    monkeypatch.setattr(app_module, "MAX_BODY_BYTES", len(raw) - 1)
    r = client.post("/plan", content=raw, headers={"content-type": "application/json"})
    assert r.status_code == 413


def test_validation_errors_keep_type_loc_msg_but_never_echo_input(client):
    huge = "x" * 5_000_000  # style max is 1000 chars
    r = client.post("/plan", json=plan_body(style=huge))
    assert r.status_code == 422
    assert len(r.content) < 2000  # FastAPI's default handler would echo all 5 MB back
    (err,) = r.json()["detail"]
    assert set(err) == {"type", "loc", "msg"}
    assert err["type"] == "string_too_long"
    assert err["loc"] == ["body", "style"]
    assert "xxxx" not in r.text


def test_validation_errors_remain_machine_readable_for_the_server(client):
    # crates/openmusic-server relies on exactly this shape to detect an unsupported field.
    r = client.post("/generate", json=gen_body(edit_instruction="reharmonize"))
    assert r.status_code == 422
    assert r.json()["detail"] == [
        {
            "type": "extra_forbidden",
            "loc": ["body", "edit_instruction"],
            "msg": "Extra inputs are not permitted",
        }
    ]


def test_invalid_json_does_not_echo_body(client):
    r = client.post(
        "/plan",
        content=b'{"style": "secret-' + b"z" * 5000,
        headers={"content-type": "application/json"},
    )
    assert r.status_code == 422
    assert "zzzz" not in r.text and "secret" not in r.text


def test_oversized_audio_field_is_rejected_without_echo(client):
    body = {"audio_base64": "A" * (MAX_AUDIO_BASE64_CHARS + 4), "filename": "a.wav"}
    r = client.post("/cover/transcribe", json=body)
    assert r.status_code == 422
    assert len(r.content) < 1000
    assert r.json()["detail"][0]["type"] == "string_too_long"


def test_real_engine_errors_are_sanitized_and_logged(caplog):
    secret = "/home/worker/.cache/huggingface/models--m-a-p--YuE2-3B/model.safetensors"

    class BrokenPipe:
        def plan(self, **kw):
            raise FileNotFoundError(f"missing {secret}")

    engine = _loaded_real_engine()
    engine._pipe = BrokenPipe()
    with TestClient(create_app(engine=engine, allowed_hosts=["testserver"])) as c:
        with caplog.at_level(logging.ERROR, logger="openmusic_yue2_worker.engine"):
            r = c.post("/plan", json=plan_body())
    assert r.status_code == 500
    assert secret not in r.text and "FileNotFoundError" not in r.text
    # The full detail is still available to operators in the log.
    assert any(secret in str(rec.exc_info[1]) for rec in caplog.records if rec.exc_info)


# ---------------------------------------------------------------- 3. GPU slot


class GatedPipe:
    """plan() blocks until released; records how many calls overlap on the 'GPU'."""

    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.started: list[threading.Event] = []
        self.gates: list[threading.Event] = []
        self.finished = 0

    def plan(self, **kw):
        started, gate = threading.Event(), threading.Event()
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.started.append(started)
            self.gates.append(gate)
        started.set()
        assert gate.wait(10), "test gate never opened"
        with self.lock:
            self.active -= 1
            self.finished += 1
        return {"abc": 'X:1\nQ:1/4=90\nK:C\n"C"C2 |]\n', "bpm": 90}


PLAN_REQ = PlanRequest(style="s", lyrics="l", cot="full", seed=1)


class GatedMlxPipe(GatedPipe):
    """GatedPipe wired the way MlxYue2Engine drives a pipeline: tokens in, decoded ABC out."""

    tokenizer = types.SimpleNamespace(decode=lambda ids: "".join(map(chr, ids)))
    model = None
    abc_sampling = None

    def generate_abc(self):
        return [ord(c) for c in self.plan()["abc"]], False


def gated_engine(kind, **kw):
    """(engine, gated pipe) for the CUDA or the MLX engine: both share one scheduler."""
    if kind == "cuda":
        engine = RealYue2Engine(**kw)
        pipe = engine._pipe = GatedPipe()
        return engine, pipe
    engine = MlxYue2Engine(**kw)
    pipe = GatedMlxPipe()
    gen = types.SimpleNamespace(
        token_prefix=lambda *a, **k: [],
        generate_tokens=lambda model, prefix, sampling, seed, phase: pipe.generate_abc(),
    )
    engine._pipe = (pipe, gen)
    return engine, pipe


ENGINE_KINDS = pytest.mark.parametrize("kind", ["cuda", "mlx"])


async def wait_until(cond, timeout=5.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not cond():
        assert asyncio.get_running_loop().time() < deadline, "condition not reached"
        await asyncio.sleep(0.005)


@ENGINE_KINDS
def test_cancelled_caller_keeps_the_gpu_slot_until_the_thread_finishes(kind, fake_mlx):
    async def scenario():
        engine, pipe = gated_engine(kind, max_waiters=4)
        first = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: len(pipe.started) == 1)
        first.cancel()  # client went away while the thread is still on the GPU
        with pytest.raises(asyncio.CancelledError):
            await first
        second = asyncio.create_task(engine.plan(PLAN_REQ))
        await asyncio.sleep(0.15)
        # The abandoned thread still owns the GPU, so the next job must not have started.
        assert len(pipe.started) == 1 and pipe.max_active == 1
        assert engine._gpu.locked()
        pipe.gates[0].set()
        await wait_until(lambda: len(pipe.started) == 2)
        pipe.gates[1].set()
        out = await second
        assert out.bpm == 90
        assert pipe.max_active == 1  # never two threads on the GPU at once
        await wait_until(lambda: not engine._gpu.locked())
        assert not engine._jobs

    asyncio.run(scenario())


@ENGINE_KINDS
def test_cancelling_a_queued_waiter_does_not_leak_a_slot_or_a_waiter_count(kind, fake_mlx):
    async def scenario():
        engine, pipe = gated_engine(kind, max_waiters=2)
        running = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: len(pipe.started) == 1)
        queued = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: engine._waiting == 1)
        queued.cancel()
        with pytest.raises(asyncio.CancelledError):
            await queued
        assert engine._waiting == 0
        pipe.gates[0].set()
        await running
        await wait_until(lambda: not engine._gpu.locked())
        # slot is intact: a fresh job runs and finishes
        again = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: len(pipe.started) == 2)
        pipe.gates[1].set()
        await again
        assert pipe.max_active == 1 and len(pipe.started) == 2  # the cancelled waiter never ran

    asyncio.run(scenario())


@ENGINE_KINDS
def test_waiters_are_bounded_and_overflow_gets_503_immediately(kind, fake_mlx):
    async def scenario():
        engine, pipe = gated_engine(kind, max_waiters=2)
        tasks = [asyncio.create_task(engine.plan(PLAN_REQ))]
        await wait_until(lambda: len(pipe.started) == 1)
        tasks += [asyncio.create_task(engine.plan(PLAN_REQ)) for _ in range(2)]
        await wait_until(lambda: engine._waiting == 2)
        loop = asyncio.get_running_loop()
        t0 = loop.time()
        with pytest.raises(EngineError) as exc:
            await engine.plan(PLAN_REQ)
        assert exc.value.status_code == 503 and "queue is full" in exc.value.message
        assert loop.time() - t0 < 0.5  # rejected right away, not after waiting
        assert engine._waiting == 2  # the rejected call did not join the queue
        for _ in range(3):
            for g in list(pipe.gates):
                g.set()
            await asyncio.sleep(0.05)
        await asyncio.gather(*tasks)
        assert pipe.max_active == 1

    asyncio.run(scenario())


@ENGINE_KINDS
def test_disconnect_is_checked_after_the_slot_is_acquired_and_before_inference(kind, fake_mlx):
    async def scenario():
        engine, pipe = gated_engine(kind)
        order: list[str] = []

        async def gone():
            order.append("disconnect-check")
            return True

        first = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: len(pipe.started) == 1)
        second = asyncio.create_task(engine.plan(PLAN_REQ, gone))
        await wait_until(lambda: engine._waiting == 1)
        await asyncio.sleep(0.05)
        assert order == []  # still queued: no point checking yet
        pipe.gates[0].set()
        await first
        with pytest.raises(EngineError) as exc:
            await second
        assert exc.value.status_code == 499
        assert order == ["disconnect-check"]
        assert len(pipe.started) == 1  # inference never started for the departed caller
        await wait_until(lambda: not engine._gpu.locked())  # slot released cleanly

    asyncio.run(scenario())


@ENGINE_KINDS
def test_connected_caller_runs_normally_with_disconnect_check(kind, fake_mlx):
    async def scenario():
        engine, pipe = gated_engine(kind)
        calls = []

        async def alive():
            calls.append(1)
            return False

        task = asyncio.create_task(engine.plan(PLAN_REQ, alive))
        await wait_until(lambda: len(pipe.started) == 1)
        pipe.gates[0].set()
        out = await task
        assert out.bpm == 90 and calls == [1]

    asyncio.run(scenario())


class RecordingEngine(MockYue2Engine):
    def __init__(self):
        super().__init__()
        self.seen: dict[str, object] = {}

    async def plan(self, req, is_disconnected=None):
        self.seen["plan"] = is_disconnected
        return await super().plan(req, is_disconnected)

    async def generate(self, req, is_disconnected=None):
        self.seen["generate"] = is_disconnected
        return await super().generate(req, is_disconnected)

    async def transcribe(self, audio_base64, filename, is_disconnected=None):
        self.seen["transcribe"] = is_disconnected
        return await super().transcribe(audio_base64, filename, is_disconnected)


def test_http_layer_passes_a_working_disconnect_callback_to_the_engine():
    engine = RecordingEngine()
    app = create_app(engine=engine, allowed_hosts=["testserver"])
    with TestClient(app) as c:
        assert c.post("/plan", json=plan_body()).status_code == 200
        assert c.post("/generate", json=gen_body()).status_code == 200
        body = {"audio_base64": wav_b64(), "filename": "a.wav"}
        assert c.post("/cover/transcribe", json=body).status_code == 200
    assert set(engine.seen) == {"plan", "generate", "transcribe"}
    for cb in engine.seen.values():
        assert callable(cb)
        assert asyncio.iscoroutinefunction(cb)


def test_http_503_when_gpu_queue_is_saturated():
    class BusyEngine(RealYue2Engine):
        async def _run_gpu(self, fn, *args, is_disconnected=None):
            raise EngineError(503, "worker busy: the GPU queue is full; retry later")

    engine = BusyEngine()
    engine._pipe = FakePipe()
    engine.load = lambda: None
    with TestClient(create_app(engine=engine, allowed_hosts=["testserver"])) as c:
        r = c.post("/generate", json=gen_body())
    assert r.status_code == 503 and "queue is full" in r.json()["detail"]


# ---------------------------------------------------------------- 4. base64 decoded once, off-loop


def test_schema_does_no_base64_work():
    # Invalid base64 passes the model: only the O(1) length bound is checked there.
    req = TranscribeRequest(audio_base64="!!!not base64!!!", filename="a.wav")
    assert req.audio_base64 == "!!!not base64!!!"
    assert not hasattr(req, "decode_audio")
    with pytest.raises(ValueError):
        TranscribeRequest(audio_base64="", filename="a.wav")
    with pytest.raises(ValueError):
        TranscribeRequest(audio_base64="A" * (MAX_AUDIO_BASE64_CHARS + 1), filename="a.wav")


def counting_decoder(monkeypatch):
    real = engine_module.decode_audio_base64
    calls: list[int] = []

    def wrapper(text):
        calls.append(threading.get_ident())
        return real(text)

    monkeypatch.setattr(engine_module, "decode_audio_base64", wrapper)
    return calls


def test_mock_transcribe_decodes_once_in_a_worker_thread(monkeypatch):
    calls = counting_decoder(monkeypatch)
    loop_thread = threading.get_ident()  # asyncio.run drives the loop on this thread
    out = asyncio.run(MockYue2Engine().transcribe(wav_b64(), "a.wav"))
    assert out.melody_abc.startswith("X:1")
    assert len(calls) == 1 and calls[0] != loop_thread


def test_http_transcribe_decodes_once_off_the_event_loop(client, monkeypatch):
    calls = counting_decoder(monkeypatch)
    r = client.post("/cover/transcribe", json={"audio_base64": wav_b64(), "filename": "a.wav"})
    assert r.status_code == 200
    assert len(calls) == 1


def test_real_transcribe_decodes_once_in_a_worker_thread(monkeypatch):
    calls = counting_decoder(monkeypatch)
    install_fake_transformers(monkeypatch)
    engine = _loaded_real_engine()
    loop_thread = threading.get_ident()
    asyncio.run(engine.transcribe(wav_b64(), "a.wav"))
    assert len(calls) == 1 and calls[0] != loop_thread


def test_oversize_decoded_audio_is_422_from_the_worker_thread(monkeypatch):
    install_fake_transformers(monkeypatch)
    raw = b"\x00" * (MAX_AUDIO_BYTES + 1)
    b64 = base64.b64encode(raw).decode()
    assert len(b64) <= MAX_AUDIO_BASE64_CHARS  # passes the schema's length bound
    for engine in (MockYue2Engine(), _loaded_real_engine()):
        with pytest.raises(EngineError) as exc:
            asyncio.run(engine.transcribe(b64, "big.wav"))
        assert exc.value.status_code == 422 and "25 MiB" in exc.value.message


@pytest.mark.parametrize("engine_factory", [MockYue2Engine, lambda: _loaded_real_engine()])
def test_invalid_base64_is_422_for_every_engine(engine_factory, monkeypatch):
    install_fake_transformers(monkeypatch)
    with pytest.raises(EngineError) as exc:
        asyncio.run(engine_factory().transcribe("not base64!!", "a.wav"))
    assert exc.value.status_code == 422 and "base64" in exc.value.message


def test_real_engine_rejects_non_wav_non_flac_with_422(monkeypatch):
    model, _ = install_fake_transformers(monkeypatch)
    engine = _loaded_real_engine()
    b64 = base64.b64encode(b"ID3" + b"\x00" * 64).decode()
    with pytest.raises(EngineError) as exc:
        asyncio.run(engine.transcribe(b64, "a.mp3"))
    assert exc.value.status_code == 422
    assert not model.calls


# ---------------------------------------------------------------- 5a. cot="off"


def test_generate_rejects_abc_with_cot_off(client):
    r = client.post("/generate", json=gen_body(cot="off", abc_score='X:1\nK:C\n"C"C2 |]\n'))
    assert r.status_code == 422
    (err,) = r.json()["detail"]
    assert err["type"] == "value_error" and "cot is 'off'" in err["msg"]


def test_cot_off_with_abc_is_still_valid_for_melody_and_full(client):
    abc = 'X:1\nK:C\n"C"C2 |]\n'
    for cot in ("melody", "full"):
        assert client.post("/generate", json=gen_body(cot=cot, abc_score=abc)).status_code == 200


def test_cot_off_returns_empty_score_and_chords_for_the_mock(client):
    g = client.post("/generate", json=gen_body(cot="off")).json()
    p = client.post("/plan", json=plan_body(cot="off")).json()
    assert (g["abc_score"], g["chords"]) == ("", [])
    assert (p["abc_score"], p["chords"]) == ("", [])


def test_cot_off_returns_empty_score_and_chords_for_the_real_engine():
    class ChattySong(FakeSong):
        abc = 'X:1\nQ:1/4=77\nK:C\n"F"F2 |]\n'
        chords = ["F"]

    class ChattyPipe(FakePipe):
        def __call__(self, **kw):
            self.calls.append(("gen", kw))
            return ChattySong()

        def plan(self, **kw):
            return {"abc": 'X:1\nK:C\n"C"C2 |]\n', "chords": ["C"], "bpm": 90}

    engine = RealYue2Engine()
    engine._pipe = ChattyPipe()
    plan = asyncio.run(engine.plan(PlanRequest(style="s", lyrics="l", cot="off")))
    assert (plan.abc_score, plan.chords, plan.bpm) == ("", [], 90)
    out = asyncio.run(
        engine.generate(GenerateRequest(job_id="j", style="s", lyrics="l", cot="off"))
    )
    assert (out.abc_score, out.chords) == ("", [])
    # ...while a planned mode still reports the pipeline's score.
    out = asyncio.run(
        engine.generate(GenerateRequest(job_id="j", style="s", lyrics="l", cot="full"))
    )
    assert out.abc_score == ChattySong.abc and out.chords == ["F"] and out.bpm == 77


# ---------------------------------------------------------------- 5b. compact audio


def tone(seconds=1.0, rate=48_000):
    import numpy as np

    t = np.arange(int(seconds * rate)) / rate
    mono = 0.3 * np.sin(2 * np.pi * 440 * t)
    return np.stack([mono, mono * 0.5], axis=1).astype("float32"), rate


class FlacSong:
    """Behaves like yue2's real song: song.save("song.flac") writes PCM_24 FLAC."""

    def save(self, path):
        data, rate = tone()
        sf.write(path, data, rate, format="FLAC", subtype="PCM_24")

    def save_artifacts(self, directory):
        data, rate = tone(0.5)
        sf.write(f"{directory}/audio.flac", data, rate, format="FLAC", subtype="PCM_24")
        with open(f"{directory}/score.abc", "w", encoding="utf-8") as f:
            f.write('X:1\nQ:1/4=100\nK:C\n"C"C2 |]\n')


class Float32WavSong(FlacSong):
    """Older/other pipeline that only emits float32 WAV regardless of the requested name."""

    def save(self, path):
        data, rate = tone()
        sf.write(path, data, rate, format="WAV", subtype="FLOAT")


def engine_with_song(song_cls):
    class Pipe(FakePipe):
        def __call__(self, **kw):
            self.calls.append(("gen", kw))
            return song_cls()

    engine = RealYue2Engine()
    engine._pipe = Pipe()
    return engine


def generate(engine, **over):
    req = GenerateRequest(job_id="j", style="s", lyrics="l", cot="full", **over)
    return asyncio.run(engine.generate(req))


def test_real_engine_saves_and_returns_flac():
    out = generate(engine_with_song(FlacSong))
    raw = base64.b64decode(out.audio_base64)
    assert out.audio_format == "flac" and raw[:4] == b"fLaC"
    assert out.sample_rate == 48_000 and out.duration_secs == pytest.approx(1.0)


def test_real_engine_requests_flac_from_the_pipeline():
    saved: list[str] = []

    class SpySong(FlacSong):
        def save(self, path):
            saved.append(path)
            super().save(path)

    generate(engine_with_song(SpySong))
    assert [p.rsplit("/", 1)[1] for p in saved] == ["song.flac"]


def test_float32_wav_is_recompressed_to_flac():
    out = generate(engine_with_song(Float32WavSong))
    raw = base64.b64decode(out.audio_base64)
    assert out.audio_format == "flac" and raw[:4] == b"fLaC"
    data, rate = sf.read(io.BytesIO(raw), dtype="float32")
    assert rate == 48_000 and len(data) == 48_000
    original, _ = tone()
    assert abs(data - original).max() < 1e-4  # PCM_24 is effectively lossless here
    float32_wav_size = 48_000 * 2 * 4
    assert len(raw) < float32_wav_size // 2


def test_pcm16_wav_passes_through_untouched():
    out = generate(engine_with_song(type("S", (FakeSong,), {})))
    assert out.audio_format == "wav"
    assert base64.b64decode(out.audio_base64) == mockmusic.render_wav(("C", "G"))


def test_flac_is_preferred_over_wav_and_stems_never_shadow_the_song(tmp_path):
    from openmusic_yue2_worker.engine import _find_audio

    root, artifacts = tmp_path, tmp_path / "artifacts"
    artifacts.mkdir()
    (artifacts / "a_stem.wav").write_bytes(b"RIFFstem")
    (artifacts / "audio.flac").write_bytes(b"fLaCart")
    assert _find_audio(root, artifacts) == artifacts / "audio.flac"  # fallback: flac first
    (root / "song.wav").write_bytes(b"RIFFsong")
    assert _find_audio(root, artifacts) == root / "song.wav"  # a real song beats artifacts
    (root / "song.flac").write_bytes(b"fLaCsong")
    assert _find_audio(root, artifacts) == root / "song.flac"  # song.flac ahead of song.wav


def test_audio_beyond_the_transport_limit_is_refused(monkeypatch):
    monkeypatch.setattr(engine_module, "MAX_RESPONSE_AUDIO_BYTES", 1000)
    with pytest.raises(EngineError) as exc:
        generate(engine_with_song(FlacSong))
    assert exc.value.status_code == 500 and "transport limit" in exc.value.message


def test_five_minute_float32_render_fits_in_a_small_flac(tmp_path):
    # 5 min of 48 kHz stereo float32 is ~115 MB as WAV; FLAC must be far below the 96 MiB cap.
    import numpy as np

    from openmusic_yue2_worker.engine import _compact_audio

    rate, seconds = 48_000, 300
    rng = np.random.default_rng(0)
    t = np.arange(rate * seconds, dtype="float32") / rate
    mono = 0.2 * np.sin(2 * np.pi * 220 * t) + 0.02 * rng.standard_normal(t.size).astype("float32")
    path = tmp_path / "song.wav"
    sf.write(path, np.stack([mono, mono], axis=1), rate, format="WAV", subtype="FLOAT")
    assert path.stat().st_size > 100 * 1024 * 1024
    out = _compact_audio(path)
    assert out[:4] == b"fLaC" and len(out) < 64 * 1024 * 1024


# ---------------------------------------------------------------- 5c. SheetSage2 Transformers API


class FakeSheetSageModel:
    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.moved_to: str | None = None

    def eval(self):
        return self

    def to(self, device):
        self.moved_to = device
        return self

    def transcribe(self, audio, **kwargs):
        assert audio.endswith((".wav", ".flac")) and Path(audio).is_file()
        self.calls.append((audio, kwargs))
        return {"abc": "X:1\nQ:1/4=104\nK:C\nC D E |]\n", "midi": b"", "events": []}


def install_fake_transformers(monkeypatch, model=None, error=None):
    loads: list[tuple[tuple, dict]] = []
    model = model or FakeSheetSageModel()

    class AutoModel:
        @staticmethod
        def from_pretrained(*args, **kwargs):
            loads.append((args, kwargs))
            if error:
                raise error
            return model

    fake_torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: True))
    monkeypatch.setitem(sys.modules, "transformers", types.SimpleNamespace(AutoModel=AutoModel))
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    return model, loads


def test_real_transcribe_uses_the_sheetsage2_transformers_interface(monkeypatch):
    model, loads = install_fake_transformers(monkeypatch)
    engine = RealYue2Engine(sheetsage_revision="abc123")
    out = asyncio.run(engine.transcribe(wav_b64(), "a.wav"))
    assert out.melody_abc.startswith("X:1") and out.bpm == 104
    assert out.note == "SheetSage2 transcription"
    assert loads == [(("m-a-p/SheetSage2",), {"trust_remote_code": True, "revision": "abc123"})]
    assert len(model.calls) == 1
    assert model.calls[0][0].endswith("input.wav")
    assert model.calls[0][1] == {"melody_only": True}
    assert model.moved_to == "cuda"


def test_sheetsage2_is_loaded_once_and_cached_on_the_engine(monkeypatch):
    model, loads = install_fake_transformers(monkeypatch)
    engine = RealYue2Engine(sheetsage_id="someone/SheetSage2-fork")

    async def twice():
        await engine.transcribe(wav_b64(), "a.wav")
        await engine.transcribe(wav_b64(), "b.wav")

    asyncio.run(twice())
    assert len(loads) == 1 and loads[0][0] == ("someone/SheetSage2-fork",)
    assert len(model.calls) == 2
    assert engine._sheetsage is model


def test_real_transcribe_accepts_flac_input(monkeypatch, tmp_path):
    model, _ = install_fake_transformers(monkeypatch)
    flac = tmp_path / "a.flac"
    data, rate = tone(0.2)
    sf.write(flac, data, rate, format="FLAC")
    b64 = base64.b64encode(flac.read_bytes()).decode()
    asyncio.run(RealYue2Engine().transcribe(b64, "a.flac"))
    assert model.calls[0][0].endswith("input.flac")


def test_real_transcribe_501_without_transformers(monkeypatch):
    monkeypatch.setitem(sys.modules, "transformers", None)  # forces ImportError
    with TestClient(create_app(engine=_loaded_real_engine(), allowed_hosts=["testserver"])) as c:
        r = c.post("/cover/transcribe", json={"audio_base64": wav_b64(), "filename": "a.wav"})
    assert r.status_code == 501
    assert "SheetSage2" in r.json()["detail"]


def test_real_transcribe_load_failure_is_503_and_sanitized(monkeypatch, caplog):
    path = "/root/.cache/huggingface/hub/models--m-a-p--SheetSage2/blobs/secret"
    install_fake_transformers(monkeypatch, error=OSError(f"cannot read {path}"))
    with TestClient(create_app(engine=_loaded_real_engine(), allowed_hosts=["testserver"])) as c:
        with caplog.at_level(logging.ERROR):
            r = c.post("/cover/transcribe", json={"audio_base64": wav_b64(), "filename": "a.wav"})
    assert r.status_code == 503
    assert path not in r.text
    assert any(rec.exc_info for rec in caplog.records)


def test_real_transcribe_empty_result_is_500(monkeypatch):
    class Silent(FakeSheetSageModel):
        def transcribe(self, audio, **kwargs):
            return {"abc": ""}

    install_fake_transformers(monkeypatch, model=Silent())
    with pytest.raises(EngineError) as exc:
        asyncio.run(RealYue2Engine().transcribe(wav_b64(), "a.wav"))
    assert exc.value.status_code == 500


# ---------------------------------------------------------------- CLI wiring


def test_cli_allowed_hosts_include_bind_host_flags_and_env(monkeypatch):
    from openmusic_yue2_worker.__main__ import allowed_hosts, build_parser

    monkeypatch.setenv("YUE2_ALLOWED_HOSTS", "a.internal, b.internal")
    args = build_parser().parse_args(
        ["--host", "10.1.2.3", "--allowed-host", "worker", "--allowed-host", "[::5]"]
    )
    hosts = allowed_hosts(args)
    assert hosts[0] == "10.1.2.3" and "worker" in hosts and "[::5]" in hosts
    assert "a.internal" in hosts and " b.internal" in hosts
    app = create_app("mock", allowed_hosts=hosts)
    assert host_get(app, "b.internal:8790").status_code == 200
    assert host_get(app, "10.1.2.3:8790").status_code == 200
    assert host_get(app, "evil.example").status_code == 400


def test_missing_transformers_gives_501_without_queueing_behind_the_gpu(monkeypatch):
    monkeypatch.setitem(sys.modules, "transformers", None)

    async def scenario():
        engine = RealYue2Engine(max_waiters=0)
        pipe = engine._pipe = GatedPipe()
        busy = asyncio.create_task(engine.plan(PLAN_REQ))
        await wait_until(lambda: len(pipe.started) == 1)  # GPU slot is taken, no waiter room
        with pytest.raises(EngineError) as exc:
            await engine.transcribe(wav_b64(), "a.wav")
        assert exc.value.status_code == 501  # not 503 "queue is full"
        pipe.gates[0].set()
        await busy

    asyncio.run(scenario())


# ================================================================ Apple Silicon MLX engine
#
# No MLX, no 4 GB download: a fake `mlx` package, a fake `huggingface_hub` and a fake cache
# directory whose generate.py / yue2_model.py / yue2_vae.py mirror the upstream
# `ahmadw/YuE2-3B-MLX` layout (top-level imports of the two sibling modules, a frozen
# `Sampling` dataclass, `generate_tokens` returning `(ids, truncated)`).

FAKE_GENERATE_PY = '''\
from __future__ import annotations

import threading
import wave
from dataclasses import dataclass
from pathlib import Path

import mlx.core as mx
import numpy as np
from yue2_model import load_model
from yue2_vae import load_vae

CALLS = []
THREADS = []
MLX = mx


@dataclass(frozen=True)
class Sampling:
    temperature: float = 1.0
    min_tokens: int = 200
    max_tokens: int = 50


class Tokenizer:
    def decode(self, ids):
        return "".join(chr(i) for i in ids)


def _abc(cot):
    if cot == "melody":
        return "X:1\\nQ:1/4=88\\nK:C\\nC2 G2 |]\\n"
    return 'X:1\\nQ:1/4=88\\nK:C\\n"C"C2 "G"G2 |]\\n'


def token_prefix(tok, style, lyrics, cot, abc_ids=None):
    return [style, lyrics, cot]


def generate_tokens(model, prefix, s, seed, phase, negative=None, cfg_scale=1.0,
                    legacy_off=False, on_token=None):
    CALLS.append({"kind": "tokens", "prefix": prefix, "sampling": s, "seed": seed,
                  "phase": phase, "model": model})
    THREADS.append(threading.get_ident())
    return [ord(c) for c in _abc(prefix[2])], False


class Yue2Pipeline:
    def __init__(self, path, log=print):
        self.path = Path(path)
        self.log = log
        self.tokenizer = Tokenizer()
        self.abc_sampling = Sampling()
        self.semantic_sampling = Sampling()
        self.vae = load_vae(self.path)
        self.model = load_model(self.path)
        THREADS.append(threading.get_ident())
        log("fake pipeline loaded")

    def __call__(self, style, lyrics, cot="full", seed=831001, abc=None, cfg_scale=None,
                 semantic_sampling=None, steps=None, on_latents=None):
        CALLS.append({"kind": "pipe", "style": style, "lyrics": lyrics, "cot": cot,
                      "seed": seed, "abc": abc, "cfg_scale": cfg_scale,
                      "semantic_sampling": semantic_sampling, "steps": steps})
        THREADS.append(threading.get_ident())
        frames = (semantic_sampling or self.semantic_sampling).max_tokens
        t = np.arange(frames * 1920, dtype=np.float32) / 48000
        left = 1.5 * np.sin(2 * np.pi * 440 * t)  # deliberately beyond [-1, 1]
        right = 0.5 * np.sin(2 * np.pi * 220 * t)
        audio = np.stack([left, right], axis=1).astype(np.float32)
        return audio, {"abc": None if cot == "off" else (abc or _abc(cot)), "codec": [0] * frames}


def write_wav(path, audio, sample_rate=48000):
    pcm = (np.clip(np.array(audio, dtype=np.float32), -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as f:
        f.setnchannels(pcm.shape[1])
        f.setsampwidth(2)
        f.setframerate(sample_rate)
        f.writeframes(pcm.tobytes())
'''
FAKE_MODEL_PY = "def load_model(path):\n    return 'fake-model'\n"
FAKE_VAE_PY = "def load_vae(path):\n    return 'fake-vae'\n"
MLX_PROCESS_MODULES = ("_openmusic_yue2_mlx_generate", "yue2_model", "yue2_vae")
MLX_VARIANT_FILES = (
    "config.json",
    "model.safetensors",
    "qwen.tiktoken",
    "vae.safetensors",
    "vae_config.json",
    "yue2_generation_config.json",
)
MLX_ABC_FULL = 'X:1\nQ:1/4=88\nK:C\n"C"C2 "G"G2 |]\n'
MLX_ABC_MELODY = "X:1\nQ:1/4=88\nK:C\nC2 G2 |]\n"


def write_fake_mlx_cache(root: Path, variant: str = "8bit") -> None:
    (root / variant).mkdir(parents=True, exist_ok=True)
    (root / "generate.py").write_text(FAKE_GENERATE_PY, encoding="utf-8")
    (root / "yue2_model.py").write_text(FAKE_MODEL_PY, encoding="utf-8")
    (root / "yue2_vae.py").write_text(FAKE_VAE_PY, encoding="utf-8")
    for name in MLX_VARIANT_FILES:
        (root / variant / name).write_bytes(b"{}")


@pytest.fixture
def fake_mlx(monkeypatch, tmp_path):
    """A fake `mlx` + `huggingface_hub` and a complete fake cache in ``cache_dir``."""
    env = types.SimpleNamespace(
        cache_dir=tmp_path / "mlx-cache", hub_calls=[], clears=[], tmp_path=tmp_path
    )
    mx = types.ModuleType("mlx.core")
    mx.clear_cache = lambda: env.clears.append(threading.get_ident())
    pkg = types.ModuleType("mlx")
    pkg.__path__ = []
    pkg.core = mx
    monkeypatch.setitem(sys.modules, "mlx", pkg)
    monkeypatch.setitem(sys.modules, "mlx.core", mx)

    hub = types.ModuleType("huggingface_hub")

    def snapshot_download(**kw):
        env.hub_calls.append(kw)  # a download populates the cache, like the real thing
        write_fake_mlx_cache(Path(kw["local_dir"]), kw["allow_patterns"][1].split("/")[0])
        return kw["local_dir"]

    hub.snapshot_download = snapshot_download
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)

    write_fake_mlx_cache(env.cache_dir)
    env.sys_path = list(sys.path)
    yield env
    for name in MLX_PROCESS_MODULES:
        sys.modules.pop(name, None)


def mlx_client(env, **kw) -> tuple[MlxYue2Engine, TestClient]:
    engine = MlxYue2Engine(model_dir=env.cache_dir, **kw)
    return engine, TestClient(create_app(engine=engine, allowed_hosts=["testserver"]))


def mlx_calls(engine, kind):
    return [c for c in engine._pipe[1].CALLS if c["kind"] == kind]


# ---------------------------------------------------------------- construction / config


def test_mlx_defaults_and_model_id():
    engine = MlxYue2Engine()
    assert (DEFAULT_MLX_REPO, DEFAULT_MLX_VARIANT) == ("ahmadw/YuE2-3B-MLX", "8bit")
    assert DEFAULT_MLX_REVISION == "fe0a9050fd658257b486b880422d8872ee1f81e3"
    assert engine.mode == "mlx" and engine.model_id == "ahmadw/YuE2-3B-MLX:8bit"
    assert engine.revision == DEFAULT_MLX_REVISION and engine.cuda_available() is False


@pytest.mark.parametrize("variant", ["8bit", "4bit", "bf16"])
def test_mlx_variants_are_accepted(variant):
    assert MlxYue2Engine(variant=variant).model_id == f"ahmadw/YuE2-3B-MLX:{variant}"


@pytest.mark.parametrize(
    "kw",
    [
        {"variant": "16bit"},
        {"variant": ""},
        {"steps": 0},
        {"steps": 129},
        {"max_semantic_tokens": 24},
        {"max_semantic_tokens": 9001},
    ],
)
def test_mlx_rejects_invalid_settings(kw):
    with pytest.raises(ValueError):
        MlxYue2Engine(**kw)


@pytest.mark.parametrize("kw", [{"steps": 1}, {"steps": 128}, {"max_semantic_tokens": 25},
                                {"max_semantic_tokens": 9000}])  # fmt: skip
def test_mlx_setting_boundaries_are_inclusive(kw):
    MlxYue2Engine(**kw)


def test_build_engine_mlx_uses_the_mlx_repo_not_the_cuda_model_id():
    engine = engine_module.build_engine(
        "mlx",
        "m-a-p/YuE2-3B",
        "m-a-p/YuE2-Vae",
        mlx_variant="4bit",
        mlx_revision="abc",
        mlx_model_dir="/x/y",
        mlx_steps=16,
        mlx_max_tokens=600,
    )
    assert isinstance(engine, MlxYue2Engine)
    assert engine.model_id == "ahmadw/YuE2-3B-MLX:4bit"
    assert (engine.revision, engine.model_dir, engine.steps) == ("abc", Path("/x/y"), 16)
    assert engine.max_semantic_tokens == 600
    other = engine_module.build_engine("mlx", "m-a-p/YuE2-3B", "v", mlx_repo="me/other-mlx")
    assert other.model_id == "me/other-mlx:8bit"


def test_unknown_mode_error_lists_mlx():
    with pytest.raises(ValueError, match="unknown worker mode.*mlx"):
        create_app("tpu")


def test_importing_the_worker_never_imports_mlx_or_torch():
    code = (
        "import sys, openmusic_yue2_worker.app as a, openmusic_yue2_worker.engine as e\n"
        "e.MlxYue2Engine(); e.RealYue2Engine(); a.create_app('mock')\n"
        "bad = [m for m in ('mlx', 'torch', 'numpy', 'tiktoken', 'huggingface_hub')"
        " if m in sys.modules]\n"
        "assert not bad, bad\n"
    )
    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr


# ---------------------------------------------------------------- loading


def test_missing_mlx_package_gives_an_actionable_startup_error(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "mlx", None)  # `import mlx...` raises ImportError
    monkeypatch.setitem(sys.modules, "mlx.core", None)
    engine = MlxYue2Engine(model_dir=tmp_path)
    with pytest.raises(RuntimeError, match=r"\[mlx\] extra.*Apple Silicon|Apple Silicon.*\[mlx\]"):
        with TestClient(create_app(engine=engine, allowed_hosts=["testserver"])):
            pass
    assert engine._pipe is None


def test_complete_local_cache_is_used_without_network(fake_mlx):
    engine, client = mlx_client(fake_mlx)
    with client as c:
        assert c.get("/health").status_code == 200
    assert fake_mlx.hub_calls == []  # no download
    assert fake_mlx.cache_dir not in map(Path, sys.path)  # sys.path edit was undone
    assert sys.path == fake_mlx.sys_path
    assert engine._pipe is None  # shutdown released the pipeline


def test_loading_wires_pipeline_with_variant_dir_and_logger(fake_mlx, caplog):
    engine = MlxYue2Engine(model_dir=fake_mlx.cache_dir, variant="8bit")
    with caplog.at_level(logging.INFO, logger=engine_module.logger.name):
        engine.load()
    pipe, gen = engine._pipe
    assert pipe.path == fake_mlx.cache_dir / "8bit"
    assert gen.__file__ == str(fake_mlx.cache_dir / "generate.py")
    assert "fake pipeline loaded" in caplog.text  # log=logger.info
    assert sys.path == fake_mlx.sys_path


def test_missing_cache_downloads_the_pinned_revision_and_variant(fake_mlx, tmp_path):
    target = tmp_path / "fresh"
    engine = MlxYue2Engine(model_dir=target, variant="4bit")
    engine.load()
    assert fake_mlx.hub_calls == [
        {
            "repo_id": "ahmadw/YuE2-3B-MLX",
            "revision": DEFAULT_MLX_REVISION,
            "allow_patterns": ["*.py", "4bit/*"],
            "local_dir": str(target),
        }
    ]
    assert engine._pipe[0].path == target / "4bit"
    engine2 = MlxYue2Engine(model_dir=target, variant="4bit")
    engine2.load()
    assert len(fake_mlx.hub_calls) == 1  # second start-up reuses the download


def test_incomplete_cache_is_completed_not_trusted(fake_mlx):
    (fake_mlx.cache_dir / "8bit" / "vae.safetensors").unlink()
    MlxYue2Engine(model_dir=fake_mlx.cache_dir).load()
    assert len(fake_mlx.hub_calls) == 1


def test_changed_revision_redownloads_a_cache_we_downloaded(fake_mlx, tmp_path):
    target = tmp_path / "fresh"
    MlxYue2Engine(model_dir=target, revision="rev-a").load()
    MlxYue2Engine(model_dir=target, revision="rev-a").load()
    assert [c["revision"] for c in fake_mlx.hub_calls] == ["rev-a"]
    MlxYue2Engine(model_dir=target, revision="rev-b").load()
    assert [c["revision"] for c in fake_mlx.hub_calls] == ["rev-a", "rev-b"]
    # a hand-made cache (no marker) is never second-guessed
    MlxYue2Engine(model_dir=fake_mlx.cache_dir, revision="whatever").load()
    assert len(fake_mlx.hub_calls) == 2


def test_default_cache_dir_is_under_the_home_cache(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    rev_a = MlxYue2Engine(revision="rev-a")._cache_dir()
    rev_b = MlxYue2Engine(revision="rev-b")._cache_dir()
    assert rev_a.parent == tmp_path / ".cache/openmusic/YuE2-3B-MLX"
    assert rev_a != rev_b
    assert MlxYue2Engine(model_dir=tmp_path / "m")._cache_dir() == tmp_path / "m"


def test_default_cache_requires_revision_marker(fake_mlx, monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    engine = MlxYue2Engine(revision="rev-a")
    cache_dir = engine._cache_dir()
    # Populate complete files without a marker; managed default cache must still verify/download.
    write_fake_mlx_cache(cache_dir)
    assert not engine._cache_is_usable(cache_dir)
    engine.load()
    assert len(fake_mlx.hub_calls) == 1
    assert engine._cache_is_usable(cache_dir)


def test_mlx_loader_isolates_imports_without_top_level_pollution(fake_mlx):
    sys.modules.pop("yue2_model", None)
    sys.modules.pop("yue2_vae", None)
    before_path = list(sys.path)
    engine = MlxYue2Engine(model_dir=fake_mlx.cache_dir)
    engine.load()
    assert sys.path == before_path
    assert "yue2_model" not in sys.modules
    assert "yue2_vae" not in sys.modules


def test_mlx_shutdown_drains_inflight_job_and_cleans_on_mlx_thread(fake_mlx):
    async def run() -> None:
        engine = MlxYue2Engine(model_dir=fake_mlx.cache_dir)
        await engine.startup()
        started = asyncio.Event()
        gate = threading.Event()
        done = False

        def slow_job() -> str:
            nonlocal done
            loop.call_soon_threadsafe(started.set)
            gate.wait(timeout=5)
            done = True
            return "ok"

        loop = asyncio.get_running_loop()
        task = asyncio.create_task(engine._run_gpu(slow_job))
        await started.wait()
        shutdown_task = asyncio.create_task(engine.shutdown())
        await asyncio.sleep(0.05)
        assert not shutdown_task.done()  # must wait for in-flight MLX job
        gate.set()
        assert await task == "ok"
        await shutdown_task
        assert done
        assert engine._pipe is None
        assert engine._executor is None
        # Subsequent requests after shutdown must be rejected without recreating executor.
        with pytest.raises(EngineError) as exc:
            await engine.plan(PlanRequest(style="s", lyrics="l"))
        assert exc.value.status_code == 503
        assert engine._executor is None

    asyncio.run(run())


def test_generate_module_is_not_reused_across_cache_directories(fake_mlx, tmp_path):
    other = tmp_path / "other"
    write_fake_mlx_cache(other)
    (other / "yue2_model.py").write_text("def load_model(path):\n    return 'other'\n")
    first = MlxYue2Engine(model_dir=fake_mlx.cache_dir)
    first.load()
    second = MlxYue2Engine(model_dir=other)
    second.load()
    assert first._pipe[0].model == "fake-model" and second._pipe[0].model == "other"


def test_a_broken_generate_module_fails_startup_and_leaves_no_trace(fake_mlx):
    (fake_mlx.cache_dir / "generate.py").write_text("raise ImportError('boom')\n")
    with pytest.raises(ImportError, match="boom"):
        MlxYue2Engine(model_dir=fake_mlx.cache_dir).load()
    assert "_openmusic_yue2_mlx_generate" not in sys.modules
    assert sys.path == fake_mlx.sys_path


def test_download_without_huggingface_hub_is_actionable(fake_mlx, monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "huggingface_hub", None)
    with pytest.raises(RuntimeError, match="huggingface_hub"):
        MlxYue2Engine(model_dir=tmp_path / "empty").load()


def test_unloaded_engine_is_503(fake_mlx):
    engine = MlxYue2Engine(model_dir=fake_mlx.cache_dir)
    with pytest.raises(EngineError) as exc:
        asyncio.run(engine.plan(PlanRequest(style="s", lyrics="l")))
    assert exc.value.status_code == 503


# ---------------------------------------------------------------- HTTP: health / plan


def test_mlx_health(fake_mlx):
    _, client = mlx_client(fake_mlx)
    with client as c:
        r = c.get("/health")
    assert r.status_code == 200
    assert r.json() == {
        "status": "ok",
        "mode": "mlx",
        "model_id": "ahmadw/YuE2-3B-MLX:8bit",
        "vae_id": "m-a-p/YuE2-Vae",
        "cuda_available": False,
    }


@pytest.mark.parametrize(
    ("cot", "abc", "chords", "tokens"),
    [("full", MLX_ABC_FULL, ["C", "G"], 1), ("melody", MLX_ABC_MELODY, [], 1), ("off", "", [], 0)],
)
def test_mlx_plan(fake_mlx, cot, abc, chords, tokens):
    engine, client = mlx_client(fake_mlx)
    with client as c:
        r = c.post("/plan", json=plan_body(cot=cot, seed=7))
        assert r.status_code == 200
        assert r.json() == {"abc_score": abc, "chords": chords, "bpm": 88 if tokens else 100}
        calls = mlx_calls(engine, "tokens")
        assert len(calls) == tokens
        assert not mlx_calls(engine, "pipe")  # planning never runs the audio stages
        if tokens:
            call = calls[0]
            assert call["prefix"] == [STYLE, LYRICS, cot]
            assert (call["seed"], call["phase"]) == (7, "abc")
            assert call["sampling"] is engine._pipe[0].abc_sampling
            assert call["model"] == "fake-model"
        assert bool(fake_mlx.clears) == bool(tokens)  # cache released after real planning


# ---------------------------------------------------------------- HTTP: generate


def flac_info(b64):
    data, rate = sf.read(io.BytesIO(base64.b64decode(b64)), dtype="float32")
    return data, rate, sf.info(io.BytesIO(base64.b64decode(b64)))


@pytest.mark.parametrize(
    ("cot", "abc", "chords", "bpm"),
    [("full", MLX_ABC_FULL, ["C", "G"], 88), ("melody", MLX_ABC_MELODY, [], 88),
     ("off", "", [], 100)],
)  # fmt: skip
def test_mlx_generate_returns_compact_flac(fake_mlx, cot, abc, chords, bpm):
    engine, client = mlx_client(fake_mlx)
    with client as c:
        r = c.post("/generate", json=gen_body(cot=cot, seed=11, cfg_scale=1.5))
        assert r.status_code == 200, r.text
        data = r.json()
        call = mlx_calls(engine, "pipe")[-1]
    assert (data["abc_score"], data["chords"], data["bpm"]) == (abc, chords, bpm)
    assert data["job_id"] == "job_1" and data["audio_format"] == "flac"
    assert data["sample_rate"] == 48000 and data["duration_secs"] == pytest.approx(2.0)
    samples, rate, info = flac_info(data["audio_base64"])
    assert rate == 48000 and samples.shape == (96_000, 2)
    assert info.format == "FLAC" and info.subtype == "PCM_16"
    assert abs(samples).max() <= 1.0  # the pipeline's >1.0 peaks were clipped, not wrapped
    assert (call["style"], call["lyrics"], call["cot"], call["seed"]) == (STYLE, LYRICS, cot, 11)
    assert call["abc"] is None and call["cfg_scale"] == 1.5
    assert call["semantic_sampling"] is None and call["steps"] is None
    assert fake_mlx.clears


def test_mlx_generate_with_supplied_abc_score(fake_mlx):
    abc = 'X:1\nQ:1/4=120\nK:D\n"D"D2 "A"A2 |]\n'
    engine, client = mlx_client(fake_mlx)
    with client as c:
        data = c.post("/generate", json=gen_body(cot="melody", abc_score=abc)).json()
        assert mlx_calls(engine, "pipe")[-1]["abc"] == abc
    assert data["abc_score"] == abc and data["chords"] == ["D", "A"] and data["bpm"] == 120


def test_mlx_generate_rejects_abc_with_cot_off(fake_mlx):
    _, client = mlx_client(fake_mlx)
    with client as c:
        body = gen_body(cot="off", abc_score="X:1\nK:C\nC|]")
        assert c.post("/generate", json=body).status_code == 422


def test_mlx_max_semantic_tokens_caps_the_song_and_steps_are_forwarded(fake_mlx):
    engine, client = mlx_client(fake_mlx, max_semantic_tokens=30, steps=16)
    with client as c:
        data = c.post("/generate", json=gen_body()).json()
        call = mlx_calls(engine, "pipe")[-1]
    sampling = call["semantic_sampling"]
    assert (sampling.max_tokens, sampling.min_tokens) == (30, 30)  # min is clamped to the cap
    assert sampling.temperature == 1.0  # everything else is inherited
    assert call["steps"] == 16
    assert data["duration_secs"] == pytest.approx(30 * 1920 / 48000)
    assert flac_info(data["audio_base64"])[0].shape == (57_600, 2)


def test_mlx_generate_without_soundfile_falls_back_to_16_bit_wav(fake_mlx, monkeypatch):
    monkeypatch.setitem(sys.modules, "soundfile", None)
    _, client = mlx_client(fake_mlx)
    with client as c:
        data = c.post("/generate", json=gen_body()).json()
    assert data["audio_format"] == "wav" and data["sample_rate"] == 48000
    with decode_wav(data["audio_base64"]) as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate()) == (2, 2, 48000)
        assert w.getnframes() == 96_000
    assert data["duration_secs"] == pytest.approx(2.0)


def test_mlx_audio_beyond_the_transport_limit_is_refused(fake_mlx, monkeypatch):
    monkeypatch.setattr(engine_module, "MAX_RESPONSE_AUDIO_BYTES", 1000)
    _, client = mlx_client(fake_mlx)
    with client as c:
        r = c.post("/generate", json=gen_body())
    assert r.status_code == 500 and "transport limit" in r.json()["detail"]


def test_mlx_five_minute_song_fits_in_a_small_flac():
    import numpy as np

    rate, seconds = 48_000, 300
    rng = np.random.default_rng(0)
    t = np.arange(rate * seconds, dtype="float32") / rate
    mono = 0.2 * np.sin(2 * np.pi * 220 * t) + 0.02 * rng.standard_normal(t.size).astype("float32")
    stereo = np.stack([mono, mono], axis=1).astype("float32")
    data, fmt = MlxYue2Engine._encode_audio(None, stereo)
    assert fmt == "flac" and data[:4] == b"fLaC"
    assert len(data) < 40 * 1024 * 1024  # vs ~58 MB of 16-bit PCM WAV


def test_mlx_empty_audio_is_a_500(fake_mlx):
    engine, client = mlx_client(fake_mlx)
    with client as c:
        gen = engine._pipe[1]
        original = gen.Yue2Pipeline.__call__

        def empty(self, *a, **k):
            audio, info = original(self, *a, **k)
            return audio[:0], info

        gen.Yue2Pipeline.__call__ = empty
        r = c.post("/generate", json=gen_body())
    assert r.status_code == 500 and "no audio" in r.json()["detail"]


def test_mlx_cover_transcribe_is_501_with_guidance(fake_mlx):
    _, client = mlx_client(fake_mlx)
    with client as c:
        r = c.post("/cover/transcribe", json={"audio_base64": wav_b64(), "filename": "a.wav"})
    assert r.status_code == 501
    assert "not yet wired for --mode mlx" in r.json()["detail"]
    assert "SheetSage2" in r.json()["detail"]


# ---------------------------------------------------------------- threading / errors


def test_mlx_runs_load_and_inference_on_one_dedicated_thread(fake_mlx):
    # MLX streams are thread-local: arrays created by load() must be evaluated on that thread.
    engine, client = mlx_client(fake_mlx)
    with client as c:
        assert c.post("/plan", json=plan_body()).status_code == 200
        assert c.post("/generate", json=gen_body()).status_code == 200
        assert c.post("/generate", json=gen_body(cot="off")).status_code == 200
        threads = set(engine._pipe[1].THREADS) | set(fake_mlx.clears)
    assert len(threads) == 1
    assert threads != {threading.get_ident()}


def test_mlx_engine_can_restart_after_shutdown(fake_mlx):
    engine, client = mlx_client(fake_mlx)
    for _ in range(2):
        with client as c:
            assert c.post("/plan", json=plan_body()).status_code == 200


def test_mlx_out_of_memory_maps_to_503_and_frees_the_cache(fake_mlx, caplog):
    engine, client = mlx_client(fake_mlx)
    with client as c:
        gen = engine._pipe[1]

        def oom(*a, **k):
            raise RuntimeError("[metal::malloc] Attempting to allocate 40 GB: out of memory")

        gen.generate_tokens = oom
        r = c.post("/plan", json=plan_body())
        clears_after_oom = len(fake_mlx.clears)
    assert r.status_code == 503 and r.json()["detail"] == "Metal out of memory; retry later"
    assert clears_after_oom >= 1


def test_mlx_other_errors_are_sanitized_500s(fake_mlx):
    engine, client = mlx_client(fake_mlx)
    secret = "/Users/someone/private/model.safetensors"
    with client as c:
        def boom(*a, **k):
            raise FileNotFoundError(secret)

        engine._pipe[1].generate_tokens = boom
        r = c.post("/plan", json=plan_body())
    assert r.status_code == 500 and secret not in r.text


# ---------------------------------------------------------------- CLI


def test_cli_mlx_defaults(monkeypatch):
    from openmusic_yue2_worker.__main__ import build_parser

    for name in ("YUE2_WORKER_MODE", "YUE2_MLX_REPO", "YUE2_MLX_VARIANT", "YUE2_MLX_REVISION",
                 "YUE2_MLX_MODEL_DIR", "YUE2_MLX_STEPS", "YUE2_MLX_MAX_TOKENS"):  # fmt: skip
        monkeypatch.delenv(name, raising=False)
    args = build_parser().parse_args(["--mode", "mlx"])
    assert args.mode == "mlx"
    assert (args.mlx_repo, args.mlx_variant) == ("ahmadw/YuE2-3B-MLX", "8bit")
    assert args.mlx_revision == "fe0a9050fd658257b486b880422d8872ee1f81e3"
    assert (args.mlx_model_dir, args.mlx_steps, args.mlx_max_tokens) == (None, None, None)


def test_cli_mlx_environment(monkeypatch):
    from openmusic_yue2_worker.__main__ import build_parser

    monkeypatch.setenv("YUE2_WORKER_MODE", "mlx")
    monkeypatch.setenv("YUE2_MLX_REPO", "me/mlx")
    monkeypatch.setenv("YUE2_MLX_VARIANT", "4bit")
    monkeypatch.setenv("YUE2_MLX_REVISION", "deadbeef")
    monkeypatch.setenv("YUE2_MLX_MODEL_DIR", "/models/yue2")
    monkeypatch.setenv("YUE2_MLX_STEPS", "16")
    monkeypatch.setenv("YUE2_MLX_MAX_TOKENS", "1500")
    args = build_parser().parse_args([])
    assert args.mode == "mlx" and args.mlx_repo == "me/mlx" and args.mlx_variant == "4bit"
    assert (args.mlx_revision, args.mlx_model_dir) == ("deadbeef", "/models/yue2")
    assert (args.mlx_steps, args.mlx_max_tokens) == (16, 1500)
    flags = ["--mlx-variant", "bf16", "--mlx-steps", "8", "--mlx-max-tokens", "400"]
    over = build_parser().parse_args(flags)  # flags beat the environment
    assert (over.mlx_variant, over.mlx_steps, over.mlx_max_tokens) == ("bf16", 8, 400)


@pytest.mark.parametrize(
    ("argv", "env"),
    [
        (["--mlx-variant", "16bit"], {}),
        ([], {"YUE2_MLX_VARIANT": "16bit"}),  # env defaults bypass argparse `choices`
        (["--mlx-steps", "0"], {}),
        (["--mlx-steps", "129"], {}),
        (["--mlx-max-tokens", "24"], {}),
        ([], {"YUE2_MLX_MAX_TOKENS": "9001"}),
        ([], {"YUE2_MLX_STEPS": "many"}),
        ([], {"YUE2_WORKER_MODE": "tpu"}),
    ],
)
def test_cli_rejects_bad_mlx_settings_before_starting(monkeypatch, argv, env):
    from openmusic_yue2_worker.__main__ import main

    for name, value in env.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(SystemExit) as exc:
        main(["--mode", "mlx", *argv] if "YUE2_WORKER_MODE" not in env else argv)
    assert exc.value.code == 2


def test_cli_main_passes_mlx_settings_to_create_app(monkeypatch):
    import uvicorn

    from openmusic_yue2_worker.__main__ import main

    seen: dict[str, object] = {}

    def fake_create_app(mode, model_id, vae_id, **kw):
        seen.update(mode=mode, **kw)
        return "app"

    monkeypatch.setattr(app_module, "create_app", fake_create_app)
    monkeypatch.setattr(uvicorn, "run", lambda app, **kw: seen.update(app=app, **kw))
    argv = ["--mode", "mlx", "--mlx-variant", "4bit", "--mlx-repo", "me/mlx",
            "--mlx-revision", "abc", "--mlx-model-dir", "/m", "--mlx-steps", "12",
            "--mlx-max-tokens", "900", "--port", "9"]  # fmt: skip
    assert main(argv) == 0
    assert seen["mode"] == "mlx" and seen["app"] == "app" and seen["port"] == 9
    assert (seen["mlx_repo"], seen["mlx_variant"]) == ("me/mlx", "4bit")
    assert seen["mlx_revision"] == "abc"
    assert (seen["mlx_model_dir"], seen["mlx_steps"], seen["mlx_max_tokens"]) == ("/m", 12, 900)


def test_create_app_mlx_builds_without_loading_anything():
    # Construction must not import mlx or touch the network; loading happens at startup.
    app = create_app("mlx", mlx_variant="bf16", allowed_hosts=["testserver"])
    assert app.title == "OpenMusic YuE2 Worker"
