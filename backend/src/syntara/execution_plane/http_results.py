"""HTTP result projection before values enter Temporal history."""

from typing import Any

from temporalio.exceptions import ApplicationError

from syntara.workflow_core.output_mapping import OutputMappingError, apply_output_mapping


def project_http_result(result: dict[str, Any], outputs: dict[str, str] | None) -> dict[str, Any]:
    """Apply the workflow's HTTP output mapping after full-contract validation."""
    try:
        return {**result, "output": apply_output_mapping(result["output"], outputs)}
    except OutputMappingError as error:
        message = str(error)
        raise ApplicationError(message, type="OutputMappingError", non_retryable=True) from error


def http_failure_error(result: dict[str, Any], method: str) -> ApplicationError:
    """Permit another request only for a classified transient, safely repeatable failure."""
    repeatable = method.upper() in {"GET", "HEAD", "OPTIONS"} or result.get("outcome") == "not_started"
    retryable = result.get("retryable") is True and repeatable
    message = str(result.get("error", "HTTP workload failed"))
    return ApplicationError(
        message,
        result,
        type="HttpRequestTransientError" if retryable else "HttpRequestExecutionError",
        non_retryable=not retryable,
    )
