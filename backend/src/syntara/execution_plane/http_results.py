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


def http_failure_error(result: dict[str, Any], method: str, *, allow_retry: bool = False) -> ApplicationError:
    """Permit another request only for a classified transient, safely repeatable failure."""
    repeatable = method.upper() in {"GET", "HEAD", "OPTIONS"} or result.get("outcome") == "not_started"
    retryable = allow_retry and result.get("retryable") is True and repeatable
    message = str(result.get("error", "HTTP workload failed"))
    return ApplicationError(
        message,
        result,
        type="HttpRequestTransientError" if retryable else "HttpRequestExecutionError",
        non_retryable=not retryable,
    )


def project_http_error(error: ApplicationError, outputs: dict[str, str] | None) -> ApplicationError:
    """Remove suppressed response fields from a structured HTTP activity failure."""
    if error.type not in {"HttpRequestTransientError", "HttpRequestExecutionError"} or not error.details:
        return error
    result = error.details[0]
    if not isinstance(result, dict) or not isinstance(result.get("output"), dict):
        return error
    try:
        projected_result = project_http_result(result, outputs)
    except ApplicationError:
        projected_result = {**result, "output": {}}
    return ApplicationError(error.message, projected_result, type=error.type, non_retryable=error.non_retryable)
