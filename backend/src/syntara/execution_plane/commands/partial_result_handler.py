"""Bridge Execution Plane progress snapshots to Temporal heartbeats."""

from typing import Any
from uuid import UUID

import structlog
from execution_plane_client.catalog import CommandDefinition
from execution_plane_client.commands.base import CommandPayload
from execution_plane_client.errors import ProtocolConflict
from execution_plane_client.handlers import HandlingResult
from execution_plane_client.protocol import MessageEnvelope, ResourceReference
from sqlmodel import col, select

from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import (
    CommandDependencyUnavailableError,
    CommandResourceNotFoundError,
)
from syntara.execution_plane.commands.partial_result import PartialResult
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_runtime.engines.temporal.activities.common import (
    HEARTBEAT_PARTIAL_OUTPUT_KEY,
    HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY,
    HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY,
    HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY,
    HEARTBEAT_STOP_MONITOR,
)
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution

logger = structlog.stdlib.get_logger(__name__)

PARTIAL_RESULT_DEFINITION = CommandDefinition(
    command_type=PartialResult.command_type,
    revision=PartialResult.command_revision,
    payload_schema=PartialResult,
)


class PartialResultCommandHandler:
    """Persist progress through the existing Temporal-to-database sync path."""

    @staticmethod
    async def _correlate_loop_activity(
        context: AOCommandContext,
        payload: PartialResult,
    ) -> tuple[str, str] | None:
        """Resolve a loop iteration from the dispatch context and stable work-item ID."""
        execution_id = payload.runtime_context.get("execution_id")
        temporal_activity_id = payload.runtime_context.get("temporal_activity_id")
        if not isinstance(execution_id, str) or not isinstance(temporal_activity_id, str):
            return None
        try:
            execution_uuid = UUID(execution_id)
        except ValueError:
            return None
        if payload.work_item_id != execution_plane_work_item_id(execution_uuid, temporal_activity_id):
            return None

        base_activity_id = strip_loop_iteration_suffixes(temporal_activity_id)
        # Single-column selects yield scalars, not 1-tuples.
        temporal_workflow_id = (
            await context.session.exec(
                select(Execution.temporal_workflow_id)
                .select_from(ActivityExecution)
                .join(Execution, col(ActivityExecution.execution_id) == col(Execution.id))
                .where(
                    col(ActivityExecution.execution_id) == execution_uuid,
                    col(ActivityExecution.activity_name) == base_activity_id,
                )
                .with_for_update(of=ActivityExecution)
            )
        ).first()
        if temporal_workflow_id is None:
            return None
        return temporal_workflow_id, temporal_activity_id

    @staticmethod
    def _is_stale(payload: PartialResult, current: dict[str, Any]) -> bool:
        """Reject a duplicate, out-of-order, or superseded attempt snapshot."""
        current_generation = current.get(HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY)
        if not isinstance(current_generation, int):
            return False
        if payload.attempt_generation < current_generation:
            return True
        if payload.attempt_generation > current_generation:
            return False

        current_invocation_id = current.get(HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY)
        if current_invocation_id != payload.invocation_id:
            return True
        current_sequence = current.get(HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY)
        if isinstance(current_sequence, int) and payload.sequence <= current_sequence:
            return True
        return bool(current.get(HEARTBEAT_STOP_MONITOR))

    async def handle(
        self,
        message: MessageEnvelope,
        payload: CommandPayload,
        context: AOCommandContext,
    ) -> HandlingResult:
        """Record a partial snapshot as an async activity heartbeat."""
        if not isinstance(payload, PartialResult):
            raise ProtocolConflict

        row = (
            await context.session.exec(
                select(
                    Execution.temporal_workflow_id,
                    ActivityExecution.temporal_activity_id,
                    ActivityExecution.status,
                )
                .join(Execution, col(ActivityExecution.execution_id) == col(Execution.id))
                .where(col(ActivityExecution.id) == payload.work_item_id)
                .with_for_update(of=ActivityExecution)
            )
        ).first()
        resource = ResourceReference(kind="work_item", resource_id=payload.work_item_id)
        activity_status: ActivityStatus | None = None
        if row is None:
            loop_row = await self._correlate_loop_activity(context, payload)
            if loop_row is None:
                raise CommandResourceNotFoundError
            temporal_workflow_id, temporal_activity_id = loop_row
        else:
            temporal_workflow_id, temporal_activity_id, raw_activity_status = row
            activity_status = ActivityStatus(raw_activity_status)

        # Partial results are node-type agnostic: any Action may publish
        # snapshots and any Action may publish none, so this handler does not
        # gate on the node type. Correctness comes from the work-item
        # correlation above plus the terminal-status, pending-activity, and
        # staleness checks below.
        if activity_status in TERMINAL_ACTIVITY_STATUSES:
            return HandlingResult(resource=resource)

        temporal_service = context.temporal_service
        if temporal_service is None:
            raise CommandDependencyUnavailableError

        current = await temporal_service.get_async_activity_heartbeat_details(
            temporal_workflow_id=temporal_workflow_id,
            activity_id=temporal_activity_id,
        )
        if current is None:
            return HandlingResult(resource=resource)
        if self._is_stale(payload, current):
            logger.info(
                "Ignoring stale Execution Plane partial result",
                work_item_id=str(payload.work_item_id),
                attempt_generation=payload.attempt_generation,
                invocation_id=payload.invocation_id,
                sequence=payload.sequence,
            )
            return HandlingResult(resource=resource)

        details = {
            HEARTBEAT_STOP_MONITOR: payload.is_last,
            HEARTBEAT_PARTIAL_OUTPUT_KEY: payload.data,
            HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: payload.attempt_generation,
            HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: payload.invocation_id,
            HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY: payload.sequence,
        }
        recorded = await temporal_service.heartbeat_async_activity(
            temporal_workflow_id=temporal_workflow_id,
            activity_id=temporal_activity_id,
            details=details,
        )
        if not recorded:
            return HandlingResult(resource=resource)

        logger.info(
            "Recorded Execution Plane partial result heartbeat",
            work_item_id=str(payload.work_item_id),
            message_id=str(message.message_id),
            attempt_generation=payload.attempt_generation,
            invocation_id=payload.invocation_id,
            sequence=payload.sequence,
            is_last=payload.is_last,
            output_keys=list(payload.data.keys()),
        )
        return HandlingResult(resource=resource)
