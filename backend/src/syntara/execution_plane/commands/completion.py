"""Completion command handling for work dispatched to Execution Plane."""

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import structlog
from execution_plane_client.commands.base import CommandPayload
from execution_plane_client.commands.control import Completion, CompletionStatus
from execution_plane_client.errors import ProtocolConflict
from execution_plane_client.handlers import HandlingResult
from execution_plane_client.protocol import MessageEnvelope, ResourceReference
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as JsonSchemaValidationError
from temporalio.exceptions import ApplicationError

from syntara.execution_plane.commands.activity_resolution import (
    CompletionResolution,
    CompletionResolutionStrategy,
    CompletionRuntimeContextResolutionStrategy,
    TerminalCompletionResolution,
)
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandDependencyUnavailableError, CommandResourceNotFoundError
from syntara.execution_plane.commands.loop_correlation import correlate_loop_activity
from syntara.execution_plane.http_results import http_failure_error, project_http_error, project_http_result
from syntara.execution_plane.registry.models import ExecutionPlanePlugin
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_output_schema,
    get_execution_plane_plugin_by_node_type,
)
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import APIExecutorParameters, NodeType
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_job_result import (
    emit_aap_job_terminal_failure,
    project_aap_job_result,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_runtime_context import (
    AAP_ENDPOINT_CONTEXT_KEY,
    AAP_JOB_TEMPLATE_ID_CONTEXT_KEY,
    AAP_JOB_TEMPLATE_NAME_CONTEXT_KEY,
    AAP_OUTPUT_CONFIG_CONTEXT_KEY,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_workflow_result import (
    emit_aap_terminal_work_item_failure,
    project_aap_workflow_result,
)

if TYPE_CHECKING:
    from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService

logger = structlog.stdlib.get_logger(__name__)


class CompletionCommandHandler:
    """Deliver a completion command to its originating Temporal activity."""

    def __init__(self) -> None:
        """Prepare callback resolution from runtime context."""
        self._resolution_strategy: CompletionResolutionStrategy = CompletionRuntimeContextResolutionStrategy()

    @staticmethod
    async def _output_validation_error(plugin: ExecutionPlanePlugin, result: dict[str, Any]) -> ApplicationError | None:
        """Return an error when a completed result violates its action contract."""
        try:
            schema = execution_plane_plugin_output_schema(plugin)
        except ValueError as error:
            message = f"Execution Plane completion has no plugin action output contract: {error}"
            return ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)

        output = result.get("output")
        if not isinstance(output, dict):
            return ApplicationError(
                "Execution Plane result does not contain an output object",
                type="ExecutionPlaneProtocolError",
                non_retryable=True,
            )
        try:
            Draft202012Validator(schema).validate(output)
        except JsonSchemaValidationError as error:
            logger.debug(
                "execution_plane.output_schema_validation_failed",
                validation_error=error,
            )
            missing_fields = ""
            if error.validator == "required" and isinstance(error.validator_value, list):
                missing_fields = f", missing: {', '.join(str(field) for field in error.validator_value)}"
            message = (
                "Execution Plane result violates the plugin action output schema "
                f"at {error.json_path} (validator: {error.validator}{missing_fields})"
            )
            return ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)
        return None

    @staticmethod
    def _failure_error(status: CompletionStatus, result: dict[str, Any]) -> ApplicationError:
        """Translate a non-completed EP status into a non-retryable activity failure."""
        if status is CompletionStatus.CANCELLED:
            return ApplicationError(
                "Execution Plane work was cancelled before execution",
                result,
                type="ExecutionPlaneWorkCancelled",
                non_retryable=True,
            )
        if status is CompletionStatus.RECONCILIATION_REQUIRED:
            message = "Execution Plane could not determine the work outcome"
            # Surface the Execution Plane's reason (worker crash, lost callback,
            # conflicting cold-start Job, ...) so executions are self-diagnosing.
            reason = str(result.get("error", "")).strip()
            if reason:
                message = f"{message}: {reason}"
            return ApplicationError(
                message,
                result,
                type="ExecutionPlaneReconciliationRequired",
                non_retryable=True,
            )
        error_message = str(result.get("error", "Execution Plane work failed"))
        error_type = str(result.get("error_type", "ScriptExecutionError"))
        return ApplicationError(error_message, result, type=error_type, non_retryable=True)

    async def _complete_activity(
        self,
        *,
        context: AOCommandContext,
        work_id: UUID,
        status: CompletionStatus,
        result: dict[str, Any],
        runtime_context: Mapping[str, object] | None,
    ) -> bool:
        """Complete or fail the async activity named by a work-item UUID."""
        resolution = await self._resolution_strategy.resolve(context, work_id, runtime_context)
        if resolution is None:
            return False
        temporal_workflow_id = resolution.execution.temporal_workflow_id
        temporal_activity_id = resolution.temporal_activity_id
        if isinstance(resolution, TerminalCompletionResolution):
            temporal_service = context.temporal_service
            if temporal_service is None:
                raise CommandDependencyUnavailableError
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                error=ApplicationError(
                    resolution.error,
                    type="ConfigError",
                    non_retryable=True,
                ),
            )
            return True
        node_type = NodeType(resolution.node.type)
        if node_type is NodeType.AGENTIC:
            # InvocationExecutor persists the agent result before signaling its
            # Temporal activity, so an EP completion must not race that finalization.
            return True
        plugin = await get_execution_plane_plugin_by_node_type(context.session, node_type)
        if plugin is None:
            return False
        temporal_service = context.temporal_service
        if temporal_service is None:
            raise CommandDependencyUnavailableError

        if node_type is NodeType.AAP_WORKFLOW_JOB_TEMPLATE and await self._deliver_aap_outcome(
            context=context,
            resolution=resolution,
            plugin=plugin,
            temporal_service=temporal_service,
            temporal_workflow_id=temporal_workflow_id,
            activity_id=temporal_activity_id,
            status=status,
            result=result,
            runtime_context=runtime_context,
        ):
            return True

        if node_type is NodeType.AAP_JOB_TEMPLATE:
            await self._deliver_aap_job_outcome(
                context=context,
                resolution=resolution,
                plugin=plugin,
                temporal_service=temporal_service,
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                status=status,
                result=result,
                runtime_context=runtime_context,
            )
        else:
            await self._deliver_generic_outcome(
                plugin=plugin,
                temporal_service=temporal_service,
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                status=status,
                result=result,
                parameters=resolution.node.parameters,
                outputs=resolution.node.outputs,
                runtime_context=runtime_context,
            )
        return True

    async def _deliver_aap_job_outcome(
        self,
        *,
        context: AOCommandContext,
        resolution: CompletionResolution,
        plugin: ExecutionPlanePlugin,
        temporal_service: "TemporalExecutionService",
        temporal_workflow_id: str,
        activity_id: str,
        status: CompletionStatus,
        result: dict[str, Any],
        runtime_context: Mapping[str, object] | None,
    ) -> None:
        """Project callback-delivered AAP job results and preserve audit events."""
        echoed_context = runtime_context or {}
        raw_template_id = echoed_context.get(AAP_JOB_TEMPLATE_ID_CONTEXT_KEY)
        template_id = (
            raw_template_id if isinstance(raw_template_id, int) and not isinstance(raw_template_id, bool) else None
        )
        raw_template_name = echoed_context.get(AAP_JOB_TEMPLATE_NAME_CONTEXT_KEY)
        template_name = raw_template_name if isinstance(raw_template_name, str) else None
        raw_output_config = echoed_context.get(AAP_OUTPUT_CONFIG_CONTEXT_KEY)
        output_config = raw_output_config if isinstance(raw_output_config, dict) else None
        raw_base_url = echoed_context.get(AAP_ENDPOINT_CONTEXT_KEY)
        base_url = raw_base_url if isinstance(raw_base_url, str) else ""
        started_at = await self._aap_activity_started_at(context, resolution)
        duration_ms = int((datetime.now(UTC) - started_at).total_seconds() * 1000) if started_at is not None else 0

        if status is CompletionStatus.COMPLETED:
            output_validation_error = await self._output_validation_error(plugin, result)
            if output_validation_error is not None:
                await temporal_service.fail_async_activity(
                    temporal_workflow_id=temporal_workflow_id,
                    activity_id=activity_id,
                    error=output_validation_error,
                )
                return
            raw_output = result.get("output")
            if not isinstance(raw_output, dict):
                error = ApplicationError(
                    "Execution Plane result does not contain an output object",
                    type="ExecutionPlaneProtocolError",
                    non_retryable=True,
                )
                await temporal_service.fail_async_activity(
                    temporal_workflow_id=temporal_workflow_id,
                    activity_id=activity_id,
                    error=error,
                )
                return
            projection = project_aap_job_result(
                raw_output,
                execution_uuid=resolution.execution.id,
                template_id=template_id,
                template_name=template_name,
                actor_id=resolution.execution.created_by,
                base_url=base_url,
                output_config=output_config,
                duration_ms=duration_ms,
            )
            if projection.error is not None:
                await temporal_service.fail_async_activity(
                    temporal_workflow_id=temporal_workflow_id,
                    activity_id=activity_id,
                    error=projection.error,
                )
            else:
                await temporal_service.complete_async_activity(
                    temporal_workflow_id=temporal_workflow_id,
                    activity_id=activity_id,
                    result=projection.result_payload,
                )
            return

        error = self._failure_error(status, result)
        emit_aap_job_terminal_failure(
            result,
            execution_uuid=resolution.execution.id,
            template_id=template_id,
            actor_id=resolution.execution.created_by,
            duration_ms=duration_ms,
            cancelled=status is CompletionStatus.CANCELLED,
            fallback_message=error.message,
        )
        if status is CompletionStatus.CANCELLED:
            await temporal_service.report_cancellation_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
            )
        else:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=error,
            )

    async def _deliver_generic_outcome(
        self,
        *,
        plugin: ExecutionPlanePlugin,
        temporal_service: "TemporalExecutionService",
        temporal_workflow_id: str,
        activity_id: str,
        status: CompletionStatus,
        result: dict[str, Any],
        parameters: object,
        outputs: dict[str, str] | None,
        runtime_context: Mapping[str, object] | None,
    ) -> None:
        """Deliver a non-AAP completion through the generic Temporal activity signaling."""
        output_validation_error = (
            await self._output_validation_error(plugin, result) if status is CompletionStatus.COMPLETED else None
        )
        if (
            status is CompletionStatus.COMPLETED
            and output_validation_error is None
            and isinstance(parameters, APIExecutorParameters)
        ):
            try:
                result = project_http_result(result, outputs)
            except ApplicationError as error:
                output_validation_error = error
        if output_validation_error is not None:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=output_validation_error,
            )
        elif status is CompletionStatus.COMPLETED:
            await temporal_service.complete_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                result=result,
            )
        elif status is CompletionStatus.CANCELLED:
            await temporal_service.report_cancellation_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
            )
        else:
            failure = self._failure_error(status, result)
            if status is CompletionStatus.FAILED and isinstance(parameters, APIExecutorParameters):
                failure = project_http_error(
                    http_failure_error(
                        result,
                        parameters.method.value,
                        allow_retry=(runtime_context or {}).get("httpRequestRetries") is True,
                    ),
                    outputs,
                )
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=failure,
            )

    async def _deliver_aap_completion(
        self,
        *,
        context: AOCommandContext,
        resolution: CompletionResolution,
        plugin: ExecutionPlanePlugin,
        temporal_service: "TemporalExecutionService",
        temporal_workflow_id: str,
        activity_id: str,
        result: dict[str, Any],
        runtime_context: Mapping[str, object] | None,
    ) -> None:
        """Validate and deliver one AAP workflow completion through the shared projection.

        The Temporal activity is always addressed — a contract violation
        fails it, anything else is completed through the projection — so the
        caller reports delivery unconditionally.
        """
        output_validation_error = await self._output_validation_error(plugin, result)
        if output_validation_error is not None:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=output_validation_error,
            )
            return
        started_at = await self._aap_activity_started_at(context, resolution)
        await self._complete_aap_activity(
            temporal_service=temporal_service,
            temporal_workflow_id=temporal_workflow_id,
            activity_id=activity_id,
            result=result,
            started_at=started_at,
            execution_id=resolution.execution.id,
            created_by=resolution.execution.created_by,
            runtime_context=runtime_context,
        )

    async def _deliver_aap_outcome(
        self,
        *,
        context: AOCommandContext,
        resolution: CompletionResolution,
        plugin: ExecutionPlanePlugin,
        temporal_service: "TemporalExecutionService",
        temporal_workflow_id: str,
        activity_id: str,
        status: CompletionStatus,
        result: dict[str, Any],
        runtime_context: Mapping[str, object] | None,
    ) -> bool:
        """Handle one AAP workflow completion; return True when fully delivered.

        AAP workflow nodes translate the workload's status union and emit
        their audit events on both the synchronous and callback paths, so a
        completed work item is routed through the same projection the
        dispatch activity uses. EP terminal failures and cancellations emit
        the AAP job-failed audit event the in-process executor produced and
        return False so the caller's generic delivery fails or cancels the
        Temporal activity.
        """
        if status is not CompletionStatus.COMPLETED:
            await self._emit_aap_terminal_failure(
                context=context,
                resolution=resolution,
                status=status,
                result=result,
                runtime_context=runtime_context,
            )
            return False
        await self._deliver_aap_completion(
            context=context,
            resolution=resolution,
            plugin=plugin,
            temporal_service=temporal_service,
            temporal_workflow_id=temporal_workflow_id,
            activity_id=activity_id,
            result=result,
            runtime_context=runtime_context,
        )
        return True

    async def _emit_aap_terminal_failure(
        self,
        *,
        context: AOCommandContext,
        resolution: CompletionResolution,
        status: CompletionStatus,
        result: dict[str, Any],
        runtime_context: Mapping[str, object] | None,
    ) -> None:
        """Emit the AAP job-failed audit event for a non-completed EP terminal status.

        The AAP Action reports pre-launch errors as FAILED work items and
        cancellation as CANCELLED; without this path they would reach only
        the generic delivery, with no AAP audit event. Job metadata comes
        from the workload output when the Action produced one, and the
        emitters no-op without a known template id, matching name-based
        dispatches.
        """
        echoed_context = runtime_context or {}
        started_at = await self._aap_activity_started_at(context, resolution)
        duration_ms = int((datetime.now(UTC) - started_at).total_seconds() * 1000) if started_at is not None else 0
        if status is CompletionStatus.CANCELLED:
            fallback_message = "Execution Plane work was cancelled before execution"
        else:
            fallback_message = str(result.get("error") or "Execution Plane work failed")
        emit_aap_terminal_work_item_failure(
            result,
            execution_uuid=resolution.execution.id,
            template_id=cast("int | None", echoed_context.get("aapJobTemplateId")),
            actor_id=resolution.execution.created_by,
            duration_ms=duration_ms,
            cancelled=status is CompletionStatus.CANCELLED,
            fallback_message=fallback_message,
        )

    async def _complete_aap_activity(
        self,
        *,
        temporal_service: "TemporalExecutionService",
        temporal_workflow_id: str,
        activity_id: str,
        result: dict[str, Any],
        started_at: datetime | None,
        execution_id: UUID,
        created_by: UUID | None,
        runtime_context: Mapping[str, object] | None,
    ) -> None:
        """Complete an AAP workflow activity through the shared result projection.

        The dispatch activity stashes the projection inputs (template
        identifiers, endpoint, output config) in the work item's runtime
        context; the Completion command echoes that context back. The
        execution identity and actor come from the persisted rows, and the
        duration is measured from the activity's persisted start.
        """
        workload_result = result.get("output")
        if not isinstance(workload_result, dict):
            msg = "Execution Plane result does not contain an output object"
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True),
            )
            return

        echoed_context = runtime_context or {}
        raw_output_config = echoed_context.get("aapOutputConfig")
        duration_ms = int((datetime.now(UTC) - started_at).total_seconds() * 1000) if started_at is not None else 0
        projection = project_aap_workflow_result(
            workload_result,
            execution_uuid=execution_id,
            template_id=cast("int | None", echoed_context.get("aapJobTemplateId")),
            template_name=cast("str | None", echoed_context.get("aapJobTemplateName")),
            actor_id=created_by,
            base_url=str(echoed_context.get("aapEndpoint", "")),
            output_config=raw_output_config if isinstance(raw_output_config, dict) else None,
            duration_ms=duration_ms,
        )
        if projection.error is not None:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=activity_id,
                error=projection.error,
            )
            return
        await temporal_service.complete_async_activity(
            temporal_workflow_id=temporal_workflow_id,
            activity_id=activity_id,
            result=projection.result_payload,
        )

    @staticmethod
    async def _aap_activity_started_at(context: AOCommandContext, resolution: CompletionResolution) -> datetime | None:
        """Return the persisted start of the activity's current iteration row.

        Loop iterations store each later iteration under a composite
        ``{canvas}#iter-N`` row; the shared loop correlation selects the
        current iteration so the audit duration is measured from this
        iteration's start, not iteration 0.
        """
        activity = await correlate_loop_activity(
            context.session,
            execution_plane_work_item_id(resolution.execution.id, resolution.temporal_activity_id),
            {
                "execution_id": str(resolution.execution.id),
                "temporal_activity_id": resolution.temporal_activity_id,
            },
        )
        return activity.started_at if activity is not None else None

    async def handle(
        self, message: MessageEnvelope, payload: CommandPayload, context: AOCommandContext
    ) -> HandlingResult:
        """Complete or fail the activity addressed by the work-item identifier."""
        if not isinstance(payload, Completion):
            raise ProtocolConflict
        work_id = payload.work_item_id

        delivered = await self._complete_activity(
            context=context,
            work_id=work_id,
            status=payload.status,
            result=payload.result,
            runtime_context=payload.runtime_context,
        )
        if not delivered:
            raise CommandResourceNotFoundError
        logger.info(
            "Delivered Execution Plane completion command",
            work_item_id=str(work_id),
            message_id=str(message.message_id),
            status=payload.status,
        )
        resource = ResourceReference(kind="work_item", resource_id=work_id)
        return HandlingResult(resource=resource)
