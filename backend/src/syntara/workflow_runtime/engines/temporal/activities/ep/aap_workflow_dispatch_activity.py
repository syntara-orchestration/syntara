"""Submit AAP workflow job template execution to the Execution Plane.

Dispatches the AAP Workflow container Action instead of launching and polling
the AAP gateway from the control-plane worker. AO still owns the user
integration: the resolved AAP integration is projected into the work item's
runtime context (endpoint and TLS material), and the node's credential
reference is converted into a credential binding for the Action's
``syntara.aap.credential`` recipe. Neither the integration endpoint nor the
credential is author input.
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import structlog
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.workflow_core.models import AAPWorkflowJobTemplateExecutorParameters
from syntara.workflow_runtime.engines.temporal.activities.common import HEARTBEAT_STOP_MONITOR
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_workflow_result import (
    emit_aap_terminal_work_item_failure,
    project_aap_workflow_result,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import (
    ExecutionPlaneWorkTerminalError,
    _dispatch_to_ep,
)

if TYPE_CHECKING:
    from collections.abc import Callable

logger = structlog.stdlib.get_logger(__name__)

# Runtime-context keys consumed by the AAP Workflow container step. The step
# validates the endpoint and TLS settings before touching the credential and
# targets this endpoint only, so the credential cannot be redirected.
_AAP_ENDPOINT_CONTEXT_KEY = "aapEndpoint"
_AAP_VERIFY_SSL_CONTEXT_KEY = "aapVerifySsl"
_AAP_CA_CERTIFICATE_CONTEXT_KEY = "aapCaCertificate"
# Context keys echoed back in the work item's Completion command and consumed
# by the AO-owned callback normalization (see the completion command handler).
# They carry no secrets: the template identifiers are node configuration and
# the output config maps output field names to node output names.
_AAP_TEMPLATE_ID_CONTEXT_KEY = "aapJobTemplateId"
_AAP_TEMPLATE_NAME_CONTEXT_KEY = "aapJobTemplateName"
_AAP_OUTPUT_CONFIG_CONTEXT_KEY = "aapOutputConfig"

_RESOLVED_INTEGRATION_FIELD = "_resolved_integration"

_PLUGIN_NAME = "aap-wf"


def _aap_runtime_context(input_config: dict[str, Any]) -> dict[str, object]:
    """Project the resolved AAP integration into plugin-visible context keys.

    The dispatcher injects the resolved integration (base URL, TLS settings)
    before the executor runs; URL and SSL come exclusively from it, exactly as
    in the in-process activity.
    """
    resolved_integration = input_config.get(_RESOLVED_INTEGRATION_FIELD)
    if not isinstance(resolved_integration, dict) or not resolved_integration:
        msg = "AAP integration not configured. Attach an AAP integration to this node."
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    base_url = resolved_integration.get("base_url")
    if not base_url:
        msg = "AAP host not configured. Attach an AAP integration to this node."
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    verify_ssl = bool(resolved_integration.get("verify_ssl", True))
    context: dict[str, object] = {
        _AAP_ENDPOINT_CONTEXT_KEY: base_url,
        _AAP_VERIFY_SSL_CONTEXT_KEY: verify_ssl,
    }
    # The container step rejects a CA certificate combined with disabled
    # verification, while the in-process TLS helper ignores the CA in that
    # case. Mirror the in-process behavior: only forward the CA when
    # verification is enabled.
    ca_certificate = resolved_integration.get("ca_certificate")
    if verify_ssl and ca_certificate:
        context[_AAP_CA_CERTIFICATE_CONTEXT_KEY] = ca_certificate
    return context


def _parse_optional_uuid(value: str | None, field: str) -> UUID | None:
    """Parse an optional correlation UUID, disabling audit events on bad input."""
    try:
        return UUID(value) if value else None
    except ValueError:
        logger.warning("Invalid identifier, audit events disabled", field=field, value=value)
        return None


@activity.defn
async def execute_aap_workflow_ep_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str | None = None,
    canvas_node_id: str | None = None,
    created_by_user_id: str | None = None,
) -> dict[str, Any]:
    """Submit one AAP workflow job template Action, then await callback completion.

    The container step launches the workflow job template, observes the parent
    workflow job to a terminal status, and returns the preserved result fields
    as a discriminated union on ``status``. A ``failed`` status is translated
    into the same non-retryable activity error the in-process activity raises,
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
        execution_uuid = _parse_optional_uuid(execution_id, "execution_id")
        actor_id = _parse_optional_uuid(created_by_user_id, "created_by_user_id")
    except Exception:  # noqa: BLE001
        msg = "AAP workflow activity configuration or execution ID is invalid"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    if execution_uuid is None:
        msg = "AAP workflow activity requires an execution ID"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    runtime_context = _aap_runtime_context(input_config)
    base_url = str(runtime_context[_AAP_ENDPOINT_CONTEXT_KEY])
    template_id = config.workflow_job_template_id
    # The callback path normalizes the Completion result with the same
    # projection as the fast path below; it re-derives the projection inputs
    # from these echoed context keys plus the persisted execution row.
    runtime_context[_AAP_TEMPLATE_ID_CONTEXT_KEY] = config.workflow_job_template_id
    runtime_context[_AAP_TEMPLATE_NAME_CONTEXT_KEY] = config.workflow_job_template_name
    runtime_context[_AAP_OUTPUT_CONFIG_CONTEXT_KEY] = output_config

    # ``integration_id`` is an AO-only identifier: the resolved integration is
    # projected into the runtime context above, and the plugin's input schema
    # (additionalProperties: false) rejects it. ``credential_id`` and
    # ``credential_bindings`` are consumed by the invocation builder.
    dispatch_config = {key: value for key, value in input_config.items() if key != "integration_id"}

    if not canvas_node_id:
        msg = "AAP workflow activity requires a canvas node ID"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    try:
        result = await _dispatch_to_ep(
            dispatch_config,
            output_config,
            execution_uuid,
            canvas_node_id,
            None,
            _PLUGIN_NAME,
            runtime_context_additions=runtime_context,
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
        # The work item was accepted; completion arrives through the
        # AO-owned callback path.
        raise_complete_async = cast("Callable[[], Any]", activity.raise_complete_async)
        raise_complete_async()
        return {}

    # The work-item result envelope carries the plugin's business fields
    # under ``output`` — the same shape the completion handler validates.
    envelope_output = result.get("output")
    if not isinstance(envelope_output, dict):
        msg = "Execution Plane result does not contain an output object"
        raise ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True)
    workload_result = envelope_output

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
