"""Error handlers for Execution Plane request failures."""

from typing import TYPE_CHECKING

import structlog
from fastapi import Request, status
from fastapi.responses import JSONResponse

from syntara.core.error_handlers import PROBLEM_TYPES, create_problem_details_response

if TYPE_CHECKING:
    from syntara.execution_plane.exceptions import (
        ExecutionPlaneDeletionError,
        ExecutionPlaneDeletionInvalidResponseError,
        ExecutionPlaneDeletionRejectedError,
        ExecutionPlaneDeletionUnavailableError,
        ExecutionPlaneInvalidResponseError,
        ExecutionPlaneUnavailableError,
    )


logger = structlog.stdlib.get_logger(__name__)

_SERVICE_AUTH_REJECTION_STATUS_CODES = frozenset({status.HTTP_401_UNAUTHORIZED, status.HTTP_403_FORBIDDEN})
_DELETION_REQUEST_FAILED_DETAIL = "Execution Plane could not accept the deletion request"
_SERVICE_AUTH_REJECTION_CODE = "EXECUTION_PLANE_DELETION_SERVICE_AUTH_FAILED"
_REJECTION_PROBLEM_TYPES = {
    status.HTTP_404_NOT_FOUND: PROBLEM_TYPES["resource_not_found"],
    status.HTTP_409_CONFLICT: PROBLEM_TYPES["resource_conflict"],
    status.HTTP_422_UNPROCESSABLE_ENTITY: PROBLEM_TYPES["validation_error"],
}


def execution_plane_deletion_error_handler(
    request: Request,
    exc: "ExecutionPlaneDeletionError",
) -> JSONResponse:
    """Report an uncertain deletion acknowledgement without claiming Syntara deletion succeeded."""
    logger.warning("Execution Plane deletion acknowledgement failed", detail=exc.message)
    return create_problem_details_response(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        problem_type=PROBLEM_TYPES["service_unavailable"],
        title="Execution Plane Unavailable",
        detail=exc.message,
        code="EXECUTION_PLANE_DELETION_UNAVAILABLE",
        retryable=True,
        instance=str(request.url),
    )


def execution_plane_unavailable_handler(
    request: Request,
    exc: "ExecutionPlaneUnavailableError",
) -> JSONResponse:
    """Report a retryable failure to reach Execution Plane."""
    logger.warning("Execution Plane unavailable", detail=str(exc))
    return create_problem_details_response(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        problem_type=PROBLEM_TYPES["service_unavailable"],
        title="Execution Plane Unavailable",
        detail="Execution Plane is unavailable",
        code="EXECUTION_PLANE_UNAVAILABLE",
        retryable=True,
        instance=str(request.url),
    )


def execution_plane_invalid_response_handler(
    request: Request,
    exc: "ExecutionPlaneInvalidResponseError",
) -> JSONResponse:
    """Report a deterministic Execution Plane protocol violation."""
    logger.warning("Execution Plane returned an invalid response", detail=str(exc))
    return create_problem_details_response(
        status_code=status.HTTP_502_BAD_GATEWAY,
        problem_type=PROBLEM_TYPES["provider_error"],
        title="Execution Plane Invalid Response",
        detail="Execution Plane returned an invalid response",
        code="EXECUTION_PLANE_INVALID_RESPONSE",
        retryable=False,
        instance=str(request.url),
    )


def execution_plane_deletion_unavailable_handler(
    request: Request,
    exc: "ExecutionPlaneDeletionUnavailableError",
) -> JSONResponse:
    """Report a retryable failure to obtain EP deletion acknowledgement."""
    logger.warning("Execution Plane deletion unavailable", detail=exc.message)
    return create_problem_details_response(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        problem_type=PROBLEM_TYPES["service_unavailable"],
        title="Execution Plane Unavailable",
        detail=exc.message,
        code="EXECUTION_PLANE_DELETION_UNAVAILABLE",
        retryable=True,
        instance=str(request.url),
    )


def execution_plane_deletion_invalid_response_handler(
    request: Request,
    exc: "ExecutionPlaneDeletionInvalidResponseError",
) -> JSONResponse:
    """Report a deterministic EP protocol violation without exposing its contents."""
    logger.warning("Execution Plane returned an invalid deletion response", detail=exc.message)
    return create_problem_details_response(
        status_code=status.HTTP_502_BAD_GATEWAY,
        problem_type=PROBLEM_TYPES["provider_error"],
        title="Execution Plane Invalid Response",
        detail="Execution Plane returned an invalid deletion response",
        code="EXECUTION_PLANE_DELETION_INVALID_RESPONSE",
        retryable=False,
        instance=str(request.url),
    )


def execution_plane_deletion_rejected_handler(
    request: Request,
    exc: "ExecutionPlaneDeletionRejectedError",
) -> JSONResponse:
    """Report a permanent EP rejection with its safe upstream contract."""
    upstream_status = exc.exposed_status_code
    preserves_upstream_contract = upstream_status is not None
    response_status = upstream_status if upstream_status is not None else status.HTTP_502_BAD_GATEWAY
    problem_type = _REJECTION_PROBLEM_TYPES.get(response_status, PROBLEM_TYPES["provider_error"])
    logger.warning(
        "Execution Plane deletion rejected",
        upstream_status=exc.status_code,
        response_status=response_status,
        upstream_detail=exc.detail,
        code=exc.code,
    )
    return create_problem_details_response(
        status_code=response_status,
        problem_type=problem_type,
        title="Execution Plane Deletion Rejected",
        detail=_safe_rejection_detail(exc) if preserves_upstream_contract else _DELETION_REQUEST_FAILED_DETAIL,
        code=(
            (exc.code if preserves_upstream_contract else None)
            or (
                _SERVICE_AUTH_REJECTION_CODE
                if exc.status_code in _SERVICE_AUTH_REJECTION_STATUS_CODES
                else "EXECUTION_PLANE_DELETION_REJECTED"
            )
        ),
        retryable=False,
        instance=str(request.url),
    )


def _safe_rejection_detail(exc: "ExecutionPlaneDeletionRejectedError") -> str:
    """Prefer a user-safe string from structured or plain EP rejection details."""
    if isinstance(exc.detail, str) and exc.detail:
        return exc.detail
    if isinstance(exc.detail, dict):
        message = exc.detail.get("message")
        if isinstance(message, str) and message:
            return message
    return exc.message
