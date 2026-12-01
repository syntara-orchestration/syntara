"""Tests for backend/scripts/openapi/verify-breaking-change-authority.py."""

from __future__ import annotations

import importlib
import json
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

SCRIPT_DIR = Path(__file__).resolve().parents[3] / "scripts" / "openapi"
sys.path.insert(0, str(SCRIPT_DIR))

verify_authority = importlib.import_module("verify-breaking-change-authority")

REPOSITORY = "syntara-orchestration/syntara"
PULLS_PATH = f"repos/{REPOSITORY}/pulls/506"
CHECKS_PREFIX = f"repos/{REPOSITORY}/commits/"
HEAD_SHA = "abc123"
LABEL = "breaking-change-approved"


def pull_payload(head_sha: str = HEAD_SHA, labels: list[str] | None = None) -> dict[str, Any]:
    return {"head": {"sha": head_sha}, "labels": [{"name": name} for name in labels or []]}


def checks_payload(*runs: dict[str, Any]) -> dict[str, Any]:
    return {"total_count": len(runs), "check_runs": list(runs)}


def check_run(conclusion: str | None, started_at: str, status: str = "completed") -> dict[str, Any]:
    return {
        "name": verify_authority.CHECK_NAME,
        "status": status,
        "conclusion": conclusion,
        "started_at": started_at,
    }


def fake_api(responses: dict[str, object]) -> Callable[..., subprocess.CompletedProcess[str]]:
    def fake_run(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        path = command[2]
        for prefix, payload in responses.items():
            if path.startswith(prefix):
                return subprocess.CompletedProcess(command, 0, json.dumps(payload), "")
        return subprocess.CompletedProcess(command, 1, "", "HTTP 404: Not Found")

    return fake_run


def test_accepts_successful_authority_check(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(),
                CHECKS_PREFIX: checks_payload(check_run("success", "2026-11-30T00:00:00Z")),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 0


def test_no_override_needs_no_check(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api({PULLS_PATH: pull_payload()}),
    )

    assert verify_authority.verify(REPOSITORY, 506, ["other-label"]) == 0


def test_label_snapshot_not_the_pr_payload_drives_the_decision(monkeypatch: pytest.MonkeyPatch) -> None:
    # The gate's snapshot is authoritative: a label in the PR payload that the
    # snapshot does not contain must not trigger an override.
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(labels=[LABEL]),
                CHECKS_PREFIX: checks_payload(check_run("success", "2026-11-30T00:00:00Z")),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, []) == 0


def test_snapshot_label_requires_the_recorded_check(monkeypatch: pytest.MonkeyPatch) -> None:
    # Conversely, a label in the snapshot must be verified even when the PR
    # payload no longer shows it.
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(labels=[]),
                CHECKS_PREFIX: checks_payload(),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 1


def test_rejects_override_without_recorded_check(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(),
                CHECKS_PREFIX: checks_payload(),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 1


def test_rejects_override_when_latest_check_failed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(),
                CHECKS_PREFIX: checks_payload(check_run("failure", "2026-11-30T00:00:00Z")),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 1


def test_uses_the_most_recent_completed_check(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(),
                CHECKS_PREFIX: checks_payload(
                    check_run("failure", "2026-11-30T00:00:00Z"),
                    check_run("success", "2026-11-30T01:00:00Z"),
                    check_run(None, "2026-11-30T02:00:00Z", status="in_progress"),
                ),
            }
        ),
    )

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 0


def test_checks_the_current_head_sha(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    def fake_run(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        seen.append(command[2])
        if command[2].startswith(PULLS_PATH):
            return subprocess.CompletedProcess(command, 0, json.dumps(pull_payload()), "")
        return subprocess.CompletedProcess(
            command,
            0,
            json.dumps(checks_payload(check_run("success", "2026-11-30T00:00:00Z"))),
            "",
        )

    monkeypatch.setattr(verify_authority, "run_gh_api", fake_run)

    assert verify_authority.verify(REPOSITORY, 506, [LABEL]) == 0
    assert any(HEAD_SHA in path for path in seen)


@pytest.mark.parametrize(
    ("pr_number", "head_ref"),
    [("506", ""), ("", "gh-readonly-queue/devel/pr-506-bdd2ce3")],
)
def test_resolve_pull_number_accepts_event_and_queue_refs(pr_number: str, head_ref: str) -> None:
    assert verify_authority.resolve_pull_number(pr_number, head_ref) == 506


@pytest.mark.parametrize("head_ref", ["", "gh-readonly-queue/devel/pr-nope-sha", "devel/pr-506"])
def test_resolve_pull_number_rejects_invalid_refs(head_ref: str) -> None:
    with pytest.raises(ValueError, match="pull-request number"):
        verify_authority.resolve_pull_number("", head_ref)


@pytest.mark.parametrize("raw_labels", ["not json", '{"api": true}', "[1, 2]"])
def test_parse_labels_rejects_invalid_snapshots(raw_labels: str) -> None:
    with pytest.raises(ValueError, match="PR_LABELS"):
        verify_authority.parse_labels(raw_labels)


def test_verify_raises_when_pull_request_has_no_head_sha(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api({PULLS_PATH: {"head": {}}}),
    )

    with pytest.raises(ValueError, match="head SHA"):
        verify_authority.verify(REPOSITORY, 506, [LABEL])


@pytest.mark.parametrize("missing", ["GH_TOKEN", "PR_LABELS"])
def test_main_returns_failure_when_required_input_is_missing(monkeypatch: pytest.MonkeyPatch, missing: str) -> None:
    environment = {"GH_TOKEN": "test-token", "PR_LABELS": json.dumps([LABEL])}
    for name, value in environment.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("GITHUB_REPOSITORY", REPOSITORY)
    monkeypatch.delenv(missing)

    assert verify_authority.main() == 1


def test_main_verifies_override_from_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GH_TOKEN", "test-token")
    monkeypatch.setenv("GITHUB_REPOSITORY", REPOSITORY)
    monkeypatch.setenv("PR_NUMBER", "506")
    monkeypatch.setenv("PR_LABELS", json.dumps([LABEL]))
    monkeypatch.delenv("MERGE_GROUP_HEAD_REF", raising=False)
    monkeypatch.setattr(
        verify_authority,
        "run_gh_api",
        fake_api(
            {
                PULLS_PATH: pull_payload(),
                CHECKS_PREFIX: checks_payload(check_run("success", "2026-11-30T00:00:00Z")),
            }
        ),
    )

    assert verify_authority.main() == 0
