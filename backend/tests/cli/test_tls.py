"""TLS option and transport regression tests for orchestrator-cli."""

from __future__ import annotations

import json
import ssl
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TYPE_CHECKING, Any
from unittest.mock import MagicMock, patch

import httpx
import pytest
from click import unstyle
from cryptography import x509
from orchestrator_cli import app
from orchestrator_cli.commands import _create_client
from typer.testing import CliRunner

from tests.fixtures.tls import generate_ca, generate_server_cert

if TYPE_CHECKING:
    from collections.abc import Iterator
    from pathlib import Path


class _EmptyResponse:
    parsed = None
    content = b""


@contextmanager
def _recording_tls_server(
    certificate_path: Path,
    key_path: Path,
) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    """Serve HTTPS and record completed requests."""
    requests: list[dict[str, Any]] = []

    class RecordingHandler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            requests.append(
                {
                    "path": self.path,
                    "authorization": self.headers.get("authorization"),
                    "body": self.rfile.read(length).decode(),
                }
            )
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

        def do_GET(self) -> None:
            requests.append(
                {
                    "path": self.path,
                    "authorization": self.headers.get("authorization"),
                }
            )
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, _format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), RecordingHandler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate_path, key_path)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        yield f"https://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def tls_server(tmp_path: Path) -> Iterator[tuple[str, Path, list[dict[str, Any]]]]:
    """Serve HTTPS with a locally generated CA and record completed requests."""
    ca_key, ca_cert = generate_ca(tmp_path)
    generate_server_cert(tmp_path, ca_key, ca_cert)
    with _recording_tls_server(tmp_path / "server.crt", tmp_path / "server.key") as server:
        yield server[0], tmp_path / "ca.pem", server[1]


@pytest.fixture
def wrong_hostname_tls_server(tmp_path: Path) -> Iterator[tuple[str, Path, list[dict[str, Any]]]]:
    """Serve HTTPS with a trusted CA certificate that names the wrong host."""
    ca_key, ca_cert = generate_ca(tmp_path)
    generate_server_cert(
        tmp_path,
        ca_key,
        ca_cert,
        common_name="wrong.example",
        subject_alternative_names=[x509.DNSName("wrong.example")],
    )
    with _recording_tls_server(tmp_path / "server.crt", tmp_path / "server.key") as server:
        yield server[0], tmp_path / "ca.pem", server[1]


@pytest.mark.parametrize("needs_auth", [False, True])
def test_untrusted_server_receives_no_credentials_or_token(
    tls_server: tuple[str, Path, list[dict[str, Any]]],
    needs_auth: bool,  # noqa: FBT001 - parametrized input
) -> None:
    """Default verification refuses an untrusted server before HTTP data is sent."""
    base_url, _ca_path, requests = tls_server
    token = "not-real-bearer-token" if needs_auth else None
    client: Any = _create_client(base_url, token, needs_auth=needs_auth)
    http_client = client.get_httpx_client()

    with pytest.raises(httpx.ConnectError, match="CERTIFICATE_VERIFY_FAILED"):
        if needs_auth:
            http_client.get("/auth/me")
        else:
            http_client.post(
                "/auth/login",
                json={"username": "alice", "password": "not-real-password"},
            )

    http_client.close()
    assert requests == []


def test_ca_bundle_allows_trusted_private_ca(
    tls_server: tuple[str, Path, list[dict[str, Any]]],
) -> None:
    """A supplied CA bundle permits a hostname-valid privately issued certificate."""
    base_url, ca_path, requests = tls_server
    ssl_context = ssl.create_default_context()
    ssl_context.load_verify_locations(cafile=ca_path)
    client: Any = _create_client(base_url, None, needs_auth=False, verify_ssl=ssl_context)

    with client.get_httpx_client() as http_client:
        response = http_client.post(
            "/auth/login",
            json={"username": "alice", "password": "not-real-password"},
        )

    assert response.status_code == 200
    assert json.loads(requests[0]["body"]) == {
        "username": "alice",
        "password": "not-real-password",
    }


def test_ssl_cert_file_allows_trusted_private_ca(
    tls_server: tuple[str, Path, list[dict[str, Any]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """SSL_CERT_FILE supplies default trust without an explicit CA bundle."""
    base_url, ca_path, requests = tls_server
    monkeypatch.setenv("SSL_CERT_FILE", str(ca_path))
    client: Any = _create_client(base_url, None, needs_auth=False)

    with client.get_httpx_client() as http_client:
        response = http_client.post(
            "/auth/login",
            json={"username": "alice", "password": "not-real-password"},
        )

    assert response.status_code == 200
    assert json.loads(requests[0]["body"]) == {
        "username": "alice",
        "password": "not-real-password",
    }


def test_ssl_cert_file_environment_reaches_dynamic_commands(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """SSL_CERT_FILE is loaded before the dynamic API command runs."""
    generate_ca(tmp_path)
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "ca.pem"))

    with (
        patch("orchestrator_cli.commands._create_client", return_value=MagicMock()) as create_client,
        patch("orchestrator_cli.commands._call_with_rate_limit_retry", return_value=_EmptyResponse()),
    ):
        result = CliRunner().invoke(
            app,
            ["--token", "not-real-token", "authentication", "get-current-user"],
        )

    assert result.exit_code == 0
    assert isinstance(create_client.call_args.kwargs["verify_ssl"], ssl.SSLContext)


def test_ca_bundle_replaces_environment_default_trust_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A CA bundle does not retain a different root configured by SSL_CERT_FILE."""
    server_ca_dir = tmp_path / "server-ca"
    bundle_ca_dir = tmp_path / "bundle-ca"
    server_ca_dir.mkdir()
    bundle_ca_dir.mkdir()
    _server_ca_key, server_ca_cert = generate_ca(server_ca_dir)
    _bundle_ca_key, bundle_ca_cert = generate_ca(bundle_ca_dir)
    monkeypatch.setenv("SSL_CERT_FILE", str(server_ca_dir / "ca.pem"))

    with (
        patch("orchestrator_cli.commands._create_client", return_value=MagicMock()) as create_client,
        patch("orchestrator_cli.commands._call_with_rate_limit_retry", return_value=_EmptyResponse()),
    ):
        result = CliRunner().invoke(
            app,
            [
                "--ca-bundle",
                str(bundle_ca_dir / "ca.pem"),
                "--token",
                "not-real-token",
                "authentication",
                "get-current-user",
            ],
        )

    ssl_context = create_client.call_args.kwargs["verify_ssl"]
    loaded_serials = {int(cert["serialNumber"], 16) for cert in ssl_context.get_ca_certs()}
    assert result.exit_code == 0
    assert isinstance(ssl_context, ssl.SSLContext)
    assert server_ca_cert.serial_number not in loaded_serials
    assert bundle_ca_cert.serial_number in loaded_serials
    assert ssl_context.check_hostname is True
    assert ssl_context.verify_mode == ssl.CERT_REQUIRED


def test_trusted_ca_wrong_hostname_rejects_request(
    wrong_hostname_tls_server: tuple[str, Path, list[dict[str, Any]]],
) -> None:
    """A trusted CA does not make a hostname-invalid server certificate acceptable."""
    base_url, ca_path, requests = wrong_hostname_tls_server
    ssl_context = ssl.create_default_context()
    ssl_context.load_verify_locations(cafile=ca_path)
    client: Any = _create_client(
        base_url,
        "not-real-bearer-token",
        needs_auth=True,
        verify_ssl=ssl_context,
    )
    http_client = client.get_httpx_client()

    with pytest.raises(httpx.ConnectError, match="CERTIFICATE_VERIFY_FAILED"):
        http_client.get("/auth/me")

    http_client.close()
    assert requests == []


def test_root_help_documents_tls_options() -> None:
    """TLS controls and their environment variables are discoverable in root help."""
    result = CliRunner().invoke(app, ["--help"])
    help_text = unstyle(result.stdout)

    assert result.exit_code == 0
    assert "--ca-bundle" in help_text
    assert "APP_CLI_CA_BUNDLE" in help_text
    assert "--insecure-skip-tls-verify" in help_text
    assert "APP_CLI_INSECURE_SKIP_TLS_VERIFY" in help_text


def test_ca_bundle_and_insecure_option_are_mutually_exclusive(tmp_path: Path) -> None:
    """Conflicting TLS trust modes fail before a request is attempted."""
    ca_path = tmp_path / "ca.pem"
    ca_path.write_text("not used")
    result = CliRunner().invoke(
        app,
        [
            "--ca-bundle",
            str(ca_path),
            "--insecure-skip-tls-verify",
            "--token",
            "not-real-token",
            "authentication",
            "get-current-user",
        ],
    )

    assert result.exit_code == 2
    assert "cannot be combined" in result.output


def test_invalid_ca_bundle_fails_before_request(tmp_path: Path) -> None:
    """A readable file that is not a CA bundle produces a clean option error."""
    ca_path = tmp_path / "ca.pem"
    ca_path.write_text("not a certificate")
    result = CliRunner().invoke(
        app,
        [
            "--ca-bundle",
            str(ca_path),
            "--token",
            "not-real-token",
            "authentication",
            "get-current-user",
        ],
    )

    assert result.exit_code == 2
    assert "unable to load CA bundle" in result.output
    assert "Traceback" not in result.output


@pytest.mark.parametrize(
    ("root_args", "environment", "expected_verify", "warning_expected"),
    [
        ([], {}, True, False),
        (["--insecure-skip-tls-verify"], {}, False, True),
        ([], {"APP_CLI_INSECURE_SKIP_TLS_VERIFY": "true"}, False, True),
    ],
)
def test_root_tls_options_reach_dynamic_commands(
    root_args: list[str],
    environment: dict[str, str],
    expected_verify: bool,  # noqa: FBT001 - parametrized input
    warning_expected: bool,  # noqa: FBT001 - parametrized input
) -> None:
    """The root callback propagates its TLS decision to dynamic API commands."""
    with (
        patch("orchestrator_cli.commands._create_client", return_value=MagicMock()) as create_client,
        patch("orchestrator_cli.commands._call_with_rate_limit_retry", return_value=_EmptyResponse()),
    ):
        result = CliRunner().invoke(
            app,
            [
                *root_args,
                "--token",
                "not-real-token",
                "authentication",
                "get-current-user",
            ],
            env={"SSL_CERT_FILE": "", "SSL_CERT_DIR": "", **environment},
        )

    assert result.exit_code == 0
    assert create_client.call_args.kwargs["verify_ssl"] is expected_verify
    assert ("TLS certificate verification is disabled" in result.stderr) is warning_expected


def test_ca_bundle_environment_variable_reaches_dynamic_commands(
    tmp_path: Path,
) -> None:
    """APP_CLI_CA_BUNDLE provides the custom trust path for scripts and CI."""
    generate_ca(tmp_path)
    ca_path = tmp_path / "ca.pem"
    with (
        patch("orchestrator_cli.commands._create_client", return_value=MagicMock()) as create_client,
        patch("orchestrator_cli.commands._call_with_rate_limit_retry", return_value=_EmptyResponse()),
    ):
        result = CliRunner().invoke(
            app,
            ["--token", "not-real-token", "authentication", "get-current-user"],
            env={"APP_CLI_CA_BUNDLE": str(ca_path)},
        )

    assert result.exit_code == 0
    assert isinstance(create_client.call_args.kwargs["verify_ssl"], ssl.SSLContext)


@pytest.mark.parametrize("certificate_content", [None, "not a certificate"])
def test_invalid_ssl_cert_file_fails_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    certificate_content: str | None,
) -> None:
    """Invalid TLS trust environment configuration exits without a traceback."""
    cert_file = tmp_path / "tls-trust.pem"
    if certificate_content is not None:
        cert_file.write_text(certificate_content)
    monkeypatch.setenv("SSL_CERT_FILE", str(cert_file))

    result = CliRunner().invoke(
        app,
        [
            "--base-url",
            "https://localhost:9",
            "--token",
            "not-real-token",
            "authentication",
            "get-current-user",
        ],
    )

    assert result.exit_code == 1
    assert "TLS trust configuration is invalid" in result.stderr
    assert "Check SSL_CERT_FILE and SSL_CERT_DIR" in result.stderr
    assert str(cert_file) not in result.output
    assert "Traceback" not in result.output


def test_invalid_ssl_cert_dir_trust_error_fails_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Errors from SSL_CERT_DIR trust setup exit without exposing exception details."""
    trust_dir = tmp_path / "missing-trust-dir"
    monkeypatch.setenv("SSL_CERT_DIR", str(trust_dir))

    with patch("orchestrator_cli.httpx.create_ssl_context", side_effect=OSError("trust setup failed")):
        result = CliRunner().invoke(
            app,
            [
                "--base-url",
                "https://localhost:9",
                "--token",
                "not-real-token",
                "authentication",
                "get-current-user",
            ],
        )

    assert result.exit_code == 1
    assert "TLS trust configuration is invalid" in result.stderr
    assert "Check SSL_CERT_FILE and SSL_CERT_DIR" in result.stderr
    assert str(trust_dir) not in result.output
    assert "trust setup failed" not in result.output
    assert "Traceback" not in result.output


@pytest.mark.parametrize(
    "exception",
    [
        OSError("unrelated operating system failure"),
        FileNotFoundError("unrelated file was not found"),
        PermissionError("unrelated file permission failure"),
        ssl.SSLError("unrelated TLS failure"),
    ],
)
def test_unrelated_os_error_is_not_misreported_as_tls_trust_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exception: OSError,
) -> None:
    """An exported trust variable does not relabel unrelated OS failures."""
    monkeypatch.setenv("SSL_CERT_DIR", str(tmp_path))

    with patch(
        "syntara_api_client.api.authentication.get_current_user.sync_detailed",
        side_effect=exception,
    ):
        result = CliRunner().invoke(
            app,
            [
                "--base-url",
                "https://localhost:9",
                "--token",
                "not-real-token",
                "authentication",
                "get-current-user",
            ],
        )

    assert result.exit_code == 1
    assert result.exception is exception
    assert "TLS trust configuration is invalid" not in result.output
