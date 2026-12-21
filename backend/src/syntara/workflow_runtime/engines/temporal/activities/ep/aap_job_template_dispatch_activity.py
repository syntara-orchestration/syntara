"""Dispatch AAP Job Template Actions to the standalone Execution Plane."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any

import structlog
from temporalio import activity
from temporalio.exceptions import ApplicationError, CancelledError

from syntara.workflow_core.models import AAPJobTemplateOutput, ActivityName
from syntara.workflow_runtime.engines.models import AAPJobTemplateExecutorParameters
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_dispatch_common import (
    aap_canvas_node_id,
    aap_workload_output,
    build_aap_runtime_context,
    complete_aap_dispatch_async_if_accepted,
    dispatch_aap_action,
    parse_aap_actor_uuid,
    parse_aap_execution_uuid,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_job_result import project_aap_job_result
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_runtime_context import AAP_ENDPOINT_CONTEXT_KEY
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_MAX_OUTPUT_BYTES_KEY, ENGINE_TIMEOUT_SECONDS_KEY
from syntara.workflows.audit.aap_job_execution import emit_failed

if TYPE_CHECKING:
    from uuid import UUID

logger = structlog.stdlib.get_logger(__name__)

_NODE_TYPE = "aap_job_template"
_PLUGIN_NAME = "aap-job"


def _validated_config(input_config: dict[str, Any]) -> AAPJobTemplateExecutorParameters:
    """Validate parameters against the AAP job node's schema."""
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
    for host_field in ("credential_id", "credential_bindings", "integration_id", "execution_profile", "timeout"):
        inputs.pop(host_field, None)
    inputs["timeout_seconds"] = timeout_seconds
    return inputs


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
    projection = project_aap_job_result(
        output.model_dump(),
        execution_uuid=execution_uuid,
        template_id=config.job_template_id,
        template_name=config.job_template_name,
        actor_id=actor_id,
        base_url=str(integration_context[AAP_ENDPOINT_CONTEXT_KEY]),
        output_config=output_config,
        duration_ms=duration_ms,
    )
    if projection.error is not None:
        raise projection.error
    return projection.result_payload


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
    execution_uuid = parse_aap_execution_uuid(execution_id, error_message="Execution ID is invalid")
    actor_id = parse_aap_actor_uuid(created_by_user_id)
    runtime_context = build_aap_runtime_context(
        input_config,
        template_id=config.job_template_id,
        template_name=config.job_template_name,
        output_config=output_config,
    )
    integration_context = runtime_context.values
    canvas_node_id = aap_canvas_node_id()
    timeout_seconds = int(input_config.get(ENGINE_TIMEOUT_SECONDS_KEY, 3600))
    dispatch_config = _plugin_inputs(config, timeout_seconds)
    for host_field in ("credential_id", "credential_bindings"):
        if host_field in input_config:
            dispatch_config[host_field] = input_config[host_field]
    dispatch_config[ENGINE_TIMEOUT_SECONDS_KEY] = timeout_seconds
    dispatch_config.pop(ENGINE_MAX_OUTPUT_BYTES_KEY, None)

    try:
        result = await dispatch_aap_action(
            dispatch_config,
            output_config,
            execution_uuid,
            canvas_node_id,
            _PLUGIN_NAME,
            integration_context,
        )
        if result is None:
            complete_aap_dispatch_async_if_accepted(result)
            return {}

        output = AAPJobTemplateOutput.model_validate(aap_workload_output(result, action_label="AAP job template"))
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
