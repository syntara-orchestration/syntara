"""Unit tests for streaming error classification.

Simplified test suite focusing on:
- Error classification logic for all error types
- Classifier precedence and edge cases
- Invocation ID handling
"""

from uuid import uuid4

import pytest

from syntara.agent_orchestrator.exceptions import (
    AgentTimeoutError,
    StructuredOutputValidationError,
    ToolDiscoveryError,
    ToolSelectionUnavailableError,
)
from syntara.agent_orchestrator.services.error_handler import (
    ERROR_TYPE_BASE_URI,
    classify_streaming_error,
)

pytestmark = pytest.mark.unit


@pytest.mark.parametrize(
    ("exception", "expected_code", "expected_retryable"),
    [
        # Timeout errors
        (TimeoutError("Request timed out after 30 seconds"), "STREAM_TIMEOUT", True),
        # Agent timeout errors (non-retryable)
        (AgentTimeoutError("Agent timed out after 300 seconds"), "AGENT_TIMEOUT", False),
        # Rate limit errors
        (Exception("API rate limit exceeded, please retry later"), "RATE_LIMIT_EXCEEDED", True),
        (Exception("HTTP 429: Too Many Requests"), "RATE_LIMIT_EXCEEDED", True),
        # Authentication errors
        (Exception("Unauthorized: Invalid API key"), "AUTHENTICATION_FAILED", False),
        (Exception("HTTP 401: Unauthorized"), "AUTHENTICATION_FAILED", False),
        (Exception("HTTP 403: Forbidden"), "AUTHENTICATION_FAILED", False),
        # Upstream server errors — any 5xx status, not just 500/502/503
        (Exception("HTTP 500: Internal Server Error"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 502: Bad Gateway"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 503: Service Unavailable"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 504: Gateway Timeout"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 520: Web Server Returned an Unknown Error"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 522: Connection Timed Out"), "UPSTREAM_ERROR", True),
        (Exception("HTTP 529: Overloaded"), "UPSTREAM_ERROR", True),
        # Network errors
        (Exception("Connection refused by host"), "CONNECTION_ERROR", True),
        (Exception("Network unreachable"), "CONNECTION_ERROR", True),
        (Exception("Network connection timeout"), "CONNECTION_ERROR", True),
        # Tool discovery/selection — classified by type, not message heuristics
        (
            ToolDiscoveryError("Failed to discover MCP integrations: ConnectionError: Tool Manager unavailable"),
            "TOOL_DISCOVERY_FAILED",
            False,
        ),
        (
            ToolDiscoveryError("Failed to discover tools from Tool Manager: ConnectionError: Tool Manager unavailable"),
            "TOOL_DISCOVERY_FAILED",
            False,
        ),
        (
            ToolDiscoveryError(
                "Enabled tools were discovered but none could be provisioned "
                "from their owning MCP integrations (enabled=['dev_tools::code_search']); "
                "refusing to continue without tools"
            ),
            "TOOL_DISCOVERY_FAILED",
            False,
        ),
        (
            ToolDiscoveryError(
                "Owning integrations returned 2 tool(s) but none matched enabled "
                "Tool Manager entries (enabled=['dev_tools::code_search']); "
                "refusing to continue without tools — check registry name/integration_id drift"
            ),
            "TOOL_DISCOVERY_FAILED",
            False,
        ),
        (
            ToolSelectionUnavailableError(
                "None of the requested tools could be provisioned "
                "(unavailable tool IDs: ['uuid-a', 'uuid-b']); "
                "refusing to continue the invocation without tools"
            ),
            "TOOL_SELECTION_UNAVAILABLE",
            False,
        ),
        # LangGraph checkpoint msgpack failures (not generic serialization errors)
        (
            TypeError("Type is not msgpack serializable: ToolMessage"),
            "TOOL_RESULT_SERIALIZATION_FAILED",
            False,
        ),
        # Unknown errors
        (ValueError("Invalid input format"), "UNKNOWN_ERROR", False),
        (Exception("Object is not serializable to JSON"), "UNKNOWN_ERROR", False),
        (Exception("Something went wrong"), "UNKNOWN_ERROR", False),
        (Exception(""), "UNKNOWN_ERROR", False),
        # A 4xx status is not a server error
        (Exception("HTTP 404: Not Found"), "UNKNOWN_ERROR", False),
        # 5xx-looking digit runs embedded in unrelated numbers are not status codes
        (Exception("Stream stopped after 1529 tokens (request id 7a520b)"), "UNKNOWN_ERROR", False),
    ],
    ids=[
        "timeout",
        "agent_timeout",
        "rate_limit_message",
        "rate_limit_status",
        "auth_message",
        "auth_401",
        "auth_403",
        "upstream_500",
        "upstream_502",
        "upstream_503",
        "upstream_504",
        "upstream_520",
        "upstream_522",
        "upstream_529",
        "network_refused",
        "network_unreachable",
        "network_timeout",
        "tool_discovery_connection_error",
        "tool_discovery_manager_connection_error",
        "tool_discovery_zero_provision",
        "tool_discovery_zero_match",
        "tool_selection_unavailable",
        "tool_result_msgpack_serialization",
        "unknown_value_error",
        "unknown_non_msgpack_serializable",
        "unknown_generic",
        "unknown_empty",
        "unknown_4xx",
        "unknown_embedded_digit_run",
    ],
)
def test_error_classification(
    exception: Exception,
    expected_code: str,
    expected_retryable: bool,  # noqa: FBT001
) -> None:
    """Test error classification for all error types."""
    invocation_id = uuid4()
    error = classify_streaming_error(exception, invocation_id)

    assert error.code == expected_code
    assert error.retryable == expected_retryable
    assert error.instance == f"/invocations/{invocation_id}"
    assert error.detail is not None
    assert error.type is not None
    assert error.title is not None
    assert error.type.startswith("https://")
    assert ERROR_TYPE_BASE_URI in error.type


@pytest.mark.parametrize(
    ("message", "expected_code"),
    [
        ("UNAUTHORIZED", "AUTHENTICATION_FAILED"),
        ("Network UNREACHABLE", "CONNECTION_ERROR"),
        ("HTTP 503", "UPSTREAM_ERROR"),
        ("RATE LIMIT EXCEEDED", "RATE_LIMIT_EXCEEDED"),
    ],
    ids=["auth_caps", "network_caps", "upstream_caps", "rate_limit_caps"],
)
def test_case_insensitive_matching(message: str, expected_code: str) -> None:
    """Test all error matching is case-insensitive."""
    error = classify_streaming_error(Exception(message))
    assert error.code == expected_code


def test_mixed_error_signals_priority() -> None:
    """Test that first matching classifier wins when multiple signals present."""
    # Message has both rate limit and connection keywords
    exception = Exception("Connection failed: Rate limit exceeded")
    error = classify_streaming_error(exception)

    # Rate limit should match first (comes before connection check)
    assert error.code == "RATE_LIMIT_EXCEEDED"


@pytest.mark.parametrize(
    "message",
    [
        "HTTP 429: Too Many Requests; upstream returned 502",
        "Upstream error 520 (previous attempt got 429)",
    ],
    ids=["429_with_5xx", "5xx_with_429"],
)
def test_5xx_not_masked_by_rate_limit_check(message: str) -> None:
    """A genuine 5xx must win over an incidental 429 mention in the message."""
    error = classify_streaming_error(Exception(message))

    assert error.code == "UPSTREAM_ERROR"
    assert error.retryable is True


@pytest.mark.parametrize(
    "message",
    [
        "HTTP 401: Unauthorized; upstream provider returned 500",
        "HTTP 403: Forbidden (gateway 503)",
    ],
    ids=["401_with_5xx", "403_with_5xx"],
)
def test_5xx_not_masked_by_auth_check(message: str) -> None:
    """A genuine 5xx must win over an incidental 401/403 mention in the message."""
    error = classify_streaming_error(Exception(message))

    assert error.code == "UPSTREAM_ERROR"
    assert error.retryable is True


def test_tool_discovery_not_misclassified_as_llm_network_error() -> None:
    """ToolDiscoveryError with ConnectionError in the message must not look like LLM network failure."""
    exception = ToolDiscoveryError("Failed to discover MCP integrations: ConnectionError: Tool Manager unavailable")
    error = classify_streaming_error(exception, uuid4())

    assert error.code == "TOOL_DISCOVERY_FAILED"
    assert error.retryable is False
    assert error.title == "Tool Discovery Failed"
    assert "LLM" not in error.title
    # Stream detail uses a client-safe string; raw exception text stays in logs only.
    assert "ConnectionError" not in (error.detail or "")
    assert "Tool Manager unavailable" not in (error.detail or "")
    assert "could not be discovered" in (error.detail or "")


def test_structured_output_validation_classified_by_type() -> None:
    """StructuredOutputValidationError gets a typed friendly detail, not the generic streaming fallback."""
    exception = StructuredOutputValidationError(invocation_id=str(uuid4()))
    error = classify_streaming_error(exception, uuid4())

    assert error.code == "STRUCTURED_OUTPUT_VALIDATION_FAILED"
    assert error.retryable is True
    assert error.title == "Structured Output Validation Failed"
    assert "did not match the response schema" in (error.detail or "")
    assert error.code != "UNKNOWN_ERROR"


def test_tool_selection_not_default_llm_streaming_error() -> None:
    """ToolSelectionUnavailableError must not fall through to UNKNOWN_ERROR / LLM Streaming Error."""
    exception = ToolSelectionUnavailableError(
        "None of the requested tools could be provisioned "
        "(unavailable tool IDs: ['uuid-missing']); "
        "refusing to continue the invocation without tools"
    )
    error = classify_streaming_error(exception, uuid4())

    assert error.code == "TOOL_SELECTION_UNAVAILABLE"
    assert error.retryable is False
    assert error.title == "Selected Tools Unavailable"
    assert error.code != "UNKNOWN_ERROR"
    # Stream detail uses a client-safe string; raw exception text (incl. UUIDs) stays in logs only.
    assert "uuid-missing" not in (error.detail or "")
    assert "Verify tool availability" in (error.detail or "")


def test_tool_discovery_zero_match_uses_client_safe_detail() -> None:
    """Stream detail must use a stable client-safe string, not raw exception text."""
    raw_detail = (
        "Owning integrations returned 4 tool(s) but none matched enabled Tool Manager entries "
        "(enabled=['a::t1', 'b::t2']); refusing to continue without tools "
        "-- check registry name/integration_id drift"
    )
    error = classify_streaming_error(ToolDiscoveryError(raw_detail), uuid4())

    assert error.code == "TOOL_DISCOVERY_FAILED"
    # Client-safe detail, not the raw exception text with internal names.
    expected_detail = (
        "Required tools could not be discovered or provisioned. Check integration connectivity and tool configuration."
    )
    assert error.detail == expected_detail
    assert error.retryable is False


def test_agent_timeout_classified_as_non_retryable() -> None:
    """AgentTimeoutError produces AGENT_TIMEOUT code, is non-retryable, and preserves detail."""
    timeout_msg = "Agent execution exceeded 300s timeout"
    exception = AgentTimeoutError(timeout_msg)
    invocation_id = uuid4()

    error = classify_streaming_error(exception, invocation_id)

    assert error.code == "AGENT_TIMEOUT"
    assert error.retryable is False
    assert error.title == "Agent Timeout"
    assert error.detail == timeout_msg
    assert error.type == f"{ERROR_TYPE_BASE_URI}/timeout-error"
    assert error.instance == f"/invocations/{invocation_id}"


def test_agent_timeout_takes_precedence_over_builtin_timeout() -> None:
    """AgentTimeoutError (subclass) must not fall through to TimeoutError classifier."""
    exception = AgentTimeoutError("timeout")
    error = classify_streaming_error(exception, uuid4())

    # Must be AGENT_TIMEOUT not STREAM_TIMEOUT
    assert error.code == "AGENT_TIMEOUT"
    assert error.retryable is False


def test_tool_result_serialization_failure_not_generic_llm_error() -> None:
    """Tool-result serialization failures must surface distinctly.

    A LangGraph checkpoint TypeError for a non-msgpack-serializable ToolMessage
    must surface as an actionable tool-result serialization category, not fall
    through to the generic UNKNOWN_ERROR / "LLM Streaming Error" bucket.
    """
    invocation_id = uuid4()
    exception = TypeError("Type is not msgpack serializable: ToolMessage")
    error = classify_streaming_error(exception, invocation_id)

    assert error.code == "TOOL_RESULT_SERIALIZATION_FAILED"
    assert error.retryable is False
    assert error.title == "Tool Result Serialization Failed"
    assert error.type == f"{ERROR_TYPE_BASE_URI}/tool-result-serialization-error"
    assert error.instance == f"/invocations/{invocation_id}"
    assert error.code != "UNKNOWN_ERROR"
    assert "could not be serialized" in (error.detail or "")


def test_multiple_invocations_independent() -> None:
    """Test that different invocation IDs produce different instance fields."""
    exception = TimeoutError("Timeout")
    invocation_id1 = uuid4()
    invocation_id2 = uuid4()

    error1 = classify_streaming_error(exception, invocation_id1)
    error2 = classify_streaming_error(exception, invocation_id2)

    assert error1.instance == f"/invocations/{invocation_id1}"
    assert error2.instance == f"/invocations/{invocation_id2}"
    assert error1.instance != error2.instance
