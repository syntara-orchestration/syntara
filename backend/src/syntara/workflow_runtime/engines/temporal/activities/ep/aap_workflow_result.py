"""Shared projection of an AAP workflow workload result.

Used by both the dispatch activity's synchronous fast path and the
Execution Plane completion handler's callback path, so the two paths apply
identical output construction, failure translation, and audit events.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from temporalio.exceptions import ApplicationError

from syntara.workflow_core.models import AAPWorkflowJobTemplateOutput
from syntara.workflow_runtime.engines.temporal.activities.output_mapping import dump_output
from syntara.workflows.audit.aap_job_execution import emit_completed, emit_failed, emit_launched

if TYPE_CHECKING:
    from collections.abc import Mapping
    from uuid import UUID

NODE_TYPE = "aap_workflow_job_template"

# Terminal statuses of the plugin output's discriminated union (aap-wf.yaml).
# The callback path validates the full schema before projecting; this guard
# covers the synchronous fast path, where an unvalidated result reaches the
# projector directly and must not complete the workflow as success.
_TERMINAL_STATUSES = frozenset({"completed", "failed"})

# Required fields of the completed-result variant in the plugin output's
# discriminated union (aap-wf.yaml). The callback path validates the full
# schema; this mirrors its required fields for the synchronous fast path,
# which reaches the projector without that validation.
_COMPLETED_REQUIRED_FIELDS = ("workflow_job_id", "created", "started", "finished")

# Required fields of the failed-result variant in the same union. A failed
# payload missing them must not be projected: it would emit incomplete audit
# and error details instead of surfacing the contract violation.
_FAILED_REQUIRED_FIELDS = ("error", "workflow_job_id", "workflow_job_status")


@dataclass(frozen=True)
class AAPWorkflowProjection:
    """Normalized outcome of one AAP workflow workload result."""

    output: AAPWorkflowJobTemplateOutput
    result_payload: dict[str, Any]
    error: ApplicationError | None


def emit_aap_terminal_work_item_failure(
    work_item_result: Mapping[str, Any] | None,
    *,
    execution_uuid: UUID | None,
    template_id: int | None,
    actor_id: UUID | None,
    duration_ms: int,
    cancelled: bool,
    fallback_message: str,
) -> None:
    """Emit the AAP job-failed audit event for a terminal (non-completed) work item.

    Covers the outcomes that never reach the result projection: an EP-level
    ``failed``/``cancelled``/reconciliation-required completion on the callback
    path, and a work item already terminal at the synchronous dispatch read.
    Job metadata comes from the workload output when the Action produced one;
    the emitters no-op without a known template id, matching name-based
    dispatches.
    """
    result: Mapping[str, Any] = work_item_result or {}
    workload = result.get("output")
    workload = workload if isinstance(workload, dict) else {}
    job_id = workload.get("workflow_job_id")
    job_url = workload.get("workflow_job_url")
    emit_failed(
        execution_uuid,
        template_id,
        job_status=str(workload.get("workflow_job_status") or ("cancelled" if cancelled else "failed")),
        duration_ms=duration_ms,
        node_type=NODE_TYPE,
        job_id=job_id if isinstance(job_id, int) else None,
        job_url=job_url if isinstance(job_url, str) else None,
        error_message=str(workload.get("error") or fallback_message),
        actor_id=actor_id,
    )


def project_aap_workflow_result(
    workload_result: dict[str, Any],
    *,
    execution_uuid: UUID,
    template_id: int | None,
    template_name: str | None,
    actor_id: UUID | None,
    base_url: str,
    output_config: dict[str, str] | None,
    duration_ms: int,
) -> AAPWorkflowProjection:
    """Project one workload result union into the node's output contract.

    Emits the AAP job audit events (launched together with the terminal
    event, since the dispatched path does not observe the launch moment)
    and translates a ``failed`` status into the same non-retryable
    activity error the in-process executor raises. The caller decides
    whether to raise the error (activity) or fail the async activity
    (completion handler).
    """
    output = AAPWorkflowJobTemplateOutput(
        workflow_job_id=workload_result.get("workflow_job_id"),
        workflow_job_url=workload_result.get("workflow_job_url"),
        workflow_job_status=workload_result.get("workflow_job_status"),
        artifacts=workload_result.get("artifacts"),
        created=workload_result.get("created"),
        started=workload_result.get("started"),
        finished=workload_result.get("finished"),
    )

    def _emit_launched() -> None:
        if output.workflow_job_id is not None:
            emit_launched(
                execution_uuid,
                template_id,
                job_id=output.workflow_job_id,
                job_url=output.workflow_job_url or "",
                base_url=base_url,
                node_type=NODE_TYPE,
                job_template_name=template_name,
                actor_id=actor_id,
            )

    status = workload_result.get("status")
    if status not in _TERMINAL_STATUSES:
        # A missing or unknown status (e.g. a stale Action still ``running``)
        # must not be treated as success: reject it as a protocol violation
        # before any audit event is emitted.
        msg = f"AAP workflow workload result has invalid status: {status!r}"
        error = ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True)
        return AAPWorkflowProjection(output=output, result_payload={}, error=error)

    if status == "completed":
        # A completed result missing the union's required fields must not be
        # returned as a successful node result: reject it as a protocol
        # violation before any audit event is emitted.
        missing = [field for field in _COMPLETED_REQUIRED_FIELDS if workload_result.get(field) is None]
        if missing:
            msg = f"AAP workflow workload result is missing required completed fields: {', '.join(missing)}"
            error = ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True)
            return AAPWorkflowProjection(output=output, result_payload={}, error=error)

    if status == "failed":
        missing = [field for field in _FAILED_REQUIRED_FIELDS if field not in workload_result]
        invalid_error = "error" in workload_result and not isinstance(workload_result["error"], str)
        if missing or invalid_error:
            details = [*missing]
            if invalid_error:
                details.append("error must be a string")
            msg = f"AAP workflow workload result has invalid failed fields: {', '.join(details)}"
            error = ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True)
            return AAPWorkflowProjection(output=output, result_payload={}, error=error)
        _emit_launched()
        emit_failed(
            execution_uuid,
            template_id,
            job_status=output.workflow_job_status or "failed",
            duration_ms=duration_ms,
            node_type=NODE_TYPE,
            job_id=output.workflow_job_id,
            job_url=output.workflow_job_url,
            error_message=workload_result.get("error"),
            actor_id=actor_id,
        )
        msg = (
            f"AAP workflow job {workload_result.get('workflow_job_id')} failed "
            f"with status: {workload_result.get('workflow_job_status')}"
        )
        error = ApplicationError(
            msg,
            {"output": dump_output(output, output_config), "error": workload_result.get("error")},
            type="AAPWorkflowJobExecutionError",
            non_retryable=True,
        )
        return AAPWorkflowProjection(output=output, result_payload={}, error=error)

    _emit_launched()
    emit_completed(
        execution_uuid,
        template_id,
        job_id=output.workflow_job_id or 0,
        job_url=output.workflow_job_url or "",
        final_status=output.workflow_job_status or "successful",
        duration_ms=duration_ms,
        artifacts=output.artifacts,
        node_type=NODE_TYPE,
        actor_id=actor_id,
    )
    return AAPWorkflowProjection(
        output=output,
        result_payload={"output": dump_output(output, output_config)},
        error=None,
    )
