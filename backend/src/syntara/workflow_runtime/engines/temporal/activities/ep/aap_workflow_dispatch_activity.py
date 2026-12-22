"""Submit AAP workflow job template execution to the Execution Plane.

Dispatches the AAP Workflow container Action instead of launching and polling
the AAP gateway from the control-plane worker. AO still owns the user
integration: the resolved AAP integration is projected into the work item's
runtime context (endpoint and TLS material), and the node's credential
reference is converted into a credential binding for the Action's
``syntara.aap.auth`` recipe. Neither the integration endpoint nor the
credential is author input.
"""

from __future__ import annotations

import time
from typing import Any

from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.workflow_core.models import AAPWorkflowJobTemplateExecutorParameters, ActivityName
from syntara.workflow_runtime.engines.temporal.activities.common import HEARTBEAT_STOP_MONITOR
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_dispatch_common import (
    aap_canvas_node_id,
    aap_workload_output,
    build_aap_runtime_context,
    complete_aap_dispatch_async_if_accepted,
    dispatch_aap_action,
    parse_aap_actor_uuid,
    parse_aap_execution_uuid,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_workflow_result import (
    emit_aap_terminal_work_item_failure,
    project_aap_workflow_result,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import ExecutionPlaneWorkTerminalError

_PLUGIN_NAME = "aap-wf"


@activity.defn(name=ActivityName.AAP_WORKFLOW_JOB_TEMPLATE)
async def execute_aap_workflow_job_template_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str | None = None,
    created_by_user_id: str | None = None,
) -> dict[str, Any]:
    """Submit one AAP workflow job template Action, then await callback completion.

    The container step launches the workflow job template, observes the parent
    workflow job to a terminal status, and returns the preserved result fields
    as a discriminated union on ``status``. A ``failed`` status is translated
    into the same non-retryable activity error exposed by the workflow node,
    so workflow-level error handling is unchanged.

    AAP job audit events are emitted from the projected result. AO does not
    observe the launch moment on the dispatched path, so the launched event is
    emitted together with the terminal event rather than at AAP launch time.
    Template-ID-based events require ``workflow_job_template_id``; name-based
    lookups skip audit events (the emitters no-op without a template ID).
    """
    activity.heartbeat({HEARTBEAT_STOP_MONITOR: True})
    start_time = time.time()

    try:
        config = AAPWorkflowJobTemplateExecutorParameters.model_validate(
            {key: value for key, value in input_config.items() if not key.startswith("_")}
        )
    except Exception:  # noqa: BLE001
        msg = "AAP workflow activity configuration is invalid"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    execution_uuid = parse_aap_execution_uuid(
        execution_id,
        error_message="AAP workflow activity requires an execution ID",
    )
    actor_id = parse_aap_actor_uuid(created_by_user_id)
    template_id = config.workflow_job_template_id
    runtime = build_aap_runtime_context(
        input_config,
        template_id=config.workflow_job_template_id,
        template_name=config.workflow_job_template_name,
        output_config=output_config,
    )
    base_url = runtime.base_url
    runtime_context = runtime.values

    # ``integration_id`` is an AO-only identifier: the resolved integration is
    # projected into the runtime context above, and the plugin's input schema
    # (additionalProperties: false) rejects it. ``credential_id`` and
    # ``credential_bindings`` are consumed by the invocation builder.
    dispatch_config = {key: value for key, value in input_config.items() if key != "integration_id"}

    canvas_node_id = aap_canvas_node_id()

    try:
        result = await dispatch_aap_action(
            dispatch_config,
            output_config,
            execution_uuid,
            canvas_node_id,
            _PLUGIN_NAME,
            runtime_context,
        )
    except ExecutionPlaneWorkTerminalError as exc:
        # A work item already terminal at the dispatch read never becomes
        # asynchronous, so the callback path's AAP failure handling never
        # runs. Emit the audit event here before propagating the outcome.
        emit_aap_terminal_work_item_failure(
            exc.work_result,
            execution_uuid=execution_uuid,
            template_id=template_id,
            actor_id=actor_id,
            duration_ms=int((time.time() - start_time) * 1000),
            cancelled=exc.state == "cancelled",
            fallback_message=str(exc.message),
        )
        raise
    if result is None:
        complete_aap_dispatch_async_if_accepted(result)
        return {}

    # The work-item result envelope carries the plugin's business fields
    # under ``output`` — the same shape the completion handler validates.
    workload_result = aap_workload_output(result, action_label="AAP workflow job template", wrapped_only=True)

    projection = project_aap_workflow_result(
        workload_result,
        execution_uuid=execution_uuid,
        template_id=template_id,
        template_name=config.workflow_job_template_name,
        actor_id=actor_id,
        base_url=base_url,
        output_config=output_config,
        duration_ms=int((time.time() - start_time) * 1000),
    )
    if projection.error is not None:
        raise projection.error
    return projection.result_payload
