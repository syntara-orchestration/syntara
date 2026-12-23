"""NEG-1, NEG-3: Certificate rejection integration tests.

NEG-1: A certificate with an unrecognized CN (signed by the trusted CA)
       passes the TLS handshake but is rejected by the application middleware.
NEG-3: Requests without a client certificate are allowed on health probes
       but require Bearer-token auth on non-health endpoints.

These tests exercise both the TLS transport layer (via a real HTTPS server
with the custom TLS protocol) and the ``ClientCertAuthMiddleware`` together.
"""

from __future__ import annotations

import socket
import ssl
import threading
import time
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request
from starlette.responses import JSONResponse

from syntara.auth.cert_middleware import ClientCertAuthMiddleware, _validate_client_cert
from syntara.core.database.session import get_db
from syntara.core.exception_registry import register_exceptions
from syntara.core.models.user_schemas import UserListResponse
from syntara.core.tls.protocol import TLSH11Protocol
from syntara.users.users_router import get_user_service
from syntara.users.users_router import router as users_router
from tests.fixtures.tls import generate_ca, generate_service_cert
from tests.integration.core.tls.conftest import _health

if TYPE_CHECKING:
    from collections.abc import Generator
    from pathlib import Path

    from starlette.requests import Request

pytestmark = [pytest.mark.integration]

_ALLOWED_CNS = frozenset({"backend.ao.svc", "worker.ao.svc", "execution-plane-callback.ao.svc"})


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def neg_certs(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    """Generate CA, valid service cert, and rogue-CN cert for negative tests."""
    certs_dir = tmp_path_factory.mktemp("neg_certs")
    ca_key, ca_cert = generate_ca(certs_dir)

    backend_cert, backend_key = generate_service_cert(
        certs_dir, ca_key, ca_cert, common_name="backend.ao.svc", filename="backend"
    )
    execution_plane_cert, execution_plane_key = generate_service_cert(
        certs_dir, ca_key, ca_cert, common_name="execution-plane-callback.ao.svc", filename="execution-plane-callback"
    )
    rogue_cert, rogue_key = generate_service_cert(
        certs_dir, ca_key, ca_cert, common_name="rogue-service", filename="rogue"
    )

    return {
        "ca": certs_dir / "ca.pem",
        "backend_cert": backend_cert,
        "backend_key": backend_key,
        "execution_plane_cert": execution_plane_cert,
        "execution_plane_key": execution_plane_key,
        "rogue_cert": rogue_cert,
        "rogue_key": rogue_key,
    }


def _protected(request: Request) -> JSONResponse:
    if getattr(request.state, "is_cert_authenticated", False):
        return JSONResponse({"status": "ok", "cn": request.state.cert_cn})
    return JSONResponse({"error": "authentication required"}, status_code=401)


class _StubUsersService:
    async def list_users_cursor(self, **_kwargs: object) -> UserListResponse:
        return UserListResponse(resources=[])


@pytest.fixture(scope="module")
def neg_server(neg_certs: dict[str, Path]) -> Generator[str, None, None]:
    """Start a uvicorn HTTPS server with TLS protocol + ClientCertAuthMiddleware.

    Uses TLSH11Protocol to inject peercert into ASGI scope, and
    ClientCertAuthMiddleware with a CN allowlist for application-layer validation.
    """
    inner_app = FastAPI()
    inner_app.add_route("/health", _health, methods=["GET"])
    inner_app.add_route("/api/v1/test", _protected, methods=["GET"])
    inner_app.include_router(users_router, prefix="/api/v1")

    async def _stub_db() -> AsyncMock:
        return AsyncMock()

    inner_app.dependency_overrides[get_db] = _stub_db
    inner_app.dependency_overrides[get_user_service] = lambda: _StubUsersService()
    register_exceptions(inner_app)

    mock_settings = MagicMock()
    mock_settings.s2s_tls_enabled = True
    mock_settings.s2s_tls_cn_allowlist = list(_ALLOWED_CNS)
    mock_settings.s2s_tls_crl_path = None

    with patch("syntara.auth.cert_middleware.get_settings", return_value=mock_settings):
        app = ClientCertAuthMiddleware(inner_app)

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server_socket:
        server_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server_socket.bind(("127.0.0.1", 0))
        server_socket.listen()
        server_port = server_socket.getsockname()[1]

        config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=0,
            log_level="warning",
            ssl_certfile=str(neg_certs["backend_cert"]),
            ssl_keyfile=str(neg_certs["backend_key"]),
            ssl_ca_certs=str(neg_certs["ca"]),
            ssl_cert_reqs=ssl.CERT_OPTIONAL,
            http=TLSH11Protocol,
        )
        server = uvicorn.Server(config)

        thread = threading.Thread(target=server.run, kwargs={"sockets": [server_socket]}, daemon=True)
        thread.start()

        for _ in range(200):
            if server.started:
                break
            time.sleep(0.05)
        else:
            msg = "Negative-test mTLS server did not start within 10s"
            raise TimeoutError(msg)

        base_url = f"https://127.0.0.1:{server_port}"

        yield base_url

        server.should_exit = True
        thread.join(timeout=5)


# ---------------------------------------------------------------------------
# NEG-1: Certificate Rejection — Wrong CN
# ---------------------------------------------------------------------------


class TestNEG1WrongCN:
    """NEG-1: A cert with an unrecognized CN gets no service identity (soft fallthrough)."""

    def test_wrong_cn_gets_no_service_identity(self, neg_server: str, neg_certs: dict[str, Path]) -> None:
        """TLS handshake succeeds but non-allowlisted CN gets 401 (no service identity, no JWT)."""
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))
        ctx.load_cert_chain(certfile=str(neg_certs["rogue_cert"]), keyfile=str(neg_certs["rogue_key"]))

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/api/v1/test")

        assert resp.status_code == 401

    def test_valid_cn_accepted(self, neg_server: str, neg_certs: dict[str, Path]) -> None:
        """Control: a cert with an allowed CN passes the middleware."""
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))
        ctx.load_cert_chain(certfile=str(neg_certs["backend_cert"]), keyfile=str(neg_certs["backend_key"]))

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/api/v1/test")

        assert resp.status_code == 200
        body = resp.json()
        assert body["cn"] == "backend.ao.svc"


class TestExecutionPlaneCallbackCertificateScope:
    """The EP callback certificate must not authenticate as an unrestricted Syntara service."""

    def test_execution_plane_cert_cannot_access_admin_user_endpoint(
        self, neg_server: str, neg_certs: dict[str, Path]
    ) -> None:
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))
        ctx.load_cert_chain(
            certfile=str(neg_certs["execution_plane_cert"]), keyfile=str(neg_certs["execution_plane_key"])
        )

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/api/v1/users")

        assert resp.status_code == 401
        assert resp.json()["code"] == "AUTHENTICATION_REQUIRED"

    def test_internal_service_cert_can_access_admin_user_endpoint(
        self, neg_server: str, neg_certs: dict[str, Path]
    ) -> None:
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))
        ctx.load_cert_chain(certfile=str(neg_certs["backend_cert"]), keyfile=str(neg_certs["backend_key"]))

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/api/v1/users")

        assert resp.status_code == 200
        assert resp.json()["resources"] == []

    def test_validate_client_cert_extracts_cn_without_allowlist_check(self) -> None:
        """Unit-level: _validate_client_cert returns CN (allowlist is checked by middleware)."""
        peercert: dict[str, object] = {
            "subject": ((("commonName", "rogue-service"),),),
            "serialNumber": "01",
        }
        cn = _validate_client_cert(
            peercert,
            revoked_serials=None,
        )
        assert cn == "rogue-service"


# ---------------------------------------------------------------------------
# NEG-3: Certificate Rejection — No Certificate
# ---------------------------------------------------------------------------


class TestNEG3NoCertificate:
    """NEG-3: Requests without a client certificate handled by endpoint type."""

    def test_health_without_cert_succeeds(self, neg_server: str, neg_certs: dict[str, Path]) -> None:
        """Health probes respond 200 without a client cert."""
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/health")

        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"

    def test_non_health_without_cert_or_bearer_rejected(self, neg_server: str, neg_certs: dict[str, Path]) -> None:
        """Non-health endpoint without cert or Bearer token returns 401."""
        ctx = ssl.create_default_context(cafile=str(neg_certs["ca"]))

        with httpx.Client(verify=ctx) as client:
            resp = client.get(f"{neg_server}/api/v1/test")

        assert resp.status_code == 401

    def test_middleware_sets_unauthenticated_state_for_no_cert(self) -> None:
        """Middleware sets is_cert_authenticated=False when no cert is presented."""
        import asyncio

        captured_state: dict[str, object] = {}

        async def capture_app(scope: dict[str, object], _receive: object, _send: object) -> None:
            state = scope.get("state", {})
            if isinstance(state, dict):
                captured_state.update(state)

        mock_settings = MagicMock()
        mock_settings.s2s_tls_enabled = True
        mock_settings.s2s_tls_cn_allowlist = list(_ALLOWED_CNS)
        mock_settings.s2s_tls_crl_path = None

        with patch("syntara.auth.cert_middleware.get_settings", return_value=mock_settings):
            middleware = ClientCertAuthMiddleware(capture_app)

        scope: dict[str, object] = {
            "type": "http",
            "path": "/api/v1/test",
            "extensions": {},
            "state": {},
            "headers": [],
        }

        asyncio.get_event_loop().run_until_complete(
            middleware(scope, lambda: {"type": "http.request"}, lambda _msg: None)
        )

        assert captured_state["is_cert_authenticated"] is False
        assert captured_state["cert_cn"] is None
