"""Project AAP job-template results and emit the matching audit events."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from pydantic import ValidationError
from temporalio.exceptions import ApplicationError

from syntara.workflow_core.constants import AAP_JOB_TERMINAL_STATUSES
from syntara.workflow_core.models import AAPJobTemplateOutput
from syntara.workflow_runtime.engines.temporal.activities.output_mapping import dump_output
from syntara.workflows.audit.aap_job_execution import emit_completed, emit_failed, emit_launched, is_failure_status

if TYPE_CHECKING:
    from collections.abc import Mapping
    from uuid import UUID

NODE_TYPE = "aap_job_template"


@dataclass(frozen=True)
class AAPJobProjection:
    """Normalized result of one AAP job-template workload."""

    output: AAPJobTemplateOutput | None
    result_payload: dict[str, Any]
    error: ApplicationError | None


def project_aap_job_result(
    workload_result: Mapping[str, Any],
    *,
    execution_uuid: UUID,
    template_id: int | None,
    template_name: str | None,
    actor_id: UUID | None,
    base_url: str,
    output_config: dict[str, str] | None,
    duration_ms: int,
) -> AAPJobProjection:
    """Build the node output and emit AAP events for a completed workload."""
    try:
        output = AAPJobTemplateOutput.model_validate(workload_result)
    except ValidationError as validation_error:
        error = ApplicationError(
            f"Execution Plane returned an invalid AAP job result: {validation_error.error_count()} validation error(s)",
            type="ExecutionPlaneProtocolError",
            non_retryable=True,
        )
        return AAPJobProjection(output=None, result_payload={}, error=error)

    if output.job_id is None:
        error = ApplicationError(
            "Execution Plane returned an AAP job result without a job ID",
            type="ExecutionPlaneProtocolError",
            non_retryable=True,
        )
        return AAPJobProjection(output=output, result_payload={}, error=error)

    status = output.job_status.lower() if output.job_status else None
    if status is None or status not in AAP_JOB_TERMINAL_STATUSES:
        error = ApplicationError(
            "Execution Plane returned an AAP job result without a recognized terminal status",
            type="ExecutionPlaneProtocolError",
            non_retryable=True,
        )
        return AAPJobProjection(output=output, result_payload={}, error=error)

    if output.job_id is not None and output.job_url:
        emit_launched(
            execution_uuid,
            template_id,
            job_id=output.job_id,
            job_url=output.job_url,
            base_url=base_url,
            node_type=NODE_TYPE,
            job_template_name=template_name,
            actor_id=actor_id,
        )

    if is_failure_status(status):
        emit_failed(
            execution_uuid,
            template_id,
            job_status=status,
            duration_ms=duration_ms,
            node_type=NODE_TYPE,
            job_id=output.job_id,
            job_url=output.job_url,
            actor_id=actor_id,
        )
        error = ApplicationError(
            f"AAP job {output.job_id} failed with status: {status}",
            {"output": dump_output(output, output_config)},
            type="AAPJobExecutionError",
            non_retryable=True,
        )
        return AAPJobProjection(output=output, result_payload={}, error=error)

    if output.job_url:
        emit_completed(
            execution_uuid,
            template_id,
            job_id=output.job_id,
            job_url=output.job_url,
            final_status=status,
            duration_ms=duration_ms,
            artifacts=output.artifacts,
            node_type=NODE_TYPE,
            actor_id=actor_id,
        )
    return AAPJobProjection(
        output=output,
        result_payload={"output": dump_output(output, output_config)},
        error=None,
    )


def emit_aap_job_terminal_failure(
    work_item_result: Mapping[str, Any] | None,
    *,
    execution_uuid: UUID,
    template_id: int | None,
    actor_id: UUID | None,
    duration_ms: int,
    cancelled: bool,
    fallback_message: str,
) -> None:
    """Emit a failure event for a terminal callback that has no job projection."""
    result = work_item_result or {}
    raw_output = result.get("output")
    output = raw_output if isinstance(raw_output, dict) else {}
    job_id = output.get("job_id")
    job_url = output.get("job_url")
    status = output.get("job_status")
    emit_failed(
        execution_uuid,
        template_id,
        job_status=str(status or ("canceled" if cancelled else "error")),
        duration_ms=duration_ms,
        node_type=NODE_TYPE,
        job_id=job_id if isinstance(job_id, int) else None,
        job_url=job_url if isinstance(job_url, str) else None,
        error_type=str(result.get("error_type")) if result.get("error_type") else None,
        error_message=str(result.get("error") or fallback_message),
        actor_id=actor_id,
    )
