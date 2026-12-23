"""Unit tests for API deprecation response headers."""

from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from starlette.requests import Request
from starlette.testclient import TestClient

from syntara.core.api_deprecation import (
    IDENTITY_LINKING_DEPRECATION_DOCS_URL,
    IDENTITY_LINKING_DEPRECATION_NOTICE,
    IdentityLinkingDeprecationMiddleware,
    identity_linking_generic_exception_handler,
    is_identity_linking_attach_request,
)


def _make_request(path: str, method: str = "POST", operation_id: str | None = None) -> Request:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": [],
        "server": ("testserver", 80),
        "client": ("testclient", 123),
    }
    if operation_id is not None:
        scope["route"] = SimpleNamespace(operation_id=operation_id)
    return Request(scope)


@pytest.mark.parametrize(
    ("path", "method", "operation_id", "expected_match"),
    [
        ("/renamed/users/user-123/identities", "POST", "attach_user_identity", "match"),
        ("/api/v1/users/user-123/identities", "POST", "list_user_identities", "no-match"),
        ("/api/v1/users/user-123/identities/identity-456", "POST", "detach_user_identity", "no-match"),
        ("/api/v1/users/user-123/identities", "GET", "attach_user_identity", "no-match"),
        ("/api/v1/users/user-123/identities", "POST", None, "no-match"),
    ],
)
def test_identifies_identity_attach_request(
    path: str,
    method: str,
    operation_id: str | None,
    expected_match: str,
) -> None:
    """Match the attach operation ID even if its URL path changes."""
    assert is_identity_linking_attach_request(_make_request(path, method, operation_id)) is (expected_match == "match")


def test_middleware_adds_notice_to_success_and_handled_error_responses() -> None:
    """Attach notices to endpoint responses without changing other routes."""
    app = FastAPI()
    app.add_exception_handler(Exception, identity_linking_generic_exception_handler)
    app.add_middleware(IdentityLinkingDeprecationMiddleware)

    @app.post("/api/v1/users/{user_id}/identities", operation_id="attach_user_identity")
    def attach_identity(user_id: str, error: str | None = None) -> dict[str, str]:
        if error == "unexpected":
            raise RuntimeError
        if error is not None:
            raise HTTPException(status_code=409, detail="Identity cannot be attached")
        return {"user_id": user_id}

    @app.get("/api/v1/users/{user_id}/identities", operation_id="list_user_identities")
    def list_identities(user_id: str) -> dict[str, str]:
        return {"user_id": user_id}

    with TestClient(app, raise_server_exceptions=False) as client:
        success = client.post("/api/v1/users/user-123/identities")
        failure = client.post("/api/v1/users/user-123/identities?error=conflict")
        unexpected_failure = client.post("/api/v1/users/user-123/identities?error=unexpected")
        unrelated = client.get("/api/v1/users/user-123/identities")

    for response in (success, failure, unexpected_failure):
        assert response.headers["X-API-Deprecation-Notice"] == IDENTITY_LINKING_DEPRECATION_NOTICE
        assert response.headers["Link"] == f'<{IDENTITY_LINKING_DEPRECATION_DOCS_URL}>; rel="deprecation"'

    assert success.status_code == 200
    assert failure.status_code == 409
    assert unexpected_failure.status_code == 500
    assert "X-API-Deprecation-Notice" not in unrelated.headers
    assert "Link" not in unrelated.headers


@pytest.mark.parametrize(
    ("path", "method", "operation_id", "expected_notice"),
    [
        ("/api/v1/users/user-123/identities", "POST", "attach_user_identity", "present"),
        ("/api/v1/users/user-123/identities", "GET", "list_user_identities", "absent"),
    ],
)
def test_generic_error_handler_adds_notice_only_for_identity_attach(
    path: str,
    method: str,
    operation_id: str,
    expected_notice: str,
) -> None:
    """Preserve deprecation headers when the app creates an unexpected 500 response."""
    response = identity_linking_generic_exception_handler(
        _make_request(path, method, operation_id), RuntimeError("unexpected")
    )

    assert response.status_code == 500
    expected_header_presence = expected_notice == "present"
    assert ("X-API-Deprecation-Notice" in response.headers) is expected_header_presence
    assert ("Link" in response.headers) is expected_header_presence
