#!/usr/bin/env python3
"""Verify a breaking-change override was authorized for the gated head SHA.

The guard finisher (``breaking-change-label-guard.yml``) runs from the default
branch in the base-repo context and records a ``Breaking Change Label Authority``
check on the head SHA present when it runs. The merge gate runs from PR-derived
code and holds no secret, so it accepts the override only when that check
succeeded for the SHA it is gating. This keeps the membership decision out of
PR-controlled code and works for fork PRs and merge-queue runs.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from urllib.parse import quote

LABEL = "breaking-change-approved"
CHECK_NAME = "Breaking Change Label Authority"
MERGE_GROUP_PR_REF_PATTERN = re.compile(r"(?:^|/)pr-(\d+)-[^/]+$")


def run_gh_api(command: list[str]) -> subprocess.CompletedProcess[str]:
    """Run a read-only gh API command."""
    return subprocess.run(  # noqa: S603 - executable is fixed and arguments are passed as a list
        command, capture_output=True, text=True, check=False
    )


def gh_json(path: str) -> object:
    """Fetch and decode a gh API response, raising on failure or bad JSON."""
    result = run_gh_api(["gh", "api", path])
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or "no error output"
        message = f"gh api {path} failed: {detail}"
        raise RuntimeError(message)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        message = f"gh api {path} returned invalid JSON"
        raise ValueError(message) from exc


def split_repository(repository: str) -> tuple[str, str]:
    """Split a GitHub ``owner/repository`` identifier."""
    owner, separator, name = repository.partition("/")
    if not separator or not owner or not name or "/" in name:
        message = f"GITHUB_REPOSITORY must be an owner/repository value, got {repository!r}"
        raise ValueError(message)
    return owner, name


def resolve_pull_number(pr_number: str, merge_group_head_ref: str) -> int:
    """Resolve the pull-request number from the event, or the merge-queue ref."""
    if pr_number.strip():
        return int(pr_number)
    match = MERGE_GROUP_PR_REF_PATTERN.search(merge_group_head_ref)
    if match is None:
        message = f"could not extract a pull-request number from merge-group ref {merge_group_head_ref!r}"
        raise ValueError(message)
    return int(match.group(1))


def completed_check_runs(payload: object) -> list[dict[str, object]]:
    """Return the completed check runs from a check-runs response, oldest first."""
    runs = payload.get("check_runs") if isinstance(payload, dict) else None
    if not isinstance(runs, list):
        message = "check-runs response has an invalid shape"
        raise ValueError(message)  # noqa: TRY004 - callers catch ValueError as one response-shape error
    completed = [run for run in runs if isinstance(run, dict) and run.get("status") == "completed"]
    return sorted(completed, key=lambda run: str(run.get("started_at") or run.get("completed_at") or ""))


def require_head_sha(pull: object) -> str:
    """Return the pull request's head SHA or raise a clear error."""
    head = pull.get("head") if isinstance(pull, dict) else None
    head_sha = head.get("sha") if isinstance(head, dict) else None
    if not isinstance(head_sha, str) or not head_sha:
        message = "pull request response has no head SHA"
        raise ValueError(message)
    return head_sha


def parse_labels(raw_labels: str) -> list[str]:
    """Parse the gate's label snapshot, raising a clear error on bad input."""
    try:
        labels = json.loads(raw_labels)
    except json.JSONDecodeError as exc:
        message = "PR_LABELS is not valid JSON"
        raise ValueError(message) from exc
    if not isinstance(labels, list) or not all(isinstance(name, str) for name in labels):
        message = "PR_LABELS must be a JSON array of label names"
        raise ValueError(message)
    return labels


def verify(repository: str, pull_number: int, labels: list[str]) -> int:
    """Verify the override for ``pull_number`` against the gate's label snapshot."""
    owner, repo = split_repository(repository)
    if LABEL not in labels:
        print(f"PR #{pull_number}: no '{LABEL}' override present")
        return 0

    pull = gh_json(f"repos/{owner}/{repo}/pulls/{pull_number}")
    head_sha = require_head_sha(pull)
    query = f"check_name={quote(CHECK_NAME)}&filter=latest&per_page=100"
    payload = gh_json(f"repos/{owner}/{repo}/commits/{head_sha}/check-runs?{query}")
    matches = [run for run in completed_check_runs(payload) if run.get("name") == CHECK_NAME]
    if not matches:
        print(
            f"PR #{pull_number}: no completed '{CHECK_NAME}' check for {head_sha}; refusing the '{LABEL}' override",
            file=sys.stderr,
        )
        return 1

    conclusion = matches[-1].get("conclusion")
    if conclusion != "success":
        print(
            f"PR #{pull_number}: latest '{CHECK_NAME}' check for {head_sha} concluded '{conclusion}'; "
            f"refusing the '{LABEL}' override",
            file=sys.stderr,
        )
        return 1

    print(f"PR #{pull_number}: '{CHECK_NAME}' succeeded for {head_sha}; '{LABEL}' override accepted")
    return 0


def main() -> int:
    """Resolve inputs, verify the override and return a process exit code."""
    if not os.environ.get("GH_TOKEN"):
        print("ERROR: GH_TOKEN is not set", file=sys.stderr)
        return 1
    if "PR_LABELS" not in os.environ:
        print("ERROR: PR_LABELS is not set", file=sys.stderr)
        return 1
    try:
        pull_number = resolve_pull_number(os.environ.get("PR_NUMBER", ""), os.environ.get("MERGE_GROUP_HEAD_REF", ""))
        labels = parse_labels(os.environ["PR_LABELS"])
        return verify(os.environ.get("GITHUB_REPOSITORY", ""), pull_number, labels)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
