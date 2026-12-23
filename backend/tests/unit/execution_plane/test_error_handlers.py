"""Unit tests for Execution Plane deletion error handlers."""

import json
from unittest.mock import Mock

import pytest
from fastapi import Request
from fastapi.responses import JSONResponse

from syntara.core.error_handlers import PROBLEM_TYPES
from syntara.execution_plane.error_handlers import (
    execution_plane_deletion_invalid_response_handler,
    execution_plane_deletion_rejected_handler,
    execution_plane_deletion_unavailable_handler,
    execution_plane_invalid_response_handler,
    execution_plane_unavailable_handler,
)
from syntara.execution_plane.exceptions import (
    ExecutionPlaneDeletionInvalidResponseError,
    ExecutionPlaneDeletionRejectedError,
    ExecutionPlaneDeletionUnavailableError,
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneUnavailableError,
)


def _request() -> Mock:
    request = Mock(spec=Request)
    request.url = "https://api.example.com/projects/00000000-0000-0000-0000-000000000001"
    return request


def test_unavailable_error_returns_retryable_service_problem() -> None:
    response = execution_plane_unavailable_handler(_request(), ExecutionPlaneUnavailableError())

    assert response.status_code == 503
    data = json.loads(bytes(response.body).decode())
    assert data["title"] == "Execution Plane Unavailable"
    assert data["retryable"] is True


def test_invalid_response_error_returns_provider_problem() -> None:
    response = execution_plane_invalid_response_handler(_request(), ExecutionPlaneInvalidResponseError())

    assert response.status_code == 502
    data = json.loads(bytes(response.body).decode())
    assert data["title"] == "Execution Plane Invalid Response"
    assert data["retryable"] is False


@pytest.mark.parametrize(
    ("status_code", "problem_type"),
    [
        (404, PROBLEM_TYPES["resource_not_found"]),
        (409, PROBLEM_TYPES["resource_conflict"]),
        (422, PROBLEM_TYPES["validation_error"]),
    ],
)
def test_supported_rejection_returns_upstream_domain_problem_details(status_code: int, problem_type: str) -> None:
    exc = ExecutionPlaneDeletionRejectedError(
        "Execution Plane rejected the deletion",
        status_code=status_code,
        detail={"message": "Selector is invalid", "code": "SELECTOR_INVALID"},
        code="SELECTOR_INVALID",
    )

    response = execution_plane_deletion_rejected_handler(_request(), exc)

    assert isinstance(response, JSONResponse)
    assert response.status_code == status_code
    assert response.media_type == "application/problem+json"
    data = json.loads(bytes(response.body).decode())
    assert data["type"] == problem_type
    assert data["title"] == "Execution Plane Deletion Rejected"
    assert data["detail"] == "Selector is invalid"
    assert data["code"] == "SELECTOR_INVALID"
    assert data["retryable"] is False
    assert data["instance"] == "https://api.example.com/projects/00000000-0000-0000-0000-000000000001"


@pytest.mark.parametrize("status_code", [400, 401, 403, 405, 410, 413, 415, 418, 423, 428])
def test_unexpected_rejection_returns_private_502_problem_details(status_code: int) -> None:
    exc = ExecutionPlaneDeletionRejectedError(
        "Execution Plane rejected the deletion",
        status_code=status_code,
        detail={"message": "Execution Plane returned an unexpected rejection", "code": "UNEXPECTED"},
        code="UNEXPECTED",
    )

    response = execution_plane_deletion_rejected_handler(_request(), exc)
    expected_code = (
        "EXECUTION_PLANE_DELETION_SERVICE_AUTH_FAILED"
        if status_code in {401, 403}
        else "EXECUTION_PLANE_DELETION_REJECTED"
    )

    assert isinstance(response, JSONResponse)
    assert response.status_code == 502
    assert response.media_type == "application/problem+json"
    data = json.loads(bytes(response.body).decode())
    assert data["type"] == PROBLEM_TYPES["provider_error"]
    assert data["title"] == "Execution Plane Deletion Rejected"
    assert data["detail"] == "Execution Plane could not accept the deletion request"
    assert data["code"] == expected_code
    assert data["retryable"] is False
    assert "unexpected rejection" not in json.dumps(data)
    assert "UNEXPECTED" not in json.dumps(data)


def test_invalid_response_returns_private_non_retryable_502_problem_details() -> None:
    exc = ExecutionPlaneDeletionInvalidResponseError("Execution Plane returned an invalid receipt")

    response = execution_plane_deletion_invalid_response_handler(_request(), exc)

    assert isinstance(response, JSONResponse)
    assert response.status_code == 502
    assert response.media_type == "application/problem+json"
    data = json.loads(bytes(response.body).decode())
    assert data["type"] == PROBLEM_TYPES["provider_error"]
    assert data["title"] == "Execution Plane Invalid Response"
    assert data["detail"] == "Execution Plane returned an invalid deletion response"
    assert data["code"] == "EXECUTION_PLANE_DELETION_INVALID_RESPONSE"
    assert data["retryable"] is False
    assert data["instance"] == "https://api.example.com/projects/00000000-0000-0000-0000-000000000001"


def test_unavailability_returns_retryable_503_problem_details() -> None:
    exc = ExecutionPlaneDeletionUnavailableError("Execution Plane is offline")

    response = execution_plane_deletion_unavailable_handler(_request(), exc)

    assert isinstance(response, JSONResponse)
    assert response.status_code == 503
    assert response.media_type == "application/problem+json"
    data = json.loads(bytes(response.body).decode())
    assert data["type"] == PROBLEM_TYPES["service_unavailable"]
    assert data["title"] == "Execution Plane Unavailable"
    assert data["detail"] == "Execution Plane is offline"
    assert data["code"] == "EXECUTION_PLANE_DELETION_UNAVAILABLE"
    assert data["retryable"] is True
    assert data["instance"] == "https://api.example.com/projects/00000000-0000-0000-0000-000000000001"


@pytest.mark.parametrize("status_code", [401, 403])
def test_service_auth_rejection_returns_private_502_problem_details(status_code: int) -> None:
    exc = ExecutionPlaneDeletionRejectedError(
        "Execution Plane rejected the deletion",
        status_code=status_code,
        detail={"message": "Syntara service credentials were rejected", "code": "EP_SERVICE_AUTH_FAILED"},
        code="EP_SERVICE_AUTH_FAILED",
    )

    response = execution_plane_deletion_rejected_handler(_request(), exc)

    assert isinstance(response, JSONResponse)
    assert response.status_code == 502
    assert response.media_type == "application/problem+json"
    data = json.loads(bytes(response.body).decode())
    assert data["type"] == PROBLEM_TYPES["provider_error"]
    assert data["title"] == "Execution Plane Deletion Rejected"
    assert data["detail"] == "Execution Plane could not accept the deletion request"
    assert data["code"] == "EXECUTION_PLANE_DELETION_SERVICE_AUTH_FAILED"
    assert data["retryable"] is False
    assert "Syntara service credentials" not in json.dumps(data)
    assert "EP_SERVICE_AUTH_FAILED" not in json.dumps(data)
