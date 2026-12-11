"""Execution-level state transitions driven by Temporal workflow events."""

import json
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import structlog
from sqlalchemy.orm import selectinload
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio.api.enums.v1 import EventType
from temporalio.api.history.v1 import HistoryEvent

from syntara.core.exceptions import SafeValueError
from syntara.telemetry.client import get_telemetry_registry
from syntara.telemetry.events.workflow_emitters import _map_execution_status_to_telemetry
from syntara.telemetry.events.workflow_error import TimedOutComponent
from syntara.workflow_core.models import ActivityName, NodeType
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import ExecutionMonitorMetadata
from syntara.workflow_runtime.engines.temporal.utils.datetime import ensure_timezone_aware
from syntara.workflows.audit.execution_completed import WorkflowCompletedEvent
from syntara.workflows.audit.execution_error import WorkflowExecutionErrorEvent
from syntara.workflows.audit.subworkflow_invocation_completed import SubWorkflowInvocationCompletedEvent
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow

logger = structlog.stdlib.get_logger(__name__)
_COMPOSITE_ITER_SEP = "#iter-"


def _completion_error_type(*, is_workflow_timeout: bool, has_error_details: bool) -> str | None:
    """Categorize the error_type for a workflow completion telemetry event.

    A workflow-level timeout is surfaced as ``WorkflowTimedOut`` so the
    ``timeout_count`` metric is derivable from the completion event alone
    (AAP-92215); any other failure with error details is a generic activity error.

    Args:
        is_workflow_timeout: Whether the terminal event was a workflow timeout.
        has_error_details: Whether the execution recorded error details.

    Returns:
        The categorized error type, or None when the run succeeded.

    """
    if is_workflow_timeout:
        return "WorkflowTimedOut"
    if has_error_details:
        return "ActivityExecutionError"
    return None


def _resolve_finalized_completed_at(
    activity: ActivityExecution,
    base_name: str,
    child_completed_at: dict[str, datetime] | None,
    fallback_completed_at: datetime,
) -> datetime:
    """Choose a recorded activity/child end time or a bounded recovery fallback.

    A sub-workflow node's work ends when its child workflow terminates, not when
    the parent execution finalizes (which also spans any downstream parent
    steps). When the child's completion time is known, use it so the node's
    duration reflects the true invocation lifecycle; for a ``for_each`` node the
    latest child completion is used. Otherwise, preserve a previously recorded
    activity end time. The parent close time is the fallback and an upper bound,
    so startup recovery cannot make a step appear to have run after its workflow
    had already finished.
    """
    fallback = ensure_timezone_aware(fallback_completed_at)
    candidate = (
        child_completed_at.get(base_name)
        if activity.node_type == NodeType.SUB_WORKFLOW and child_completed_at
        else None
    )
    if candidate is None:
        recorded_completed_at = activity.completed_at
        candidate = recorded_completed_at if isinstance(recorded_completed_at, datetime) else None
    if candidate is None:
        return fallback
    candidate = ensure_timezone_aware(candidate)
    started = ensure_timezone_aware(activity.started_at) if activity.started_at else None
    if started is not None and candidate < started:
        return fallback
    if candidate > fallback:
        return fallback
    return candidate


def _execution_metadata_datetime(execution_metadata: dict[str, Any], key: str) -> datetime | None:
    """Parse an ISO timestamp stored in execution_metadata."""
    value = execution_metadata.get(key)
    if not isinstance(value, str):
        return None
    try:
        return ensure_timezone_aware(datetime.fromisoformat(value))
    except ValueError:
        return None


def _duration_ms(started_at: datetime | None, completed_at: datetime) -> int | None:
    """Return a non-negative elapsed duration when both endpoints are available."""
    if started_at is None:
        return None
    if completed_at < started_at:
        logger.debug(
            "Ignoring sub-workflow duration with completion before start",
            started_at=started_at.isoformat(),
            completed_at=completed_at.isoformat(),
        )
        return None
    return int((completed_at - started_at).total_seconds() * 1000)


async def _build_subworkflow_invocation_event(
    session: AsyncSession,
    execution: Execution,
    status: ExecutionStatus,
    completed_at: datetime,
    request_id: UUID | None,
) -> SubWorkflowInvocationCompletedEvent | None:
    """Build invocation telemetry from the terminal child execution record."""
    execution_metadata = execution.execution_metadata
    if not get_telemetry_registry().is_initialized() or not isinstance(execution_metadata, dict):
        return None

    raw_parent_execution_id = execution_metadata.get("parent_execution_id")
    parent_node_id = execution_metadata.get("parent_node_id")
    if not isinstance(raw_parent_execution_id, str) or not isinstance(parent_node_id, str):
        return None
    try:
        parent_execution_id = UUID(raw_parent_execution_id)
    except ValueError:
        logger.warning("Skipping sub-workflow telemetry with invalid parent execution ID", execution_id=execution.id)
        return None

    parent_execution = await session.get(Execution, parent_execution_id)
    if parent_execution is None:
        logger.warning(
            "Skipping sub-workflow telemetry because its parent execution is missing",
            execution_id=execution.id,
            parent_execution_id=parent_execution_id,
        )
        return None
    parent_workflow = await session.get(Workflow, parent_execution.workflow_id)
    if parent_workflow is None:
        logger.warning(
            "Skipping sub-workflow telemetry because its parent workflow is missing",
            execution_id=execution.id,
            parent_workflow_id=parent_execution.workflow_id,
        )
        return None

    child_workflow_name = execution_metadata.get("workflow_name")
    if not isinstance(child_workflow_name, str):
        child_workflow_name = "unknown"

    return SubWorkflowInvocationCompletedEvent(
        parent_execution_id=parent_execution_id,
        parent_workflow_id=parent_execution.workflow_id,
        parent_workflow_name=parent_workflow.name,
        parent_node_id=parent_node_id,
        child_execution_id=execution.id,
        child_workflow_id=execution.workflow_id,
        child_workflow_name=child_workflow_name,
        status=_map_execution_status_to_telemetry(status),
        invocation_duration_ms=_duration_ms(
            _execution_metadata_datetime(execution_metadata, "subworkflow_invocation_started_at"),
            completed_at,
        ),
        child_execution_duration_ms=_duration_ms(
            _execution_metadata_datetime(execution_metadata, "workflow_started_at"),
            completed_at,
        ),
        occurred_at=completed_at,
        request_id=request_id,
    )


class ActivityExecutionStateMixin:
    """Workflow execution status transitions and terminal activity handling."""

    session_factory: Any
    _publish_activity_patches: Any
    _publish_snapshot: Any
    _dispatch_audit_event: Any

    def _extract_execution_status_from_event(self, event: HistoryEvent) -> tuple[ExecutionStatus, datetime, str | None]:
        """Extract execution status, completion time, and error from workflow completion event.

        Args:
            event: Temporal workflow completion event

        Returns:
            Tuple of (status, completed_at, error_details)

        Raises:
            ValueError: If event is not a workflow completion event

        """
        status, error_details = self._extract_status_and_error(event)
        return status, ensure_timezone_aware(event.event_time), error_details

    @staticmethod
    def _extract_status_and_error(event: HistoryEvent) -> tuple[ExecutionStatus, str | None]:
        """Extract terminal status and error details from a Temporal event."""
        event_type = event.event_type
        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return ActivityExecutionStateMixin._extract_completed_status_and_error(event)
        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            attrs = event.workflow_execution_failed_event_attributes
            return ExecutionStatus.FAILED, attrs.failure.message if attrs and attrs.failure else None
        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED:
            return ExecutionStatus.CANCELLED, None
        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT:
            return ExecutionStatus.FAILED, "Workflow execution timed out"
        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED:
            return ExecutionStatus.CANCELLED, "Workflow was forcibly terminated"
        msg = f"Event type {event_type} is not a workflow completion event"
        raise SafeValueError(msg)

    @staticmethod
    def _extract_completed_status_and_error(event: HistoryEvent) -> tuple[ExecutionStatus, str | None]:
        """Extract internal status from a successful workflow result payload."""
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return ExecutionStatus.COMPLETED, None
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
        except Exception:  # noqa: BLE001
            logger.warning("Failed to parse workflow result for failure detection", exc_info=True)
            return ExecutionStatus.COMPLETED, None
        if not isinstance(result_data, dict):
            return ExecutionStatus.COMPLETED, None
        inner_status = result_data.get("status")
        if not isinstance(inner_status, str):
            inner_status = ""
        status = {
            "cancelled": ExecutionStatus.CANCELLED,
            "failed": ExecutionStatus.FAILED,
            "completed_with_errors": ExecutionStatus.COMPLETED_WITH_ERRORS,
        }.get(inner_status, ExecutionStatus.COMPLETED)
        error = ActivityExecutionStateMixin._extract_failed_activity_errors(result_data)
        if status in (ExecutionStatus.FAILED, ExecutionStatus.COMPLETED_WITH_ERRORS):
            return status, error
        return status, None

    @staticmethod
    def _extract_failed_activity_errors(result_data: dict[str, Any]) -> str:
        """Extract error messages from failed workflow activities.

        Uses failed_activities dict from the workflow result, which is always
        present when nodes fail (populated by _build_result in dynamic_workflow.py).

        Args:
            result_data: Workflow result dict containing failed_activities

        Returns:
            Human-readable error string with failed node details

        """
        failed_activities = result_data.get("failed_activities", {})
        if isinstance(failed_activities, dict) and failed_activities:
            errors = [f"{node_id}: {error}" for node_id, error in failed_activities.items()]
            return "; ".join(errors)
        return "One or more workflow activities failed"

    @staticmethod
    def _extract_failed_activities_from_event(event: HistoryEvent) -> dict[str, str]:
        """Extract ``failed_activities`` from a workflow completion event result.

        The workflow's ``_build_result`` always includes ``failed_activities``
        (a dict mapping node-ID → error-message) in the completion payload.
        This provides a reliable fallback when the ``get_failed_nodes`` Temporal
        query fails (e.g. due to a timeout or the workflow being closed before
        the query can execute).
        """
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return {}
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return {}
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if isinstance(result_data, dict):
                fa = result_data.get("failed_activities", {})
                if isinstance(fa, dict):
                    return fa
        except Exception:  # noqa: BLE001
            logger.debug("Could not parse failed_activities from workflow result", exc_info=True)
        return {}

    @staticmethod
    def _extract_failed_activity_inputs_from_event(event: HistoryEvent) -> dict[str, dict[str, Any]]:
        """Extract scrubbed inputs for pre-activity failures from the completion event."""
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return {}
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return {}
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if not isinstance(result_data, dict):
                return {}
            inputs = result_data.get("failed_activity_inputs", {})
            if not isinstance(inputs, dict):
                return {}
            return {
                node_id: node_inputs
                for node_id, node_inputs in inputs.items()
                if isinstance(node_id, str) and isinstance(node_inputs, dict)
            }
        except Exception:  # noqa: BLE001
            logger.debug("Could not parse failed_activity_inputs from workflow result", exc_info=True)
            return {}

    @staticmethod
    def _extract_failed_activity_occurrences_from_event(event: HistoryEvent) -> dict[str, str]:
        """Extract per-loop Temporal IDs for failed nodes from the completion event."""
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return {}
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return {}
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if not isinstance(result_data, dict):
                return {}
            occurrences = result_data.get("failed_activity_occurrences", {})
            if not isinstance(occurrences, dict):
                return {}
            return {
                node_id: temporal_id
                for node_id, temporal_id in occurrences.items()
                if isinstance(node_id, str) and isinstance(temporal_id, str)
            }
        except (json.JSONDecodeError, TypeError, UnicodeDecodeError):
            logger.debug("Could not parse failed_activity_occurrences from workflow result", exc_info=True)
            return {}

    @staticmethod
    def _extract_cancelled_activities_from_event(event: HistoryEvent) -> dict[str, str]:
        """Extract ``cancelled_activities`` from a workflow completion event result.

        Mirrors ``_extract_failed_activities_from_event``: a reliable fallback when
        the ``get_cancelled_step_nodes`` query fails, so cancelled sub-workflow steps
        are persisted CANCELLED rather than lost (or, via the failed-activities
        fallback, mislabelled FAILED).
        """
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return {}
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return {}
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if isinstance(result_data, dict):
                ca = result_data.get("cancelled_activities", {})
                if isinstance(ca, dict):
                    return ca
        except Exception:  # noqa: BLE001
            logger.debug("Could not parse cancelled_activities from workflow result", exc_info=True)
        return {}

    @staticmethod
    def _extract_detached_nodes_from_event(event: HistoryEvent) -> set[str]:
        """Extract Converge-detached nodes from a workflow completion result."""
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return set()
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return set()
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if isinstance(result_data, dict):
                detached = result_data.get("detached_nodes", [])
                if isinstance(detached, list):
                    return {node_id for node_id in detached if isinstance(node_id, str)}
        except Exception:  # noqa: BLE001
            logger.debug("Could not parse detached_nodes from workflow result", exc_info=True)
        return set()

    @staticmethod
    def _extract_completed_nodes_from_event(event: HistoryEvent) -> set[str]:
        """Extract successfully-completed node IDs from a workflow completion event.

        ``_build_result`` includes ``completed_nodes`` in the completion payload:
        the authoritative set of nodes whose namespace is marked
        ``status == "completed"`` (the same positive marker the
        ``get_completed_nodes`` query uses). This provides a reliable fallback
        when that query fails (timeout, or the workflow closed before the query
        ran), so a transient query failure cannot mark a successfully executed
        sub-workflow node SKIPPED. Because it is a positive marker, disabled and
        other skipped nodes (which carry no completion status) are never
        included. Only the COMPLETED event carries a result payload.
        """
        if event.event_type != EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            return set()
        completed_attrs = getattr(event, "workflow_execution_completed_event_attributes", None)
        if not completed_attrs or not completed_attrs.result or not completed_attrs.result.payloads:
            return set()
        try:
            result_data = json.loads(completed_attrs.result.payloads[0].data)
            if isinstance(result_data, dict):
                completed = result_data.get("completed_nodes", [])
                if isinstance(completed, list):
                    return {node_id for node_id in completed if isinstance(node_id, str)}
        except Exception:  # noqa: BLE001
            logger.debug("Could not parse completed_nodes from workflow result", exc_info=True)
        return set()

    @staticmethod
    def _finalize_non_terminal_activities(
        execution: Execution,
        execution_id: UUID,
        failed_node_map: dict[str, str] | None = None,
        completed_node_ids: set[str] | None = None,
        child_completed_at: dict[str, datetime] | None = None,
        cancelled_node_map: dict[str, str] | None = None,
        detached_node_ids: set[str] | None = None,
        fallback_completed_at: datetime | None = None,
        deferred_node_ids: set[str] | None = None,
    ) -> None:
        """Mark any non-terminal activities as skipped when a workflow completes.

        Safety net: when a workflow finishes, any activity still pending or running
        was effectively skipped (e.g. cancelled by an "any N" converge strategy).
        Activities already synced to a terminal status (FAILED, COMPLETED, SKIPPED,
        CANCELLED) by prior ``_sync_failed_nodes`` / ``_sync_skipped_nodes`` calls
        are left untouched.

        When ``failed_node_map`` is provided, activities whose base node ID
        appears in the map are marked FAILED (with the error message) instead
        of SKIPPED.  This handles nodes like loops that exceed max_iterations:
        the failure is recorded in the workflow state but may not have a
        corresponding Temporal activity event, so the prior DB sync could
        miss them.

        When ``completed_node_ids`` is provided, activities whose base node ID
        appears in that set are marked COMPLETED instead of SKIPPED, with
        precedence FAILED > CANCELLED > COMPLETED > SKIPPED. Detached Converge
        branches and canceled Sub-workflow steps retain their CANCELLED status;
        cancellation payloads also preserve their reason. The fallback completion
        time defaults to now for callers without a parent close timestamp. Nodes in
        ``deferred_node_ids`` are left non-terminal when recovery lacks evidence to
        distinguish a completed child from an unstarted invocation; a later recovery
        pass can retry those nodes.
        """
        now = datetime.now(UTC)
        fallback = ensure_timezone_aware(fallback_completed_at) if fallback_completed_at else now
        finalized_count = 0
        for activity in execution.activities or []:
            if activity.status not in TERMINAL_ACTIVITY_STATUSES:
                base_name = activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]
                if deferred_node_ids and base_name in deferred_node_ids:
                    continue
                error_msg = failed_node_map.get(base_name) if failed_node_map else None
                cancellation_msg = cancelled_node_map.get(base_name) if cancelled_node_map else None
                if error_msg is not None:
                    activity.status = ActivityStatus.FAILED
                    activity.error_details = error_msg
                elif detached_node_ids and base_name in detached_node_ids:
                    activity.status = ActivityStatus.CANCELLED
                elif cancellation_msg is not None:
                    activity.status = ActivityStatus.CANCELLED
                    activity.error_details = cancellation_msg
                elif completed_node_ids and base_name in completed_node_ids:
                    activity.status = ActivityStatus.COMPLETED
                else:
                    activity.status = ActivityStatus.SKIPPED
                activity.completed_at = _resolve_finalized_completed_at(
                    activity, base_name, child_completed_at, fallback
                )
                activity.updated_at = now
                finalized_count += 1
        if finalized_count:
            logger.info(
                "Finalized non-terminal activities",
                execution_id=execution_id,
                count=finalized_count,
            )

    async def _child_completion_times(
        self,
        session: AsyncSession,
        execution: Execution,
    ) -> dict[str, datetime]:
        """Latest child-execution completion time per sub-workflow node id.

        Read-only. Reuses the parent-child link already persisted in each child
        execution's ``execution_metadata`` (``parent_execution_id`` /
        ``parent_node_id``) by the Sub-workflow setup activity; it writes nothing
        and does not alter the child-execution lookup service. Only non-terminal
        sub-workflow nodes are considered (the ones the finalizer is about to
        close). For a ``for_each`` node, which spawns one child per iteration,
        the maximum completion is kept so the node's duration spans until the
        last iteration's child finished. Returns an empty map when the execution
        has no sub-workflow nodes, so the common path adds no query.
        """
        sub_wf_nodes = {
            activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]
            for activity in (execution.activities or [])
            if activity.node_type == NodeType.SUB_WORKFLOW and activity.status not in TERMINAL_ACTIVITY_STATUSES
        }
        if not sub_wf_nodes:
            return {}
        rows = (
            await session.exec(
                select(
                    col(Execution.execution_metadata)["parent_node_id"].astext,
                    Execution.completed_at,
                ).where(col(Execution.execution_metadata)["parent_execution_id"].astext == str(execution.id))
            )
        ).all()
        latest: dict[str, datetime] = {}
        for node_id, completed_at in rows:
            if node_id is None or completed_at is None or node_id not in sub_wf_nodes:
                continue
            aware = ensure_timezone_aware(completed_at)
            current = latest.get(node_id)
            if current is None or aware > current:
                latest[node_id] = aware
        return latest

    async def _dispatch_subworkflow_invocation_telemetry(
        self,
        session: AsyncSession,
        execution: Execution,
        status: ExecutionStatus,
        completed_at: datetime,
        request_id: UUID | None,
    ) -> None:
        """Build and dispatch child-invocation telemetry without affecting completion."""
        try:
            invocation_event = await _build_subworkflow_invocation_event(
                session,
                execution,
                status,
                completed_at,
                request_id,
            )
        except Exception:  # noqa: BLE001
            logger.warning(
                "Failed to build sub-workflow invocation telemetry (non-fatal)",
                execution_id=execution.id,
                exc_info=True,
            )
            return
        if invocation_event is not None:
            self._dispatch_audit_event(invocation_event)

    async def _update_execution_status_from_event(
        self,
        metadata: ExecutionMonitorMetadata,
        event: HistoryEvent,
        failed_node_map: dict[str, str] | None = None,
        completed_node_ids: set[str] | None = None,
    ) -> None:
        """Update execution status to terminal state when workflow completes.

        Args:
            metadata: Monitoring metadata containing execution and related data
            event: Temporal workflow completion event
            failed_node_map: Map of node ID to error message from ``_sync_failed_nodes``.
                Used as a fallback by ``_finalize_non_terminal_activities`` to mark
                nodes as FAILED rather than SKIPPED when the prior DB sync didn't
                persist in time for the fresh session to see it.
            completed_node_ids: Set of node IDs that completed successfully, from
                ``_query_completed_nodes``. Used by ``_finalize_non_terminal_activities``
                to mark those rows COMPLETED rather than SKIPPED.

        """
        async with self.session_factory() as session:
            try:
                # Load execution with activities (selectinload respects relationship order_by)
                query = select(Execution).where(Execution.id == metadata.execution_id)
                query = query.options(selectinload(Execution.activities))  # type: ignore[arg-type]
                result = await session.exec(query)
                execution = result.one_or_none()

                if not execution:
                    logger.warning(
                        "Execution not found when processing workflow completion", execution_id=metadata.execution_id
                    )
                    return

                terminal_states = {
                    ExecutionStatus.COMPLETED,
                    ExecutionStatus.COMPLETED_WITH_ERRORS,
                    ExecutionStatus.FAILED,
                    ExecutionStatus.CANCELLED,
                }

                # Only update if not already in terminal state (idempotency)
                if execution.status in terminal_states:
                    logger.debug(
                        "Execution already in terminal state",
                        execution_id=metadata.execution_id,
                        status=execution.status.value,
                    )
                    return

                # Extract status, timestamp, and error details from event
                status, completed_at, error_details = self._extract_execution_status_from_event(event)

                # Ensure completed_at > created_at (database constraint)
                if completed_at <= execution.created_at:
                    completed_at = execution.created_at + timedelta(microseconds=1)
                    logger.warning(
                        "Workflow completed before execution created, adjusting",
                        temporal_workflow_id=execution.temporal_workflow_id,
                        completed_at=completed_at.isoformat(),
                        created_at=execution.created_at.isoformat(),
                        adjusted_completed_at=completed_at.isoformat(),
                    )

                # Update execution to terminal state
                execution.status = status
                execution.completed_at = completed_at
                execution.last_processed_event_id = event.event_id
                if error_details:
                    execution.error_details = error_details
                execution.updated_at = datetime.now(UTC)

                # If workflow was cancelled, mark running activities as cancelled and pending as skipped
                updated_activities: list[tuple[ActivityExecution, dict[str, Any]]] = []
                if status == ExecutionStatus.CANCELLED:
                    updated_activities = self._update_non_terminal_activities_on_cancel(execution, completed_at)

                # Safety net: mid-workflow sync (via _sync_skipped_nodes on converge/condition
                # completion) handles the fast path. This catches anything still non-terminal
                # if those earlier syncs missed it (e.g. query failure, race).
                child_completed_at = await self._child_completion_times(session, execution)
                self._finalize_non_terminal_activities(
                    execution,
                    metadata.execution_id,
                    failed_node_map,
                    completed_node_ids,
                    child_completed_at,
                    detached_node_ids=self._extract_detached_nodes_from_event(event),
                    fallback_completed_at=completed_at,
                )

                await session.commit()

                await self._dispatch_subworkflow_invocation_telemetry(
                    session,
                    execution,
                    status,
                    completed_at,
                    metadata.request_id,
                )

                logger.info(
                    "Updated execution to status at time",
                    execution_id=metadata.execution_id,
                    status=status.value,
                    completed_at=completed_at.isoformat(),
                )

                if updated_activities:
                    await self._publish_activity_patches(metadata, updated_activities)

                await self._publish_snapshot(execution, "final_snapshot")

                # Dispatch workflow-completed domain event through audit framework
                # (activity counts are now accurate after commit)
                activities = execution.activities or []
                node_count = sum(1 for a in activities if a.status in TERMINAL_ACTIVITY_STATUSES)
                error_count = sum(1 for a in activities if a.status == ActivityStatus.FAILED)
                duration_ms = int((completed_at - execution.created_at).total_seconds() * 1000)
                telemetry_status = _map_execution_status_to_telemetry(status)
                # Surface a workflow timeout on the completion event so the timeout_count
                # metric is derivable from a single event (AAP-92215).
                error_type = _completion_error_type(
                    is_workflow_timeout=event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
                    has_error_details=bool(error_details),
                )
                trigger_type = next((a for a in ActivityName if a == execution.trigger_type), None)

                self._dispatch_audit_event(
                    WorkflowCompletedEvent(
                        execution_id=execution.id,
                        workflow_id=execution.workflow_id,
                        status=telemetry_status,
                        duration_ms=duration_ms,
                        node_count=node_count,
                        error_count=error_count,
                        error_type=error_type,
                        trigger_type=trigger_type,
                        interface=execution.interface,
                        mode=metadata.mode,
                        workflow_version=metadata.workflow_version,
                        used_published=metadata.used_published,
                        is_retry=execution.retried_from_execution_id is not None,
                        request_id=metadata.request_id,
                        workflow_name=metadata.workflow_name,
                    )
                )

                # Emit workflow error telemetry for engine-level workflow timeouts
                if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT:
                    elapsed_time_ms = int((completed_at - execution.created_at).total_seconds() * 1000)
                    self._dispatch_audit_event(
                        WorkflowExecutionErrorEvent(
                            execution_id=metadata.execution_id,
                            workflow_id=metadata.workflow_id,
                            timed_out_component=TimedOutComponent.WORKFLOW,
                            configured_timeout_seconds=metadata.workflow_run_timeout_seconds or 0.0,
                            elapsed_time_ms=elapsed_time_ms,
                            error_type="WorkflowTimedOut",
                            request_id=metadata.request_id,
                            workflow_name=metadata.workflow_name,
                        )
                    )

            except Exception:
                await session.rollback()
                logger.exception(
                    "Error updating execution status from workflow completion event", execution_id=metadata.execution_id
                )
                raise

    def _update_non_terminal_activities_on_cancel(
        self,
        execution: Execution,
        cancelled_at: datetime,
    ) -> list[tuple[ActivityExecution, dict[str, Any]]]:
        """Mark unfinished activities when workflow is cancelled.

        In-flight activities (RUNNING, RETRYING, WAITING) are marked
        CANCELLED; PENDING activities are marked SKIPPED since they
        never started executing.

        Modifies activity objects already loaded in execution.activities.
        Returns list of (activity, old_values) tuples for JSON patch generation.
        """
        non_terminal_statuses = {
            ActivityStatus.PENDING,
            ActivityStatus.RUNNING,
            ActivityStatus.RETRYING,
            ActivityStatus.WAITING,
        }
        updated_activities: list[tuple[ActivityExecution, dict[str, Any]]] = []
        cancelled_count = 0
        skipped_count = 0

        for activity in execution.activities:
            if activity.status in non_terminal_statuses:
                old_values = {
                    "status": activity.status,
                    "started_at": activity.started_at,
                    "completed_at": activity.completed_at,
                    "error_details": activity.error_details,
                    "retry_count": activity.retry_count,
                    "output_data": activity.output_data,
                    "iteration": activity.iteration,
                }
                if activity.status == ActivityStatus.PENDING:
                    activity.status = ActivityStatus.SKIPPED
                    skipped_count += 1
                else:
                    activity.status = ActivityStatus.CANCELLED
                    activity.error_details = "Workflow was cancelled"
                    cancelled_count += 1
                activity.completed_at = cancelled_at
                activity.updated_at = datetime.now(UTC)
                updated_activities.append((activity, old_values))

        if updated_activities:
            logger.info(
                "Updated activities due to workflow cancellation",
                cancelled_count=cancelled_count,
                skipped_count=skipped_count,
                execution_id=execution.id,
            )

        return updated_activities

    def _maybe_update_execution_paused_status(
        self,
        execution: Execution,
        activities: Sequence[ActivityExecution],
    ) -> ExecutionStatus | None:
        """Toggle execution between PAUSED and RUNNING based on activity states.

        Uses the already-loaded execution and activities from the caller's session
        to avoid an extra DB roundtrip.

        Pre-created PENDING placeholders are excluded — only activities that Temporal
        has actually started (non-PENDING) are considered.

        RUNNING -> PAUSED: when all non-PENDING non-terminal activities are WAITING
                           (no RUNNING or RETRYING).
        PAUSED -> RUNNING: when any activity is active, or no WAITING activities remain.
        """
        if execution.status not in (ExecutionStatus.RUNNING, ExecutionStatus.PAUSED):
            return None

        non_terminal = [a for a in activities if a.status not in TERMINAL_ACTIVITY_STATUSES]
        if not non_terminal:
            return None

        scheduled = [a for a in non_terminal if a.status != ActivityStatus.PENDING]
        if not scheduled:
            return None

        active_statuses = {ActivityStatus.RUNNING, ActivityStatus.RETRYING}
        has_active = any(a.status in active_statuses for a in scheduled)
        has_waiting = any(a.status == ActivityStatus.WAITING for a in scheduled)

        new_status: ExecutionStatus | None = None

        if execution.status == ExecutionStatus.RUNNING and has_waiting and not has_active:
            new_status = ExecutionStatus.PAUSED
        elif execution.status == ExecutionStatus.PAUSED and (has_active or not has_waiting):
            new_status = ExecutionStatus.RUNNING

        if new_status is None:
            return None

        execution.status = new_status
        execution.updated_at = datetime.now(UTC)

        logger.info(
            "Execution status transitioned",
            execution_id=execution.id,
            new_status=new_status.value,
        )
        return new_status

    def _update_approval_pending_flag(
        self,
        execution: Execution,
        activities: Sequence[ActivityExecution],
    ) -> bool | None:
        """Update execution.approval_pending based on current activity states.

        Returns the new flag value if changed, None if unchanged.
        """
        has_pending_approval = any(
            a.node_type == NodeType.APPROVAL and a.status == ActivityStatus.WAITING for a in activities
        )

        if execution.approval_pending != has_pending_approval:
            execution.approval_pending = has_pending_approval
            execution.updated_at = datetime.now(UTC)
            logger.info(
                "Execution approval_pending flag updated",
                execution_id=execution.id,
                approval_pending=has_pending_approval,
            )
            return has_pending_approval

        return None
