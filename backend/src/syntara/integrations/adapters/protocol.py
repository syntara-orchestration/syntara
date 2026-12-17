"""Adapter protocol and result types for integration validation and discovery."""

from __future__ import annotations

from collections.abc import Sequence  # noqa: TC003 — runtime import for classify_http_error
from datetime import datetime  # noqa: TC003 — runtime import required by SQLModel field
from enum import StrEnum
from typing import TYPE_CHECKING, Annotated, Protocol, runtime_checkable

if TYPE_CHECKING:
    from typing import Any

from httpx import HTTPStatusError, codes
from pydantic import WithJsonSchema
from sqlmodel import SQLModel


class HealthCheckErrorType(StrEnum):
    """Classification of health check failures."""

    AUTH_FAILURE = "auth_failure"
    CONNECTION_ERROR = "connection_error"
    RATE_LIMIT = "rate_limit"
    SSL_ERROR = "ssl_error"
    TIMEOUT = "timeout"
    MTLS_UNTRUSTED_CA = "mtls_untrusted_ca"
    MTLS_INVALID_CLIENT_CERTIFICATE = "mtls_invalid_client_certificate"
    MTLS_INVALID_PRIVATE_KEY = "mtls_invalid_private_key"
    MTLS_WRONG_PASSPHRASE = "mtls_wrong_passphrase"  # noqa: S105 - error code, not a secret
    MTLS_CERTIFICATE_KEY_MISMATCH = "mtls_certificate_key_mismatch"
    MTLS_HOSTNAME_MISMATCH = "mtls_hostname_mismatch"
    MTLS_HANDSHAKE_FAILED = "mtls_handshake_failed"


class DiscoveredLLMModel(SQLModel):
    """A model discovered from an LLM provider."""

    id: str
    name: str
    description: str | None = None


class DiscoveredToolParameter(SQLModel):
    """A parameter belonging to a discovered tool."""

    name: str
    type: str = "string"
    description: str = ""
    required: bool = False


class DiscoveredTool(SQLModel):
    """A tool discovered from an MCP server.

    Carries parameter information so that _sync_mcp_tools() can do a full
    upsert without re-fetching from MCP.
    """

    name: str
    description: str | None = None
    parameters: list[DiscoveredToolParameter] | None = None


class ValidateResult(SQLModel):
    """Result of a lightweight connectivity ping (validate endpoint).

    Contains only connection-health fields. No resource discovery fields.
    """

    success: bool
    checked_at: datetime
    error: str | None = None
    error_type: HealthCheckErrorType | None = None


class DiscoverResult(SQLModel):
    """Result of a resource-discovery operation (discover endpoint).

    Returned by the unsaved-connection test (POST /integrations/discover)
    and used internally by refresh_resources() to drive tool sync.
    """

    success: bool
    checked_at: datetime
    error: str | None = None
    error_type: HealthCheckErrorType | None = None
    discovered_tools: list[DiscoveredTool] | None = None
    discovered_models: list[DiscoveredLLMModel] | None = None


_LEGACY_HEALTH_ERRORS = frozenset(error for error in HealthCheckErrorType if not error.value.startswith("mtls_"))
LegacyHealthCheckError = Annotated[
    HealthCheckErrorType,
    WithJsonSchema({"type": "string", "enum": sorted(error.value for error in _LEGACY_HEALTH_ERRORS)}),
]


class LegacyValidateResult(ValidateResult):
    """Connection result using the original integration error values."""

    error_type: LegacyHealthCheckError | None = None

    @classmethod
    def from_result(cls, result: ValidateResult) -> LegacyValidateResult:
        """Keep TLS failures within the original wire contract."""
        return cls.model_validate(result.model_dump() | {"error_type": _legacy_error_type(result.error_type)})


class LegacyDiscoverResult(DiscoverResult):
    """Discovery result using the original integration error values."""

    error_type: LegacyHealthCheckError | None = None

    @classmethod
    def from_result(cls, result: DiscoverResult) -> LegacyDiscoverResult:
        """Keep TLS failures within the original wire contract."""
        return cls.model_validate(result.model_dump() | {"error_type": _legacy_error_type(result.error_type)})


def _legacy_error_type(error_type: HealthCheckErrorType | None) -> HealthCheckErrorType | None:
    if error_type is None or error_type in _LEGACY_HEALTH_ERRORS:
        return error_type
    return HealthCheckErrorType.SSL_ERROR


def classify_http_error(
    errors: Sequence[BaseException],
) -> tuple[HealthCheckErrorType, str]:
    """Classify HTTP status errors into auth vs. connection failures.

    Shared by all adapter implementations. Iterates errors and returns
    AUTH_FAILURE for 401/403, RATE_LIMIT for 429, CONNECTION_ERROR for other HTTP statuses.
    """
    # Guard against empty errors list (defensive programming for error handling code)
    if not errors:
        return (HealthCheckErrorType.CONNECTION_ERROR, "Request failed: unknown")

    # Find first HTTP status error
    for error in errors:
        if isinstance(error, HTTPStatusError):
            status = error.response.status_code

            # Map specific status codes to error types and messages
            if status in (codes.UNAUTHORIZED, codes.FORBIDDEN):
                error_type = HealthCheckErrorType.AUTH_FAILURE
                message = f"Authentication failed: HTTP {status}"
            elif status == codes.TOO_MANY_REQUESTS:
                error_type = HealthCheckErrorType.RATE_LIMIT
                message = f"Rate limit exceeded: HTTP {status}"
            elif status == codes.METHOD_NOT_ALLOWED:
                error_type = HealthCheckErrorType.CONNECTION_ERROR
                message = f"Method not allowed: HTTP {status}"
            elif status == codes.NOT_FOUND:
                error_type = HealthCheckErrorType.CONNECTION_ERROR
                message = f"Endpoint not found: HTTP {status}"
            else:
                error_type = HealthCheckErrorType.CONNECTION_ERROR
                message = f"HTTP error: {status}"

            return (error_type, message)

    # No HTTP status error found
    return (
        HealthCheckErrorType.CONNECTION_ERROR,
        f"Request failed: {type(errors[0]).__name__}" if errors else "HTTP error: unknown",
    )


@runtime_checkable
class IntegrationAdapter(Protocol):
    """Protocol for integration adapters.

    Each integration type (LLM, MCP, Ansible Automation Platform) implements this protocol.
    The adapter receives its typed configuration via the constructor; the
    validate and discover methods only take per-call parameters.

    The resolved_credential parameter is the extra_vars dict produced by
    InjectorResolver.resolve() — not the raw secret dict from SecretService.
    The service layer performs both decryption and injector resolution before
    calling the adapter.
    """

    async def validate(
        self,
        resolved_credential: dict[str, Any],
        timeout_seconds: int,
    ) -> ValidateResult:
        """Run a lightweight connectivity ping against the external service."""
        ...

    async def discover(
        self,
        resolved_credential: dict[str, Any],
        timeout_seconds: int,
    ) -> DiscoverResult:
        """Discover resources (tools, models) from the external service."""
        ...
