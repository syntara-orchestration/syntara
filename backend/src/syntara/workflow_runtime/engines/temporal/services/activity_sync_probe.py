"""Temporal describe() probing for activity state and heartbeat output."""

import asyncio
import json
from datetime import UTC, datetime
from typing import Any

import structlog
from temporalio.api.enums.v1 import PendingActivityState
from temporalio.client import WorkflowHandle

from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.activities.common import (
    HEARTBEAT_PARTIAL_OUTPUT_KEY,
    HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY,
    HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY,
    HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY,
    HEARTBEAT_STOP_MONITOR,
)
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import (
    ExecutionMonitorMetadata,
    QueueItem,
    SyntheticActivityStarted,
    SyntheticPartialOutput,
)
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.models.activity_execution import ActivityStatus

logger = structlog.stdlib.get_logger(__name__)

_DESCRIBE_PROBE_INITIAL_DELAY_S = 1.0
_DESCRIBE_PROBE_MAX_DELAY_S = 30.0
_DESCRIBE_PROBE_BACKOFF_FACTOR = 2.0
_DESCRIBE_PROBE_MAX_IDLE_S = 600.0
_PENDING_ACTIVITY_STATE_STARTED = PendingActivityState.PENDING_ACTIVITY_STATE_STARTED


class ActivitySyncProbeMixin:
    """Describe-based activity state probing used by the monitor."""

    _shutdown: bool
    _scrub_data: Any
    _sync_activities_to_db: Any

    @staticmethod
    def _extract_heartbeat_data(
        pa: Any,  # noqa: ANN401 — PendingActivityInfo from protobuf
    ) -> dict[str, Any] | None:
        """Decode the latest heartbeat payload from a pending activity.

        Returns the decoded dict if heartbeat_details contains a JSON payload,
        or None if no heartbeat has been sent yet.
        """
        hb = pa.heartbeat_details
        if not hb or not hb.payloads:
            return None
        try:
            result: dict[str, Any] = json.loads(hb.payloads[0].data)
            return result
        except (json.JSONDecodeError, IndexError, AttributeError, TypeError):
            logger.debug("Failed to decode heartbeat payload", activity_id=pa.activity_id)
            return None

    async def _probe_handle_disappeared(
        self,
        queue: asyncio.Queue[QueueItem],
        activity_id: str,
        scheduled_event_id: int,
        *,
        started: bool,
    ) -> bool:
        """Handle the case where a pending activity disappears from describe().

        Pushes SyntheticActivityStarted if the activity hasn't been marked as
        started yet (it completed before we observed STARTED state).

        Returns True if the probe should exit, False otherwise.
        """
        if not started:
            await queue.put(
                SyntheticActivityStarted(
                    activity_id=activity_id,
                    scheduled_event_id=scheduled_event_id,
                )
            )
        return True

    async def _probe_check_heartbeat(
        self,
        queue: asyncio.Queue[QueueItem],
        activity_id: str,
        scheduled_event_id: int,
        pa: Any,  # noqa: ANN401 — PendingActivityInfo from protobuf
        last_partial_result_identity: tuple[int, str, int] | None,
    ) -> tuple[bool, tuple[int, str, int] | None]:
        """Push each new partial snapshot and report whether monitoring should stop.

        Examines the heartbeat payload of a running activity. If the heartbeat
        contains a new partial output, pushes SyntheticPartialOutput. If it also
        contains HEARTBEAT_STOP_MONITOR, signals the probe to exit after queuing
        that final snapshot.

        Returns whether the probe should exit and the latest snapshot identity.
        """
        hb_data = self._extract_heartbeat_data(pa)
        identity = last_partial_result_identity
        if hb_data and HEARTBEAT_PARTIAL_OUTPUT_KEY in hb_data:
            generation = hb_data.get(HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY)
            invocation_id = hb_data.get(HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY)
            sequence = hb_data.get(HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY)
            current_identity = (
                (generation, invocation_id, sequence)
                if type(generation) is int and isinstance(invocation_id, str) and type(sequence) is int
                else None
            )
            if current_identity is None or current_identity != last_partial_result_identity:
                await queue.put(
                    SyntheticPartialOutput(
                        activity_id=activity_id,
                        scheduled_event_id=scheduled_event_id,
                        partial_output=self._scrub_data(hb_data[HEARTBEAT_PARTIAL_OUTPUT_KEY]) or {},
                    )
                )
            if current_identity is not None:
                identity = current_identity
        return bool(hb_data and hb_data.get(HEARTBEAT_STOP_MONITOR)), identity

    async def _schedule_describe_probe(
        self,
        handle: WorkflowHandle[Any, Any],
        queue: asyncio.Queue[QueueItem],
        activity_id: str,
        scheduled_event_id: int,
        *,
        wait_for_final_partial_result: bool = False,
    ) -> None:
        """Probe describe() to detect STARTED state and heartbeat partial output.

        Two phases in one loop, each triggers a separate DB sync:
        Phase 1 — wait for state == STARTED → push SyntheticActivityStarted
                  so the DB transitions the activity to RUNNING immediately.
        Phase 2 — sync each new partial-result heartbeat and continue until
                  HEARTBEAT_STOP_MONITOR marks the final snapshot. Script
                  activities keep probing past their initial STOP_MONITOR until
                  a sequenced partial result marks the final snapshot.

        The phases are independent: if the activity completes before the
        heartbeat arrives, only phase 1 fires. The probe's idle window resets
        whenever Temporal records a new heartbeat or partial-result sequence.
        """
        delay = _DESCRIBE_PROBE_INITIAL_DELAY_S
        started = False
        last_heartbeat_time: Any = None
        last_partial_result_identity: tuple[int, str, int] | None = None
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _DESCRIBE_PROBE_MAX_IDLE_S

        # Temporal history does not expose pending-activity STARTED state or
        # heartbeat details, so describe() must be polled until the activity changes.
        while not self._shutdown:  # NOSONAR
            remaining = deadline - loop.time()
            if remaining <= 0:
                return
            await asyncio.sleep(min(delay, remaining))

            try:
                desc = await handle.describe()
                pending_map = {pa.activity_id: pa for pa in desc.raw_description.pending_activities}
                pa = pending_map.get(activity_id)

                if pa is None:
                    await self._probe_handle_disappeared(queue, activity_id, scheduled_event_id, started=started)
                    return

                # Phase 1: detect STARTED → immediate status update
                if not started and pa is not None and pa.state == _PENDING_ACTIVITY_STATE_STARTED:
                    started = True
                    deadline = loop.time() + _DESCRIBE_PROBE_MAX_IDLE_S
                    await queue.put(
                        SyntheticActivityStarted(
                            activity_id=activity_id,
                            scheduled_event_id=scheduled_event_id,
                        )
                    )
                    delay = _DESCRIBE_PROBE_INITIAL_DELAY_S

                if started and pa is not None:
                    heartbeat_time = pa.last_heartbeat_time
                    if heartbeat_time is not None and heartbeat_time != last_heartbeat_time:
                        last_heartbeat_time = heartbeat_time
                        deadline = loop.time() + _DESCRIBE_PROBE_MAX_IDLE_S
                        delay = _DESCRIBE_PROBE_INITIAL_DELAY_S

                    stop_monitor, partial_identity = await self._probe_check_heartbeat(
                        queue,
                        activity_id,
                        scheduled_event_id,
                        pa,
                        last_partial_result_identity,
                    )
                    if partial_identity is not None and partial_identity != last_partial_result_identity:
                        last_partial_result_identity = partial_identity
                        deadline = loop.time() + _DESCRIBE_PROBE_MAX_IDLE_S
                        delay = _DESCRIBE_PROBE_INITIAL_DELAY_S
                    if stop_monitor and (not wait_for_final_partial_result or partial_identity is not None):
                        return

                delay = min(delay * _DESCRIBE_PROBE_BACKOFF_FACTOR, _DESCRIBE_PROBE_MAX_DELAY_S)

            except Exception:
                logger.exception(
                    "Describe probe failed",
                    activity_id=activity_id,
                )
                delay = min(delay * _DESCRIBE_PROBE_BACKOFF_FACTOR, _DESCRIBE_PROBE_MAX_DELAY_S)

    async def _process_synthetic_activity_started(
        self,
        event: SyntheticActivityStarted,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Process a synthetic STARTED event from describe() probing.

        Sets the activity to RUNNING (or WAITING for approval nodes) and
        syncs to the database.
        """
        update = metadata.pending_activity_updates.get(event.scheduled_event_id)
        if not update or update["status"] != ActivityStatus.PENDING:
            return

        canvas_id = strip_loop_iteration_suffixes(event.activity_id)
        activity_def = metadata.activity_definitions_map.get(canvas_id, {})
        activity_type = activity_def.get("type")
        new_status = (
            ActivityStatus.WAITING if activity_type in (NodeType.APPROVAL, NodeType.WAIT) else ActivityStatus.RUNNING
        )

        update["status"] = new_status
        update["started_at"] = datetime.now(UTC)

        logger.info(
            "Describe probe: activity started",
            activity_id=event.activity_id,
            execution_id=metadata.execution_id,
            status=new_status.value,
        )
        metadata.pending_sync_event_ids.add(event.scheduled_event_id)
        await self._sync_activities_to_db(metadata, handle)

    async def _process_synthetic_partial_output(
        self,
        event: SyntheticPartialOutput,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Process partial output from heartbeat details.

        Writes early output_data (e.g. job_id, job_url) to the activity
        before the activity completes. Only updates if the activity is
        still in a non-terminal state.
        """
        update = metadata.pending_activity_updates.get(event.scheduled_event_id)
        if not update:
            return

        update["output_data"] = event.partial_output

        logger.info(
            "Describe probe: partial output received",
            activity_id=event.activity_id,
            execution_id=metadata.execution_id,
            partial_output_keys=list(event.partial_output.keys()),
        )
        metadata.pending_sync_event_ids.add(event.scheduled_event_id)
        await self._sync_activities_to_db(metadata, handle)
