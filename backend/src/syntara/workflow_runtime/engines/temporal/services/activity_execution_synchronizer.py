"""Database transaction coordinator for activity synchronization."""

# The host is deliberately the existing service façade; these calls preserve
# its established helper seams while the transaction boundary lives here.
# ruff: noqa: SLF001

from typing import Any
from uuid import UUID

import structlog
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio.client import WorkflowHandle

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import ExecutionMonitorMetadata
from syntara.workflows.audit.kafka_publish import KafkaPublishAcknowledgedEvent
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution

logger = structlog.stdlib.get_logger(__name__)


class ActivityExecutionSynchronizer:
    """Coordinate one atomic activity sync and its post-commit side effects.

    The service remains the owner of the domain helpers. Keeping this object
    focused on transaction boundaries makes rollback behavior explicit without
    creating another mixin with implicit ``self`` dependencies.
    """

    def __init__(self, host: Any) -> None:  # noqa: ANN401
        """Create a synchronizer attached to the activity-sync façade."""
        self.host = host

    async def sync(
        self,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Apply pending activity updates in one transaction."""
        if not metadata.pending_sync_event_ids:
            return

        # Resolved before the transaction opens. Asking the workflow blocks until
        # it can answer, and a replayed node's answer is normally immediate — but
        # not guaranteed, and the wait is bounded by the update's own timeout.
        # Holding a database transaction across that wait would stall every other
        # writer on the same connection pool for as long as one node takes, so the
        # round trip happens first and only the lookup touches the session.
        replayed_timestamps = await self.host._resolve_replayed_timestamps(metadata, handle)

        async with self.host.session_factory() as session:
            removed_entries: dict[int, dict[str, Any]] = {}
            saved_iteration_counters = dict(metadata.iteration_counters)
            saved_next_activity_index = metadata.next_activity_index
            saved_activity_index_map = dict(metadata.activity_index_map)
            saved_terminal_activity_ids = set(metadata.terminal_activity_ids)
            saved_last_processed_event_id = metadata.last_processed_event_id

            try:
                result = await session.exec(
                    select(ActivityExecution)
                    .where(ActivityExecution.execution_id == metadata.execution_id)
                    .order_by(ActivityExecution.created_at, ActivityExecution.activity_name)  # type: ignore[arg-type]
                )
                existing_activities = {activity.activity_name: activity for activity in result.all()}

                updated_activities: list[tuple[ActivityExecution, dict[str, Any]]] = []
                new_iteration_activities: list[ActivityExecution] = []
                reused_activity_ids: set[UUID] = set()

                for scheduled_event_id in metadata.pending_sync_event_ids:
                    activity_data = metadata.pending_activity_updates.get(scheduled_event_id)
                    if not activity_data:
                        continue

                    update_result = await self.host._process_single_activity_sync(
                        metadata, handle, activity_data, existing_activities, session, replayed_timestamps
                    )
                    if update_result is not None:
                        activity, old_values, is_new = update_result
                        updated_activities.append((activity, old_values))
                        if activity_data.get("_is_retry_node_replay"):
                            reused_activity_ids.add(activity.id)
                        if is_new:
                            new_iteration_activities.append(activity)

                _, timed_out_activities, removed_entries = self.host._collect_terminal_activities(metadata)

                exec_result = await session.exec(select(Execution).where(Execution.id == metadata.execution_id))
                execution = exec_result.one_or_none()
                if execution:
                    execution.last_processed_event_id = metadata.last_processed_event_id
                    self._audit_kafka_publish_acknowledgements(
                        session, execution, updated_activities, reused_activity_ids
                    )

                new_execution_status, approval_pending_changed = self.host._update_execution_flags(
                    execution, updated_activities, list(existing_activities.values())
                )

                await session.commit()
                metadata.pending_sync_event_ids.clear()

                await self.host._publish_patches_and_emit_telemetry(
                    metadata,
                    updated_activities,
                    timed_out_activities,
                    new_execution_status=new_execution_status,
                    approval_pending_changed=approval_pending_changed,
                    execution=execution,
                    new_iteration_activities=new_iteration_activities,
                )
            except Exception:
                await session.rollback()
                metadata.pending_activity_updates.update(removed_entries)
                metadata.iteration_counters = saved_iteration_counters
                metadata.next_activity_index = saved_next_activity_index
                metadata.activity_index_map = saved_activity_index_map
                metadata.terminal_activity_ids = saved_terminal_activity_ids
                metadata.last_processed_event_id = saved_last_processed_event_id
                logger.exception(
                    "Error syncing activities to database for execution", execution_id=metadata.execution_id
                )
                raise

    @staticmethod
    def _audit_kafka_publish_acknowledgements(
        session: AsyncSession,
        execution: Execution,
        updated_activities: list[tuple[ActivityExecution, dict[str, Any]]],
        reused_activity_ids: set[UUID],
    ) -> None:
        """Stage the audit event with the completed activity's database update."""
        for activity, old_values in updated_activities:
            if (
                activity.node_type == NodeType.KAFKA_PUBLISH
                and activity.status == ActivityStatus.COMPLETED
                and old_values["status"] != ActivityStatus.COMPLETED
                and activity.id not in reused_activity_ids
            ):
                AuditEventDispatcher.dispatch(
                    KafkaPublishAcknowledgedEvent(
                        workflow_id=execution.workflow_id,
                        execution_id=execution.id,
                        activity_execution_id=activity.id,
                        activity_id=activity.activity_name,
                        execution_principal_id=execution.created_by,
                    ),
                    session=session.sync_session,
                )
