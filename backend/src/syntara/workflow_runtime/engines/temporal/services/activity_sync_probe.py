"""Temporal describe() probing for activity state and heartbeat output."""

import asyncio
import json
from dataclasses import dataclass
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
    DescribeProbeRequest,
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
_PENDING_ACTIVITY_STATE_STARTED = PendingActivityState.PENDING_ACTIVITY_STATE_STARTED


@dataclass
class _DescribeProbeState:
    """Per-activity state retained by the shared describe() poller."""

    request: DescribeProbeRequest
    started: bool = False
    last_heartbeat_time: object | None = None
    last_partial_result_identity: tuple[int, str, int] | None = None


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

    @staticmethod
    def _add_describe_probe_request(
        request: DescribeProbeRequest,
        states: dict[tuple[str, int], _DescribeProbeState],
    ) -> None:
        """Retain one activity request until it stops or disappears."""
        state_key = (request.activity_id, request.scheduled_event_id)
        states[state_key] = _DescribeProbeState(request=request)

    def _drain_describe_probe_requests(
        self,
        requests: asyncio.Queue[DescribeProbeRequest],
        states: dict[tuple[str, int], _DescribeProbeState],
    ) -> bool:
        """Add queued activity requests before the next shared describe call."""
        added = False
        while True:
            try:
                request = requests.get_nowait()
            except asyncio.QueueEmpty:
                return added
            self._add_describe_probe_request(request, states)
            requests.task_done()
            added = True

    async def _wait_for_probe_request_or_poll(
        self,
        requests: asyncio.Queue[DescribeProbeRequest],
        states: dict[tuple[str, int], _DescribeProbeState],
        delay: float,
    ) -> bool:
        """Wait for a new activity request or the next shared poll time."""
        try:
            request = await asyncio.wait_for(requests.get(), timeout=delay)
        except TimeoutError:
            return False
        self._add_describe_probe_request(request, states)
        requests.task_done()
        self._drain_describe_probe_requests(requests, states)
        return True

    async def _process_describe_probe_state(
        self,
        queue: asyncio.Queue[QueueItem],
        state: _DescribeProbeState,
        pending_activity: Any,  # noqa: ANN401 — PendingActivityInfo from protobuf
    ) -> tuple[bool, bool]:
        """Update one probe from its entry in a shared describe() response."""
        request = state.request
        if pending_activity is None:
            await self._probe_handle_disappeared(
                queue,
                request.activity_id,
                request.scheduled_event_id,
                started=state.started,
            )
            return True, not state.started

        changed = False
        if not state.started and pending_activity.state == _PENDING_ACTIVITY_STATE_STARTED:
            state.started = True
            await queue.put(
                SyntheticActivityStarted(
                    activity_id=request.activity_id,
                    scheduled_event_id=request.scheduled_event_id,
                )
            )
            changed = True

        if state.started:
            heartbeat_time = pending_activity.last_heartbeat_time
            if heartbeat_time is not None and heartbeat_time != state.last_heartbeat_time:
                state.last_heartbeat_time = heartbeat_time
                changed = True

            stop_monitor, partial_identity = await self._probe_check_heartbeat(
                queue,
                request.activity_id,
                request.scheduled_event_id,
                pending_activity,
                state.last_partial_result_identity,
            )
            if partial_identity is not None and partial_identity != state.last_partial_result_identity:
                state.last_partial_result_identity = partial_identity
                changed = True
            if stop_monitor and (not request.wait_for_final_partial_result or partial_identity is not None):
                return True, changed

        return False, changed

    async def _process_describe_probe_response(
        self,
        queue: asyncio.Queue[QueueItem],
        states: dict[tuple[str, int], _DescribeProbeState],
        description: Any,  # noqa: ANN401 — WorkflowExecutionDescription from Temporal SDK
    ) -> bool:
        """Apply one workflow describe() response to every registered probe."""
        pending_map = {pa.activity_id: pa for pa in description.raw_description.pending_activities}
        changed = False
        for state_key, state in tuple(states.items()):
            should_remove, state_changed = await self._process_describe_probe_state(
                queue,
                state,
                pending_map.get(state.request.activity_id),
            )
            if should_remove:
                del states[state_key]
            changed = changed or state_changed
        return changed

    async def _run_describe_probe_coordinator(
        self,
        handle: WorkflowHandle[Any, Any],
        queue: asyncio.Queue[QueueItem],
        requests: asyncio.Queue[DescribeProbeRequest],
    ) -> None:
        """Poll all scheduled activities from one shared workflow describe() call."""
        states: dict[tuple[str, int], _DescribeProbeState] = {}
        delay = _DESCRIBE_PROBE_INITIAL_DELAY_S
        poll_immediately = True

        while not self._shutdown:  # NOSONAR
            added = self._drain_describe_probe_requests(requests, states)
            if added:
                delay = _DESCRIBE_PROBE_INITIAL_DELAY_S
                poll_immediately = True

            if not states:
                request = await requests.get()
                self._add_describe_probe_request(request, states)
                requests.task_done()
                delay = _DESCRIBE_PROBE_INITIAL_DELAY_S
                poll_immediately = True
                continue

            if not poll_immediately and await self._wait_for_probe_request_or_poll(requests, states, delay):
                delay = _DESCRIBE_PROBE_INITIAL_DELAY_S

            try:
                description = await handle.describe()
                changed = await self._process_describe_probe_response(queue, states, description)
                delay = (
                    _DESCRIBE_PROBE_INITIAL_DELAY_S
                    if changed
                    else min(delay * _DESCRIBE_PROBE_BACKOFF_FACTOR, _DESCRIBE_PROBE_MAX_DELAY_S)
                )
            except Exception:
                logger.exception("Shared activity describe probe failed")
                delay = min(delay * _DESCRIBE_PROBE_BACKOFF_FACTOR, _DESCRIBE_PROBE_MAX_DELAY_S)

            poll_immediately = False

    async def _process_synthetic_activity_started(
        self,
        event: SyntheticActivityStarted,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> None:
        """Process a synthetic STARTED event from describe() probing.

        Sets the activity to RUNNING, or WAITING for approval and form-prompt
        nodes and timed waits, then syncs to the database.
        """
        update = metadata.pending_activity_updates.get(event.scheduled_event_id)
        if not update or update["status"] != ActivityStatus.PENDING:
            return

        canvas_id = strip_loop_iteration_suffixes(event.activity_id)
        activity_def = metadata.activity_definitions_map.get(canvas_id, {})
        activity_type = activity_def.get("type")
        new_status = (
            ActivityStatus.WAITING
            if activity_type in (NodeType.APPROVAL, NodeType.FORM_PROMPT, NodeType.WAIT)
            else ActivityStatus.RUNNING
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
