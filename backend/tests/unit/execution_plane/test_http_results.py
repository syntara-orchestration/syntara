"""HTTP failure classification and selected-result handling."""

import pytest

from syntara.execution_plane.http_results import http_failure_error


@pytest.mark.parametrize(
    ("method", "outcome", "transient", "retryable"),
    [
        ("GET", "not_completed", True, True),
        ("HEAD", "not_completed", True, True),
        ("POST", "not_completed", True, False),
        ("POST", "not_started", True, True),
        ("GET", "not_completed", False, False),
        ("DELETE", "not_completed", True, False),
    ],
)
def test_http_retry_classification_requires_safe_reexecution(method, outcome, transient, retryable):
    error = http_failure_error(
        {"error": "upstream unavailable", "retryable": transient, "outcome": outcome}, method, allow_retry=True
    )
    assert error.non_retryable is not retryable
    assert error.type == ("HttpRequestTransientError" if retryable else "HttpRequestExecutionError")
