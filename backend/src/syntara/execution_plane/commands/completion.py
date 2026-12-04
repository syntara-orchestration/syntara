"""Completion command handling for work dispatched to Execution Plane."""

from collections.abc import Mapping
from typing import Any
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
    CompletionResolutionStrategy,
    CompletionRuntimeContextResolutionStrategy,
)
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandDependencyUnavailableError, CommandResourceNotFoundError
from syntara.execution_plane.http_results import http_failure_error, project_http_result
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_output_schema,
    get_execution_plane_plugin_by_node_type,
)
from syntara.workflow_core.models import APIExecutorParameters, NodeType

logger = structlog.stdlib.get_logger(__name__)


class CompletionCommandHandler:
    """Deliver a completion command to its originating Temporal activity."""

    def __init__(self) -> None:
        """Prepare callback resolution from runtime context."""
        self._resolution_strategy: CompletionResolutionStrategy = CompletionRuntimeContextResolutionStrategy()

    @staticmethod
    async def _output_validation_error(
        context: AOCommandContext, node_type: NodeType, result: dict[str, Any]
    ) -> ApplicationError | None:
        """Return an error when a completed result violates its action contract."""
        plugin = await get_execution_plane_plugin_by_node_type(context.session, node_type)
        if plugin is None:
            message = f"No Execution Plane plugin is registered for node type '{node_type}'"
            return ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)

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
            message = f"Execution Plane result violates the plugin action output schema: {error.message}"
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
        node_type = NodeType(resolution.node.type)
        temporal_service = context.temporal_service
        if temporal_service is None:
            raise CommandDependencyUnavailableError

        output_validation_error = (
            await self._output_validation_error(context, node_type, result)
            if status is CompletionStatus.COMPLETED
            else None
        )
        if (
            output_validation_error is None
            and status is CompletionStatus.COMPLETED
            and node_type == NodeType.HTTP_REQUEST
        ):
            try:
                result = project_http_result(result, resolution.node.outputs)
            except ApplicationError as error:
                output_validation_error = error
        if (
            output_validation_error is None
            and status is CompletionStatus.FAILED
            and node_type == NodeType.HTTP_REQUEST
            and isinstance(result.get("output"), dict)
        ):
            try:
                result = project_http_result(result, resolution.node.outputs)
            except ApplicationError as error:
                output_validation_error = error
        if output_validation_error is not None:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                error=output_validation_error,
            )
        elif status is CompletionStatus.COMPLETED:
            await temporal_service.complete_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                result=result,
            )
        elif status is CompletionStatus.CANCELLED:
            await temporal_service.report_cancellation_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
            )
        else:
            await temporal_service.fail_async_activity(
                temporal_workflow_id=temporal_workflow_id,
                activity_id=temporal_activity_id,
                error=(
                    http_failure_error(
                        result,
                        resolution.node.parameters.method.value,
                        allow_retry=(runtime_context or {}).get("httpRequestRetries") is True,
                    )
                    if status is CompletionStatus.FAILED
                    and isinstance(resolution.node.parameters, APIExecutorParameters)
                    else self._failure_error(status, result)
                ),
            )
        return True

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
