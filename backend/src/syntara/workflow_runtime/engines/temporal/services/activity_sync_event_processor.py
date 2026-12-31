"""Translate Temporal activity events into pending database updates."""

from typing import Any

import structlog
from temporalio.api.history.v1 import HistoryEvent

from syntara.telemetry.events.workflow_error import RETRY_REASON_MAX_LENGTH
from syntara.workflow_core.models import ActivityName, NodeType
from syntara.workflow_core.utils.http_activity_ids import parse_http_occurrence_id, split_http_retry_id
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import ExecutionMonitorMetadata
from syntara.workflow_runtime.engines.temporal.utils.datetime import ensure_timezone_aware
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import (
    innermost_iteration_index,
    iteration_indices,
    loop_iteration_path,
    retry_loop_record_node_id,
    strip_loop_iteration_suffixes,
)
from syntara.workflow_runtime.engines.utils.timeout_messages import build_timeout_error_message
from syntara.workflows.models.activity_execution import ActivityStatus

logger = structlog.stdlib.get_logger(__name__)


class ActivitySyncEventProcessorMixin:
    """Handlers for Temporal activity task history events."""

    def _process_activity_scheduled(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_SCHEDULED event."""
        attrs = event.activity_task_scheduled_event_attributes
        logical_id, http_attempt = split_http_retry_id(attrs.activity_id)
        if attrs.activity_type.name != ActivityName.HTTP_REQUEST.value:
            logical_id, http_attempt = attrs.activity_id, 1
        if attrs.activity_id.startswith("__internal__") and http_attempt == 1:
            return
        http_occurrence = parse_http_occurrence_id(logical_id)
        is_retry_node_replay = attrs.activity_type.name == ActivityName.RETRY_NODE_REPLAY.value
        retry_loop_record_node_id_value = retry_loop_record_node_id(attrs.activity_id)
        if retry_loop_record_node_id_value is not None:
            # This one-shot event restores the logical loop row from the source
            # execution. Synthetic per-iteration probes stay internal and never
            # reach the activity sync service.
            base_activity_id = retry_loop_record_node_id_value
            iteration_number = None
            is_loop_iteration = False
            is_loop_control = True
            has_control_data = True
        else:
            iteration_number = innermost_iteration_index(attrs.activity_id)
            if iteration_number is not None:
                base_activity_id = strip_loop_iteration_suffixes(attrs.activity_id)
                has_iter_suffix = True
            else:
                base_activity_id = http_occurrence[0] if http_occurrence else logical_id
                has_iter_suffix = False
            is_loop_iteration = (
                has_iter_suffix
                or (http_attempt == 1 and base_activity_id in metadata.terminal_activity_ids)
                or base_activity_id in metadata.loop_body_activity_ids
            )
            # Most loop-body activities reuse the canvas ID, so only later
            # schedules can be identified as iterations through terminal activity
            # tracking. Assign the next logical iteration number before querying
            # workflow I/O; otherwise every repeated schedule queries the current
            # (latest) namespace.
            if is_loop_iteration and iteration_number is None:
                iteration_number = (
                    metadata.iteration_counters.get(base_activity_id, 0) + 1
                    if base_activity_id in metadata.terminal_activity_ids
                    else 0
                )
            # Loop *control* nodes use `{loop_id}_iter_{n}` (or
            # `{loop_id}_iter_{outer}_iter_{inner}` when nested). Body nodes inside
            # a loop (e.g. approval) reuse that suffix for uniqueness; they must
            # not be classified as control or their status is held at RUNNING
            # between iterations. Unknown type keeps the historical control
            # heuristic so tests without a definitions map still pass.
            activity_type = metadata.activity_definitions_map.get(base_activity_id, {}).get("type")
            is_loop_control = has_iter_suffix and activity_type in (None, NodeType.LOOP)
            has_control_data = is_loop_control or activity_type in (
                NodeType.CONDITION,
                NodeType.CONVERGE,
                NodeType.APPROVAL,
                NodeType.SWITCH,
            )
        configured_timeout_seconds: float | None = None
        if attrs.start_to_close_timeout and attrs.start_to_close_timeout.seconds > 0:
            configured_timeout_seconds = attrs.start_to_close_timeout.seconds + (
                attrs.start_to_close_timeout.nanos / 1e9
            )

        metadata.pending_activity_updates[event.event_id] = {
            "activity_id": base_activity_id,
            "activity_name": base_activity_id,
            "temporal_activity_id": attrs.activity_id,
            "loop_iteration_path": loop_iteration_path(attrs.activity_id),
            "_is_loop_iteration": is_loop_iteration,
            "_is_loop_control": is_loop_control,
            "_is_retry_loop_record_restore": retry_loop_record_node_id_value is not None,
            "_has_control_data": has_control_data,
            "_is_retry_node_replay": is_retry_node_replay,
            "status": ActivityStatus.PENDING,
            "started_at": None,
            "completed_at": None,
            "error_details": None,
            "retry_count": http_attempt - 1,
            "_http_request_attempt": http_attempt,
            "iteration": iteration_number,
            "_history_activity_id": logical_id if http_occurrence or iteration_indices(logical_id) else None,
            "scheduled_at": ensure_timezone_aware(event.event_time),
            "configured_timeout_seconds": configured_timeout_seconds,
        }
        metadata.pending_sync_event_ids.add(event.event_id)

    def _process_activity_started(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_STARTED event."""
        attrs = event.activity_task_started_event_attributes
        scheduled_id = attrs.scheduled_event_id
        if scheduled_id in metadata.pending_activity_updates:
            update = metadata.pending_activity_updates[scheduled_id]
            attempt = max(attrs.attempt or 1, update.get("_http_request_attempt", 1))
            update["status"] = self._activity_status_for_attempt(update, metadata, attempt)
            update["started_at"] = ensure_timezone_aware(event.event_time)
            update["retry_count"] = attempt - 1
            metadata.pending_sync_event_ids.add(scheduled_id)

            if attempt > 1:
                update["_retry_info"] = self._build_retry_info(attrs.last_failure, attempt)

    @staticmethod
    def _activity_status_for_attempt(
        update: dict[str, Any], metadata: ExecutionMonitorMetadata, attempt: int
    ) -> ActivityStatus:
        if attempt > 1:
            return ActivityStatus.RETRYING
        activity_def = metadata.activity_definitions_map.get(update["activity_id"], {})
        return (
            ActivityStatus.WAITING
            if activity_def.get("type") in (NodeType.APPROVAL, NodeType.WAIT)
            else ActivityStatus.RUNNING
        )

    @staticmethod
    def _build_retry_info(last_failure: Any, attempt: int) -> dict[str, Any]:  # noqa: ANN401
        retry_reason = last_failure.message if last_failure else None
        if retry_reason and len(retry_reason) > RETRY_REASON_MAX_LENGTH:
            retry_reason = retry_reason[: RETRY_REASON_MAX_LENGTH - 3] + "..."
        failure_type: str | None = None
        if last_failure:
            cause = last_failure.cause
            if cause and cause.application_failure_info and cause.application_failure_info.type:
                failure_type = cause.application_failure_info.type
            elif last_failure.application_failure_info and last_failure.application_failure_info.type:
                failure_type = last_failure.application_failure_info.type
        return {"retry_count": attempt - 1, "retry_reason": retry_reason, "error_type": failure_type}

    @staticmethod
    def _is_agentic_activity(activity_def: dict[str, Any]) -> bool:
        """Check whether an activity definition uses the agentic executor."""
        return activity_def.get("type") == "agentic"

    _TRIGGER_ACTIVITY_TYPES: frozenset[ActivityName] = frozenset(
        {
            ActivityName.MANUAL_TRIGGER,
            ActivityName.SCHEDULED_TRIGGER,
            ActivityName.WEBHOOK_TRIGGER,
            ActivityName.EDA_TRIGGER,
        }
    )

    @staticmethod
    def _extract_trigger_activity_type(activity_definitions_map: dict[str, dict[str, Any]]) -> ActivityName | None:
        """Extract the trigger type from activity definitions.

        Searches through the activity definitions to find a trigger node
        (e.g., manual_trigger, scheduled_trigger, webhook_trigger, eda_trigger).

        Args:
            activity_definitions_map: Map of activity ID to activity definition

        Returns:
            The trigger ActivityName if found, None otherwise

        """
        return next(
            (
                ActivityName(defn["type"])
                for defn in activity_definitions_map.values()
                if defn.get("type") in ActivitySyncEventProcessorMixin._TRIGGER_ACTIVITY_TYPES
            ),
            None,
        )

    def _process_activity_completed(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_COMPLETED event.

        With async completion, ACTIVITY_TASK_COMPLETED means the activity is
        genuinely complete for all node types (including approval and agentic).
        """
        attrs = event.activity_task_completed_event_attributes
        scheduled_id = attrs.scheduled_event_id
        if scheduled_id in metadata.pending_activity_updates:
            update = metadata.pending_activity_updates[scheduled_id]
            update["status"] = ActivityStatus.COMPLETED
            update["completed_at"] = ensure_timezone_aware(event.event_time)
            metadata.pending_sync_event_ids.add(scheduled_id)
            metadata.terminal_activity_ids.add(update["activity_id"])

    def _process_activity_failed(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_FAILED event."""
        attrs = event.activity_task_failed_event_attributes
        scheduled_id = attrs.scheduled_event_id
        if scheduled_id in metadata.pending_activity_updates:
            update = metadata.pending_activity_updates[scheduled_id]
            failure_type = (
                attrs.failure.application_failure_info.type
                if attrs.failure and attrs.failure.application_failure_info
                else None
            )
            is_cancelled = failure_type in {"InvocationCancelledError", "ExecutionPlaneWorkCancelled"}
            update["status"] = ActivityStatus.CANCELLED if is_cancelled else ActivityStatus.FAILED
            update["completed_at"] = ensure_timezone_aware(event.event_time)
            if attrs.failure:
                update["error_details"] = attrs.failure.message
            metadata.pending_sync_event_ids.add(scheduled_id)
            metadata.terminal_activity_ids.add(update["activity_id"])

    def _process_activity_timed_out(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_TIMED_OUT event."""
        attrs = event.activity_task_timed_out_event_attributes
        scheduled_id = attrs.scheduled_event_id
        if scheduled_id in metadata.pending_activity_updates:
            update = metadata.pending_activity_updates[scheduled_id]
            update["status"] = ActivityStatus.FAILED
            timed_out_at = ensure_timezone_aware(event.event_time)
            update["completed_at"] = timed_out_at
            activity_def = metadata.activity_definitions_map.get(update["activity_id"], {})
            update["error_details"] = build_timeout_error_message(
                step_name=activity_def.get("name") or update["activity_id"],
                is_agentic=activity_def.get("type") == "agentic",
                timeout_seconds=update.get("configured_timeout_seconds"),
            )

            start_time = update.get("started_at") or update.get("scheduled_at")
            update["_timeout_info"] = {
                "elapsed_time_ms": int((timed_out_at - start_time).total_seconds() * 1000) if start_time else 0,
                "configured_timeout_seconds": update.get("configured_timeout_seconds", 0.0) or 0.0,
                "retry_count": update.get("retry_count", 0),
            }
            metadata.pending_sync_event_ids.add(scheduled_id)
            metadata.terminal_activity_ids.add(update["activity_id"])

    def _process_activity_canceled(self, event: HistoryEvent, metadata: ExecutionMonitorMetadata) -> None:
        """Process ACTIVITY_TASK_CANCELED event."""
        attrs = event.activity_task_canceled_event_attributes
        scheduled_id = attrs.scheduled_event_id
        if scheduled_id in metadata.pending_activity_updates:
            update = metadata.pending_activity_updates[scheduled_id]
            update["status"] = ActivityStatus.CANCELLED
            update["completed_at"] = ensure_timezone_aware(event.event_time)
            update["error_details"] = "Activity was canceled"
            metadata.pending_sync_event_ids.add(scheduled_id)
            metadata.terminal_activity_ids.add(update["activity_id"])
