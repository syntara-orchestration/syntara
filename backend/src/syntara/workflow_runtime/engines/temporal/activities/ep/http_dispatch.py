"""Submit an explicitly selected HTTP request to its registered Action."""

from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.execution_plane.http_results import project_http_error, project_http_result
from syntara.execution_plane.registry.constants import HTTP_BEARER_RECIPE
from syntara.workflow_core.models import APIExecutorParameters, ExecutionTargetProfile
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import _dispatch_to_ep
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_TIMEOUT_SECONDS_KEY


def http_workload_inputs(inputs: dict[str, Any]) -> dict[str, Any]:
    """Copy only fields declared by the HTTP Action's public input schema."""
    try:
        if urlsplit(str(inputs.get("url", ""))).username is not None:
            message = "HTTP EP does not accept credentials embedded in the request URL"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
    except ValueError:
        message = "HTTP EP request URL is invalid"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    result = {key: inputs[key] for key in ("url", "method", "body", "follow_redirects") if key in inputs}
    for field in ("headers", "query_params"):
        values = inputs.get(field) or {}
        if not isinstance(values, dict) or any(not isinstance(value, str) for value in values.values()):
            message = f"HTTP {field} values must be strings for EP"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
        if field == "headers" and any(
            str(name).lower() in {"authorization", "proxy-authorization", "cookie", "x-api-key"} for name in values
        ):
            message = "HTTP EP authentication must use a stored credential binding"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
        result[field] = values
    timeout = inputs.get(ENGINE_TIMEOUT_SECONDS_KEY, 30)
    result["timeout_seconds"] = timeout
    result[ENGINE_TIMEOUT_SECONDS_KEY] = timeout
    return result


def _http_target_id(config: APIExecutorParameters) -> UUID:
    """Validate the selected HTTP execution target."""
    if not isinstance(config.execution_profile, ExecutionTargetProfile):
        message = "HTTP EP requires an execution target"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    if not config.url:
        message = "HTTP EP requires a public URL"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    return config.execution_profile.execution_target_id


def _bound_http_inputs(inputs: dict[str, Any], config: APIExecutorParameters) -> dict[str, Any]:
    """Add HTTP executor values and standard credential bindings to Action inputs."""
    workload_inputs = http_workload_inputs(inputs)
    workload_inputs.update(url=config.url, method=config.method.value, body=config.body)
    if config.credential_bindings or config.credential_id:
        workload_inputs["credential_name"] = HTTP_BEARER_RECIPE
    if config.credential_bindings:
        workload_inputs["credential_bindings"] = [
            binding.model_dump(mode="json") for binding in config.credential_bindings
        ]
    if config.credential_id:
        # Keep compatibility with existing HTTP workflow definitions. The shared
        # dispatcher converts this legacy single credential into the Action's recipe binding.
        workload_inputs["credential_id"] = config.credential_id
    return workload_inputs


async def dispatch_http_to_ep(
    inputs: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    config: APIExecutorParameters,
    canvas_node_id: str | None = None,
) -> dict[str, Any]:
    """Execute an explicitly selected HTTP Action with ordinary credential bindings."""
    target_id = _http_target_id(config)
    try:
        execution_uuid = UUID(execution_id)
    except ValueError:
        message = "Invalid execution ID"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    workload_inputs = _bound_http_inputs(inputs, config)
    runtime_context: dict[str, object] = {}
    if inputs.get("_http_request_retries_v1") is True:
        runtime_context["httpRequestRetries"] = True
    try:
        result = await _dispatch_to_ep(
            workload_inputs,
            output_config,
            execution_uuid,
            canvas_node_id or activity.info().activity_id,
            target_id,
            "http-request",
            runtime_context_additions=runtime_context or None,
        )
    except ApplicationError as error:
        mapped_error = project_http_error(error, output_config)
        if mapped_error is error:
            raise
        raise mapped_error from error
    if result is None:
        activity.raise_complete_async()
    return project_http_result(result, output_config) if result is not None else {}
