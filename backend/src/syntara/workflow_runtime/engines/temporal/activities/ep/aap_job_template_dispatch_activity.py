"""Dispatch AAP Job Template Actions to the standalone Execution Plane."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import structlog
from temporalio import activity
from temporalio.exceptions import ApplicationError, CancelledError

from syntara.workflow_core.models import AAPJobTemplateOutput, ActivityName
from syntara.workflow_runtime.engines.models import AAPJobTemplateExecutorParameters
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import _dispatch_to_ep
from syntara.workflow_runtime.engines.temporal.activities.output_mapping import dump_output
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_MAX_OUTPUT_BYTES_KEY, ENGINE_TIMEOUT_SECONDS_KEY
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.audit.aap_job_execution import emit_completed, emit_failed, emit_launched, is_failure_status

if TYPE_CHECKING:
    from collections.abc import Callable

logger = structlog.stdlib.get_logger(__name__)

_NODE_TYPE = "aap_job_template"
_PLUGIN_NAME = "aap-job"
_RESOLVED_INTEGRATION_KEY = "_resolved_integration"


def _validated_config(input_config: dict[str, Any]) -> AAPJobTemplateExecutorParameters:
    """Validate workflow parameters using the same schema as the in-process executor."""
    try:
        return AAPJobTemplateExecutorParameters.model_validate(input_config)
    except Exception:  # noqa: BLE001
        message = "Invalid configuration — check AAP job template activity settings"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None


def _plugin_inputs(
    config: AAPJobTemplateExecutorParameters,
    timeout_seconds: int,
) -> dict[str, Any]:
    """Translate AO parameters into the Action's public input contract."""
    inputs = config.model_dump(mode="json", by_alias=True, exclude_none=True, exclude_unset=True)
    for host_field in ("credential_id", "credential_bindings", "integration_id", "execution_profile"):
        inputs.pop(host_field, None)
    inputs["timeout_seconds"] = timeout_seconds
    return inputs


def _runtime_context(input_config: dict[str, Any]) -> dict[str, object]:
    """Project the resolved Syntara integration into the AAP Action's context."""
    integration = input_config.get(_RESOLVED_INTEGRATION_KEY)
    if not isinstance(integration, dict):
        message = "AAP integration not configured. Attach an AAP integration to this node."
        raise ApplicationError(message, type="ConfigError", non_retryable=True)

    base_url = integration.get("base_url")
    verify_ssl = integration.get("verify_ssl")
    if not isinstance(base_url, str) or not base_url or not isinstance(verify_ssl, bool):
        message = "AAP integration has invalid connection settings"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)

    context: dict[str, object] = {"aapEndpoint": base_url, "aapVerifySSL": verify_ssl}
    ca_certificate = integration.get("ca_certificate")
    if isinstance(ca_certificate, str) and ca_certificate:
        context["aapCACertificate"] = ca_certificate
    return context


def _result_output(result: dict[str, Any]) -> dict[str, Any]:
    """Accept either the direct Action result or the standard output wrapper."""
    output = result.get("output", result)
    if not isinstance(output, dict):
        message = "Execution Plane returned an invalid AAP job template result"
        raise ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)
    return output


def _record_job_result(
    output: AAPJobTemplateOutput,
    output_config: dict[str, str] | None,
    execution_uuid: UUID,
    config: AAPJobTemplateExecutorParameters,
    integration_context: dict[str, object],
    actor_id: UUID | None,
    duration_ms: int,
) -> dict[str, Any]:
    """Emit AAP audit events and translate the Action result into node output."""
    if output.job_id is not None and output.job_url:
        emit_launched(
            execution_uuid,
            config.job_template_id,
            job_id=output.job_id,
            job_url=output.job_url,
            base_url=str(integration_context["aapEndpoint"]),
            node_type=_NODE_TYPE,
            job_template_name=config.job_template_name,
            actor_id=actor_id,
        )

    if is_failure_status(output.job_status):
        emit_failed(
            execution_uuid,
            config.job_template_id,
            job_status=output.job_status or "error",
            duration_ms=duration_ms,
            node_type=_NODE_TYPE,
            job_id=output.job_id,
            job_url=output.job_url,
            actor_id=actor_id,
        )
        message = f"AAP job {output.job_id} failed with status: {output.job_status}"
        raise ApplicationError(
            message,
            {"output": dump_output(output, output_config)},
            type="AAPJobExecutionError",
            non_retryable=True,
        )

    if output.job_id is not None and output.job_url and output.job_status:
        emit_completed(
            execution_uuid,
            config.job_template_id,
            job_id=output.job_id,
            job_url=output.job_url,
            final_status=output.job_status,
            duration_ms=duration_ms,
            artifacts=output.artifacts,
            node_type=_NODE_TYPE,
            actor_id=actor_id,
        )
    return {"output": dump_output(output, output_config)}


@activity.defn(name=ActivityName.AAP_JOB_TEMPLATE)
async def execute_aap_job_template_ep_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    created_by_user_id: str | None = None,
) -> dict[str, Any]:
    """Submit an AAP job-template Action and await its completion callback."""
    started_at = time.monotonic()
    config = _validated_config(input_config)
    try:
        execution_uuid = UUID(execution_id)
    except ValueError:
        message = "Execution ID is invalid"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    actor_id: UUID | None = None
    if created_by_user_id:
        try:
            actor_id = UUID(created_by_user_id)
        except ValueError:
            logger.warning("Invalid created_by_user_id, audit events disabled", created_by_user_id=created_by_user_id)

    integration_context = _runtime_context(input_config)
    canvas_node_id = strip_loop_iteration_suffixes(activity.info().activity_id)
    timeout_seconds = int(input_config.get(ENGINE_TIMEOUT_SECONDS_KEY, 3600))
    dispatch_config = dict(input_config)
    dispatch_config.update(_plugin_inputs(config, timeout_seconds))
    dispatch_config.pop("integration_id", None)
    dispatch_config.pop("execution_profile", None)
    dispatch_config.pop(ENGINE_MAX_OUTPUT_BYTES_KEY, None)

    try:
        result = await _dispatch_to_ep(
            dispatch_config,
            output_config,
            execution_uuid,
            canvas_node_id,
            None,
            _PLUGIN_NAME,
            runtime_context_additions=integration_context,
        )
        if result is None:
            cast("Callable[[], Any]", activity.raise_complete_async)()
            return {}

        output = AAPJobTemplateOutput.model_validate(_result_output(result))
        duration_ms = int((time.monotonic() - started_at) * 1000)
        return _record_job_result(
            output,
            output_config,
            execution_uuid,
            config,
            integration_context,
            actor_id,
            duration_ms,
        )
    except CancelledError:
        emit_failed(
            execution_uuid,
            config.job_template_id,
            job_status="canceled",
            duration_ms=int((time.monotonic() - started_at) * 1000),
            node_type=_NODE_TYPE,
            actor_id=actor_id,
        )
        raise
    except ApplicationError as error:
        if error.type != "AAPJobExecutionError":
            emit_failed(
                execution_uuid,
                config.job_template_id,
                job_status="error",
                duration_ms=int((time.monotonic() - started_at) * 1000),
                node_type=_NODE_TYPE,
                error_type=error.type,
                error_message=str(error),
                actor_id=actor_id,
            )
        raise
    except Exception as error:
        logger.exception("AAP Job Template Execution Plane activity failed")
        emit_failed(
            execution_uuid,
            config.job_template_id,
            job_status="error",
            duration_ms=int((time.monotonic() - started_at) * 1000),
            node_type=_NODE_TYPE,
            error_type=type(error).__qualname__,
            error_message=str(error),
            actor_id=actor_id,
        )
        message = "Execution Plane AAP job template activity failed"
        raise ApplicationError(
            message,
            type=type(error).__name__,
            non_retryable=True,
        ) from None


__all__ = ["execute_aap_job_template_ep_activity"]
