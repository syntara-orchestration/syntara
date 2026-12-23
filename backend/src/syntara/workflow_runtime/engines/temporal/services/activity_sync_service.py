"""Background service for syncing activity executions from Temporal to database.

This service monitors running workflow executions and syncs activity data
to the database in real-time by streaming Temporal history events.
"""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, NamedTuple
from uuid import UUID

import structlog
from sqlalchemy import and_, or_
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.orm import selectinload
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio.api.enums.v1 import EventType, PendingActivityState
from temporalio.api.history.v1 import HistoryEvent
from temporalio.client import Client, WorkflowHandle, WorkflowHistoryEventFilterType
from temporalio.exceptions import TemporalError
from temporalio.service import RPCError, RPCStatusCode

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.services.activity_execution_state import (
    ActivityExecutionStateMixin,
    _resolve_finalized_completed_at,
)
from syntara.workflow_runtime.engines.temporal.services.activity_execution_sync import ActivityExecutionSyncMixin
from syntara.workflow_runtime.engines.temporal.services.activity_execution_synchronizer import (
    ActivityExecutionSynchronizer,
)
from syntara.workflow_runtime.engines.temporal.services.activity_node_sync import ActivityNodeSyncMixin
from syntara.workflow_runtime.engines.temporal.services.activity_sync_event_processor import (
    ActivitySyncEventProcessorMixin,
)
from syntara.workflow_runtime.engines.temporal.services.activity_sync_lifecycle import ActivitySyncLifecycle
from syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor import ActivitySyncMonitorMixin
from syntara.workflow_runtime.engines.temporal.services.activity_sync_probe import ActivitySyncProbeMixin
from syntara.workflow_runtime.engines.temporal.services.activity_sync_publisher import ActivitySyncPublisherMixin
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import (
    ExecutionMonitorMetadata,
    QueueItem,
    SyntheticActivityStarted,
    SyntheticPartialOutput,
)
from syntara.workflow_runtime.engines.temporal.utils.datetime import ensure_timezone_aware
from syntara.workflows.audit.execution_started import WorkflowStartEvent
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import TERMINAL_EXECUTION_STATUSES, Execution, ExecutionStatus
from syntara.workflows.models.visualization import JsonPatchOperation
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.services.activity_update_publisher import ActivityUpdatePublisher

PRE_RESOLVED_ACTIVITY_ID_PREFIX = "pre-resolved-"
_TEMPORAL_PATCH_MARKER = "core_patch"
_TEMPORAL_PATCH_DETAILS_KEY = "patch-data"
_SUBWORKFLOW_COMPLETED_WITH_ERRORS_PATCH = "subworkflow-completed-with-errors-success"


logger = structlog.stdlib.get_logger(__name__)

# Temporal defers ACTIVITY_TASK_STARTED events until the activity completes,
# so the sync service never sees RUNNING status for in-flight activities.
# After SCHEDULED, we probe describe() to detect the real state, retrying
# with exponential backoff if the activity hasn't been picked up yet.
_DESCRIBE_PROBE_INITIAL_DELAY_S = 1.0
_DESCRIBE_PROBE_MAX_DELAY_S = 30.0
_DESCRIBE_PROBE_BACKOFF_FACTOR = 2.0
_DESCRIBE_PROBE_MAX_TOTAL_S = 600.0  # 10 minutes
_DESCRIBE_PROBE_MAX_TASKS = 25

# Wire-format separator for per-iteration composite keys (e.g. "body-1#iter-2").
# Mirrored in frontend: packages/syntara-ui/src/routes/workflows/execution/utils/activityState.ts
_COMPOSITE_ITER_SEP = "#iter-"

_PENDING_ACTIVITY_STATE_STARTED = PendingActivityState.PENDING_ACTIVITY_STATE_STARTED

# Retry parameters for the _monitor_execution loop when transient errors
# (e.g. DB pool exhaustion, brief network blips) kill the monitoring task.
_MONITOR_RETRY_BASE_DELAY_S = 1.0
_MONITOR_RETRY_MAX_DELAY_S = 30.0
_MONITOR_RETRY_BACKOFF_FACTOR = 2.0
_MONITOR_RETRY_JITTER_FACTOR = 0.5


_QueueItem = QueueItem


class _MissingTemporalParentContext(NamedTuple):
    """Lineage information used to recover an execution missing from Temporal."""

    is_subworkflow_child: bool
    parent_id: UUID | None
    parent_execution: Execution | None
    invalid_parent_id: bool


__all__ = [
    "ActivitySyncService",
    "ExecutionMonitorMetadata",
    "SyntheticActivityStarted",
    "SyntheticPartialOutput",
]


class ActivitySyncService(
    ActivityNodeSyncMixin,
    ActivityExecutionSyncMixin,
    ActivityExecutionStateMixin,
    ActivitySyncEventProcessorMixin,
    ActivitySyncProbeMixin,
    ActivitySyncPublisherMixin,
    ActivitySyncMonitorMixin,
):
    """Service for syncing activity executions from Temporal to database in real-time."""

    def __init__(
        self,
        temporal_client: Client,
        session_factory: async_sessionmaker[AsyncSession],
        activity_publisher: ActivityUpdatePublisher | None = None,
    ) -> None:
        """Initialize activity sync service.

        Args:
            temporal_client: Temporal client for workflow operations
            session_factory: AsyncSession factory (async_sessionmaker)
            activity_publisher: Publisher for streaming activity updates to Redis (optional)

        """
        self.temporal_client = temporal_client
        self.session_factory = session_factory
        self.activity_publisher = activity_publisher or ActivityUpdatePublisher()
        self._sync_tasks: dict[str, asyncio.Task[None]] = {}
        self._loop_body_activity_ids_by_version: dict[UUID, set[str]] = {}
        self._shutdown = False
        self._lifecycle = ActivitySyncLifecycle(self)
        self._execution_synchronizer = ActivityExecutionSynchronizer(self)

    def is_monitoring_execution(self, execution_id: UUID) -> bool:
        """Check if an execution is currently being monitored.

        Args:
            execution_id: Database execution ID

        Returns:
            True if monitoring is active for this execution, False otherwise

        """
        task_key = str(execution_id)
        return task_key in self._sync_tasks

    def start_monitoring_execution(
        self,
        execution_id: UUID,
        temporal_workflow_id: str,
        *,
        request_id: UUID | None = None,
    ) -> None:
        """Start background monitoring for a specific execution.

        Monitoring continues until the workflow completes or the service shuts down.

        Args:
            execution_id: Database execution ID
            temporal_workflow_id: Temporal workflow ID
            request_id: Optional X-Request-Id from the originating HTTP request

        """
        self._lifecycle.start(execution_id, temporal_workflow_id, request_id=request_id)

    def _cleanup_task(self, execution_id: UUID, task: asyncio.Task[None]) -> None:
        """Clean up completed monitoring task.

        Args:
            execution_id: Database execution ID
            task: Completed task

        """
        self._lifecycle.cleanup(execution_id, task)

    @staticmethod
    def _dispatch_audit_event(event: object) -> None:
        """Dispatch an audit event through the façade-owned integration seam."""
        AuditEventDispatcher.dispatch(event)

    async def _publish_snapshot(
        self,
        execution_or_id: UUID | Execution,
        snapshot_type: Literal["initial_snapshot", "final_snapshot"],
    ) -> None:
        """Publish an execution snapshot (best-effort).

        Accepts either a UUID (loads from DB with activities) or an already-loaded
        Execution instance (skips the query).

        Args:
            execution_or_id: Execution UUID or loaded Execution object.
            snapshot_type: Either ``"initial_snapshot"`` or ``"final_snapshot"``.

        """
        execution_id = execution_or_id if isinstance(execution_or_id, UUID) else execution_or_id.id
        try:
            if isinstance(execution_or_id, UUID):
                async with self.session_factory() as session:
                    query = select(Execution).where(Execution.id == execution_or_id)
                    query = query.options(selectinload(Execution.activities))  # type: ignore[arg-type]
                    result = await session.exec(query)
                    resolved = result.one_or_none()
                    if not resolved:
                        logger.warning(
                            "Execution not found for snapshot", execution_id=execution_id, snapshot_type=snapshot_type
                        )
                        return
            else:
                resolved = execution_or_id
            await self.activity_publisher.publish_snapshot(resolved, snapshot_type)
            logger.debug("Published snapshot for execution", execution_id=execution_id, snapshot_type=snapshot_type)
        except Exception:
            logger.exception(
                "Failed to publish snapshot (non-fatal)", execution_id=execution_id, snapshot_type=snapshot_type
            )

    async def _publish_execution_patch(
        self,
        execution_id: UUID,
        ops: list[JsonPatchOperation],
    ) -> None:
        """Publish execution-level field changes as JSON Patch operations (best-effort).

        Args:
            execution_id: Execution UUID.
            ops: JSON Patch operations to broadcast.

        """
        try:
            await self.activity_publisher.publish_execution_patch(execution_id, ops)
        except Exception:
            logger.exception(
                "Failed to publish execution patch (non-fatal)",
                execution_id=execution_id,
            )

    async def _update_execution_to_running(self, metadata: ExecutionMonitorMetadata, event: HistoryEvent) -> None:
        """Update execution status to RUNNING when workflow starts.

        Only updates if execution is in PENDING state (idempotent for service restarts).

        Args:
            metadata: Monitoring metadata containing execution and related data
            event: Temporal workflow started event

        """
        started_attrs = event.workflow_execution_started_event_attributes
        if started_attrs and started_attrs.workflow_run_timeout and started_attrs.workflow_run_timeout.seconds > 0:
            metadata.workflow_run_timeout_seconds = started_attrs.workflow_run_timeout.seconds + (
                started_attrs.workflow_run_timeout.nanos / 1e9
            )

        async with self.session_factory() as session:
            try:
                result = await session.exec(select(Execution).where(Execution.id == metadata.execution_id))
                execution = result.one_or_none()

                if not execution:
                    logger.warning("Execution not found when updating to RUNNING", execution_id=metadata.execution_id)
                    return

                # Only update if currently PENDING (defensive check for race conditions)
                if execution.status == ExecutionStatus.PENDING:
                    execution.status = ExecutionStatus.RUNNING
                    execution.last_processed_event_id = event.event_id
                    execution.updated_at = datetime.now(UTC)
                    execution_metadata = dict(execution.execution_metadata or {})
                    if execution_metadata.get("parent_execution_id"):
                        execution_metadata.setdefault(
                            "workflow_started_at", ensure_timezone_aware(event.event_time).isoformat()
                        )
                        execution.execution_metadata = execution_metadata
                    await session.commit()
                    logger.info("Updated execution to RUNNING status", execution_id=metadata.execution_id)

                    await self._publish_execution_patch(
                        metadata.execution_id,
                        [JsonPatchOperation(op="replace", path="/status", value=ExecutionStatus.RUNNING.value)],
                    )

                    # Dispatch workflow-start domain event through audit framework
                    trigger_activity_type = self._extract_trigger_activity_type(metadata.activity_definitions_map)
                    workflow_name = metadata.workflow_name
                    if not workflow_name:
                        workflow_name = "unknown"
                        logger.warning(
                            "Workflow name missing from execution metadata, using fallback",
                            execution_id=str(metadata.execution_id),
                        )
                    AuditEventDispatcher.dispatch(
                        WorkflowStartEvent(
                            execution_id=execution.id,
                            workflow_id=execution.workflow_id,
                            workflow_name=workflow_name,
                            trigger_type=trigger_activity_type,
                            interface=execution.interface,
                            mode=metadata.mode,
                            workflow_version=metadata.workflow_version,
                            used_published=metadata.used_published,
                            is_retry=execution.retried_from_execution_id is not None,
                            request_id=metadata.request_id,
                        )
                    )
                else:
                    logger.debug(
                        "Skipping RUNNING update for execution - already in state",
                        execution_id=metadata.execution_id,
                        current_status=execution.status.value,
                    )
            except Exception:
                await session.rollback()
                logger.exception("Error updating execution to RUNNING", execution_id=metadata.execution_id)
                # Don't raise - this is non-critical, monitoring should continue

    async def shutdown(self) -> None:
        """Shutdown all monitoring tasks gracefully."""
        await self._lifecycle.shutdown()

    _TEMPORAL_TERMINAL_STATUSES: frozenset[str] = frozenset(
        {
            "COMPLETED",
            "FAILED",
            "CANCELED",
            "CANCELLED",
            "TIMED_OUT",
            "TERMINATED",
        }
    )

    _RECONCILABLE_EXECUTION_STATUSES: frozenset[ExecutionStatus] = frozenset(
        {
            ExecutionStatus.RUNNING,
            ExecutionStatus.PAUSED,
        }
    )

    async def reconcile_stale_executions(self) -> None:
        """Reconcile stale execution and Sub-workflow activity rows after worker restart.

        Reconcile RUNNING executions that Temporal has already closed, non-scheduled
        PENDING executions accepted by Temporal before their database status was synced,
        and terminal executions whose Sub-workflow activity row was left non-terminal.
        The latter is an activity-history repair only; it must not re-emit completion
        events. Executions still running in Temporal are skipped to avoid duplicate
        monitoring; scheduled PENDING rows remain owned by the scheduler.
        """
        try:
            stale_executions = await self._load_stale_executions()
            if not stale_executions:
                logger.info("No stale executions found during startup reconciliation")
                return

            logger.info("Found executions to reconcile", count=len(stale_executions))
            reconciled_count = await self._reconcile_execution_batch(stale_executions)
            logger.info(
                "Startup reconciliation complete",
                reconciled_count=reconciled_count,
                total_checked=len(stale_executions),
            )
        except Exception:
            logger.exception("Failed to query stale executions during reconciliation")

    async def _load_stale_executions(self) -> list[Execution]:
        """Select recovery candidates, ordering children before their parents."""
        async with self.session_factory() as session:
            unfinished_subworkflow_exists = (
                select(ActivityExecution.id)
                .where(
                    ActivityExecution.execution_id == Execution.id,
                    col(ActivityExecution.status).notin_(list(TERMINAL_ACTIVITY_STATUSES)),
                    col(ActivityExecution.node_type) == NodeType.SUB_WORKFLOW,
                )
                .exists()
            )
            execution_parent_id = col(Execution.execution_metadata)["parent_execution_id"].astext
            schedule_id = col(Execution.execution_metadata)["schedule_id"].astext
            recoverable_pending_execution = and_(
                col(Execution.status) == ExecutionStatus.PENDING,
                or_(execution_parent_id.is_not(None), schedule_id.is_(None)),
            )
            query = (
                select(Execution)
                .where(
                    or_(
                        col(Execution.status).in_(list(self._RECONCILABLE_EXECUTION_STATUSES)),
                        recoverable_pending_execution,
                        and_(
                            col(Execution.status).in_(list(TERMINAL_EXECUTION_STATUSES)),
                            unfinished_subworkflow_exists,
                        ),
                    )
                )
                .options(selectinload(Execution.activities))  # type: ignore[arg-type]
            )
            result = await session.exec(query)
            return sorted(
                result.all(),
                key=lambda execution: (
                    -ActivitySyncService._execution_depth(execution),
                    execution.status == ExecutionStatus.PENDING,
                ),
            )

    async def _reconcile_execution_batch(self, executions: list[Execution]) -> int:
        """Reconcile candidates and retry missing-child checks after parent states update."""
        reconciled_count = 0
        children_to_recheck: list[Execution] = []
        for execution in executions:
            outcome = await self._reconcile_one_safely(execution)
            if outcome == "reconciled":
                reconciled_count += 1
            elif self._is_active_child_execution(execution):
                # A missing child is deferred while its parent is active. Recheck
                # after parent reconciliation so it cannot remain orphaned.
                children_to_recheck.append(execution)

        # Parents are terminalized before their children on this second pass,
        # allowing recovery to cascade through arbitrarily nested child chains.
        for execution in sorted(children_to_recheck, key=ActivitySyncService._execution_depth):
            if await self._reconcile_one_safely(execution, recheck=True) == "reconciled":
                reconciled_count += 1
        return reconciled_count

    async def _reconcile_one_safely(
        self,
        execution: Execution,
        *,
        recheck: bool = False,
    ) -> Literal["reconciled", "skipped"]:
        """Isolate a single Temporal/database failure so other candidates still recover."""
        try:
            return await self._reconcile_single_execution(execution)
        except TemporalError:
            logger.warning(
                "Temporal error during child recovery recheck" if recheck else "Temporal error during reconciliation",
                execution_id=execution.id,
                exc_info=True,
            )
        except Exception:
            logger.exception(
                "Error rechecking child execution recovery" if recheck else "Error reconciling execution",
                execution_id=execution.id,
            )
        return "skipped"

    @classmethod
    def _is_active_child_execution(cls, execution: Execution) -> bool:
        """Return whether a pending or running execution can be an orphaned child."""
        return execution.status in {
            ExecutionStatus.PENDING,
            ExecutionStatus.RUNNING,
        } and cls._is_subworkflow_child_execution(execution)

    async def _reconcile_single_execution(
        self,
        execution: Execution,
    ) -> Literal["reconciled", "skipped"]:
        """Reconcile a single stale execution against Temporal."""
        handle = self.temporal_client.get_workflow_handle(execution.temporal_workflow_id)
        try:
            close_result = await self._fetch_temporal_close_result(handle, execution)
        except RPCError as exc:
            if exc.status == RPCStatusCode.NOT_FOUND:
                return await self._reconcile_missing_temporal_execution(execution)
            raise
        if close_result is None:
            return "skipped"
        status, completed_at, error_details, close_event = close_result
        return await self._apply_temporal_close_result(
            execution,
            status,
            completed_at,
            error_details,
            close_event,
            handle,
        )

    async def _fetch_temporal_close_result(
        self,
        handle: WorkflowHandle[Any, Any],
        execution: Execution,
    ) -> tuple[ExecutionStatus, datetime, str | None, HistoryEvent | None] | None:
        """Return a terminal Temporal result, or None while the workflow is still open."""
        description = await handle.describe()
        status_name = description.status.name.upper() if description.status else "UNKNOWN"
        if status_name not in self._TEMPORAL_TERMINAL_STATUSES:
            return None

        history = await handle.fetch_history(
            event_filter_type=WorkflowHistoryEventFilterType.CLOSE_EVENT,
        )
        close_event = next(iter(history.events), None)
        if close_event is not None:
            status, completed_at, error_details = self._extract_execution_status_from_event(close_event)
            return status, completed_at, error_details, close_event

        logger.warning(
            "No close event found for completed workflow, forcing FAILED",
            execution_id=execution.id,
            temporal_workflow_id=execution.temporal_workflow_id,
        )
        return (
            ExecutionStatus.FAILED,
            datetime.now(UTC),
            "Workflow completed in Temporal but close event could not be retrieved",
            None,
        )

    async def _apply_temporal_close_result(
        self,
        execution: Execution,
        status: ExecutionStatus,
        completed_at: datetime,
        error_details: str | None,
        close_event: HistoryEvent | None,
        handle: WorkflowHandle[Any, Any],
    ) -> Literal["reconciled", "skipped"]:
        """Persist a Temporal close result and finalize any stale activity records."""
        async with self.session_factory() as session:
            query = (
                select(Execution).where(Execution.id == execution.id).options(selectinload(Execution.activities))  # type: ignore[arg-type]
            )
            result = await session.exec(query)
            fresh_execution = result.one_or_none()
            if not fresh_execution:
                return "skipped"

            was_running = fresh_execution.status in self._RECONCILABLE_EXECUTION_STATUSES
            was_pending = fresh_execution.status == ExecutionStatus.PENDING
            is_subworkflow_child = self._is_subworkflow_child_execution(fresh_execution)
            has_unfinished_subworkflow = self._has_unfinished_subworkflow_activity(fresh_execution)
            if not was_running and not has_unfinished_subworkflow and not was_pending:
                return "skipped"

            if not close_event and not was_running and not was_pending:
                logger.warning(
                    "Repairing terminal execution Sub-workflow row without Temporal close event",
                    execution_id=fresh_execution.id,
                )

            terminal_status_mismatch = has_unfinished_subworkflow and fresh_execution.status != status
            update_execution_status = was_running or was_pending or terminal_status_mismatch
            if update_execution_status and completed_at <= fresh_execution.created_at:
                completed_at = fresh_execution.created_at + timedelta(microseconds=1)

            if update_execution_status:
                fresh_execution.status = status
                fresh_execution.completed_at = completed_at
                fresh_execution.error_details = error_details
                fresh_execution.updated_at = datetime.now(UTC)

            await self._finalize_reconciled_activities(
                session,
                fresh_execution,
                status,
                completed_at,
                close_event,
                handle,
            )
            await session.commit()

            # Dispatch completion telemetry when this reconciliation moves an
            # execution to terminal. A PENDING child can have completed in Temporal
            # before the activity sync service observed its start. A terminal row
            # repair only fills missing activity history and must not emit again.
            if was_running or (was_pending and is_subworkflow_child):
                await self._dispatch_subworkflow_invocation_telemetry(
                    session,
                    fresh_execution,
                    status,
                    completed_at,
                    request_id=None,
                )

        await self._publish_snapshot(execution.id, "final_snapshot")
        reconciliation_message = (
            "Reconciled stale execution"
            if was_running
            else "Reconciled pending child execution"
            if was_pending and is_subworkflow_child
            else "Reconciled unfinished Sub-workflow activity"
        )
        logger.info(
            reconciliation_message,
            execution_id=execution.id,
            new_status=status.value,
        )
        return "reconciled"

    async def _reconcile_missing_temporal_execution(self, execution: Execution) -> Literal["reconciled", "skipped"]:
        """Terminalize a persisted execution whose Temporal workflow no longer exists.

        A prepared Sub-workflow child may be persisted before its parent starts it.
        Leave it untouched while the parent is active because replay can still issue
        the deterministic child-start command. Once the parent is terminal, a missing
        Temporal child cannot be resumed; mark it failed or cancelled with an explicit
        recovery error. Missing scheduled root runs are left pending so the scheduler
        can start them; other root runs are marked failed because their outcome cannot
        be reconstructed without Temporal history.
        """
        async with self.session_factory() as session:
            query = (
                select(Execution).where(Execution.id == execution.id).options(selectinload(Execution.activities))  # type: ignore[arg-type]
            )
            result = await session.exec(query)
            fresh_execution = result.one_or_none()
            if not fresh_execution:
                return "skipped"
            if fresh_execution.status not in {ExecutionStatus.PENDING, ExecutionStatus.RUNNING}:
                unfinished_activities = [
                    activity
                    for activity in fresh_execution.activities or []
                    if activity.status not in TERMINAL_ACTIVITY_STATUSES
                ]
                if unfinished_activities:
                    logger.warning(
                        "Temporal workflow is missing for terminal execution with unfinished activity rows",
                        execution_id=fresh_execution.id,
                        execution_status=fresh_execution.status.value,
                        activity_ids=[activity.id for activity in unfinished_activities],
                        activity_names=[activity.activity_name for activity in unfinished_activities],
                        activity_statuses=[activity.status.value for activity in unfinished_activities],
                    )
                return "skipped"

            parent_context = await self._get_missing_temporal_parent_context(session, fresh_execution)
            if parent_context is None:
                return "skipped"

            terminal_status = self._missing_temporal_terminal_status(
                parent_context.parent_execution,
                is_subworkflow_child=parent_context.is_subworkflow_child,
            )
            now = datetime.now(UTC)
            completed_at = self._missing_temporal_completed_at(fresh_execution, parent_context.parent_execution, now)
            recovery_error = self._missing_temporal_recovery_error(
                fresh_execution,
                parent_context.parent_execution,
                is_subworkflow_child=parent_context.is_subworkflow_child,
                invalid_parent_id=parent_context.invalid_parent_id,
            )
            fresh_execution.status = terminal_status
            fresh_execution.completed_at = completed_at
            fresh_execution.error_details = recovery_error
            fresh_execution.updated_at = now
            self._finalize_missing_temporal_activities(
                fresh_execution,
                terminal_status,
                recovery_error,
                completed_at,
                now,
            )
            await session.commit()

            # Recovered child: emit the same invocation-completed telemetry the normal
            # reconciliation path emits, so a child recovered without a Temporal workflow
            # is not a blind spot in adoption/invocation metrics. Idempotent -- this path
            # only runs while the execution is non-terminal (it early-returns "skipped"
            # once terminalized), so it fires at most once per child.
            if parent_context.is_subworkflow_child:
                await self._dispatch_subworkflow_invocation_telemetry(
                    session,
                    fresh_execution,
                    terminal_status,
                    completed_at,
                    request_id=None,
                )

        await self._publish_snapshot(fresh_execution.id, "final_snapshot")
        logger.warning(
            "Terminalized execution without a Temporal workflow during recovery",
            execution_id=fresh_execution.id,
            status=terminal_status.value,
            parent_execution_id=parent_context.parent_id,
        )
        return "reconciled"

    async def _get_missing_temporal_parent_context(
        self,
        session: AsyncSession,
        execution: Execution,
    ) -> _MissingTemporalParentContext | None:
        """Resolve lineage for a missing Temporal run, preserving scheduled pending roots."""
        metadata = execution.execution_metadata if isinstance(execution.execution_metadata, dict) else {}
        raw_parent_id = metadata.get("parent_execution_id")
        if not isinstance(raw_parent_id, str):
            if metadata.get("schedule_id") is not None:
                return None
            return _MissingTemporalParentContext(
                is_subworkflow_child=False,
                parent_id=None,
                parent_execution=None,
                invalid_parent_id=False,
            )

        try:
            parent_id = UUID(raw_parent_id)
        except (TypeError, ValueError):
            return _MissingTemporalParentContext(
                is_subworkflow_child=True,
                parent_id=None,
                parent_execution=None,
                invalid_parent_id=True,
            )

        parent_execution = await session.get(Execution, parent_id)
        if parent_execution is not None and parent_execution.status not in TERMINAL_EXECUTION_STATUSES:
            return None
        return _MissingTemporalParentContext(
            is_subworkflow_child=True,
            parent_id=parent_id,
            parent_execution=parent_execution,
            invalid_parent_id=False,
        )

    @staticmethod
    def _missing_temporal_terminal_status(
        parent_execution: Execution | None,
        *,
        is_subworkflow_child: bool,
    ) -> ExecutionStatus:
        """Map an unrecoverable child under a cancelled parent to CANCELLED."""
        if (
            is_subworkflow_child
            and parent_execution is not None
            and parent_execution.status == ExecutionStatus.CANCELLED
        ):
            return ExecutionStatus.CANCELLED
        return ExecutionStatus.FAILED

    @staticmethod
    def _missing_temporal_completed_at(
        execution: Execution,
        parent_execution: Execution | None,
        now: datetime,
    ) -> datetime:
        """Keep recovered terminal timestamps at or after every started child activity."""
        activity_started_at = max(
            (
                ensure_timezone_aware(activity.started_at)
                for activity in execution.activities or []
                if activity.started_at is not None
            ),
            default=execution.created_at,
        )
        parent_completed_at = parent_execution.completed_at if parent_execution is not None else None
        completed_at = max(parent_completed_at or now, execution.created_at, activity_started_at)
        if completed_at <= execution.created_at:
            return execution.created_at + timedelta(microseconds=1)
        return completed_at

    @staticmethod
    def _missing_temporal_recovery_error(
        execution: Execution,
        parent_execution: Execution | None,
        *,
        is_subworkflow_child: bool,
        invalid_parent_id: bool,
    ) -> str:
        """Explain why startup recovery could not restore an execution."""
        if not is_subworkflow_child:
            return "Temporal workflow history was unavailable; execution outcome could not be confirmed."
        if invalid_parent_id:
            return "Child execution has an invalid parent ID; recovery cannot confirm its lineage."
        if parent_execution is None:
            return "Parent execution record is missing; child completion could not be confirmed."
        if parent_execution.status == ExecutionStatus.CANCELLED:
            if execution.status == ExecutionStatus.PENDING:
                return "Parent execution was cancelled before the child workflow started."
            return "Parent cancellation stopped the child before its completion could be confirmed."
        return "Temporal history was unavailable during recovery; child completion could not be confirmed."

    def _finalize_missing_temporal_activities(
        self,
        execution: Execution,
        status: ExecutionStatus,
        error_message: str,
        completed_at: datetime,
        updated_at: datetime,
    ) -> None:
        """Finalize child node rows when its Temporal workflow cannot be recovered."""
        if status == ExecutionStatus.CANCELLED:
            self._update_non_terminal_activities_on_cancel(execution, completed_at)
            return

        active_statuses = {ActivityStatus.RUNNING, ActivityStatus.RETRYING, ActivityStatus.WAITING}
        failed_node_map = {
            activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]: error_message
            for activity in execution.activities or []
            if activity.status in active_statuses
        }
        non_terminal_activities = [
            activity for activity in execution.activities or [] if activity.status not in TERMINAL_ACTIVITY_STATUSES
        ]
        self._finalize_non_terminal_activities(execution, execution.id, failed_node_map)
        for activity in non_terminal_activities:
            activity.completed_at = completed_at
            activity.updated_at = updated_at

    @staticmethod
    def _is_subworkflow_child_execution(execution: Execution) -> bool:
        """Return whether an execution record carries a parent invocation identity."""
        metadata = execution.execution_metadata
        return isinstance(metadata, dict) and isinstance(metadata.get("parent_execution_id"), str)

    @staticmethod
    def _execution_depth(execution: Execution) -> int:
        """Return a safe nesting depth for recovery ordering, including test doubles."""
        metadata = execution.execution_metadata
        if not isinstance(metadata, dict):
            return 0
        depth = metadata.get("sub_workflow_depth", 0)
        return depth if isinstance(depth, int) and not isinstance(depth, bool) else 0

    @staticmethod
    def _has_unfinished_subworkflow_activity(execution: Execution) -> bool:
        """Return whether an execution has a non-terminal Sub-workflow activity row."""
        return any(
            activity.node_type == NodeType.SUB_WORKFLOW and activity.status not in TERMINAL_ACTIVITY_STATUSES
            for activity in execution.activities or []
        )

    async def _recover_subworkflow_child_outcomes(
        self,
        session: AsyncSession,
        handle: WorkflowHandle[Any, Any],
        execution: Execution,
        close_event: HistoryEvent | None,
        parent_completed_at: datetime,
    ) -> tuple[dict[str, tuple[ActivityStatus, datetime, str | None]], set[str]]:
        """Recover stale Sub-workflow rows from child-close events in parent history.

        Workflow failure/timeout close events have no result payload. In that case,
        a child may have finished before the parent closed even though its logical
        Sub-workflow row still says RUNNING. Match Temporal child-close events to
        the child's ID in the row runtime metadata so that completed work is not
        mistaken for a bypassed step. Fall back to persisted child execution state
        when history is unavailable, and defer unresolved rows for a later recovery
        pass rather than recording them as skipped without evidence.
        """
        if not self._recovery_needs_child_history(close_event):
            return {}, set()

        activities_by_child_id = self._pending_subworkflow_activities_by_child_id(execution)
        if not activities_by_child_id:
            return {}, set()

        try:
            history = [event async for event in handle.fetch_history_events()]
        except Exception:  # noqa: BLE001
            logger.warning(
                "Could not fetch parent history; falling back to persisted Sub-workflow child outcomes",
                execution_id=execution.id,
                exc_info=True,
            )
            history = []

        completed_with_errors_is_success = bool(history) and self._workflow_history_has_patch(
            history, _SUBWORKFLOW_COMPLETED_WITH_ERRORS_PATCH
        )
        outcomes: dict[str, tuple[ActivityStatus, datetime, str | None]] = {}
        for event in history:
            outcome = self._child_close_event_outcome(event)
            if outcome is None:
                continue
            temporal_workflow_id, status, error_details = outcome
            activities = self._matching_subworkflow_activities(temporal_workflow_id, activities_by_child_id)
            activity_status, reason = self._child_activity_recovery_status(
                status,
                error_details,
                completed_with_errors_is_success=completed_with_errors_is_success,
            )
            for activity in activities:
                completed_at = self._recovered_child_completed_at(
                    ensure_timezone_aware(event.event_time),
                    parent_completed_at,
                    activity,
                )
                outcomes[activity.activity_name] = (activity_status, completed_at, reason)

        activities_without_history_outcome = {
            child_id: [activity for activity in activities if activity.activity_name not in outcomes]
            for child_id, activities in activities_by_child_id.items()
        }
        activities_without_history_outcome = {
            child_id: activities for child_id, activities in activities_without_history_outcome.items() if activities
        }
        if activities_without_history_outcome:
            persisted_outcomes, deferred_node_ids = await self._recover_subworkflow_outcomes_from_database(
                session,
                activities_without_history_outcome,
                parent_completed_at,
            )
        else:
            persisted_outcomes, deferred_node_ids = {}, set()
        for activity_name, persisted_outcome in persisted_outcomes.items():
            outcomes.setdefault(activity_name, persisted_outcome)
        return outcomes, deferred_node_ids

    async def _recover_subworkflow_outcomes_from_database(
        self,
        session: AsyncSession,
        activities_by_child_id: dict[str, list[ActivityExecution]],
        parent_completed_at: datetime,
    ) -> tuple[dict[str, tuple[ActivityStatus, datetime, str | None]], set[str]]:
        """Use persisted child state when history has no outcome for an invocation.

        Unknown or still-active children are returned as deferred node IDs so the
        finalizer leaves their activity rows non-terminal and a later reconciliation
        can retry. This preserves the distinction between "not known to have run"
        and "known to have been bypassed".
        """
        child_ids_by_uuid: dict[UUID, str] = {}
        deferred_node_ids: set[str] = set()
        for child_id, activities in activities_by_child_id.items():
            try:
                child_ids_by_uuid[UUID(child_id)] = child_id
            except (ValueError, TypeError):
                deferred_node_ids.update(
                    activity.activity_name.split(_COMPOSITE_ITER_SEP)[0] for activity in activities
                )

        if not child_ids_by_uuid:
            return {}, deferred_node_ids

        result = await session.exec(select(Execution).where(col(Execution.id).in_(list(child_ids_by_uuid))))
        children_by_id = {str(child.id): child for child in result.all()}
        outcomes: dict[str, tuple[ActivityStatus, datetime, str | None]] = {}

        for child_id in child_ids_by_uuid.values():
            activities = activities_by_child_id[child_id]
            child = children_by_id.get(child_id)
            if child is None:
                deferred_node_ids.update(
                    activity.activity_name.split(_COMPOSITE_ITER_SEP)[0] for activity in activities
                )
                continue

            persisted_outcome = self._persisted_subworkflow_child_status(child)
            if persisted_outcome is None:
                deferred_node_ids.update(
                    activity.activity_name.split(_COMPOSITE_ITER_SEP)[0] for activity in activities
                )
                continue
            child_status, reason = persisted_outcome

            child_completed_at = child.completed_at or parent_completed_at
            for activity in activities:
                completed_at = self._recovered_child_completed_at(
                    ensure_timezone_aware(child_completed_at),
                    parent_completed_at,
                    activity,
                )
                outcomes[activity.activity_name] = (child_status, completed_at, reason)

        return outcomes, deferred_node_ids

    @staticmethod
    def _persisted_subworkflow_child_status(child: Execution) -> tuple[ActivityStatus, str | None] | None:
        """Map a persisted terminal child status to its parent activity status."""
        if child.status == ExecutionStatus.COMPLETED:
            return ActivityStatus.COMPLETED, None
        if child.status == ExecutionStatus.CANCELLED:
            return ActivityStatus.CANCELLED, child.error_details or "Sub-workflow cancelled"
        if child.status == ExecutionStatus.FAILED:
            return ActivityStatus.FAILED, child.error_details or "Sub-workflow failed"
        if child.status == ExecutionStatus.COMPLETED_WITH_ERRORS:
            # Without Temporal patch history, preserve the legacy failure
            # interpretation of completed-with-errors child executions.
            return ActivityStatus.FAILED, child.error_details or "Sub-workflow completed with errors"
        return None

    @staticmethod
    def _recovery_needs_child_history(close_event: HistoryEvent | None) -> bool:
        """Child history is needed when the parent close event has no step results."""
        return close_event is None or close_event.event_type in {
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED,
        }

    @staticmethod
    def _pending_subworkflow_activities_by_child_id(execution: Execution) -> dict[str, list[ActivityExecution]]:
        """Index unfinished Sub-workflow rows by their prepared child execution ID."""
        activities_by_child_id: dict[str, list[ActivityExecution]] = {}
        for activity in execution.activities or []:
            if activity.node_type != NodeType.SUB_WORKFLOW or activity.status in TERMINAL_ACTIVITY_STATUSES:
                continue
            metadata = activity.runtime_metadata
            child_id = metadata.get("child_execution_id") if isinstance(metadata, dict) else None
            if isinstance(child_id, str) and child_id:
                activities_by_child_id.setdefault(child_id, []).append(activity)
        return activities_by_child_id

    @staticmethod
    def _matching_subworkflow_activities(
        temporal_workflow_id: str,
        activities_by_child_id: dict[str, list[ActivityExecution]],
    ) -> list[ActivityExecution]:
        """Match a child close event to its parent activity rows by child ID."""
        child_id = next(
            (
                child_id
                for child_id in activities_by_child_id
                if temporal_workflow_id == child_id or temporal_workflow_id.endswith(f"-{child_id}")
            ),
            None,
        )
        return activities_by_child_id.get(child_id, []) if child_id else []

    @staticmethod
    def _child_activity_recovery_status(
        child_status: str,
        error_details: str | None,
        *,
        completed_with_errors_is_success: bool,
    ) -> tuple[ActivityStatus, str | None]:
        """Map a child close outcome to its parent Sub-workflow step status."""
        if child_status == "completed" or (
            child_status == "completed_with_errors" and completed_with_errors_is_success
        ):
            return ActivityStatus.COMPLETED, error_details
        if child_status == "cancelled":
            return ActivityStatus.CANCELLED, error_details or "Sub-workflow cancelled"

        default_reason = {
            "completed_with_errors": "Sub-workflow completed with errors",
            "timed_out": "Sub-workflow timed out",
            "terminated": "Sub-workflow terminated",
            "failed": "Sub-workflow failed",
        }.get(child_status, "Sub-workflow child result could not be recovered")
        return ActivityStatus.FAILED, error_details or default_reason

    @staticmethod
    def _recovered_child_completed_at(
        child_completed_at: datetime,
        parent_completed_at: datetime,
        activity: ActivityExecution,
    ) -> datetime:
        """Use the child end time but never put it after the parent close time."""
        completed_at = min(ensure_timezone_aware(child_completed_at), parent_completed_at)
        started_at = ensure_timezone_aware(activity.started_at) if activity.started_at else None
        return parent_completed_at if started_at is not None and completed_at < started_at else completed_at

    def _child_close_event_outcome(
        self,
        event: HistoryEvent,
    ) -> tuple[str, str, str | None] | None:
        """Extract a child workflow ID, logical result status, and reason from history."""
        event_attribute_names = {
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED: (
                "child_workflow_execution_completed_event_attributes"
            ),
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED: ("child_workflow_execution_failed_event_attributes"),
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_CANCELED: (
                "child_workflow_execution_canceled_event_attributes"
            ),
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TIMED_OUT: (
                "child_workflow_execution_timed_out_event_attributes"
            ),
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TERMINATED: (
                "child_workflow_execution_terminated_event_attributes"
            ),
        }
        attribute_name = event_attribute_names.get(event.event_type)
        if attribute_name is None:
            return None

        attrs = getattr(event, attribute_name, None)
        workflow_execution = getattr(attrs, "workflow_execution", None)
        temporal_workflow_id = getattr(workflow_execution, "workflow_id", None)
        if not isinstance(temporal_workflow_id, str) or not temporal_workflow_id:
            return None

        if event.event_type == EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED:
            status = self._decode_child_result_status(attrs, self.temporal_client.data_converter.payload_codec)
            if status is None:
                status = "unknown"
            return temporal_workflow_id, status, None

        status_by_event_type = {
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED: "failed",
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_CANCELED: "cancelled",
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TIMED_OUT: "timed_out",
            EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TERMINATED: "terminated",
        }
        status = status_by_event_type[event.event_type]
        error_details: str | None = None
        if event.event_type == EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED:
            failure = getattr(attrs, "failure", None)
            error_details = getattr(failure, "message", None)
        return temporal_workflow_id, status, error_details

    @staticmethod
    def _workflow_history_has_patch(history: list[HistoryEvent], patch_id: str) -> bool:
        """Return whether Temporal recorded a named workflow patch in this run."""
        for event in history:
            if event.event_type != EventType.EVENT_TYPE_MARKER_RECORDED:
                continue
            attrs = event.marker_recorded_event_attributes
            if attrs.marker_name != _TEMPORAL_PATCH_MARKER:
                continue
            marker_payloads = attrs.details.get(_TEMPORAL_PATCH_DETAILS_KEY)
            if not marker_payloads or not marker_payloads.payloads:
                continue
            try:
                marker_data = json.loads(marker_payloads.payloads[0].data)
            except (json.JSONDecodeError, UnicodeDecodeError):
                logger.debug("Could not decode Temporal patch marker")
                continue
            if isinstance(marker_data, dict) and marker_data.get("id") == patch_id:
                return True
        return False

    async def _finalize_reconciled_activities(
        self,
        session: AsyncSession,
        execution: Execution,
        status: ExecutionStatus,
        completed_at: datetime,
        close_event: HistoryEvent | None,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Finalize activity rows from a Temporal close event during stale recovery."""
        if status == ExecutionStatus.CANCELLED:
            self._update_non_terminal_activities_on_cancel(execution, completed_at)
            return

        failed_node_map = self._extract_failed_activities_from_event(close_event) if close_event else {}
        cancelled_node_map = self._extract_cancelled_activities_from_event(close_event) if close_event else {}
        detached_node_ids = self._extract_detached_nodes_from_event(close_event) if close_event else set()
        completed_node_ids = self._extract_completed_nodes_from_event(close_event) if close_event else set()
        explicit_failed_node_ids = set(failed_node_map)
        if status == ExecutionStatus.FAILED and (
            close_event is None
            or close_event.event_type
            in {
                EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
                EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
            }
        ):
            close_error = self._close_event_failure_message(close_event)
            active_statuses = {ActivityStatus.RUNNING, ActivityStatus.RETRYING, ActivityStatus.WAITING}
            for activity in execution.activities or []:
                is_unconfirmed_subworkflow = close_event is None and activity.node_type == NodeType.SUB_WORKFLOW
                if activity.status in active_statuses or (
                    is_unconfirmed_subworkflow and activity.status not in TERMINAL_ACTIVITY_STATUSES
                ):
                    base_name = activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]
                    failed_node_map.setdefault(base_name, close_error)
        child_completed_at = await self._child_completion_times(session, execution)
        recovered_child_outcomes, deferred_node_ids = await self._recover_subworkflow_child_outcomes(
            session,
            handle,
            execution,
            close_event,
            completed_at,
        )
        deferred_node_ids.difference_update(
            explicit_failed_node_ids | cancelled_node_map.keys() | detached_node_ids | completed_node_ids
        )
        for activity in execution.activities or []:
            if activity.status in TERMINAL_ACTIVITY_STATUSES:
                continue
            outcome = recovered_child_outcomes.get(activity.activity_name)
            if outcome is None:
                continue
            activity.status, activity.completed_at, activity.error_details = outcome
        self._recover_missing_activity_outcomes_from_completed_parent(
            execution,
            status,
            close_event,
            completed_at,
            failed_node_map,
            cancelled_node_map,
            detached_node_ids,
            completed_node_ids,
            child_completed_at,
        )
        self._finalize_non_terminal_activities(
            execution,
            execution.id,
            failed_node_map,
            completed_node_ids,
            child_completed_at,
            cancelled_node_map=cancelled_node_map,
            detached_node_ids=detached_node_ids,
            fallback_completed_at=completed_at,
            deferred_node_ids=deferred_node_ids,
        )

    @staticmethod
    def _close_event_failure_message(event: HistoryEvent | None) -> str:
        """Extract a useful failure reason for activities interrupted by a closed run."""
        if event is None:
            return "Temporal close event could not be retrieved."
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            attrs = event.workflow_execution_failed_event_attributes
            if attrs and attrs.failure and attrs.failure.message:
                return attrs.failure.message
            return "Workflow execution failed before the activity completed."
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT:
            return "Workflow execution timed out before the activity completed."
        return "Workflow execution ended before the activity completed."

    def _recover_missing_activity_outcomes_from_completed_parent(
        self,
        execution: Execution,
        status: ExecutionStatus,
        close_event: HistoryEvent | None,
        parent_completed_at: datetime,
        failed_node_map: dict[str, str],
        cancelled_node_map: dict[str, str],
        detached_node_ids: set[str],
        completed_node_ids: set[str],
        child_completed_at: dict[str, datetime],
    ) -> None:
        """Use persisted step evidence when a completed parent payload is incomplete.

        Older histories do not include ``detached_nodes``. A started activity that
        remains non-terminal when the parent has completed was detached or canceled
        by its converge path, while a recorded activity/child end time proves that
        it completed. Current payload maps take precedence over this legacy fallback.
        """
        if (
            close_event is None
            or close_event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
            or status not in {ExecutionStatus.COMPLETED, ExecutionStatus.COMPLETED_WITH_ERRORS}
        ):
            return

        known_node_ids = failed_node_map.keys() | cancelled_node_map.keys() | detached_node_ids | completed_node_ids
        for activity in execution.activities or []:
            if activity.status in TERMINAL_ACTIVITY_STATUSES:
                continue
            base_name = activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]
            if base_name in known_node_ids:
                continue

            recorded_completed_at = activity.completed_at
            child_end = child_completed_at.get(base_name) if activity.node_type == NodeType.SUB_WORKFLOW else None
            error_details = activity.error_details if isinstance(activity.error_details, str) else None
            if error_details:
                activity.status = ActivityStatus.FAILED
            elif isinstance(recorded_completed_at, datetime) or child_end is not None:
                activity.status = ActivityStatus.COMPLETED
            elif activity.started_at is not None and activity.status in {
                ActivityStatus.RUNNING,
                ActivityStatus.RETRYING,
                ActivityStatus.WAITING,
            }:
                activity.status = ActivityStatus.CANCELLED
            else:
                continue

            activity.completed_at = _resolve_finalized_completed_at(
                activity,
                base_name,
                child_completed_at,
                parent_completed_at,
            )
            activity.updated_at = datetime.now(UTC)

    async def _initialize_monitoring(
        self,
        execution_id: UUID,
        *,
        request_id: UUID | None = None,
    ) -> ExecutionMonitorMetadata:
        """Initialize monitoring by fetching execution data and workflow structure.

        Args:
            execution_id: Database execution ID
            request_id: Optional X-Request-Id from the originating HTTP request

        Returns:
            ExecutionMonitorMetadata containing execution and related data structures

        Raises:
            RuntimeError: If execution not found in database

        """
        async with self.session_factory() as session:
            result = await session.exec(select(Execution).where(Execution.id == execution_id))
            execution = result.one_or_none()

            if not execution:
                msg = f"Execution {execution_id} not found in database"
                logger.error(msg)
                raise RuntimeError(msg)

            # Extract needed fields from execution
            is_retry = execution.retried_from_execution_id is not None
            workflow_id = execution.workflow_id
            workflow_version_id = execution.workflow_version_id
            last_processed_event_id = execution.last_processed_event_id
            mode = execution.mode
            temporal_workflow_id = execution.temporal_workflow_id

            # Load workflow name for audit events
            workflow_result = await session.exec(select(Workflow).where(Workflow.id == workflow_id))
            workflow = workflow_result.one_or_none()
            if not workflow:
                msg = f"Workflow {workflow_id} not found in database"
                logger.error(msg)
                raise RuntimeError(msg)
            workflow_name = workflow.name
            # Telemetry: version number and whether the run used the published version
            used_published = workflow.published_version_id == workflow_version_id
            version_result = await session.exec(
                select(WorkflowVersion.version).where(WorkflowVersion.id == workflow_version_id)
            )
            workflow_version = version_result.one_or_none()

        activity_definitions_map = await self._fetch_activity_definitions_map(workflow_version_id)
        loop_body_activity_ids = self._loop_body_activity_ids_by_version.get(workflow_version_id, set())

        await self._create_all_activities_upfront(execution_id, activity_definitions_map)

        # Build activity index map after activities are created (for patch generation)
        activity_index_map = await self._build_activity_index_map(execution_id)

        # Rebuild loop-iteration state from existing DB records so that
        # monitor restarts mid-loop correctly recognise body children as
        # iterations and avoid duplicate #iter-N creation.
        iteration_counters: dict[str, int] = {}
        for key in activity_index_map:
            if _COMPOSITE_ITER_SEP in key:
                base_id, _, num_str = key.rpartition(_COMPOSITE_ITER_SEP)
                try:
                    num = int(num_str)
                except ValueError:
                    continue
                if num > iteration_counters.get(base_id, 0):
                    iteration_counters[base_id] = num

        terminal_activity_ids = await self._load_terminal_activity_ids(execution_id)

        # Asked once here rather than per activity: every replayed node consults
        # this flag, and an update write lands in Temporal's history permanently.
        # A run that replays nothing must not pay that per node.
        handle = self.temporal_client.get_workflow_handle(temporal_workflow_id)
        is_retry_from_failure = await self._is_retry_from_failure(handle, execution_id)

        return ExecutionMonitorMetadata(
            execution_id=execution_id,
            last_processed_event_id=last_processed_event_id,
            activity_definitions_map=activity_definitions_map,
            activity_index_map=activity_index_map,
            next_activity_index=len(activity_index_map),
            pending_activity_updates={},
            terminal_activity_ids=terminal_activity_ids,
            iteration_counters=iteration_counters,
            loop_body_activity_ids=loop_body_activity_ids,
            workflow_id=workflow_id,
            request_id=request_id,
            workflow_name=workflow_name,
            mode=mode,
            workflow_version=workflow_version,
            used_published=used_published,
            is_retry=is_retry,
            is_retry_from_failure=is_retry_from_failure,
        )

    async def _build_activity_index_map(self, execution_id: UUID) -> dict[str, int]:
        """Build mapping from activity_name to index in activities list.

        This mapping is used for JSON Patch generation to identify activity positions
        in the activities array without repeatedly querying the database.

        Args:
            execution_id: Database execution ID

        Returns:
            Dictionary mapping activity_name to its index in the ordered activities list

        """
        async with self.session_factory() as session:
            result = await session.exec(
                select(ActivityExecution)
                .where(ActivityExecution.execution_id == execution_id)
                .order_by(ActivityExecution.created_at, ActivityExecution.activity_name)  # type: ignore[arg-type]
            )
            activities = result.all()
            return {activity.activity_name: idx for idx, activity in enumerate(activities)}

    async def _load_terminal_activity_ids(self, execution_id: UUID) -> set[str]:
        """Load activity IDs that have reached terminal status from the database."""
        async with self.session_factory() as session:
            result = await session.exec(
                select(ActivityExecution.activity_name).where(
                    ActivityExecution.execution_id == execution_id,
                    ActivityExecution.status.in_(TERMINAL_ACTIVITY_STATUSES),  # type: ignore[attr-defined]
                    ~ActivityExecution.activity_name.contains(_COMPOSITE_ITER_SEP),  # type: ignore[attr-defined]
                )
            )
            return set(result.all())

    def _update_execution_flags(
        self,
        execution: Execution | None,
        updated_activities: list[tuple[ActivityExecution, dict[str, Any]]],
        existing_activities: list[ActivityExecution],
    ) -> tuple[ExecutionStatus | None, bool | None]:
        """Update execution status and approval_pending flag based on activity changes.

        Args:
            execution: Execution record to update
            updated_activities: List of updated activities with their old values
            existing_activities: All existing activities for the execution

        Returns:
            Tuple of (new_execution_status, approval_pending_changed)

        """
        if not updated_activities or not execution:
            return None, None

        new_status = self._maybe_update_execution_paused_status(execution, existing_activities)
        approval_changed = self._update_approval_pending_flag(execution, existing_activities)
        return new_status, approval_changed

    async def _publish_patches_and_emit_telemetry(
        self,
        metadata: ExecutionMonitorMetadata,
        updated_activities: list[tuple[ActivityExecution, dict[str, Any]]],
        timed_out_activities: list[tuple[str, dict[str, Any]]],
        *,
        new_execution_status: ExecutionStatus | None,
        approval_pending_changed: bool | None,
        execution: Execution | None,
        new_iteration_activities: list[ActivityExecution] | None = None,
    ) -> None:
        """Publish activity and execution patches after DB commit and emit telemetry.

        Args:
            metadata: Execution monitoring metadata
            updated_activities: List of updated activities with their before/after diffs
            timed_out_activities: List of (activity_id, timeout_info) tuples for timed-out activities
            new_execution_status: New execution status if it changed
            approval_pending_changed: New approval_pending value if it changed
            execution: Execution record (for approval_pending patch)
            new_iteration_activities: Newly created per-iteration records needing "add" ops

        """
        # Publish activity patches after commit
        if updated_activities or new_iteration_activities:
            await self._publish_activity_patches(
                metadata, updated_activities, new_iteration_activities=new_iteration_activities or []
            )

        # Coalesce execution-level patches into a single message to avoid intermediate render states
        execution_patches: list[JsonPatchOperation] = []
        if new_execution_status is not None:
            execution_patches.append(JsonPatchOperation(op="replace", path="/status", value=new_execution_status.value))
        if approval_pending_changed is not None and execution:
            execution_patches.append(
                JsonPatchOperation(op="replace", path="/approval_pending", value=approval_pending_changed)
            )

        if execution_patches:
            await self._publish_execution_patch(metadata.execution_id, execution_patches)

        self._emit_post_commit_telemetry(metadata, updated_activities, timed_out_activities)

    async def _sync_activities_to_db(
        self,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Sync activities from pending updates to database (UPDATE only).

        Since all activities are created upfront, this method only updates existing records
        with status changes and runtime data from Temporal events.

        Args:
            metadata: Monitoring metadata containing execution and pending updates
            handle: Temporal workflow handle for queries

        """
        await self._execution_synchronizer.sync(metadata, handle)

    async def _create_all_activities_upfront(
        self,
        execution_id: UUID,
        activity_definitions_map: dict[str, dict[str, Any]],
    ) -> None:
        """Create all ActivityExecution records upfront with status=PENDING.

        This method checks if activities already exist for this execution. If so, it returns
        immediately. Otherwise, it creates ActivityExecution records for all task activities
        in the workflow definition.

        Only task activities are tracked (condition/sequence/parallel/loop containers
        are not created as ActivityExecution records).

        Args:
            execution_id: Database execution ID
            activity_definitions_map: Map of activity definitions from workflow

        """
        async with self.session_factory() as session:
            try:
                # Check if any activities already exist for this execution
                result = await session.exec(
                    select(ActivityExecution).where(ActivityExecution.execution_id == execution_id).limit(1)
                )
                existing = result.one_or_none()

                if existing:
                    logger.debug(
                        "Activities already exist for execution, skipping upfront creation", execution_id=execution_id
                    )
                    return

                # Create ActivityExecution records for all trackable activities
                new_activities: list[ActivityExecution] = []

                for activity_id, activity_def in activity_definitions_map.items():
                    activity_type_str = activity_def.get("type")

                    # Safely construct NodeType enum with fallback to INTERNAL_ACTIVITY
                    try:
                        node_type = NodeType(activity_type_str)
                    except ValueError:
                        logger.warning(
                            "Invalid node type in workflow definition, defaulting to INTERNAL_ACTIVITY",
                            execution_id=execution_id,
                            activity_id=activity_id,
                            invalid_type=activity_type_str,
                        )
                        node_type = NodeType.INTERNAL_ACTIVITY

                    # V2 workflows: Create records for all node types (triggers, control, executors)
                    new_activity = ActivityExecution(
                        id=execution_plane_work_item_id(execution_id, activity_id),
                        execution_id=execution_id,
                        activity_name=activity_id,
                        node_type=node_type,
                        temporal_activity_id=activity_id,  # Set to activity_name initially
                        status=ActivityStatus.PENDING,
                        started_at=None,
                        completed_at=None,
                        input_data={},
                        output_data=None,
                        error_details=None,
                        retry_count=0,
                        iteration=None,
                    )
                    new_activities.append(new_activity)

                # Bulk insert all activities
                if new_activities:
                    for activity in new_activities:
                        session.add(activity)

                    await session.commit()
                    logger.info(
                        "Created ActivityExecution records upfront for execution",
                        record_count=len(new_activities),
                        execution_id=execution_id,
                    )

                    # Publish initial snapshot after activities are created
                    await self._publish_snapshot(execution_id, "initial_snapshot")

            except Exception:
                await session.rollback()
                logger.exception("Error creating activities upfront for execution", execution_id=execution_id)
                raise
