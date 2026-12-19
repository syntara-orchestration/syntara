"""Tests for check-oasdiff-config-sync.py (offline; no network access)."""

from __future__ import annotations

import importlib
import sys
import textwrap
from pathlib import Path

import pytest

SCRIPT_DIR = Path(__file__).resolve().parents[3] / "scripts" / "openapi"
sys.path.insert(0, str(SCRIPT_DIR))

config_sync = importlib.import_module("check-oasdiff-config-sync")
check_breaking = importlib.import_module("check-breaking-changes")

# Excerpt with the same shape as the shared ansible/actions workflow step.
SHARED_WORKFLOW = textwrap.dedent("""\
    jobs:
      detect:
        steps:
          - name: Run oasdiff breaking change detection
            run: |
              cat > /tmp/oasdiff-severity-levels.txt <<'EOF'
              response-property-enum-value-added info
              response-property-enum-value-removed warn
              EOF
              set +e
              oasdiff breaking /tmp/base-spec "${SPEC_PATH}" \\
                --format json \\
                --fail-on WARN \\
                --severity-levels /tmp/oasdiff-severity-levels.txt
""")


def _write(tmp_path: Path, text: str) -> str:
    path = tmp_path / "oasdiff-detect-breaking-changes.yml"
    path.write_text(text)
    return str(path)


def test_parses_shared_fail_on_and_overrides():
    fail_on, levels = config_sync.parse_shared_config(SHARED_WORKFLOW)
    assert fail_on == "WARN"
    assert levels == [
        "response-property-enum-value-added info",
        "response-property-enum-value-removed warn",
    ]


def test_local_config_reads_check_breaking_constants():
    fail_on, levels = config_sync.local_config()
    assert fail_on == check_breaking.OASDIFF_FAIL_ON
    assert levels == [line for line in check_breaking.OASDIFF_SEVERITY_LEVELS.splitlines() if line]


def test_matching_config_exits_zero(tmp_path):
    assert config_sync.main(["--source", _write(tmp_path, SHARED_WORKFLOW)]) == 0


def test_fail_on_drift_exits_one(tmp_path, capsys):
    drifted = SHARED_WORKFLOW.replace("--fail-on WARN", "--fail-on ERR")
    assert config_sync.main(["--source", _write(tmp_path, drifted)]) == 1
    assert "fail-on level differs" in capsys.readouterr().err


def test_new_shared_override_exits_one(tmp_path, capsys):
    drifted = SHARED_WORKFLOW.replace(
        "response-property-enum-value-removed warn\n",
        "response-property-enum-value-removed warn\n          request-parameter-removed warn\n",
    )
    assert config_sync.main(["--source", _write(tmp_path, drifted)]) == 1
    assert "request-parameter-removed warn" in capsys.readouterr().err


def test_missing_heredoc_exits_two(tmp_path, capsys):
    no_heredoc = "steps:\n  - run: oasdiff breaking a b --fail-on WARN\n"
    assert config_sync.main(["--source", _write(tmp_path, no_heredoc)]) == 2
    assert "heredoc" in capsys.readouterr().err


def test_unterminated_heredoc_is_an_error():
    unterminated = SHARED_WORKFLOW.replace("          EOF\n", "")
    with pytest.raises(config_sync.SharedConfigError):
        config_sync.parse_shared_config(unterminated)
