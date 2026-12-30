"""Logical HTTP activity identity across explicit request retries."""

import re
from collections.abc import Sequence

_HTTP_OCCURRENCE_ID = re.compile(r"^http:([a-zA-Z_][a-zA-Z0-9_]*):((?:[0-9]+(?:\.[0-9]+)*)?)$")
_AMBIGUOUS_CANVAS_SUFFIX = re.compile(r"_iter_\d+$")

_HTTP_RETRY_ID = re.compile(r"^__internal__http_retry_([2-9]|[1-9]\d+)::(.+)$")


def split_http_retry_id(activity_id: str) -> tuple[str, int]:
    """Unwrap the reserved HTTP retry namespace without changing user node IDs."""
    match = _HTTP_RETRY_ID.fullmatch(activity_id)
    return (match.group(2), int(match.group(1))) if match else (activity_id, 1)


def http_occurrence_id(node_id: str, path: Sequence[int]) -> str:
    """Encode HTTP loop paths separately from the authored canvas ID."""
    if not path and not _AMBIGUOUS_CANVAS_SUFFIX.search(node_id) and not node_id.startswith("__internal__"):
        return node_id
    return f"http:{node_id}:{'.'.join(str(index) for index in path)}"


def parse_http_occurrence_id(activity_id: str) -> tuple[str, list[int]] | None:
    """Decode the versioned occurrence, including when wrapped by a request retry."""
    match = _HTTP_OCCURRENCE_ID.fullmatch(split_http_retry_id(activity_id)[0])
    if match is None:
        return None
    path = match.group(2)
    return match.group(1), [int(index) for index in path.split(".")] if path else []
