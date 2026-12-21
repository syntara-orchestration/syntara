"""Submit an HTTP request to the registered Action on the selected or default target."""

from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.core.config.base import get_settings
from syntara.execution_plane.http_results import http_failure_error, project_http_error, project_http_result
from syntara.workflow_core.models import APIExecutorParameters, ExecutionTargetProfile
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import (
    ExecutionPlaneWorkTerminalError,
    _dispatch_to_ep,
)
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_TIMEOUT_SECONDS_KEY

HTTP_CREDENTIAL_RECIPE = "syntara.http.credential"
_MAX_HTTP_TIMEOUT_SECONDS = 3600
_HTTP_ALLOWED_HOSTS_CONTEXT_KEY = "workflowHttpRequestAllowedHosts"


def _http_input_mapping(values: object, field: str) -> dict[str, object]:
    if not isinstance(values, dict) or any(not isinstance(name, str) for name in values):
        message = f"HTTP {field} must be an object with string keys for EP"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    return values


def _http_headers(values: object) -> dict[str, str]:
    headers = _http_input_mapping(values, "headers")
    if any(not isinstance(value, str) for value in headers.values()):
        message = "HTTP header values must be strings for EP"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    if any(name.lower() in {"authorization", "proxy-authorization", "cookie", "x-api-key"} for name in headers):
        message = "HTTP EP authentication must use a stored credential binding"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    return {name: value for name, value in headers.items() if isinstance(value, str)}


def _http_query_params(values: object) -> dict[str, str]:
    raw_params = _http_input_mapping(values, "query_params")
    query_params: dict[str, str] = {}
    for name, value in raw_params.items():
        if value is None:
            query_params[name] = ""
        elif isinstance(value, bool):
            query_params[name] = str(value).lower()
        elif isinstance(value, (str, int, float)):
            query_params[name] = str(value)
        else:
            message = "HTTP query parameter values must be strings, numbers, booleans, or null for EP"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
    return query_params


def http_workload_inputs(inputs: dict[str, Any]) -> dict[str, Any]:
    """Copy only fields declared by the HTTP Action's public input schema."""
    try:
        if urlsplit(str(inputs.get("url", ""))).username is not None:
            message = "HTTP EP does not accept credentials embedded in the request URL"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
    except ValueError:
        message = "HTTP EP request URL is invalid"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    result = {
        key: inputs[key]
        for key in ("url", "method", "body", "follow_redirects")
        if key in inputs and inputs[key] is not None
    }
    result["headers"] = _http_headers(inputs.get("headers") or {})
    result["query_params"] = _http_query_params(inputs.get("query_params") or {})
    timeout = inputs.get(ENGINE_TIMEOUT_SECONDS_KEY, 30)
    if type(timeout) is not int or not 1 <= timeout <= _MAX_HTTP_TIMEOUT_SECONDS:
        message = "HTTP timeout must be between 1 and 3600 seconds"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    result["timeout_seconds"] = timeout
    result[ENGINE_TIMEOUT_SECONDS_KEY] = timeout
    return result


def _http_target_id(config: APIExecutorParameters) -> UUID | None:
    """Return an explicitly selected target, or None to use EP default routing."""
    if not config.url and not (config.credential_bindings or config.credential_id):
        message = "HTTP EP requires a URL or a Secret URL credential"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    if isinstance(config.execution_profile, ExecutionTargetProfile):
        return config.execution_profile.execution_target_id
    return None


def _bound_http_inputs(inputs: dict[str, Any], config: APIExecutorParameters) -> dict[str, Any]:
    """Add HTTP executor values and standard credential bindings to Action inputs."""
    workload_inputs = http_workload_inputs(inputs)
    if config.url:
        workload_inputs["url"] = config.url
    else:
        workload_inputs.pop("url", None)
    workload_inputs.update(method=config.method.value, body=config.body)
    if config.credential_bindings:
        if len(config.credential_bindings) != 1:
            message = "HTTP requests support one credential binding"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
        binding = config.credential_bindings[0]
        if config.credential_id or binding.credential_recipe_id != HTTP_CREDENTIAL_RECIPE:
            message = "Select a single HTTP project credential before running this request"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
        workload_inputs["credential_bindings"] = [binding.model_dump(mode="json")]
        workload_inputs["credential_name"] = HTTP_CREDENTIAL_RECIPE
    elif config.credential_id:
        workload_inputs["credential_id"] = config.credential_id
        workload_inputs["credential_name"] = HTTP_CREDENTIAL_RECIPE
    return workload_inputs


async def dispatch_http_to_ep(
    inputs: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    config: APIExecutorParameters,
    canvas_node_id: str | None = None,
) -> dict[str, Any]:
    """Execute the registered HTTP Action through EP using selected or default routing."""
    target_id = _http_target_id(config)
    try:
        execution_uuid = UUID(execution_id)
    except ValueError:
        message = "Invalid execution ID"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    workload_inputs = _bound_http_inputs(inputs, config)
    runtime_context: dict[str, object] = {}
    # This is trusted operator configuration, not workflow input. Carry it with
    # the EP work item so the HTTP Action enforces the same host policy as the
    # in-process activity.
    allowed_hosts = get_settings().workflow_http_request_allowed_hosts
    if allowed_hosts:
        runtime_context[_HTTP_ALLOWED_HOSTS_CONTEXT_KEY] = list(allowed_hosts)
    if inputs.get("_http_request_retries_v1") is True:
        runtime_context["httpRequestRetries"] = True
    try:
        result = await _dispatch_to_ep(
            workload_inputs,
            None,
            execution_uuid,
            canvas_node_id or activity.info().activity_id,
            target_id,
            "http-request",
            runtime_context_additions=runtime_context or None,
        )
    except ExecutionPlaneWorkTerminalError as error:
        if error.state != "failed":
            raise
        failure = http_failure_error(
            error.work_result, config.method.value, allow_retry=runtime_context.get("httpRequestRetries") is True
        )
        raise project_http_error(failure, output_config) from error
    except ApplicationError as error:
        mapped_error = project_http_error(error, output_config)
        if mapped_error is error:
            raise
        raise mapped_error from error
    if result is None:
        activity.raise_complete_async()
    return project_http_result(result, output_config) if result is not None else {}
