"""Helpers and constants for API deprecation notices."""

from fastapi import Response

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
