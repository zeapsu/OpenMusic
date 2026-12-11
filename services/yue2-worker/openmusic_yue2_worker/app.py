"""FastAPI application factory for the YuE2 worker."""

from __future__ import annotations

import ipaddress
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .engine import EngineError, Yue2Engine, build_engine
from .schemas import (
    DEFAULT_MLX_REPO,
    DEFAULT_MLX_REVISION,
    DEFAULT_MLX_VARIANT,
    DEFAULT_MODEL_ID,
    DEFAULT_SHEETSAGE_ID,
    DEFAULT_VAE_ID,
    GenerateRequest,
    GenerateResponse,
    HealthResponse,
    PlanRequest,
    PlanResponse,
    TranscribeRequest,
    TranscribeResponse,
)

# 25 MiB of audio is ~34.9 MB of base64; leave headroom for the JSON envelope.
MAX_BODY_BYTES = 36 * 1024 * 1024

# Hosts that are always accepted (loopback). Anything else must be configured explicitly.
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


# ------------------------------------------------------------------ Host validation


def _canonical_host(host: str) -> str | None:
    host = host.strip().lower().rstrip(".")
    if not host:
        return None
    try:
        return str(ipaddress.ip_address(host))  # 0:0:0:0:0:0:0:1 -> ::1
    except ValueError:
        return host


def _valid_port(port: str) -> bool:
    return port.isascii() and port.isdigit() and 0 < int(port) <= 65535


def parse_host_header(value: str) -> str | None:
    """Hostname from a ``Host`` header (``name``, ``name:port``, ``[v6]``, ``[v6]:port``).

    Returns the canonical host without brackets or port, or None when malformed.
    """
    value = value.strip().lower()
    if not value or any(c in value for c in "/\\@?# \t"):
        return None
    if value.startswith("["):
        end = value.find("]")
        if end == -1:
            return None
        host, rest = value[1:end], value[end + 1 :]
        if ":" not in host:  # brackets are only for IPv6 literals
            return None
        if rest and not (rest.startswith(":") and _valid_port(rest[1:])):
            return None
    else:
        host, sep, port = value.partition(":")
        if sep and not _valid_port(port):  # also rejects unbracketed IPv6 and ``a:b:c``
            return None
    return _canonical_host(host)


def normalize_allowed_host(entry: str) -> str:
    """Canonical form of a configured allowed host (``name``, ``name:port``, ``::1``, ``[::1]``)."""
    text = entry.strip().lower()
    if text.count(":") > 1 and not text.startswith("["):
        host: str | None = _canonical_host(text)  # bare IPv6 literal
    else:
        host = parse_host_header(text)
    if not host:
        raise ValueError(f"invalid allowed host {entry!r}")
    return host


class HostValidationMiddleware:
    """Reject requests whose ``Host`` is not an allowed name (DNS-rebinding protection).

    A browser tricked into resolving ``evil.example`` to 127.0.0.1 still sends
    ``Host: evil.example``, so refusing foreign Host values stops it reading responses.
    """

    def __init__(self, app: ASGIApp, allowed_hosts: Iterable[str] = ()) -> None:
        self.app = app
        self.allowed = LOOPBACK_HOSTS | {normalize_allowed_host(h) for h in allowed_hosts}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or self._host_ok(scope):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        response = JSONResponse({"detail": "invalid host header"}, status_code=400)
        await response(scope, receive, send)

    def _host_ok(self, scope: Scope) -> bool:
        values = [v for k, v in scope.get("headers", []) if k == b"host"]
        if len(values) != 1:  # missing or duplicated Host is never legitimate
            return False
        try:
            host = parse_host_header(values[0].decode("latin-1"))
        except UnicodeError:
            return False
        return host in self.allowed


# ------------------------------------------------------------------ body size limit


class BodyLimitMiddleware:
    """Cap request bodies by counting the bytes actually received, not just Content-Length.

    Content-Length can be absent (chunked transfer encoding) or a lie, so the ASGI ``receive``
    channel is wrapped and the handler's read fails with 413 as soon as the running total
    passes the limit. At most ``MAX_BODY_BYTES`` are ever buffered.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = MAX_BODY_BYTES  # looked up per request so tests can lower it
        declared = dict(scope.get("headers", [])).get(b"content-length", b"")
        if declared.isdigit() and int(declared) > limit:
            response = JSONResponse({"detail": "request body too large"}, status_code=413)
            await response(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # FastAPI re-raises HTTPException from body parsing, so this surfaces as 413.
                    raise HTTPException(status_code=413, detail="request body too large")
            return message

        await self.app(scope, limited_receive, send)


# ------------------------------------------------------------------ app


def create_app(
    mode: str = "mock",
    model_id: str = DEFAULT_MODEL_ID,
    vae_id: str = DEFAULT_VAE_ID,
    *,
    engine: Yue2Engine | None = None,
    allowed_hosts: Iterable[str] = (),
    sheetsage_id: str = DEFAULT_SHEETSAGE_ID,
    sheetsage_revision: str | None = None,
    mlx_repo: str = DEFAULT_MLX_REPO,
    mlx_variant: str = DEFAULT_MLX_VARIANT,
    mlx_revision: str = DEFAULT_MLX_REVISION,
    mlx_model_dir: str | Path | None = None,
    mlx_steps: int | None = None,
    mlx_max_tokens: int | None = None,
) -> FastAPI:
    """Build the worker app.

    ``allowed_hosts`` extends the always-allowed loopback names (``localhost``, ``127.0.0.1``,
    ``[::1]``) for the ``Host`` header check, e.g. the bind host or a container service name.
    """
    engine = engine or build_engine(
        mode,
        model_id,
        vae_id,
        sheetsage_id=sheetsage_id,
        sheetsage_revision=sheetsage_revision,
        mlx_repo=mlx_repo,
        mlx_variant=mlx_variant,
        mlx_revision=mlx_revision,
        mlx_model_dir=mlx_model_dir,
        mlx_steps=mlx_steps,
        mlx_max_tokens=mlx_max_tokens,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        await engine.startup()
        try:
            yield
        finally:
            await engine.shutdown()

    app = FastAPI(title="OpenMusic YuE2 Worker", version="0.1.0", lifespan=lifespan)
    # Last added = outermost: the Host check runs before anything reads the body.
    app.add_middleware(BodyLimitMiddleware)
    # Normalised here (not lazily in the middleware) so a bad entry fails at startup.
    hosts = tuple(normalize_allowed_host(h) for h in allowed_hosts)
    app.add_middleware(HostValidationMiddleware, allowed_hosts=hosts)

    @app.exception_handler(EngineError)
    async def engine_error_handler(_: Request, exc: EngineError) -> JSONResponse:
        return JSONResponse({"detail": exc.message}, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
        # FastAPI's default echoes each error's `input`, i.e. the whole offending value (up to
        # ~35 MB of base64). Keep only the stable, small fields clients match on.
        detail = [
            {"type": err.get("type"), "loc": list(err.get("loc", ())), "msg": err.get("msg")}
            for err in exc.errors()
        ]
        return JSONResponse({"detail": detail}, status_code=422)

    @app.get("/health", response_model=HealthResponse)
    async def health() -> HealthResponse:
        return HealthResponse(
            mode=engine.mode,  # type: ignore[arg-type]
            model_id=engine.model_id,
            vae_id=engine.vae_id,
            cuda_available=engine.cuda_available(),
        )

    @app.post("/plan", response_model=PlanResponse)
    async def plan(req: PlanRequest, request: Request) -> PlanResponse:
        return await engine.plan(req, request.is_disconnected)

    @app.post("/generate", response_model=GenerateResponse)
    async def generate(req: GenerateRequest, request: Request) -> GenerateResponse:
        return await engine.generate(req, request.is_disconnected)

    @app.post("/cover/transcribe", response_model=TranscribeResponse)
    async def cover_transcribe(req: TranscribeRequest, request: Request) -> TranscribeResponse:
        return await engine.transcribe(req.audio_base64, req.filename, request.is_disconnected)

    return app
