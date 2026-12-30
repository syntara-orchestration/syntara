#!/usr/bin/env python3
"""Check that the local oasdiff gate configuration matches the shared check.

The local breaking-change gate (``check-breaking-changes.py``) must classify
changes the same way as the shared ansible/actions
``oasdiff-detect-breaking-changes.yml`` workflow, which this repository consumes
through the ``api-contract-stable`` tag. That tag can move without a pull
request here, so this script fetches the shared workflow at the tag, extracts
its ``--fail-on`` level and inline severity overrides, and compares them with
``OASDIFF_FAIL_ON`` and ``OASDIFF_SEVERITY_LEVELS`` in the local script.

Usage:
    ./check-oasdiff-config-sync.py
    ./check-oasdiff-config-sync.py --source path/to/oasdiff-detect-breaking-changes.yml

Exit codes:
    0 - Local and shared configuration match
    1 - Configuration has drifted
    2 - The shared workflow could not be fetched or parsed
"""

from __future__ import annotations

import argparse
import importlib
import re
import sys
import urllib.request
from pathlib import Path

DEFAULT_SOURCE = (
    "https://raw.githubusercontent.com/ansible/actions/api-contract-stable/"
    ".github/workflows/oasdiff-detect-breaking-changes.yml"
)

_FAIL_ON_RE = re.compile(r"--fail-on\s+([A-Za-z]+)")
_HEREDOC_START_RE = re.compile(r"cat\s*>\s*\S*oasdiff-severity-levels\.txt\s*<<\s*'?EOF'?")


class SharedConfigError(Exception):
    """The shared workflow does not contain the expected oasdiff configuration."""


def parse_shared_config(workflow_text: str) -> tuple[str, list[str]]:
    """Extract the fail-on level and severity override lines from the shared workflow."""
    fail_on = _FAIL_ON_RE.search(workflow_text)
    if fail_on is None:
        msg = "no '--fail-on <LEVEL>' argument found in the shared workflow"
        raise SharedConfigError(msg)

    levels: list[str] | None = None
    for line in workflow_text.splitlines():
        stripped = line.strip()
        if levels is None:
            if _HEREDOC_START_RE.search(stripped):
                levels = []
            continue
        if stripped == "EOF":
            break
        if stripped:
            levels.append(stripped)
    else:
        if levels is not None:
            msg = "unterminated severity-levels heredoc in the shared workflow"
            raise SharedConfigError(msg)

    if levels is None:
        msg = "no inline oasdiff-severity-levels.txt heredoc found in the shared workflow"
        raise SharedConfigError(msg)
    return fail_on.group(1).upper(), levels


def local_config() -> tuple[str, list[str]]:
    """Return the fail-on level and severity override lines used by the local gate."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    check_breaking = importlib.import_module("check-breaking-changes")
    levels = [line.strip() for line in check_breaking.OASDIFF_SEVERITY_LEVELS.splitlines() if line.strip()]
    return check_breaking.OASDIFF_FAIL_ON.upper(), levels


def compare(local: tuple[str, list[str]], shared: tuple[str, list[str]]) -> list[str]:
    """Return human-readable differences between local and shared configuration."""
    problems = []
    if local[0] != shared[0]:
        problems.append(f"fail-on level differs: local {local[0]!r}, shared {shared[0]!r}")
    if sorted(local[1]) != sorted(shared[1]):
        missing = sorted(set(shared[1]) - set(local[1]))
        extra = sorted(set(local[1]) - set(shared[1]))
        if missing:
            problems.append(f"severity overrides missing locally: {missing}")
        if extra:
            problems.append(f"severity overrides only in local copy: {extra}")
    return problems


def read_source(source: str) -> str:
    """Read the shared workflow from a URL or a local file path."""
    if source.startswith("https://"):
        with urllib.request.urlopen(source, timeout=30) as response:  # noqa: S310 - fixed https URL
            return response.read().decode("utf-8")
    return Path(source).read_text(encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    """Compare local and shared oasdiff configuration and report drift."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--source",
        default=DEFAULT_SOURCE,
        help="URL or path of the shared oasdiff-detect-breaking-changes.yml (default: the api-contract-stable tag)",
    )
    args = parser.parse_args(argv)

    try:
        shared = parse_shared_config(read_source(args.source))
    except (OSError, SharedConfigError) as exc:
        print(f"ERROR: could not read shared oasdiff configuration from {args.source}: {exc}", file=sys.stderr)
        return 2

    local = local_config()
    problems = compare(local, shared)
    if problems:
        print("oasdiff configuration drift between the local gate and the shared check:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        print(
            "Update OASDIFF_FAIL_ON / OASDIFF_SEVERITY_LEVELS in "
            "backend/scripts/openapi/check-breaking-changes.py to match the shared workflow.",
            file=sys.stderr,
        )
        return 1

    print(f"Local oasdiff configuration matches the shared check (fail-on {local[0]}, {len(local[1])} overrides).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
