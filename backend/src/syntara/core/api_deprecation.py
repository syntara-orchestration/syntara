"""Helpers and middleware for API deprecation notices."""

from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

from syntara.api.constants import API_V1_PATH_PREFIX
from syntara.core.error_handlers import generic_exception_handler

IDENTITY_LINKING_DEPRECATION_NOTICE = (
    "Identity linking and transfer are deprecated and unsupported. Existing identity links are unaffected."
)
IDENTITY_LINKING_DEPRECATION_DOCS_URL = (
    "https://docs.redhat.com/en/documentation/automation_orchestrator/2026.8/configure-manage_identity_provider_links"
)


def add_identity_linking_deprecation_notice(response: Response) -> None:
    """Attach a non-breaking deprecation notice and its documentation link."""
    response.headers["X-API-Deprecation-Notice"] = IDENTITY_LINKING_DEPRECATION_NOTICE
    response.headers["Link"] = f'<{IDENTITY_LINKING_DEPRECATION_DOCS_URL}>; rel="deprecation"'


def is_identity_linking_attach_request(request: Request) -> bool:
    """Return whether a request targets the deprecated identity-attach endpoint."""
    if request.method != "POST":
        return False

    path_prefix = f"{API_V1_PATH_PREFIX}/users/"
    if not request.url.path.startswith(path_prefix):
        return False

    path_parts = request.url.path[len(path_prefix) :].split("/")
    match path_parts:
        case [user_id, "identities"] if user_id:
            return True
        case _:
            return False


class IdentityLinkingDeprecationMiddleware(BaseHTTPMiddleware):
    """Add deprecation headers to every response from the identity-attach endpoint."""

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        """Add notice headers to matching responses after the endpoint returns."""
        response = await call_next(request)
        if is_identity_linking_attach_request(request):
            add_identity_linking_deprecation_notice(response)
        return response


def identity_linking_generic_exception_handler(request: Request, exc: Exception) -> Response:
    """Attach the deprecation notice to unexpected identity-attach errors."""
    response = generic_exception_handler(request, exc)
    if is_identity_linking_attach_request(request):
        add_identity_linking_deprecation_notice(response)
    return response
