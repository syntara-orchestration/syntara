"""Execution Plane transport and deletion request failures."""

from contextlib import suppress
from http import HTTPStatus
from typing import Self

import httpx

from syntara.core.exception_registry import fastapi_exception
from syntara.core.exceptions import SyntaraError

EXPOSED_REJECTION_STATUS_CODES = frozenset({HTTPStatus.NOT_FOUND, HTTPStatus.CONFLICT, HTTPStatus.UNPROCESSABLE_ENTITY})


class ExecutionPlaneError(RuntimeError):
    """Base exception for failed Execution Plane requests."""


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_unavailable_handler")
class ExecutionPlaneUnavailableError(ExecutionPlaneError):
    """Raised when EP cannot accept or answer a request temporarily."""

    def __init__(self, message: str = "Execution Plane is unavailable", *, status_code: int | None = None) -> None:
        """Describe a retryable communication failure."""
        super().__init__(message)
        self.status_code = status_code
        self.retryable = True


class ExecutionPlaneRejectedError(ExecutionPlaneError):
    """Raised when EP rejects an invalid or unauthorized request."""

    def __init__(
        self,
        message: str = "Execution Plane rejected the request",
        *,
        status_code: int | None = None,
        detail: object = None,
        code: str | None = None,
    ) -> None:
        """Retain HTTP status so callers can recover existing domain resources."""
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail
        self.code = code
        self.retryable = False

    @property
    def exposed_status_code(self) -> int | None:
        """Return the upstream status that is safe to expose to API clients."""
        return self.status_code if self.status_code in EXPOSED_REJECTION_STATUS_CODES else None

    @classmethod
    def from_response(cls, response: httpx.Response) -> Self:
        """Accept legacy string details and structured EP domain rejections."""
        detail_str = "Execution Plane rejected the request"
        raw_detail: object = None
        error_code: str | None = None
        with suppress(ValueError, AttributeError):
            error_body = response.json()
            if isinstance(error_body, dict) and "detail" in error_body:
                raw_detail = error_body["detail"]
                if isinstance(raw_detail, dict):
                    code = raw_detail.get("code")
                    error_code = code if isinstance(code, str) else None
                    message = raw_detail.get("message")
                    if isinstance(message, str):
                        raw_detail = message
                if isinstance(raw_detail, str):
                    detail_str = raw_detail
        return cls(detail_str, status_code=response.status_code, detail=raw_detail, code=error_code)


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_invalid_response_handler")
class ExecutionPlaneInvalidResponseError(ExecutionPlaneError):
    """Raised when EP returns a response that violates its transport contract."""

    def __init__(self, message: str = "Execution Plane returned an invalid response") -> None:
        """Describe a deterministic protocol failure."""
        super().__init__(message)
        self.retryable = False


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_deletion_error_handler")
class ExecutionPlaneDeletionError(SyntaraError):
    """The owner must be retained because EP deletion intent was not acknowledged."""

    def __init__(self, message: str = "Execution Plane did not acknowledge deletion") -> None:
        """Describe the failed prerequisite for deleting the Syntara owner."""
        super().__init__(message)


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_deletion_unavailable_handler")
class ExecutionPlaneDeletionUnavailableError(ExecutionPlaneDeletionError):
    """EP temporarily could not acknowledge deletion intent."""


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_deletion_invalid_response_handler")
class ExecutionPlaneDeletionInvalidResponseError(ExecutionPlaneDeletionError):
    """EP returned a response that violates its deletion transport contract."""


@fastapi_exception(handler="syntara.execution_plane.error_handlers.execution_plane_deletion_rejected_handler")
class ExecutionPlaneDeletionRejectedError(ExecutionPlaneDeletionError):
    """EP permanently rejected the deletion request."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        detail: object = None,
        code: str | None = None,
    ) -> None:
        """Retain safe rejection metadata for the API error contract."""
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail
        self.code = code

    @property
    def exposed_status_code(self) -> int | None:
        """Return the upstream status that is safe to expose to API clients."""
        return self.status_code if self.status_code in EXPOSED_REJECTION_STATUS_CODES else None
