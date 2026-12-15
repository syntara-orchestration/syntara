"""Activity execution record synchronization and Temporal I/O resolution."""

from datetime import UTC, datetime
from typing import Any, cast

import structlog
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio.client import WorkflowHandle
from temporalio.exceptions import ApplicationError, TemporalError
from temporalio.service import RPCError, RPCStatusCode

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.telemetry.events.workflow_emitters import emit_activities
from syntara.telemetry.events.workflow_error import TimedOutComponent
from syntara.workflow_core.models import NodeType
from syntara.workflow_core.utils.credential_scrubber import scrub_credentials
from syntara.workflow_runtime.engines.temporal.constants import RESTORABLE_SOURCE_STATUSES
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import ExecutionMonitorMetadata
from syntara.workflow_runtime.engines.temporal.utils.datetime import ensure_timezone_aware
from syntara.workflows.audit.execution_error import WorkflowExecutionErrorEvent
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution, ActivityStatus

logger = structlog.stdlib.get_logger(__name__)

_COMPOSITE_ITER_SEP = "#iter-"


class ActivityExecutionSyncMixin:
    """Activity record updates, I/O queries, and loop iteration handling."""

    session_factory: Any

    @staticmethod
    def _merge_output(initial: dict[str, Any] | None, queried: dict[str, Any]) -> dict[str, Any]:
        """Merge heartbeat partial output with workflow-queried output."""
        return {**initial, **queried} if initial else queried

    async def _fetch_completed_activity_output(
        self,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
        iteration: int | None = None,
    ) -> dict[str, Any] | None:
        """Resolve output for a completed activity when the initial query returned None."""
        try:
            return cast(
                "dict[str, Any] | None",
                await handle.execute_update(
                    "get_activity_output_when_ready",
                    args=[activity_id, iteration],
                )
                if iteration is not None
                else await handle.execute_update("get_activity_output_when_ready", activity_id),
            )
        except RPCError as e:
            if e.status == RPCStatusCode.NOT_FOUND:
                # Workflow already completed — the update was rejected because
                # the server has already recorded the final state.  This means
                # set_namespace() has run (completion requires it), so a query
                # against the completed workflow's final state is guaranteed to
                # return the output.
                try:
                    return cast(
                        "dict[str, Any] | None",
                        await handle.query("get_activity_output", args=[activity_id, iteration])
                        if iteration is not None
                        else await handle.query("get_activity_output", activity_id),
                    )
                except (TemporalError, ValueError):
                    logger.warning(
                        "Could not query activity data",
                        activity_id=activity_id,
                    )
                    raise
            logger.warning(
                "Workflow update for activity output failed",
                activity_id=activity_id,
            )
            return None
        except ApplicationError:
            logger.warning(
                "Workflow update for activity output timed out",
                activity_id=activity_id,
            )
            return None

    async def _fetch_completed_activity_control(
        self,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
        previous_control: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Resolve control data after the workflow stores the completed result."""
        try:
            return cast(
                "dict[str, Any] | None",
                await handle.execute_update(
                    "get_activity_control_when_ready",
                    args=[activity_id, previous_control],
                ),
            )
        except RPCError as e:
            if e.status == RPCStatusCode.NOT_FOUND:
                # Workflow already completed before the update was accepted;
                # query the final workflow state for the stored control data.
                try:
                    return cast(
                        "dict[str, Any] | None",
                        await handle.query("get_activity_control", activity_id),
                    )
                except (TemporalError, ValueError):
                    logger.warning(
                        "Could not query completed activity control",
                        activity_id=activity_id,
                    )
                    raise
            logger.warning("Workflow update for activity control failed", activity_id=activity_id)
            return None
        except ApplicationError:
            logger.warning("Workflow update for activity control timed out", activity_id=activity_id)
            return None

    async def _query_activity_io(
        self,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
        activity_data: dict[str, Any],
        initial_output_data: dict[str, Any] | None,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Query workflow for activity input and output data.

        Queries ``get_activity_input`` and ``get_activity_output`` from the
        workflow.  For completed activities whose output is not yet available
        (race where Temporal emits ACTIVITY_TASK_COMPLETED before the workflow
        stores the result), falls back to the ``get_activity_output_when_ready``
        workflow update which blocks until the resolver namespace is populated.
        The query-first approach ensures this works even after the workflow has
        completed (updates cannot target completed workflows).

        Args:
            handle: Temporal workflow handle for queries
            activity_id: Activity ID to query
            activity_data: Activity update data (used to check completion status)
            initial_output_data: Pre-existing output data (e.g. from heartbeat partial output)

        Returns:
            Tuple of (input_data, output_data).

        Raises:
            TemporalError: When the workflow query fails (worker unreachable, rejected, etc.).
            ValueError: When query arguments are invalid.

        """
        input_data: dict[str, Any] = {}
        output_data = initial_output_data

        iteration = activity_data.get("iteration")
        history_activity_id = activity_data.get("_history_activity_id")
        query_activity_id = history_activity_id or activity_id
        query_iteration = None if history_activity_id else iteration
        try:
            if query_iteration is not None:
                input_data = await handle.query("get_activity_input", args=[query_activity_id, query_iteration]) or {}
                queried_output = await handle.query("get_activity_output", args=[query_activity_id, query_iteration])
            else:
                input_data = await handle.query("get_activity_input", query_activity_id) or {}
                queried_output = await handle.query("get_activity_output", query_activity_id)
        except (TemporalError, ValueError):
            logger.warning("Could not query activity data", activity_id=activity_id)
            raise

        if queried_output is None and activity_data["status"] == ActivityStatus.COMPLETED:
            queried_output = await self._fetch_completed_activity_output(handle, query_activity_id, query_iteration)

        if queried_output is not None:
            output_data = self._merge_output(initial_output_data, queried_output)

        return input_data, output_data

    @staticmethod
    def _scrub_data(data: Any) -> dict[str, Any] | None:  # noqa: ANN401
        """Scrub credentials from data, wrapping non-dict values.

        Args:
            data: Raw data to scrub (dict, other non-None value, or None)

        Returns:
            Scrubbed dict, wrapped non-dict value, or None

        """
        if isinstance(data, dict):
            result: dict[str, Any] = scrub_credentials(data)
            return result
        if data is not None:
            return {"raw": data}
        return None

    @staticmethod
    def _update_activity_record(
        existing: ActivityExecution,
        activity_data: dict[str, Any],
        input_data: dict[str, Any] | None,
        output_data: dict[str, Any] | None,
        control_data: dict[str, Any] | None,
        *,
        is_loop_control: bool = False,
        preserve_io: bool = False,
    ) -> dict[str, Any]:
        """Update an ActivityExecution record with new data from Temporal events.

        Sets all fields on the activity and returns the old values for patch generation.

        Args:
            existing: Existing ActivityExecution record to update
            activity_data: Activity update data from Temporal events
            input_data: Scrubbed input data
            output_data: Scrubbed output data
            control_data: Effective control data used for routing, when available
            is_loop_control: Whether this is a loop control node
            preserve_io: When True, leave ``input_data``/``output_data`` untouched
                (the sub-workflow setup path: those columns are owned by
                ``_persist_parent_node_io`` and must not be clobbered)

        Returns:
            Dictionary of old field values before the update

        """
        old_values = {
            "status": existing.status,
            "started_at": existing.started_at,
            "completed_at": existing.completed_at,
            "error_details": existing.error_details,
            "retry_count": existing.retry_count,
            "output_data": existing.output_data,
            "runtime_metadata": existing.runtime_metadata,
            "iteration": existing.iteration,
        }

        existing.status = activity_data["status"]
        if activity_data.get("temporal_activity_id") and not activity_data.get("_is_retry_loop_record_restore"):
            existing.temporal_activity_id = activity_data["temporal_activity_id"]
        if is_loop_control:
            # A logical loop has one row across all iterations; its start is the
            # first loop start, not the start of the latest control activity.
            existing.started_at = existing.started_at or activity_data["started_at"]
        else:
            existing.started_at = activity_data["started_at"]
        existing.completed_at = activity_data["completed_at"]
        if not preserve_io:
            existing.input_data = input_data or {}
            existing.output_data = output_data
        if control_data is not None:
            existing.control_data = control_data
        # Preserve runtime_metadata when a partial update omits the key; an explicit
        # null (key present, value None) clears it. No populator sets it yet (C1).
        if "runtime_metadata" in activity_data:
            existing.runtime_metadata = activity_data["runtime_metadata"]
        existing.error_details = activity_data["error_details"]
        existing.retry_count = activity_data["retry_count"]
        if activity_data.get("iteration") is not None and not is_loop_control:
            existing.iteration = activity_data["iteration"]
        existing.updated_at = datetime.now(UTC)

        return old_values

    async def _resolve_replayed_timestamps(
        self,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
    ) -> dict[str, dict[str, Any]]:
        """Collect source timestamps for nodes replayed from their source run.

        One workflow update per completed activity, asked before the sync
        transaction opens because the update blocks until the workflow can answer
        and a database transaction must not be held across that wait.

        Gated on the workflow's own answer to ``is_retry_from_failure``, read once
        at monitor start. A whole-execution retry has no replayed nodes, so asking
        it would issue an update per node that records nothing — and an update is
        written to Temporal's history, so that is permanent, per-node history on
        runs that replay nothing.

        Within a retry-from-failure the ask goes query-first, the same shape used to
        read a completed activity's input and output: most nodes answer from state
        the workflow already holds, and only a node whose state is genuinely still
        arriving needs the update to wait for it.

        Replayed nodes, including converges, use the source state the workflow
        published for the synthetic replay activity. A converge that runs normally
        keeps the timestamps from its current retry execution.
        """
        if not metadata.is_retry_from_failure:
            return {}

        resolved: dict[str, dict[str, Any]] = {}
        for event_id in metadata.pending_sync_event_ids:
            activity_data = metadata.pending_activity_updates.get(event_id)
            if not activity_data:
                continue
            activity_id = activity_data["activity_id"]
            is_converge = metadata.activity_definitions_map.get(activity_id, {}).get("type") == NodeType.CONVERGE
            if activity_data.get("status") != ActivityStatus.COMPLETED:
                continue
            timestamp_key = activity_data.get("temporal_activity_id") or activity_id
            if timestamp_key in resolved:
                continue
            if activity_data.get("_is_retry_node_replay"):
                replayed_ts = await self._replayed_node_timestamps(metadata, handle, timestamp_key)
            elif is_converge:
                replayed_ts = None
            else:
                replayed_ts = await self._replayed_node_timestamps(metadata, handle, timestamp_key)
            if replayed_ts is not None:
                resolved[timestamp_key] = replayed_ts
        return resolved

    async def _replayed_node_timestamps(
        self,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
    ) -> dict[str, Any] | None:
        """Ask the workflow for one replayed node's source-run times, or None.

        Called when the node completes, which is the moment its row is written.
        The workflow update blocks until it can say whether this activity is a
        replay and, if so, has the source times ready — a plain query would race
        the event and lose them, since the event is only processed once.

        Returns None when the activity was an ordinary execution, or when the
        workflow cannot answer in time. Either way the caller keeps Temporal's
        timestamps, so a failure here degrades to a replayed node reporting the
        replay time rather than losing the node's record.

        Asked for every completed activity **of a retry**, never of an ordinary
        run: ``is_retry`` is set once per execution from the retry lineage, so an
        ordinary run makes no RPC here at all. Within a retry an ordinary node is
        answered from the workflow's second wait-condition branch and returns None
        without blocking.

        Asked once. If the update does not return, retrying it would not help: the
        failure is in the path that answers, not in the answer. A workflow that
        closed cannot be asked again, an unreachable one is equally unreachable,
        and a wait that expired expired because the state was genuinely not there —
        an immediate second call would wait out the same timeout for the same
        reason.
        """
        # Query first: it answers from state the workflow already has and records
        # no history. The update is the fallback, for the node whose recorded state
        # has not landed yet — which is the whole reason the update waits.
        try:
            raw = cast(
                "dict[str, str | None] | None",
                await handle.query("get_replayed_node_timestamps_if_ready", activity_id),
            )
        except (RPCError, TemporalError, ValueError):
            raw = None

        if raw is None:
            try:
                raw = cast(
                    "dict[str, str | None] | None",
                    await handle.execute_update("get_replayed_node_timestamps_when_ready", activity_id),
                )
            except RPCError as e:
                if e.status == RPCStatusCode.NOT_FOUND:
                    # The workflow already closed, so the update was rejected and
                    # there is no handler left to ask. Source times were written
                    # before the node's result was published, so they do exist — but
                    # nothing reads them back now. Keeping Temporal's times still
                    # yields a correct row, only stamped with the replay time.
                    logger.info(
                        "Workflow closed before replayed node timestamps could be read",
                        activity_id=activity_id,
                        execution_id=metadata.execution_id,
                    )
                    return None
                logger.warning(
                    "Workflow update for replayed node timestamps failed",
                    activity_id=activity_id,
                )
                return None
            except (ApplicationError, TemporalError, ValueError):
                # Includes the workflow's own wait expiring. Asked once on purpose: see
                # the note above. The row keeps this run's times, so the node reports
                # when it was replayed rather than when the work ran.
                logger.warning(
                    "Replayed node state was never read; row will carry this run's times and status "
                    "instead of the source run's",
                    activity_id=activity_id,
                    execution_id=metadata.execution_id,
                )
                return None

        if not raw:
            return None
        # The status and error travel with the times: they are what the row has to
        # report, and dropping them here would write a restored skip or an
        # unselected failure back as a successful completion. The workflow returns
        # every field it recorded, so pass all of them through.
        resolved: dict[str, Any] = {
            "started_at": self._parse_source_timestamp(raw.get("started_at")),
            "completed_at": self._parse_source_timestamp(raw.get("completed_at")),
        }
        if raw.get("status") is not None:
            resolved["status"] = raw["status"]
        if raw.get("error_details") is not None:
            resolved["error_details"] = raw["error_details"]
        return resolved

    @staticmethod
    def _parse_source_timestamp(value: str | None) -> datetime | None:
        """Parse an ISO timestamp from the replay activity, or None.

        Never raises. A timestamp is not worth failing a node's sync over, and
        ``TypeError`` is caught alongside ``ValueError`` because a value that is
        not a string at all would otherwise escape a caller expecting None.
        """
        if not value:
            return None
        try:
            return ensure_timezone_aware(datetime.fromisoformat(value))
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _apply_replayed_state(
        replayed_state: dict[str, Any] | None,
        activity_data: dict[str, Any],
    ) -> None:
        """Restore a replayed node's recorded outcome over this run's event.

        A restored node is recorded through the normal event path, so without this
        the sync service would store the replay activity's own successful
        completion: a node that was skipped in the source run would be reported as
        COMPLETED, and a failure the caller did not select would be reported as a
        success with its reason dropped.

        The status is only overwritten when it is a terminal one the source run
        recorded. An ordinary completion keeps the status the event reported, so a
        node that really executed is never re-stamped from the source run.

        No-op for a node this retry did not replay.
        """
        if replayed_state is None:
            return

        source_status = replayed_state.get("status")
        is_loop_record_restore = bool(activity_data.get("_is_retry_loop_record_restore"))
        if source_status in RESTORABLE_SOURCE_STATUSES or (
            is_loop_record_restore and source_status == ActivityStatus.RUNNING.value
        ):
            try:
                activity_data["status"] = ActivityStatus(source_status)
            except ValueError:
                logger.warning(
                    "Unrecognised restored status; keeping the event status",
                    source_status=source_status,
                    activity_id=activity_data.get("activity_id"),
                )
            error_details = replayed_state.get("error_details")
            if is_loop_record_restore or error_details is not None:
                activity_data["error_details"] = error_details

        preserve_timestamp_values = bool(replayed_state.get("_preserve_timestamp_values"))
        # A replayed terminal node may never have started in the source run (for
        # example, a branch skipped after its sibling failed). Clear the synthetic
        # replay activity's start time in that case; otherwise its current-run start
        # can be later than the source completion time and violate the timestamp
        # ordering constraint when the restored row is persisted.
        if (
            replayed_state.get("started_at") is not None
            or preserve_timestamp_values
            or (source_status in RESTORABLE_SOURCE_STATUSES and "started_at" in replayed_state)
        ):
            activity_data["started_at"] = replayed_state.get("started_at")
        # Applied for any terminal status, not just COMPLETED: a restored skip or
        # failure carries the source time too, and stamping this run's time instead
        # would report work as having happened now when it happened before.
        if is_loop_record_restore or replayed_state.get("completed_at") is not None or preserve_timestamp_values:
            activity_data["completed_at"] = replayed_state.get("completed_at")

    @staticmethod
    def _collect_terminal_activities(
        metadata: ExecutionMonitorMetadata,
    ) -> tuple[list[int], list[tuple[str, dict[str, Any]]], dict[int, dict[str, Any]]]:
        """Collect terminal activity info and remove them from pending updates.

        Identifies activities that have reached a terminal status, collects
        timeout information for telemetry, and removes them from
        pending_activity_updates to avoid re-processing.

        Args:
            metadata: Monitoring metadata containing pending activity updates

        Returns:
            Tuple of (terminal_scheduled_ids, timed_out_activities, removed_entries)
            where timed_out_activities is a list of (activity_id, timeout_info) tuples
            and removed_entries maps event_id to the data dict for rollback restoration.

        """
        timed_out_activities: list[tuple[str, dict[str, Any]]] = []
        removed_entries: dict[int, dict[str, Any]] = {}
        terminal_scheduled_ids = [
            scheduled_id
            for scheduled_id, data in metadata.pending_activity_updates.items()
            if data.get("status") in TERMINAL_ACTIVITY_STATUSES
        ]
        for scheduled_id in terminal_scheduled_ids:
            data = metadata.pending_activity_updates[scheduled_id]
            metadata.terminal_activity_ids.add(data["activity_id"])
            timeout_info = data.get("_timeout_info")
            if timeout_info:
                timed_out_activities.append((data["activity_id"], timeout_info))
            removed_entries[scheduled_id] = data
            del metadata.pending_activity_updates[scheduled_id]

        # Clean up loop control entries whose status was overridden from terminal
        # to RUNNING by _process_single_activity_sync.  These intermediate
        # iterations have already been synced to the DB and would otherwise
        # accumulate for the lifetime of the execution monitor.
        # Only remove entries explicitly marked as overridden — naturally RUNNING
        # entries (started but not yet completed) must be kept so that subsequent
        # COMPLETED events are not silently dropped.
        stale_loop_ids = [
            sid
            for sid, data in metadata.pending_activity_updates.items()
            if data.get("_is_loop_control") and data.get("_status_overridden")
        ]
        for sid in stale_loop_ids:
            removed_entries[sid] = metadata.pending_activity_updates[sid]
            del metadata.pending_activity_updates[sid]

        return terminal_scheduled_ids, timed_out_activities, removed_entries

    def _emit_post_commit_telemetry(
        self,
        metadata: ExecutionMonitorMetadata,
        updated_activities: list[tuple[ActivityExecution, dict[str, Any]]],
        timed_out_activities: list[tuple[str, dict[str, Any]]],
    ) -> None:
        """Emit all post-commit telemetry for activity updates.

        Emits telemetry for terminal activities, timeout events, and retry events.

        Args:
            metadata: Monitoring metadata
            updated_activities: List of (activity, old_values) tuples
            timed_out_activities: List of (activity_id, timeout_info) tuples

        """
        # Emit telemetry for activities that reached terminal states
        emit_activities(
            execution_id=metadata.execution_id,
            activity_definitions_map=metadata.activity_definitions_map,
            updated_activities=updated_activities,
            workflow_id=metadata.workflow_id,
            mode=metadata.mode,
            request_id=metadata.request_id,
        )

        # Emit workflow error telemetry for engine-level activity timeouts (post-commit)
        for activity_id, timeout_info in timed_out_activities:
            AuditEventDispatcher.dispatch(
                WorkflowExecutionErrorEvent(
                    execution_id=metadata.execution_id,
                    workflow_id=metadata.workflow_id,
                    timed_out_component=TimedOutComponent.ACTIVITY,
                    configured_timeout_seconds=timeout_info["configured_timeout_seconds"],
                    elapsed_time_ms=timeout_info["elapsed_time_ms"],
                    activity_id=activity_id,
                    retry_count=timeout_info["retry_count"],
                    error_type="ActivityTimedOut",
                    request_id=metadata.request_id,
                    workflow_name=metadata.workflow_name,
                )
            )

        # Emit workflow error telemetry for engine-level activity retries (post-commit)
        for data in metadata.pending_activity_updates.values():
            retry_info = data.pop("_retry_info", None)
            if retry_info:
                AuditEventDispatcher.dispatch(
                    WorkflowExecutionErrorEvent(
                        execution_id=metadata.execution_id,
                        workflow_id=metadata.workflow_id,
                        timed_out_component=TimedOutComponent.ACTIVITY,
                        configured_timeout_seconds=data.get("configured_timeout_seconds", 0.0) or 0.0,
                        elapsed_time_ms=0,
                        activity_id=data["activity_id"],
                        retry_count=retry_info["retry_count"],
                        error_type=retry_info["error_type"],
                        retry_reason=retry_info["retry_reason"],
                        request_id=metadata.request_id,
                        workflow_name=metadata.workflow_name,
                    )
                )

    async def _process_single_activity_sync(
        self,
        metadata: ExecutionMonitorMetadata,
        handle: WorkflowHandle[Any, Any],
        activity_data: dict[str, Any],
        existing_activities: dict[str, ActivityExecution],
        session: AsyncSession,
        replayed_timestamps: dict[str, dict[str, Any]] | None = None,
    ) -> tuple[ActivityExecution, dict[str, Any], bool] | None:
        """Process a single activity update for database sync.

        Validates the activity, queries input/output data, and updates the record.
        For loop body children on subsequent iterations, creates a new per-iteration
        ActivityExecution record instead of overwriting the existing one.

        Args:
            metadata: Monitoring metadata
            handle: Temporal workflow handle for queries
            activity_data: Activity update data from Temporal events
            existing_activities: Map of activity_name to existing ActivityExecution records
            session: Database session for creating new records
            replayed_timestamps: Source timestamps resolved before this call, keyed
                by activity id. Empty for an ordinary execution.

        Returns:
            Tuple of (activity, old_values, is_new) if updated, None if skipped.
            is_new is True when a new per-iteration record was created.

        """
        activity_id = activity_data["activity_id"]

        # Sub-workflow setup: keyed to the canvas node, not a normal activity.
        if activity_data.get("_subworkflow_setup"):
            return self._sync_subworkflow_setup(activity_data, existing_activities, metadata, session)

        # Skip internal activities (defense in depth)
        if activity_id.startswith("__internal__"):
            return None

        # Classify loop flags once — used by multiple guards below
        is_loop_control = bool(activity_data.get("_is_loop_control"))
        is_body_iteration = bool(activity_data.get("_is_loop_iteration")) and not is_loop_control
        is_new = False

        existing = existing_activities.get(activity_id)

        # For body children whose original record already reached terminal status,
        # create a separate per-iteration record instead of overwriting
        if is_body_iteration and existing and existing.status in TERMINAL_ACTIVITY_STATUSES:
            existing, is_new = self._get_or_create_iteration_record(
                activity_id,
                existing_activities,
                metadata,
                session,
                temporal_activity_id=activity_data.get("temporal_activity_id"),
            )
            if existing is None:
                return None

        if not existing:
            logger.warning(
                "Activity not found in database for execution (should have been created upfront)",
                activity_id=activity_id,
                execution_id=metadata.execution_id,
            )
            return None

        # Don't regress terminal statuses — once skipped/completed/failed/cancelled,
        # later event processing (e.g. ACTIVITY_TASK_CANCELED after _sync_skipped_nodes)
        # must not overwrite. Check before querying to avoid wasted RPCs.
        # Exception: loop control nodes in COMPLETED status — the next iteration
        # re-schedules the same activity, so we must allow the update through.
        # Genuinely FAILED/CANCELLED loop control nodes must stay in that state.
        loop_control_iterating = is_loop_control and existing.status == ActivityStatus.COMPLETED
        if existing.status in TERMINAL_ACTIVITY_STATUSES and not loop_control_iterating and not is_new:
            return None

        query_id = self._occurrence_query_id(activity_data, is_body_iteration=is_body_iteration)
        input_data, output_data = await self._resolve_activity_io(handle, query_id, activity_data, existing)
        control_data = (
            await self._resolve_activity_control(
                handle,
                query_id,
                activity_data,
                existing,
            )
            if activity_data.get("_has_control_data")
            else None
        )

        # Loop control nodes: keep the node "running" between iterations so the UI
        # doesn't flash completed→pending on every cycle.  The final iteration
        # populates iteration_results, so we only override intermediate ones.
        # Body nodes (is_loop_control=False) keep their real status per iteration.
        # Only override COMPLETED — real failures must propagate to the UI.
        if (
            is_loop_control
            and activity_data.get("status") == ActivityStatus.COMPLETED
            and isinstance(output_data, dict)
            and output_data.get("iteration_results") is None
        ):
            activity_data["status"] = ActivityStatus.RUNNING
            activity_data["completed_at"] = None
            activity_data["_status_overridden"] = True

        # For per-iteration records, set the iteration number in activity_data
        if is_new and existing.iteration is not None:
            activity_data["iteration"] = existing.iteration

        # A retry-replayed node is recorded through this normal path, so the event
        # describes the replay rather than the work. Its recorded status, error and
        # times were resolved before the transaction opened and are restored here.
        timestamp_key = activity_data.get("temporal_activity_id") or activity_id
        self._apply_replayed_state(
            (replayed_timestamps or {}).get(timestamp_key) or (replayed_timestamps or {}).get(activity_id),
            activity_data,
        )

        # Update existing activity and track old values for patch generation
        old_values = self._update_activity_record(
            existing,
            activity_data,
            input_data,
            output_data,
            control_data,
            is_loop_control=is_loop_control,
        )
        return existing, old_values, is_new

    def _sync_subworkflow_setup(
        self,
        activity_data: dict[str, Any],
        existing_activities: dict[str, ActivityExecution],
        metadata: ExecutionMonitorMetadata,
        session: AsyncSession,
    ) -> tuple[ActivityExecution, dict[str, Any], bool] | None:
        """Sync a sub-workflow node's lifecycle + I/O from its setup activity.

        Keyed to the canvas node's aggregate row (created upfront). This is the sole
        writer of the node's ``input_data``/``output_data`` (reconstructed from the
        setup result in ``_subworkflow_io``); there is no direct activity-side
        writer. Behaviour:

        - STARTED (no payload yet): status RUNNING + started_at only; I/O preserved
          (``preserve_io=True``).
        - COMPLETED (payload present): writes the reconstructed I/O summaries and
          the child link (``runtime_metadata``) through the shared writer. A
          non-looped node keeps its single aggregate row; a ``for_each`` node
          resolves one run-details row per iteration (``{canvas}#iter-{n}``),
          each populated from its own setup result so it links to that
          iteration's distinct child execution. The synchronizer
          applies pending events in ascending Temporal scheduled-event-id order,
          and each iteration maps to its own row by explicit index, so the
          result is independent of event ordering.
        - Terminal row: an I/O-only, set-if-empty backfill (see
          ``_backfill_terminal_subworkflow_io``) — never touches status/timestamps/
          error_details/runtime_metadata and never overwrites non-empty I/O, so a
          node terminalized mid-setup still shows its invocation I/O with no
          terminal-state regression.

        Reuses the shared writer/publisher so deltas are emitted like any other
        activity update.
        """
        activity_id = activity_data["activity_id"]
        iteration_chain = activity_data.get("_subworkflow_iteration_chain")
        if iteration_chain is None:
            # Defensive fallback for any update that predates the chain field:
            # treat the innermost index as a single-level chain.
            inner = activity_data.get("_subworkflow_iteration")
            iteration_chain = [] if inner is None else [inner]
        existing, is_new = self._get_or_create_subworkflow_iteration_record(
            activity_id, iteration_chain, existing_activities, metadata, session
        )
        if existing is None:
            return None

        io_summary = activity_data.get("_subworkflow_io")

        if existing.status in TERMINAL_ACTIVITY_STATUSES:
            return self._backfill_terminal_subworkflow_io(existing, io_summary)

        if io_summary is not None:
            old_values = self._update_activity_record(
                existing,
                activity_data,
                io_summary["input"],
                io_summary["output"],
                preserve_io=False,
            )
        else:
            old_values = self._update_activity_record(
                existing,
                activity_data,
                existing.input_data,
                existing.output_data,
                preserve_io=True,
            )
        return existing, old_values, is_new

    @staticmethod
    def _backfill_terminal_subworkflow_io(
        existing: ActivityExecution,
        io_summary: dict[str, dict[str, Any]] | None,
    ) -> tuple[ActivityExecution, dict[str, Any], bool] | None:
        """I/O-only, set-if-empty backfill for a sub-workflow row already terminal.

        Never modifies status/started_at/completed_at/error_details/runtime_metadata
        and never overwrites non-empty input/output, so a node terminalized
        mid-setup (e.g. parent cancel / converge detach) still shows its invocation
        I/O without any terminal-state regression. Idempotent: a second application
        is a no-op. Committed by the existing synchronizer transaction — not a new
        writer.
        """
        if io_summary is None:
            return None
        old_output = existing.output_data
        wrote = False
        if existing.input_data in (None, {}) and io_summary["input"]:
            existing.input_data = io_summary["input"]
            wrote = True
        if existing.output_data is None and io_summary["output"]:
            existing.output_data = io_summary["output"]
            wrote = True
        if not wrote:
            return None
        old_values = {
            "status": existing.status,
            "started_at": existing.started_at,
            "completed_at": existing.completed_at,
            "error_details": existing.error_details,
            "output_data": old_output,
            "runtime_metadata": existing.runtime_metadata,
            "iteration": existing.iteration,
        }
        return existing, old_values, False

    @staticmethod
    def _io_after_query_failure(
        existing: ActivityExecution,
        activity_data: dict[str, Any],
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Return input/output safe to persist when a Temporal query failed."""
        input_data = existing.input_data or {}
        event_output = activity_data.get("output_data")
        if event_output is not None:
            output_data: dict[str, Any] | None = event_output | (existing.output_data or {})
        else:
            output_data = existing.output_data
        return input_data, output_data

    @staticmethod
    def _occurrence_query_id(activity_data: dict[str, Any], *, is_body_iteration: bool) -> str:
        """Return the workflow-state key for this activity event.

        Loop body occurrences share a canvas ID whose live slot is overwritten
        on the next turn. Query the Temporal activity ID so delayed history
        sync still loads that occurrence's input, output, and control data.
        """
        activity_id = str(activity_data["activity_id"])
        if not is_body_iteration:
            return activity_id
        temporal_id = activity_data.get("temporal_activity_id")
        if isinstance(temporal_id, str) and temporal_id:
            return temporal_id
        return activity_id

    async def _resolve_activity_io(
        self,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
        activity_data: dict[str, Any],
        existing: ActivityExecution,
    ) -> tuple[dict[str, Any], Any]:
        """Resolve input/output data for an activity, avoiding a per-event query storm.

        Querying Temporal on every event of a loop workflow (~600 events) replays
        history each time and exhausts the DB pool. To avoid that while keeping the
        UI's input panel populated mid-run:
        - Terminal statuses: full query (input + final output, with the retry loop).
        - First non-terminal event (input not yet stored): query once for input only;
          output stays whatever the event carried (e.g. heartbeat partial output).
        - Subsequent non-terminal events: no query — reuse the stored input.
        """
        if activity_data.get("status") in TERMINAL_ACTIVITY_STATUSES:
            try:
                return await self._query_activity_io(
                    handle, activity_id, activity_data, activity_data.get("output_data")
                )
            except (TemporalError, ValueError):
                return self._io_after_query_failure(existing, activity_data)
        if not existing.input_data:
            try:
                input_data, _ = await self._query_activity_io(handle, activity_id, activity_data, None)
                return input_data, activity_data.get("output_data")
            except (TemporalError, ValueError):
                return self._io_after_query_failure(existing, activity_data)
        return existing.input_data, activity_data.get("output_data")

    async def _resolve_activity_control(
        self,
        handle: WorkflowHandle[Any, Any],
        activity_id: str,
        activity_data: dict[str, Any],
        existing: ActivityExecution,
    ) -> dict[str, Any] | None:
        """Resolve the effective control data used for routing without changing output data."""
        if activity_data.get("status") not in TERMINAL_ACTIVITY_STATUSES:
            return existing.control_data if isinstance(existing.control_data, dict) else None

        try:
            result = await handle.query("get_activity_control", activity_id)
        except (TemporalError, TypeError, ValueError):
            logger.warning("Could not query activity control data", activity_id=activity_id)
            return None

        # A loop-record restore carries the source control data already. Its
        # absence must not trigger the ordinary 30s wait for a live control node.
        if activity_data.get("_is_retry_loop_record_restore"):
            return cast("dict[str, Any]", result) if isinstance(result, dict) else None

        # The query can race with workflow result processing for every control
        # node, not only loops. Failed/cancelled/skipped activities do not
        # produce control data, so they must not wait for the update.
        if result is None and activity_data.get("status") == ActivityStatus.COMPLETED:
            previous = existing.control_data if isinstance(existing.control_data, dict) else None
            result = await self._fetch_completed_activity_control(handle, activity_id, previous)

        if isinstance(result, dict):
            return cast("dict[str, Any]", result)
        return None

    @staticmethod
    def _get_or_create_subworkflow_iteration_record(
        canvas_id: str,
        iteration_chain: list[int],
        existing_activities: dict[str, ActivityExecution],
        metadata: ExecutionMonitorMetadata,
        session: AsyncSession,
    ) -> tuple[ActivityExecution | None, bool]:
        """Resolve the ActivityExecution row for a sub-workflow setup event.

        ``iteration_chain`` is the full loop-index chain (outermost first) for
        this setup event: ``[]`` for a non-looped node, ``[i]`` inside a single
        loop, ``[o, i]`` inside a nested loop. A non-looped node and the first
        iteration (all-zero chain) both reuse the canvas node's upfront aggregate
        row, so the common case is unchanged. Every other iteration gets a
        deterministic per-iteration row keyed ``{canvas_id}#iter-{token}`` where
        ``token`` joins the whole chain (``"1"``, ``"0-1"``, ``"1-0"``...). Keying
        by the complete chain -- not the innermost index -- is what keeps distinct
        nested iterations from colliding, while still being a pure function of the
        Temporal activity id: duplicate, retried or out-of-order setup events for
        the same iteration always map to the same row, and no iteration can create
        a duplicate row or overwrite another iteration's child link. Single-loop
        keys are unchanged (the token is the single index).

        Returns ``(row, is_new)``; ``row`` is None only when the upfront aggregate
        row is missing (logged, matching the previous behaviour).
        """
        original = existing_activities.get(canvas_id)
        if original is None:
            logger.warning(
                "Sub-workflow node row not found for setup sync (should exist upfront)",
                activity_id=canvas_id,
                execution_id=metadata.execution_id,
            )
            return None, False

        # Non-looped, or the first iteration (all-zero chain): the upfront
        # aggregate row is row 0. This keeps single-loop iter-0 and nested
        # [0, 0] on the canvas node's own row, exactly as before.
        if not iteration_chain:
            return original, False
        if all(index == 0 for index in iteration_chain):
            if original.iteration is None:
                original.iteration = 0
            return original, False

        # Later iterations: key by the full chain so nested iterations that
        # share an innermost index (e.g. [0, 1] and [1, 1]) stay distinct.
        iteration_token = "-".join(str(index) for index in iteration_chain)
        iteration_number = iteration_chain[-1]
        composite_key = f"{canvas_id}{_COMPOSITE_ITER_SEP}{iteration_token}"
        existing = existing_activities.get(composite_key)
        if existing is not None:
            return existing, False

        # First event for this iteration: materialise its row. The original row
        # becomes iteration 0 (the publisher emits the matching replace op).
        if original.iteration is None:
            original.iteration = 0
        new_activity = ActivityExecution(
            execution_id=metadata.execution_id,
            activity_name=composite_key,
            node_type=original.node_type,
            temporal_activity_id=composite_key,
            status=ActivityStatus.PENDING,
            started_at=None,
            completed_at=None,
            input_data={},
            output_data=None,
            error_details=None,
            retry_count=0,
            iteration=iteration_number,
        )
        session.add(new_activity)
        existing_activities[composite_key] = new_activity
        metadata.activity_index_map[composite_key] = metadata.next_activity_index
        metadata.next_activity_index += 1
        logger.debug(
            "Created per-iteration sub-workflow ActivityExecution record",
            activity_id=canvas_id,
            composite_key=composite_key,
            iteration=iteration_number,
            execution_id=metadata.execution_id,
        )
        return new_activity, True

    @staticmethod
    def _get_or_create_iteration_record(
        activity_id: str,
        existing_activities: dict[str, ActivityExecution],
        metadata: ExecutionMonitorMetadata,
        session: AsyncSession,
        *,
        temporal_activity_id: str | None = None,
    ) -> tuple[ActivityExecution | None, bool]:
        """Get or create a per-iteration ActivityExecution record for a loop body child.

        On subsequent loop iterations, body children are re-scheduled with the same
        activity_id. Instead of overwriting the previous iteration's record, this creates
        a new record with a composite key: ``{activity_id}#iter-{N}``.

        Args:
            activity_id: Base activity/node ID
            existing_activities: Map of activity_name to existing records (mutated on create)
            metadata: Monitoring metadata (activity_index_map is mutated on create)
            session: Database session for adding new records
            temporal_activity_id: Canonical Temporal ID for this iteration when known.

        Returns:
            Tuple of (activity_record, is_new). is_new is True when a new record was created.

        """
        original = existing_activities.get(activity_id)
        if not original:
            logger.warning(
                "Original activity not found for loop body iteration",
                activity_id=activity_id,
                execution_id=metadata.execution_id,
            )
            return None, False

        # Use the per-base-id counter to find the latest iteration record.
        # Within a single iteration the activity transitions through multiple
        # states (PENDING → RUNNING → COMPLETED); only the first transition
        # should create a new record — subsequent transitions update it.
        latest_num = metadata.iteration_counters.get(activity_id, 0)
        if latest_num > 0:
            latest_key = f"{activity_id}{_COMPOSITE_ITER_SEP}{latest_num}"
            latest = existing_activities.get(latest_key)
            if latest is not None and latest.status not in TERMINAL_ACTIVITY_STATUSES:
                return latest, False

        iteration_num = latest_num + 1

        # Set iteration=0 on the original record if not already set
        if original.iteration is None:
            original.iteration = 0

        composite_key = f"{activity_id}{_COMPOSITE_ITER_SEP}{iteration_num}"

        new_activity = ActivityExecution(
            execution_id=metadata.execution_id,
            activity_name=composite_key,
            node_type=original.node_type,
            temporal_activity_id=temporal_activity_id or composite_key,
            status=ActivityStatus.PENDING,
            started_at=None,
            completed_at=None,
            input_data={},
            output_data=None,
            error_details=None,
            retry_count=0,
            iteration=iteration_num,
        )
        session.add(new_activity)
        existing_activities[composite_key] = new_activity

        metadata.iteration_counters[activity_id] = iteration_num
        metadata.activity_index_map[composite_key] = metadata.next_activity_index
        metadata.next_activity_index += 1

        logger.debug(
            "Created per-iteration ActivityExecution record",
            activity_id=activity_id,
            composite_key=composite_key,
            iteration=iteration_num,
            execution_id=metadata.execution_id,
        )

        return new_activity, True
