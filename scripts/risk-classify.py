#!/usr/bin/env python3
"""Risk-tier classifier for OpenMusic PRs (Layer 5 of REVIEW.md).

Usage:
    python3 scripts/risk-classify.py [--json] <file1> <file2> ...
    git -c core.quotePath=false diff -z --no-renames --name-only BASE HEAD | \
        python3 scripts/risk-classify.py --stdin --nul [--json]
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import sys
from dataclasses import dataclass

HIGH_RISK_PATTERNS = (
    ".github/workflows/*",
    ".github/workflows/**",
    ".github/actions/*",
    ".github/actions/**",
    ".github/CODEOWNERS",
    "apps/desktop/electron/*",
    "apps/desktop/electron/**",
    "apps/desktop/vite.config.ts",
    "crates/openmusic-server/src/storage*",
    "crates/openmusic-server/src/engine*",
    "crates/openmusic-server/src/config*",
    "crates/openmusic-server/src/http*",
    "scripts/*",
    "scripts/**",
)

MEDIUM_RISK_PATTERNS = (
    "Cargo.toml",
    "Cargo.lock",
    "crates/*",
    "crates/**",
    "services/yue2-worker/*",
    "services/yue2-worker/**",
    "apps/desktop/*",
    "apps/desktop/**",
)

LOW_RISK_PATTERNS = (
    "docs/*",
    "docs/**",
    "assets/*",
    "assets/**",
    "*.md",
    ".gitignore",
)


@dataclass(frozen=True)
class Classification:
    tier: str
    human_approvals_required: int
    high_risk_files: list[str]
    medium_risk_files: list[str]
    low_risk_files: list[str]
    unmatched_files: list[str]


def _normalize_path(raw: str) -> str:
    normalized = raw.strip()
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized.lstrip("/")


def _matches_any(path: str, patterns: tuple[str, ...]) -> bool:
    normalized = _normalize_path(path)
    for pattern in patterns:
        if fnmatch.fnmatch(normalized, pattern):
            return True
        if pattern.endswith("/**"):
            prefix = pattern[:-3].rstrip("/") + "/"
            if normalized.startswith(prefix):
                return True
    return False


def classify_paths(paths: list[str]) -> Classification:
    high: list[str] = []
    medium: list[str] = []
    low: list[str] = []
    unmatched: list[str] = []

    for raw in paths:
        path = _normalize_path(raw)
        if not path:
            continue
        if _matches_any(path, HIGH_RISK_PATTERNS):
            high.append(path)
        elif _matches_any(path, MEDIUM_RISK_PATTERNS):
            medium.append(path)
        elif _matches_any(path, LOW_RISK_PATTERNS):
            low.append(path)
        else:
            unmatched.append(path)

    # Fail-closed: unknown files default to medium risk.
    if high:
        tier = "high"
        approvals = 2
    elif medium or unmatched:
        tier = "medium"
        approvals = 1
    else:
        tier = "low"
        approvals = 0

    return Classification(
        tier=tier,
        human_approvals_required=approvals,
        high_risk_files=sorted(high),
        medium_risk_files=sorted(medium),
        low_risk_files=sorted(low),
        unmatched_files=sorted(unmatched),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Classify changed files into OpenMusic risk tiers.")
    parser.add_argument("files", nargs="*", help="Changed file paths relative to repo root")
    parser.add_argument("--stdin", action="store_true", help="Read file paths from stdin")
    parser.add_argument(
        "--nul",
        "-z",
        action="store_true",
        help="Split stdin paths on NUL bytes (for `git diff -z --no-renames --name-only`)",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output")
    args = parser.parse_args(argv)

    paths = list(args.files)
    if args.stdin:
        if args.nul:
            raw = sys.stdin.buffer.read().decode("utf-8", errors="surrogateescape")
            paths.extend(part for part in raw.split("\0") if part)
        else:
            paths.extend(line.strip() for line in sys.stdin if line.strip())

    result = classify_paths(paths)
    if args.as_json:
        print(
            json.dumps(
                {
                    "tier": result.tier,
                    "human_approvals_required": result.human_approvals_required,
                    "high_risk_files": result.high_risk_files,
                    "medium_risk_files": result.medium_risk_files,
                    "low_risk_files": result.low_risk_files,
                    "unmatched_files": result.unmatched_files,
                },
                indent=2,
            )
        )
    else:
        print(f"Risk tier: {result.tier.upper()} (human approvals required: {result.human_approvals_required})")
        if result.high_risk_files:
            print("  High-risk files:", ", ".join(result.high_risk_files))
        if result.medium_risk_files:
            print("  Medium-risk files:", ", ".join(result.medium_risk_files))
        if result.unmatched_files:
            print("  Unclassified (treated as medium):", ", ".join(result.unmatched_files))
        if result.low_risk_files:
            print("  Low-risk files:", ", ".join(result.low_risk_files))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
