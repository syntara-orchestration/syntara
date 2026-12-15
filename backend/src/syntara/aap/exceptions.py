"""Domain exceptions for AAP proxy endpoints."""

from syntara.core.exception_registry import fastapi_exception
from syntara.core.exceptions import SyntaraError


@fastapi_exception(handler="syntara.aap.error_handlers.aap_not_configured_handler")
class AAPNotConfiguredError(SyntaraError):
    """AAP Controller integration is missing, disabled, or not resolvable."""


@fastapi_exception(handler="syntara.aap.error_handlers.aap_connection_error_handler")
class AAPConnectionError(SyntaraError):
    """Cannot connect to AAP Controller (network error, timeout)."""


@fastapi_exception(handler="syntara.aap.error_handlers.aap_credential_not_authorized_handler")
class AAPCredentialNotAuthorizedError(SyntaraError):
    """Caller lacks credential:use permission for the selected AAP credential."""


@fastapi_exception(handler="syntara.aap.error_handlers.aap_authentication_error_handler")
class AAPAuthenticationError(SyntaraError):
    """AAP returned 401/403 — invalid token or credentials."""


@fastapi_exception(handler="syntara.aap.error_handlers.aap_upstream_error_handler")
class AAPUpstreamError(SyntaraError):
    """AAP returned an unexpected error (4xx/5xx other than auth)."""
