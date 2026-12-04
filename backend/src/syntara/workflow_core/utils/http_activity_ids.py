"""Logical HTTP activity identity across explicit request retries."""

import re

_HTTP_RETRY_ID = re.compile(r"^__internal__http_retry_([2-9]|[1-9][0-9]+)::(.+)$")


def split_http_retry_id(activity_id: str) -> tuple[str, int]:
    """Unwrap the reserved HTTP retry namespace without changing user node IDs."""
    match = _HTTP_RETRY_ID.fullmatch(activity_id)
    return (match.group(2), int(match.group(1))) if match else (activity_id, 1)
