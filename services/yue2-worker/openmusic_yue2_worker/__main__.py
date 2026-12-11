"""CLI: ``python -m openmusic_yue2_worker --host 127.0.0.1 --port 8790 --mode mock``."""

from __future__ import annotations

import argparse
import os
import sys

from .schemas import (
    DEFAULT_MLX_REPO,
    DEFAULT_MLX_REVISION,
    DEFAULT_MLX_VARIANT,
    DEFAULT_MODEL_ID,
    DEFAULT_SHEETSAGE_ID,
    DEFAULT_VAE_ID,
)

MODES = ("mock", "cuda", "mlx")
MLX_VARIANTS = ("8bit", "4bit", "bf16")


def _env(name: str) -> str | None:
    """Env value or None. argparse applies ``type=int`` to string defaults, so bad input errors."""
    return os.environ.get(name, "").strip() or None


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="openmusic_yue2_worker", description=__doc__)
    p.add_argument("--host", default="127.0.0.1", help="bind address (default: 127.0.0.1)")
    p.add_argument("--port", type=int, default=8790, help="bind port (default: 8790)")
    p.add_argument(
        "--mode",
        choices=MODES,
        default=os.environ.get("YUE2_WORKER_MODE", "mock"),
        help="'mock' (no GPU), 'cuda' (real YuE2-3B on NVIDIA) or 'mlx' (quantized YuE2-3B on "
        "Apple Silicon); default: $YUE2_WORKER_MODE or mock",
    )
    p.add_argument("--mock", action="store_true", help="alias for --mode mock")
    p.add_argument("--model-id", default=DEFAULT_MODEL_ID)
    p.add_argument("--vae-id", default=DEFAULT_VAE_ID)
    p.add_argument(
        "--sheetsage-id",
        default=os.environ.get("YUE2_SHEETSAGE_ID", DEFAULT_SHEETSAGE_ID),
        help="Hugging Face repo for /cover/transcribe "
        "(default: $YUE2_SHEETSAGE_ID or m-a-p/SheetSage2)",
    )
    p.add_argument(
        "--sheetsage-revision",
        default=os.environ.get("YUE2_SHEETSAGE_REVISION"),
        help="pin the SheetSage2 revision (its remote code is executed); default: "
        "$YUE2_SHEETSAGE_REVISION or the repo's latest",
    )
    p.add_argument(
        "--mlx-repo",
        default=os.environ.get("YUE2_MLX_REPO", DEFAULT_MLX_REPO),
        help="--mode mlx: Hugging Face repo with the MLX weights and generate.py "
        "(default: $YUE2_MLX_REPO or ahmadw/YuE2-3B-MLX)",
    )
    p.add_argument(
        "--mlx-variant",
        choices=MLX_VARIANTS,
        default=os.environ.get("YUE2_MLX_VARIANT", DEFAULT_MLX_VARIANT),
        help="--mode mlx: 8bit (4.2 GB), 4bit (3.4 GB) or bf16 (7.0 GB); "
        "default: $YUE2_MLX_VARIANT or 8bit",
    )
    p.add_argument(
        "--mlx-revision",
        default=os.environ.get("YUE2_MLX_REVISION", DEFAULT_MLX_REVISION),
        help="--mode mlx: pinned repo revision (its generate.py is executed); "
        "default: $YUE2_MLX_REVISION or the pinned commit",
    )
    p.add_argument(
        "--mlx-model-dir",
        default=os.environ.get("YUE2_MLX_MODEL_DIR"),
        help="--mode mlx: local copy of the repo (downloaded here when incomplete); "
        "default: $YUE2_MLX_MODEL_DIR or ~/.cache/openmusic/YuE2-3B-MLX",
    )
    p.add_argument(
        "--mlx-steps",
        type=int,
        default=_env("YUE2_MLX_STEPS"),
        help="--mode mlx: flow-matching steps, 1-128 (default: $YUE2_MLX_STEPS or the model's own)",
    )
    p.add_argument(
        "--mlx-max-tokens",
        type=int,
        default=_env("YUE2_MLX_MAX_TOKENS"),
        help="--mode mlx: cap song length in codec frames (40 ms each), 25-9000 "
        "(default: $YUE2_MLX_MAX_TOKENS or the model's own, 9000)",
    )
    p.add_argument(
        "--allowed-host",
        action="append",
        default=[],
        metavar="HOST",
        help="extra Host header value to accept besides localhost, 127.0.0.1 and [::1] "
        "(repeatable; also $YUE2_ALLOWED_HOSTS, comma separated). "
        "The bind host is always accepted.",
    )
    return p


def allowed_hosts(args: argparse.Namespace) -> list[str]:
    """Bind host + --allowed-host + $YUE2_ALLOWED_HOSTS, for the DNS-rebinding Host check."""
    env = [h for h in os.environ.get("YUE2_ALLOWED_HOSTS", "").split(",") if h.strip()]
    return [args.host, *args.allowed_host, *env]


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    mode = "mock" if args.mock else args.mode
    if mode not in MODES:
        parser.error(f"invalid mode {mode!r} (from YUE2_WORKER_MODE?); expected one of {MODES}")
    if args.mlx_variant not in MLX_VARIANTS:  # argparse does not check env-supplied defaults
        parser.error(
            f"invalid MLX variant {args.mlx_variant!r} (from YUE2_MLX_VARIANT?); "
            f"expected one of {MLX_VARIANTS}"
        )
    for flag, value, low, high in (
        ("--mlx-steps", args.mlx_steps, 1, 128),
        ("--mlx-max-tokens", args.mlx_max_tokens, 25, 9000),
    ):
        if value is not None and not low <= value <= high:
            parser.error(f"{flag} must be between {low} and {high}, got {value}")

    import uvicorn  # noqa: PLC0415

    from .app import create_app  # noqa: PLC0415

    uvicorn.run(
        create_app(
            mode,
            args.model_id,
            args.vae_id,
            allowed_hosts=allowed_hosts(args),
            sheetsage_id=args.sheetsage_id,
            sheetsage_revision=args.sheetsage_revision,
            mlx_repo=args.mlx_repo,
            mlx_variant=args.mlx_variant,
            mlx_revision=args.mlx_revision,
            mlx_model_dir=args.mlx_model_dir,
            mlx_steps=args.mlx_steps,
            mlx_max_tokens=args.mlx_max_tokens,
        ),
        host=args.host,
        port=args.port,
        log_level="info",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
