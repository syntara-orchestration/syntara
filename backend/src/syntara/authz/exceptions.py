"""Authorization exceptions."""

from typing import TYPE_CHECKING

from fastapi import Request, status
from fastapi.responses import JSONResponse

from syntara.core.error_handlers import PROBLEM_TYPES, create_problem_details_response
from syntara.core.exception_registry import fastapi_exception
from syntara.core.exceptions import SyntaraError
from syntara.metrics.types import AuthFailureType

if TYPE_CHECKING:
    from uuid import UUID


def authorization_denied_handler(
    request: Request,
    exc: "AuthorizationDeniedError",
) -> JSONResponse:
    """Handle authorization denied errors with RFC 9457 problem details."""
    return create_problem_details_response(
        status_code=status.HTTP_403_FORBIDDEN,
        problem_type=PROBLEM_TYPES["forbidden"],
        title="Authorization Denied",
        detail=exc.message,
        code="AUTHORIZATION_DENIED",
        instance=str(request.url),
    )


@fastapi_exception(handler=authorization_denied_handler)
class AuthorizationDeniedError(SyntaraError):
    """Raised when a user is not authorized to perform an action."""


def internal_service_required_handler(
    request: Request,
    exc: "InternalServiceRequiredError",
) -> JSONResponse:
    """Return the standard 403 and tag it so the metrics middleware counts an auth failure."""
    response = authorization_denied_handler(request, exc)
    response.headers["X-Auth-Failure-Type"] = AuthFailureType.INTERNAL_SERVICE_REQUIRED
    return response


@fastapi_exception(handler=internal_service_required_handler)
class InternalServiceRequiredError(AuthorizationDeniedError):
    """Raised when a caller other than an mTLS-authenticated internal service hits an internal endpoint."""

    def __init__(self, message: str, *, reason: str) -> None:
        """Initialize with a short machine-readable rejection reason."""
        super().__init__(message)
        self.reason = reason


def _not_found_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_404_NOT_FOUND,
        problem_type=PROBLEM_TYPES["resource_not_found"],
        title="Not Found",
        detail=exc.message,
        code="RESOURCE_NOT_FOUND",
        instance=str(request.url),
    )


def _conflict_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_409_CONFLICT,
        problem_type=PROBLEM_TYPES["name_conflict"],
        title="Name Conflict",
        detail=exc.message,
        code="NAME_CONFLICT",
        instance=str(request.url),
    )


def _builtin_protection_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_403_FORBIDDEN,
        problem_type=PROBLEM_TYPES["forbidden"],
        title="Builtin Resource Protected",
        detail=exc.message,
        code="BUILTIN_PROTECTED",
        instance=str(request.url),
    )


@fastapi_exception(handler=_not_found_handler)
class PolicyNotFoundError(SyntaraError):
    """Raised when a policy is not found."""


@fastapi_exception(handler=_not_found_handler)
class RoleNotFoundError(SyntaraError):
    """Raised when a role is not found."""


@fastapi_exception(handler=_not_found_handler)
class ProjectNotFoundError(SyntaraError):
    """Raised when a project is not found."""


@fastapi_exception(handler=_builtin_protection_handler)
class BuiltinProtectionError(SyntaraError):
    """Raised when attempting to modify or delete a builtin resource."""


def _default_project_protection_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_403_FORBIDDEN,
        problem_type=PROBLEM_TYPES["forbidden"],
        title="Default Project Protected",
        detail=exc.message,
        code="DEFAULT_PROJECT_PROTECTED",
        instance=str(request.url),
    )


@fastapi_exception(handler=_default_project_protection_handler)
class DefaultProjectProtectionError(SyntaraError):
    """Raised when attempting to delete the default project."""


def _project_active_executions_handler(request: Request, exc: "ProjectHasActiveExecutionsError") -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_409_CONFLICT,
        problem_type=PROBLEM_TYPES["resource_conflict"],
        title="Project Has Active Executions",
        detail=exc.message,
        code="PROJECT_HAS_ACTIVE_EXECUTIONS",
        retryable=True,
        instance=str(request.url),
    )


@fastapi_exception(handler=_project_active_executions_handler)
class ProjectHasActiveExecutionsError(SyntaraError):
    """Raised when a project cannot be deleted because it has non-terminal executions."""

    def __init__(self, project_id: "UUID", active_count: int) -> None:
        """Initialize with project ID and active execution count."""
        self.project_id = project_id
        self.active_count = active_count
        plural = "s" if active_count != 1 else ""
        super().__init__(
            f"Cannot delete project: {active_count} execution{plural} still running. "
            "Wait for them to complete or cancel them first."
        )


@fastapi_exception(handler=_conflict_handler)
class PolicyNameConflictError(SyntaraError):
    """Raised when a policy name already exists in the same scope."""


@fastapi_exception(handler=_conflict_handler)
class RoleNameConflictError(SyntaraError):
    """Raised when a role name already exists in the same scope."""


def _invalid_action_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        problem_type=PROBLEM_TYPES["validation_error"],
        title="Invalid Resource Action",
        detail=exc.message,
        code="INVALID_RESOURCE_ACTION",
        instance=str(request.url),
    )


@fastapi_exception(handler=_invalid_action_handler)
class InvalidResourceActionError(SyntaraError):
    """Raised when a policy statement references an unregistered resource:action pair."""


@fastapi_exception(handler="syntara.authz.exceptions._invalid_action_handler")
class DenyEffectNotAllowedError(SyntaraError):
    """Raised when a deny statement targets an ineligible action or scope."""


def _invalid_condition_handler(request: Request, exc: SyntaraError) -> JSONResponse:
    return create_problem_details_response(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        problem_type=PROBLEM_TYPES["validation_error"],
        title="Invalid Policy Condition",
        detail=exc.message,
        code="INVALID_POLICY_CONDITION",
        instance=str(request.url),
    )


@fastapi_exception(handler=_invalid_condition_handler)
class InvalidConditionError(SyntaraError):
    """Raised when a policy statement condition value has an unusable shape."""


class InvalidNodeKindError(InvalidResourceActionError):
    """Raised when step-type policy selectors are invalid."""
