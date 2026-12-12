"""Shared certificate fixtures for tests."""

import subprocess
import tempfile
from pathlib import Path

import pytest


@pytest.fixture(scope="module")
def sample_ca_cert() -> str:
    """Generate a valid self-signed CA certificate for testing."""
    with tempfile.TemporaryDirectory() as directory:
        directory_path = Path(directory)
        key_path = directory_path / "key.pem"
        cert_path = directory_path / "certificate.pem"
        subprocess.run(  # noqa: S603
            [  # noqa: S607
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-keyout",
                str(key_path),
                "-out",
                str(cert_path),
                "-days",
                "1",
                "-nodes",
                "-subj",
                "/CN=test-integration-ca",
            ],
            capture_output=True,
            check=True,
        )
        return cert_path.read_text()
