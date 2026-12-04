"""Required HTTP acceptance must reject absent infrastructure before pytest starts."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[4] / "tools/ci/require_http_acceptance_env.py"


def _environment(tmp_path: Path) -> dict[str, str]:
    env = dict(os.environ)
    for name in ("AO_API_BASE", "BASE", "APP_ADMIN_PASSWORD", "APP_ADMIN_PASSWORD_PATH", "EP_SERVICE_TOKEN"):
        env.pop(name, None)
    certificate = tmp_path / "ca.pem"
    certificate.touch()
    key = tmp_path / "key.pem"
    key.touch()
    env.update(
        APP_BASE_URL="https://ao.example.com",
        EP_API_URL="https://ep.example.com",
        E2E_HTTP_BASE_URL="https://fixture.example.com",
        E2E_HTTP_TARGET_ID="550e8400-e29b-41d4-a716-446655440000",
        E2E_HTTP_INTEGRATION_ID="550e8400-e29b-41d4-a716-446655440001",
        ADMIN_PASSWORD="never-print-this-secret",  # noqa: S106 - Deliberate test sentinel, never a real credential.
        EP_API_CA_FILE=str(certificate),
        EP_AO_JWT_PRIVATE_KEY_FILE=str(key),
    )
    return env


def _run(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - Execute a fixed repository preflight with controlled test inputs.
        [sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True, check=False
    )


def test_configured_deployment_passes_without_connecting(tmp_path):
    result = _run(_environment(tmp_path))
    assert result.returncode == 0, result.stderr
    assert result.stdout == result.stderr == ""


@pytest.mark.parametrize(
    "name",
    [
        "APP_BASE_URL",
        "EP_API_URL",
        "E2E_HTTP_BASE_URL",
        "E2E_HTTP_TARGET_ID",
        "E2E_HTTP_INTEGRATION_ID",
        "ADMIN_PASSWORD",
    ],
)
def test_missing_required_input_fails_without_exposing_secrets(tmp_path, name):
    env = _environment(tmp_path)
    env.pop(name)
    result = _run(env)
    assert result.returncode == 1
    assert name in result.stderr
    assert "never-print-this-secret" not in result.stderr + result.stdout


@pytest.mark.parametrize(
    "value", ["http://fixture.example.com", "https://user:password@fixture.example.com", "invalid"]
)
def test_fixture_requires_https_without_url_credentials(tmp_path, value):
    env = _environment(tmp_path)
    env["E2E_HTTP_BASE_URL"] = value
    result = _run(env)
    assert result.returncode == 1
    assert "E2E_HTTP_BASE_URL" in result.stderr
    assert value not in result.stderr
