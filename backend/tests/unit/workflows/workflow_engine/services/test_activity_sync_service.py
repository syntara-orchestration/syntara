"""Unit tests for ActivitySyncService."""

import asyncio
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal, cast
from unittest.mock import AsyncMock, Mock, call, patch
from uuid import UUID, uuid4

import pytest
from prometheus_client import CollectorRegistry
from sqlalchemy import Select
from temporalio.api.enums.v1 import EventType
from temporalio.client import WorkflowExecutionStatus, WorkflowQueryRejectedError
from temporalio.exceptions import ApplicationError
from temporalio.service import RPCError, RPCStatusCode

from syntara.core.exceptions import SafeValueError
from syntara.metrics.recorder import MetricsRecorder
from syntara.metrics.types import ComponentLabel, MetricType
from syntara.telemetry.events.workflow_error import RETRY_REASON_MAX_LENGTH
from syntara.workflow_core.models import ActivityName, NodeType
from syntara.workflow_runtime.engines.temporal.activities.internal import register_activity_monitoring
from syntara.workflow_runtime.engines.temporal.services.activity_execution_sync import ActivityExecutionSyncMixin
from syntara.workflow_runtime.engines.temporal.services.activity_execution_synchronizer import (
    ActivityExecutionSynchronizer,
)
from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import (
    _PENDING_ACTIVITY_STATE_STARTED as STARTED_STATE,
)
from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import (
    ActivitySyncService,
    ExecutionMonitorMetadata,
    SyntheticActivityStarted,
    SyntheticPartialOutput,
)
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import retry_loop_record_activity_id
from syntara.workflow_runtime.engines.utils.timeout_messages import (
    build_timeout_error_message,
    format_timeout_friendly,
)
from syntara.workflows.audit.subworkflow_invocation_completed import SubWorkflowInvocationCompletedEvent
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import TERMINAL_EXECUTION_STATUSES, Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow


def create_test_metadata(
    execution_id: UUID | None = None,
    last_processed_event_id: int = 0,
    activity_definitions_map: dict[str, dict[str, Any]] | None = None,
    activity_index_map: dict[str, int] | None = None,
    pending_activity_updates: dict[int, dict[str, Any]] | None = None,
    pending_sync_event_ids: set[int] | None = None,
    iteration_counters: dict[str, int] | None = None,
    next_activity_index: int | None = None,
    *,
    is_retry_from_failure: bool = True,
) -> ExecutionMonitorMetadata:
    """Create ExecutionMonitorMetadata for testing with sensible defaults."""
    updates = pending_activity_updates or {}
    index_map = activity_index_map or {}
    return ExecutionMonitorMetadata(
        execution_id=execution_id or uuid4(),
        last_processed_event_id=last_processed_event_id,
        activity_definitions_map=activity_definitions_map or {},
        activity_index_map=index_map,
        next_activity_index=next_activity_index if next_activity_index is not None else len(index_map),
        is_retry_from_failure=is_retry_from_failure,
        pending_activity_updates=updates,
        pending_sync_event_ids=pending_sync_event_ids if pending_sync_event_ids is not None else set(updates.keys()),
        iteration_counters=iteration_counters or {},
    )


class TestActivitySyncService:
    """Test ActivitySyncService class."""

    def test_init(self, mock_session_factory) -> None:
        """Test service initialization."""
        mock_client = Mock()

        service = ActivitySyncService(
            temporal_client=mock_client,
            session_factory=mock_session_factory,
        )

        assert service.temporal_client is mock_client
        assert service.session_factory is mock_session_factory
        assert service._sync_tasks == {}
        assert service._shutdown is False

    def test_is_monitoring_execution_returns_false_when_not_monitoring(self, mock_session_factory) -> None:
        """Test is_monitoring_execution returns False when execution not monitored."""
        mock_client = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()

        assert service.is_monitoring_execution(execution_id) is False

    def test_is_monitoring_execution_returns_true_when_monitoring(self, mock_session_factory) -> None:
        """Test is_monitoring_execution returns True when execution is monitored."""
        mock_client = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        mock_task = Mock(spec=asyncio.Task)
        service._sync_tasks[str(execution_id)] = mock_task

        assert service.is_monitoring_execution(execution_id) is True

    @pytest.mark.asyncio
    async def test_start_monitoring_execution_stores_task(self, mock_session_factory) -> None:
        """Test start_monitoring_execution stores monitoring task."""
        mock_client = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        temporal_workflow_id = "workflow-123"
        task_key = str(execution_id)

        async def long_running_monitor(exec_id, workflow_id, request_id) -> None:
            await asyncio.sleep(10)

        with patch.object(service, "_monitor_execution", side_effect=long_running_monitor):
            service.start_monitoring_execution(execution_id, temporal_workflow_id)

            await asyncio.sleep(0.01)

            assert task_key in service._sync_tasks
            assert isinstance(service._sync_tasks[task_key], asyncio.Task)
            assert not service._sync_tasks[task_key].done()

            # Cancel and clean up the task
            task = service._sync_tasks[task_key]
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    @pytest.mark.asyncio
    async def test_start_monitoring_execution_skips_if_already_monitoring(self, mock_session_factory) -> None:
        """Test start_monitoring_execution skips if already monitoring."""
        mock_client = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        temporal_workflow_id = "workflow-123"

        mock_task = Mock(spec=asyncio.Task)
        service._sync_tasks[str(execution_id)] = mock_task

        with patch.object(service, "_monitor_execution", new_callable=AsyncMock) as mock_monitor:
            service.start_monitoring_execution(execution_id, temporal_workflow_id)

            mock_monitor.assert_not_called()

    @pytest.mark.asyncio
    async def test_shutdown_cancels_all_tasks(self, mock_session_factory) -> None:
        """Test shutdown cancels all monitoring tasks."""
        mock_client = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        task1 = asyncio.create_task(asyncio.sleep(100))
        task2 = asyncio.create_task(asyncio.sleep(100))

        service._sync_tasks["exec1"] = task1
        service._sync_tasks["exec2"] = task2

        await service.shutdown()

        assert service._shutdown is True
        assert task1.cancelled()
        assert task2.cancelled()
        assert service._sync_tasks == {}


class TestPublishHelpersTreatRedisFailureAsNonFatal:
    """_publish_snapshot/_publish_execution_patch must swallow publisher failures.

    ActivityUpdatePublisher raises on Redis failure (it does not degrade
    internally) specifically so this outer layer is the single place that
    decides publishing is best-effort. These tests pin that contract: a
    RedisConnectionError from the publisher must not propagate, and the
    success-path "Published ..." log must not fire when nothing was
    actually published.
    """

    def _make_service(self, mock_session_factory) -> tuple[ActivitySyncService, AsyncMock]:
        mock_publisher = AsyncMock()
        service = ActivitySyncService(Mock(), mock_session_factory, mock_publisher)
        return service, mock_publisher

    @pytest.mark.asyncio
    async def test_publish_snapshot_swallows_redis_failure(self, mock_session_factory) -> None:
        from redis.exceptions import ConnectionError as RedisConnectionError

        service, mock_publisher = self._make_service(mock_session_factory)
        mock_publisher.publish_snapshot.side_effect = RedisConnectionError("pool exhausted")
        execution = Execution(
            id=uuid4(),
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id="temporal-exec",
            status=ExecutionStatus.RUNNING,
            created_by=uuid4(),
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            updated_by=uuid4(),
            input_data={},
            labels={},
            project_id=uuid4(),
        )
        execution.activities = []

        with patch("syntara.workflow_runtime.engines.temporal.services.activity_sync_service.logger") as mock_logger:
            await service._publish_snapshot(execution, "initial_snapshot")  # does not raise

        mock_logger.exception.assert_called_once()
        assert mock_logger.exception.call_args.args[0] == "Failed to publish snapshot (non-fatal)"
        assert not any(
            call.args and call.args[0] == "Published snapshot for execution"
            for call in mock_logger.debug.call_args_list
        )

    @pytest.mark.asyncio
    async def test_publish_execution_patch_swallows_redis_failure(self, mock_session_factory) -> None:
        from redis.exceptions import ConnectionError as RedisConnectionError

        service, mock_publisher = self._make_service(mock_session_factory)
        mock_publisher.publish_execution_patch.side_effect = RedisConnectionError("pool exhausted")

        with patch("syntara.workflow_runtime.engines.temporal.services.activity_sync_service.logger") as mock_logger:
            await service._publish_execution_patch(uuid4(), [])  # does not raise

        mock_logger.exception.assert_called_once()
        assert mock_logger.exception.call_args.args[0] == "Failed to publish execution patch (non-fatal)"


class TestRegisterActivityMonitoring:
    """Test register_activity_monitoring activity function."""

    @pytest.mark.asyncio
    async def test_register_monitoring_success_on_first_attempt(self) -> None:
        """Test successful registration on first attempt."""
        execution_id = str(uuid4())
        temporal_workflow_id = "workflow-123"

        mock_sync_service = Mock()
        mock_sync_service.is_monitoring_execution.return_value = False
        mock_sync_service.start_monitoring_execution = Mock()

        mock_execution = Mock(spec=Execution)
        mock_execution.id = UUID(execution_id)

        mock_result = Mock()
        mock_result.one_or_none.return_value = mock_execution

        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.get_activity_sync_service",
                return_value=mock_sync_service,
            ),
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.AsyncSessionLocal",
                return_value=mock_session,
            ),
        ):
            await register_activity_monitoring(execution_id, temporal_workflow_id)

            mock_sync_service.start_monitoring_execution.assert_called_once_with(
                UUID(execution_id), temporal_workflow_id, request_id=None
            )

    @pytest.mark.asyncio
    async def test_register_monitoring_skips_if_already_monitoring(self) -> None:
        """Test registration skips if already monitoring."""
        execution_id = str(uuid4())
        temporal_workflow_id = "workflow-123"

        mock_sync_service = Mock()
        mock_sync_service.is_monitoring_execution.return_value = True
        mock_sync_service.start_monitoring_execution = Mock()

        with patch(
            "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.get_activity_sync_service",
            return_value=mock_sync_service,
        ):
            await register_activity_monitoring(execution_id, temporal_workflow_id)

            mock_sync_service.start_monitoring_execution.assert_not_called()

    @pytest.mark.asyncio
    async def test_register_monitoring_retries_when_execution_not_found(self) -> None:
        """Test registration retries with exponential backoff when execution not found."""
        execution_id = str(uuid4())
        temporal_workflow_id = "workflow-123"

        mock_sync_service = Mock()
        mock_sync_service.is_monitoring_execution.return_value = False
        mock_sync_service.start_monitoring_execution = Mock()

        mock_execution = Mock(spec=Execution)
        mock_execution.id = UUID(execution_id)

        mock_result_not_found = Mock()
        mock_result_not_found.one_or_none.return_value = None

        mock_result_found = Mock()
        mock_result_found.one_or_none.return_value = mock_execution

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=[mock_result_not_found, mock_result_found])
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.get_activity_sync_service",
                return_value=mock_sync_service,
            ),
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.AsyncSessionLocal",
                return_value=mock_session,
            ),
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.asyncio.sleep",
                new_callable=AsyncMock,
            ),
        ):
            await register_activity_monitoring(execution_id, temporal_workflow_id)

            assert mock_session.exec.await_count == 2
            mock_sync_service.start_monitoring_execution.assert_called_once()

    @pytest.mark.asyncio
    async def test_register_monitoring_raises_after_max_retries(self) -> None:
        """Test registration raises RuntimeError after max retries exhausted."""
        execution_id = str(uuid4())
        temporal_workflow_id = "workflow-123"

        mock_sync_service = Mock()
        mock_sync_service.is_monitoring_execution.return_value = False

        mock_result = Mock()
        mock_result.one_or_none.return_value = None

        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.get_activity_sync_service",
                return_value=mock_sync_service,
            ),
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.AsyncSessionLocal",
                return_value=mock_session,
            ),
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.asyncio.sleep",
                new_callable=AsyncMock,
            ),
        ):
            with pytest.raises(RuntimeError, match="not found in database after 5 retries"):
                await register_activity_monitoring(execution_id, temporal_workflow_id)

            assert mock_session.exec.await_count == 5

    @pytest.mark.asyncio
    async def test_register_monitoring_raises_when_sync_service_not_available(self) -> None:
        """Test registration raises RuntimeError when sync service not available."""
        execution_id = str(uuid4())
        temporal_workflow_id = "workflow-123"

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.activities.internal.activity_monitoring.get_activity_sync_service",
                return_value=None,
            ),
            pytest.raises(RuntimeError, match="Activity sync service not available"),
        ):
            await register_activity_monitoring(execution_id, temporal_workflow_id)


class TestActivityEventProcessing:
    """Test activity event processing methods."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.metadata = create_test_metadata()

    def _create_mock_event(
        self,
        event_type: int,
        event_id: int,
        scheduled_event_id: int | None = None,
        activity_id: str = "test-activity",
        attempt: int = 1,
        failure_message: str | None = None,
        failure_type: str | None = None,
        last_failure: Mock | None = None,
    ) -> Mock:
        """Create a mock Temporal history event."""
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        event.event_time = datetime.now(UTC)

        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
            attrs = Mock()
            attrs.activity_id = activity_id
            attrs.start_to_close_timeout = None
            event.activity_task_scheduled_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id
            attrs.attempt = attempt
            attrs.last_failure = last_failure
            event.activity_task_started_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id
            event.activity_task_completed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id
            attrs.failure = (
                Mock(
                    message=failure_message,
                    application_failure_info=Mock(type=failure_type) if failure_type else None,
                )
                if failure_message
                else None
            )
            event.activity_task_failed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id
            attrs.failure = Mock(message=failure_message) if failure_message else None
            event.activity_task_timed_out_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id
            event.activity_task_canceled_event_attributes = attrs

        return event

    def test_process_activity_scheduled(self) -> None:
        """Test processing ACTIVITY_TASK_SCHEDULED event sets status to PENDING."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=1,
            activity_id="my-activity",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        assert 1 in self.metadata.pending_activity_updates
        assert self.metadata.pending_activity_updates[1]["activity_id"] == "my-activity"
        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.PENDING
        assert self.metadata.pending_activity_updates[1]["started_at"] is None
        assert self.metadata.pending_activity_updates[1]["completed_at"] is None
        assert self.metadata.pending_activity_updates[1]["error_details"] is None
        assert self.metadata.pending_activity_updates[1]["retry_count"] == 0

    def test_process_activity_scheduled_skips_internal_activities(self) -> None:
        """Test processing ACTIVITY_TASK_SCHEDULED skips internal activities."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=1,
            activity_id="__internal__register_monitoring",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        assert 1 not in self.metadata.pending_activity_updates

    def test_retry_loop_record_event_maps_to_one_logical_loop_row(self) -> None:
        marker_id = retry_loop_record_activity_id("loop-node")
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id=marker_id,
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[10]
        assert update["activity_id"] == "loop-node"
        assert update["activity_name"] == "loop-node"
        assert update["temporal_activity_id"] == marker_id
        assert update["_is_retry_loop_record_restore"] is True
        assert update["_is_loop_control"] is True
        assert update["_is_loop_iteration"] is False
        assert update["_has_control_data"] is True
        assert update["iteration"] is None

    def test_process_activity_scheduled_sets_loop_flags_for_iter_suffix(self) -> None:
        """An activity with _iter_N suffix is recognized as a loop iteration control node."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=2,
            activity_id="loop-node_iter_0",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[2]
        assert update["activity_id"] == "loop-node"
        assert update["_is_loop_iteration"] is True
        assert update["_is_loop_control"] is True
        assert update["_has_control_data"] is True
        assert update["iteration"] == 0

    def test_process_activity_scheduled_extracts_iteration_number(self) -> None:
        """The iteration number is extracted from the _iter_N suffix."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=5,
            activity_id="loop-node_iter_3",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[5]
        assert update["iteration"] == 3

    def test_process_activity_scheduled_no_loop_flags_for_plain_activity(self) -> None:
        """A plain activity without iter suffix and not in terminal_activity_ids gets no loop flags."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=3,
            activity_id="action-1",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[3]
        assert update["activity_id"] == "action-1"
        assert update["_is_loop_iteration"] is False
        assert update["_is_loop_control"] is False
        assert update["_has_control_data"] is False
        assert update["iteration"] is None

    def test_process_activity_scheduled_loop_iteration_for_re_executed_body_node(self) -> None:
        """A body node re-scheduled after terminal is a loop iteration but not a control node."""
        self.metadata.terminal_activity_ids.add("body-node")

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=4,
            activity_id="body-node",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[4]
        assert update["activity_id"] == "body-node"
        assert update["_is_loop_iteration"] is True
        assert update["_is_loop_control"] is False

    def test_process_activity_scheduled_approval_iter_suffix_is_not_loop_control(self) -> None:
        """Approval body nodes with _iter_N suffix are iterations, not loop control."""
        self.metadata.activity_definitions_map["approval-node"] = {"id": "approval-node", "type": NodeType.APPROVAL}
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=6,
            activity_id="approval-node_iter_1",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[6]
        assert update["activity_id"] == "approval-node"
        assert update["_is_loop_iteration"] is True
        assert update["_is_loop_control"] is False
        assert update["_has_control_data"] is True
        assert update["iteration"] == 1

    def test_process_activity_scheduled_nested_approval_iter_suffix_is_not_loop_control(self) -> None:
        """Nested-loop approval IDs strip to the canvas node and are not loop control."""
        self.metadata.activity_definitions_map["approval-node"] = {"id": "approval-node", "type": NodeType.APPROVAL}
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=8,
            activity_id="approval-node_iter_1_iter_0",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[8]
        assert update["activity_id"] == "approval-node"
        assert update["_is_loop_iteration"] is True
        assert update["_is_loop_control"] is False
        assert update["iteration"] == 0
        assert update["temporal_activity_id"] == "approval-node_iter_1_iter_0"
        assert update["loop_iteration_path"] == [1, 0]

    def test_process_activity_scheduled_form_prompt_marks_routing_data_for_sync(self) -> None:
        """Form prompt routing is persisted with the activity's recorded result."""
        self.metadata.activity_definitions_map["prompt"] = {"id": "prompt", "type": NodeType.FORM_PROMPT}
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=9,
            activity_id="prompt_iter_1_iter_0",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[9]
        assert update["activity_id"] == "prompt"
        assert update["_is_loop_iteration"] is True
        assert update["_is_loop_control"] is False
        assert update["_has_control_data"] is True
        assert update["loop_iteration_path"] == [1, 0]

    def test_process_activity_scheduled_loop_type_iter_suffix_is_loop_control(self) -> None:
        """A LOOP-typed node with _iter_N suffix is still classified as loop control."""
        self.metadata.activity_definitions_map["loop-node"] = {"id": "loop-node", "type": NodeType.LOOP}
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=7,
            activity_id="loop-node_iter_2",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[7]
        assert update["activity_id"] == "loop-node"
        assert update["_is_loop_control"] is True
        assert update["iteration"] == 2

    def test_process_activity_scheduled_nested_loop_type_iter_suffix_is_loop_control(self) -> None:
        """A nested LOOP control ID (outer then inner index) is still loop control."""
        self.metadata.activity_definitions_map["inner"] = {"id": "inner", "type": NodeType.LOOP}
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=9,
            activity_id="inner_iter_2_iter_0",
        )

        self.service._process_activity_scheduled(event, self.metadata)

        update = self.metadata.pending_activity_updates[9]
        assert update["activity_id"] == "inner"
        assert update["_is_loop_control"] is True
        assert update["iteration"] == 0

    @pytest.mark.parametrize(
        ("attempt", "expected_retry_count", "expected_status"),
        [
            (1, 0, ActivityStatus.RUNNING),
            (2, 1, ActivityStatus.RETRYING),
            (3, 2, ActivityStatus.RETRYING),
        ],
    )
    def test_process_activity_started(
        self, attempt: int, expected_retry_count: int, expected_status: ActivityStatus
    ) -> None:
        """Test processing ACTIVITY_TASK_STARTED event sets status to RUNNING or RETRYING based on attempt."""
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.PENDING,
            "started_at": None,
            "retry_count": 0,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
            event_id=2,
            scheduled_event_id=1,
            attempt=attempt,
        )

        self.service._process_activity_started(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == expected_status
        assert self.metadata.pending_activity_updates[1]["started_at"] is not None
        assert self.metadata.pending_activity_updates[1]["retry_count"] == expected_retry_count

    @pytest.mark.parametrize(
        "node_type",
        [NodeType.APPROVAL, NodeType.FORM_PROMPT],
    )
    def test_process_activity_started_human_task_is_waiting(self, node_type: NodeType) -> None:
        """Approval and form prompt activities enter WAITING when the task starts."""
        activity_id = "human-task-node"
        self.metadata.activity_definitions_map[activity_id] = {"id": activity_id, "type": node_type}
        self.metadata.pending_activity_updates[1] = {
            "activity_id": activity_id,
            "status": ActivityStatus.PENDING,
            "started_at": None,
            "retry_count": 0,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
            event_id=2,
            scheduled_event_id=1,
            attempt=1,
        )

        self.service._process_activity_started(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.WAITING
        assert self.metadata.pending_activity_updates[1]["started_at"] is not None

    def test_process_activity_started_skips_when_scheduled_update_missing(self) -> None:
        """No-op when STARTED references a scheduled_event_id that was not tracked."""
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
            event_id=2,
            scheduled_event_id=99,
            attempt=1,
        )

        self.service._process_activity_started(event, self.metadata)

        assert 99 not in self.metadata.pending_activity_updates
        assert 99 not in self.metadata.pending_sync_event_ids

    def test_process_activity_started_retry_attempt_records_retry_info(self) -> None:
        """Retries attach truncated reason and failure type from the last failure."""
        long_reason = "x" * (RETRY_REASON_MAX_LENGTH + 10)
        last_failure = Mock()
        last_failure.message = long_reason
        last_failure.cause = Mock()
        last_failure.cause.application_failure_info = Mock(type="UpstreamFailure")
        last_failure.application_failure_info = None

        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.PENDING,
            "started_at": None,
            "retry_count": 0,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
            event_id=2,
            scheduled_event_id=1,
            attempt=2,
            last_failure=last_failure,
        )

        self.service._process_activity_started(event, self.metadata)

        retry_info = self.metadata.pending_activity_updates[1]["_retry_info"]
        assert retry_info["retry_count"] == 1
        assert retry_info["error_type"] == "UpstreamFailure"
        assert retry_info["retry_reason"] == ("x" * (RETRY_REASON_MAX_LENGTH - 3)) + "..."

    def test_failure_type_from_last_failure_uses_application_failure_info(self) -> None:
        last_failure = Mock()
        last_failure.cause = None
        last_failure.application_failure_info = Mock(type="DirectAppFailure")

        assert ActivitySyncService._failure_type_from_last_failure(last_failure) == "DirectAppFailure"

    def test_failure_type_from_last_failure_returns_none_without_payload(self) -> None:
        assert ActivitySyncService._failure_type_from_last_failure(None) is None

    def test_truncate_retry_reason_returns_none_for_empty_message(self) -> None:
        assert ActivitySyncService._truncate_retry_reason(None) is None

    def test_truncate_retry_reason_returns_short_messages_unchanged(self) -> None:
        message = "transient network blip"
        assert ActivitySyncService._truncate_retry_reason(message) == message

    def test_failure_type_from_last_failure_returns_none_when_types_missing(self) -> None:
        last_failure = Mock()
        last_failure.cause = Mock()
        last_failure.cause.application_failure_info = None
        last_failure.application_failure_info = None

        assert ActivitySyncService._failure_type_from_last_failure(last_failure) is None

    def test_status_for_activity_task_started_wait_node_is_waiting(self) -> None:
        activity_definitions = {"wait-node": {"type": NodeType.WAIT}}
        status = ActivitySyncService._status_for_activity_task_started("wait-node", activity_definitions, 1)
        assert status == ActivityStatus.WAITING

    @pytest.mark.parametrize(
        ("failure_message", "expected_error"),
        [
            ("Connection timeout", "Connection timeout"),
            (None, None),
        ],
    )
    def test_process_activity_failed(self, failure_message: str | None, expected_error: str | None) -> None:
        """Test processing ACTIVITY_TASK_FAILED event sets status to FAILED."""
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED,
            event_id=3,
            scheduled_event_id=1,
            failure_message=failure_message,
        )

        self.service._process_activity_failed(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.FAILED
        assert self.metadata.pending_activity_updates[1]["completed_at"] is not None
        assert self.metadata.pending_activity_updates[1]["error_details"] == expected_error

    def test_process_activity_failed_for_cancelled_invocation(self) -> None:
        """Invocation cancellation is terminal but should not appear as an activity failure."""
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED,
            event_id=3,
            scheduled_event_id=1,
            failure_message="Invocation cancelled",
            failure_type="InvocationCancelledError",
        )

        self.service._process_activity_failed(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.CANCELLED

    def test_process_activity_failed_for_cancelled_execution_plane_work(self) -> None:
        """Execution Plane cancellation is terminal but should not appear as a failure."""
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }
        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED,
            event_id=3,
            scheduled_event_id=1,
            failure_message="Execution Plane work was cancelled before execution",
            failure_type="ExecutionPlaneWorkCancelled",
        )

        self.service._process_activity_failed(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.CANCELLED

    @pytest.mark.parametrize(
        ("event_type", "expected_status", "expected_error", "failure_message"),
        [
            (EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED, ActivityStatus.COMPLETED, None, None),
            (
                EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT,
                ActivityStatus.FAILED,
                'The step "test-activity" did not finish within',
                "Activity timeout",
            ),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED, ActivityStatus.CANCELLED, "Activity was canceled", None),
        ],
    )
    def test_process_activity_terminal_events(
        self,
        event_type: int,
        expected_status: ActivityStatus,
        expected_error: str | None,
        failure_message: str | None,
    ) -> None:
        """Test processing terminal activity events (completed, timed_out, canceled)."""
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "test-activity",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }

        event = self._create_mock_event(
            event_type,
            event_id=3,
            scheduled_event_id=1,
            failure_message=failure_message,
        )

        # Call the appropriate processor based on event type
        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            self.service._process_activity_completed(event, self.metadata)
        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT:
            self.service._process_activity_timed_out(event, self.metadata)
        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED:
            self.service._process_activity_canceled(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == expected_status
        assert self.metadata.pending_activity_updates[1]["completed_at"] is not None
        if expected_error:
            assert expected_error in self.metadata.pending_activity_updates[1]["error_details"]

    def test_process_activity_completed_sets_completed_for_approval_nodes(self) -> None:
        """Test that approval activities get COMPLETED status on ACTIVITY_TASK_COMPLETED."""
        self.metadata.activity_definitions_map = {
            "approval-node": {"id": "approval-node", "type": "approval", "parameters": {}},
        }
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "approval-node",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED,
            event_id=3,
            scheduled_event_id=1,
        )

        self.service._process_activity_completed(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.COMPLETED
        assert self.metadata.pending_activity_updates[1]["completed_at"] is not None

    def test_process_activity_completed_sets_completed_for_non_approval_nodes(self) -> None:
        """Test that non-approval activities still get COMPLETED status."""
        self.metadata.activity_definitions_map = {
            "script-node": {"id": "script-node", "type": "script_python", "parameters": {}},
        }
        self.metadata.pending_activity_updates[1] = {
            "activity_id": "script-node",
            "status": ActivityStatus.RUNNING,
            "completed_at": None,
            "error_details": None,
        }

        event = self._create_mock_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED,
            event_id=3,
            scheduled_event_id=1,
        )

        self.service._process_activity_completed(event, self.metadata)

        assert self.metadata.pending_activity_updates[1]["status"] == ActivityStatus.COMPLETED
        assert self.metadata.pending_activity_updates[1]["completed_at"] is not None

    def test_process_activity_event_delegates_to_correct_handler(self) -> None:
        """Test _process_activity_event delegates to the correct handler method."""
        test_cases = [
            (EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, "_process_activity_scheduled"),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED, "_process_activity_started"),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED, "_process_activity_completed"),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED, "_process_activity_failed"),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT, "_process_activity_timed_out"),
            (EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED, "_process_activity_canceled"),
        ]

        for event_type, handler_name in test_cases:
            metadata = create_test_metadata()
            event = self._create_mock_event(event_type, event_id=1, scheduled_event_id=1)

            with patch.object(self.service, handler_name) as mock_handler:
                self.service._process_activity_event(event, metadata)
                mock_handler.assert_called_once_with(event, metadata)


# ---------------------------------------------------------------------------
# AAP-87135: User-facing timeout messages must not expose Temporal jargon
# ---------------------------------------------------------------------------


class TestUserFacingTimeoutMessages:
    """Regression tests for AAP-87135: no Temporal jargon in timeout messages."""

    def test_format_timeout_friendly_seconds(self) -> None:
        assert format_timeout_friendly(30) == "30 seconds"
        assert format_timeout_friendly(1) == "1 second"

    def test_format_timeout_friendly_minutes(self) -> None:
        assert format_timeout_friendly(120) == "2 minutes"
        assert format_timeout_friendly(60) == "1 minute"

    def test_format_timeout_friendly_minutes_and_seconds(self) -> None:
        assert format_timeout_friendly(90) == "1 minute 30 seconds"
        assert format_timeout_friendly(121) == "2 minutes 1 second"

    def test_format_timeout_friendly_none(self) -> None:
        assert format_timeout_friendly(None) == "the configured timeout"
        assert format_timeout_friendly(0) == "the configured timeout"

    def test_timeout_message_includes_step_name(self) -> None:
        msg = build_timeout_error_message(
            step_name="Fetch Users",
            is_agentic=False,
            timeout_seconds=300,
        )
        assert '"Fetch Users"' in msg
        assert "5 minutes" in msg

    def test_timeout_message_falls_back_to_activity_id(self) -> None:
        msg = build_timeout_error_message(step_name="fetch_data", is_agentic=False, timeout_seconds=60)
        assert '"fetch_data"' in msg

    def test_timeout_message_no_temporal_jargon(self) -> None:
        msg = build_timeout_error_message(step_name="my_step", is_agentic=False, timeout_seconds=300)
        assert "Temporal" not in msg
        assert "StartToClose" not in msg
        assert "start_to_close" not in msg

    def test_agentic_node_gets_ai_agent_label(self) -> None:
        msg = build_timeout_error_message(
            step_name="Analyze Code",
            is_agentic=True,
            timeout_seconds=600,
        )
        assert 'The AI Agent step "Analyze Code"' in msg
        assert "simplify the prompt" in msg
        assert "agent may still be running" in msg

    def test_non_agentic_node_gets_generic_label(self) -> None:
        msg = build_timeout_error_message(
            step_name="Fetch Data",
            is_agentic=False,
            timeout_seconds=300,
        )
        assert 'The step "Fetch Data"' in msg
        assert "AI Agent" not in msg

    def test_timeout_message_includes_guidance(self) -> None:
        msg = build_timeout_error_message(step_name="step1", is_agentic=False, timeout_seconds=120)
        assert "Timeout setting" in msg
        assert "Increase the timeout" in msg


class TestHandleEventPostProcessing:
    """Test _handle_event_post_processing sync trigger logic."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"test-activity": 0},
            pending_activity_updates={
                1: {
                    "activity_id": "test-activity",
                    "status": ActivityStatus.RUNNING,
                }
            },
        )
        self.mock_handle = Mock()

    def _create_mock_event(
        self,
        event_type: int,
        event_id: int,
        scheduled_event_id: int | None = None,
    ) -> Mock:
        """Create a mock Temporal history event."""
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        event.event_time = datetime.now(UTC)

        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
            attrs = Mock()
            attrs.activity_id = "test-activity"
            attrs.start_to_close_timeout = None
            event.activity_task_scheduled_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id or 1
            attrs.attempt = 1
            attrs.last_failure = None
            event.activity_task_started_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id or 1
            event.activity_task_completed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id or 1
            attrs.failure = None
            event.activity_task_failed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id or 1
            attrs.failure = None
            event.activity_task_timed_out_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED:
            attrs = Mock()
            attrs.scheduled_event_id = scheduled_event_id or 1
            event.activity_task_canceled_event_attributes = attrs

        return event

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "event_type",
        [
            EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED,
            EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED,
            EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED,
            EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT,
            EventType.EVENT_TYPE_ACTIVITY_TASK_CANCELED,
        ],
    )
    async def test_sync_triggered_for_started_and_terminal_events(self, event_type: int) -> None:
        """Test that STARTED and terminal events trigger database sync."""
        event = self._create_mock_event(event_type, event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            result = await self.service._handle_event_post_processing(
                event,
                self.metadata,
                self.mock_handle,
            )

            mock_sync.assert_called_once_with(
                self.metadata,
                self.mock_handle,
            )
            # Verify metadata was updated with event ID
            assert self.metadata.last_processed_event_id == event.event_id
            assert result == event.event_id

    @pytest.mark.asyncio
    async def test_sync_not_triggered_for_scheduled_event(self) -> None:
        """Test that SCHEDULED events do NOT trigger database sync."""
        event = self._create_mock_event(EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            result = await self.service._handle_event_post_processing(
                event,
                self.metadata,
                self.mock_handle,
            )

            mock_sync.assert_not_called()
            assert result is None

    @pytest.mark.asyncio
    @pytest.mark.asyncio
    async def test_no_modulo_based_sync(self) -> None:
        """Test that events at multiples of 10 do NOT automatically trigger sync (modulo check removed)."""
        # Create a non-sync event (SCHEDULED) at event_id 10 (multiple of 10)
        event = self._create_mock_event(EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, event_id=10)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            result = await self.service._handle_event_post_processing(
                event,
                self.metadata,
                self.mock_handle,
            )

            # Should NOT sync just because event_id is 10
            mock_sync.assert_not_called()
            assert result is None

    @pytest.mark.asyncio
    async def test_sync_triggered_for_scheduled_loop_iteration(self) -> None:
        """SCHEDULED events flagged as loop iterations should trigger sync."""
        event = self._create_mock_event(EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, event_id=7)

        self.metadata.pending_activity_updates[7] = {
            "activity_id": "script-1",
            "status": ActivityStatus.PENDING,
            "_is_loop_iteration": True,
        }

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            result = await self.service._handle_event_post_processing(
                event,
                self.metadata,
                self.mock_handle,
            )

            mock_sync.assert_called_once_with(self.metadata, self.mock_handle)
            assert self.metadata.last_processed_event_id == 7
            assert result == 7

    @pytest.mark.asyncio
    async def test_sync_not_triggered_for_scheduled_non_loop_iteration(self) -> None:
        """SCHEDULED events without _is_loop_iteration flag should not trigger sync."""
        event = self._create_mock_event(EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, event_id=7)

        self.metadata.pending_activity_updates[7] = {
            "activity_id": "script-1",
            "status": ActivityStatus.PENDING,
        }

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            result = await self.service._handle_event_post_processing(
                event,
                self.metadata,
                self.mock_handle,
            )

            mock_sync.assert_not_called()
            assert result is None


class TestControlNodeSyncTrigger:
    """Test that control node completions trigger _sync_skipped_nodes."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.mock_handle = Mock()

    def _create_completed_event(self, scheduled_event_id: int = 1, event_id: int = 5) -> Mock:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED
        event.event_id = event_id
        attrs = Mock()
        attrs.scheduled_event_id = scheduled_event_id
        event.activity_task_completed_event_attributes = attrs
        return event

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "node_type",
        [NodeType.CONDITION, NodeType.APPROVAL, NodeType.FORM_PROMPT, NodeType.CONVERGE, NodeType.SWITCH],
    )
    async def test_sync_skipped_after_control_node_completes(self, node_type: str) -> None:
        """Completing a branching control node syncs skipped nodes mid-run."""
        metadata = create_test_metadata(
            activity_definitions_map={"ctrl_node": {"type": node_type}},
            pending_activity_updates={1: {"activity_id": "ctrl_node", "status": ActivityStatus.RUNNING}},
        )
        event = self._create_completed_event()

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock) as mock_skipped,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_skipped.assert_called_once_with(metadata, self.mock_handle)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "node_type",
        [NodeType.CONDITION, NodeType.APPROVAL, NodeType.CONVERGE],
    )
    async def test_sync_detached_not_called_on_control_node_completion(self, node_type: str) -> None:
        """Completing a control node does NOT sync detached nodes mid-workflow.

        _sync_detached_nodes only runs at workflow terminal events so that the
        detached activity's real COMPLETED/FAILED result can still land before
        CANCELLED is written by the workflow-end safety-net call.
        """
        metadata = create_test_metadata(
            activity_definitions_map={"ctrl_node": {"type": node_type}},
            pending_activity_updates={1: {"activity_id": "ctrl_node", "status": ActivityStatus.RUNNING}},
        )
        event = self._create_completed_event()

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock) as mock_detached,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_detached.assert_not_called()

    @staticmethod
    def _create_terminal_event(event_type: int, scheduled_event_id: int = 1, event_id: int = 5) -> Mock:
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        attrs = Mock()
        attrs.scheduled_event_id = scheduled_event_id
        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED:
            event.activity_task_failed_event_attributes = attrs
        else:
            event.activity_task_timed_out_event_attributes = attrs
        return event

    @pytest.mark.asyncio
    @pytest.mark.parametrize("node_type", [NodeType.APPROVAL, NodeType.FORM_PROMPT])
    @pytest.mark.parametrize(
        "event_type",
        [EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED, EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT],
    )
    async def test_sync_skipped_after_fallback_node_fails(self, node_type: str, event_type: int) -> None:
        """A failed or timed-out approval or form prompt syncs skipped nodes.

        Without continue_on_failure its downstream nodes are skipped, and a
        non-timeout failure with continue_on_failure routes to the fallback port
        in the same workflow task.
        """
        metadata = create_test_metadata(
            activity_definitions_map={"ctrl_node": {"type": node_type}},
            pending_activity_updates={1: {"activity_id": "ctrl_node", "status": ActivityStatus.RUNNING}},
        )
        event = self._create_terminal_event(event_type)

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock) as mock_skipped,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_skipped.assert_called_once_with(metadata, self.mock_handle)

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "node_type",
        [NodeType.CONDITION, NodeType.SWITCH, NodeType.SCRIPT_PYTHON, NodeType.SCRIPT_BASH],
    )
    async def test_no_sync_skipped_when_other_node_fails(self, node_type: str) -> None:
        """Only approval and form prompt failures route to a fallback port."""
        metadata = create_test_metadata(
            activity_definitions_map={"node": {"type": node_type}},
            pending_activity_updates={1: {"activity_id": "node", "status": ActivityStatus.RUNNING}},
        )
        event = self._create_terminal_event(EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED)

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock) as mock_skipped,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_skipped.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "expiry_activity_id",
        ["__internal__expire_approval_approval_1", "__internal__expire_form_prompt_form_1"],
    )
    @pytest.mark.parametrize(
        "event_type",
        [
            EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED,
            EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED,
            EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT,
        ],
    )
    async def test_sync_skipped_after_timeout_expiry_finishes(self, expiry_activity_id: str, event_type: int) -> None:
        """A timed-out node routes to fallback only after its expiry activity finishes.

        The workflow awaits the expiry activity before routing, so the skipped
        branch is queried when that activity ends, however it ends.
        """
        metadata = create_test_metadata()
        scheduled = Mock()
        scheduled.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        scheduled.event_id = 10
        scheduled.activity_task_scheduled_event_attributes.activity_id = expiry_activity_id
        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
            await self.service._handle_event_post_processing(scheduled, metadata, self.mock_handle)

        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            event = self._create_completed_event(scheduled_event_id=10, event_id=12)
        else:
            event = self._create_terminal_event(event_type, scheduled_event_id=10, event_id=12)

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock) as mock_skipped,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_skipped.assert_called_once_with(metadata, self.mock_handle)
        assert metadata.scheduled_timeout_expiry_event_ids == set()

    @pytest.mark.asyncio
    async def test_track_scheduled_timeout_expiry_ignores_other_activities(self) -> None:
        """Only timeout-expiry activities are tracked, not the batch end-of-run expiries."""
        metadata = create_test_metadata()
        for event_id, activity_id in enumerate(
            ["__internal__expire_remaining_approvals", "__internal__expire_remaining_form_prompts", "form_1"],
            start=1,
        ):
            scheduled = Mock()
            scheduled.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
            scheduled.event_id = event_id
            scheduled.activity_task_scheduled_event_attributes.activity_id = activity_id
            with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
                await self.service._handle_event_post_processing(scheduled, metadata, self.mock_handle)

        assert metadata.scheduled_timeout_expiry_event_ids == set()

    @pytest.mark.asyncio
    async def test_no_sync_skipped_for_script_node(self) -> None:
        """Completing a non-control node (script) does NOT sync skipped nodes."""
        metadata = create_test_metadata(
            activity_definitions_map={"script_node": {"type": NodeType.SCRIPT_PYTHON}},
            pending_activity_updates={1: {"activity_id": "script_node", "status": ActivityStatus.RUNNING}},
        )
        event = self._create_completed_event()

        with (
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock) as mock_skipped,
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock) as mock_detached,
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            await self.service._handle_event_post_processing(event, metadata, self.mock_handle)
            mock_skipped.assert_not_called()
            mock_detached.assert_not_called()


class TestWorkflowEventExtraction:
    """Test workflow completion event extraction."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())

    def _create_workflow_event(
        self,
        event_type: int,
        event_id: int = 100,
        failure_message: str | None = None,
    ) -> Mock:
        """Create a mock workflow completion event."""
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        event.event_time = datetime(2025, 1, 20, 12, 0, 0, tzinfo=UTC)

        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED:
            attrs = Mock()
            event.workflow_execution_started_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            attrs = Mock()
            event.workflow_execution_completed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            attrs = Mock()
            attrs.failure = Mock(message=failure_message) if failure_message else None
            event.workflow_execution_failed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED:
            attrs = Mock()
            event.workflow_execution_canceled_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT:
            attrs = Mock()
            attrs.failure = Mock(message=failure_message) if failure_message else None
            event.workflow_execution_timed_out_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED:
            attrs = Mock()
            event.workflow_execution_terminated_event_attributes = attrs

        return event

    @pytest.mark.parametrize(
        ("event_type", "expected_status", "expected_error"),
        [
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, "completed", None),
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED, "failed", None),
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED, "cancelled", None),
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT, "failed", "Workflow execution timed out"),
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED, "cancelled", "Workflow was forcibly terminated"),
        ],
    )
    def test_extract_execution_status_from_event(
        self, event_type: int, expected_status: str, expected_error: str | None
    ) -> None:
        """Test extracting execution status from workflow completion events."""
        event = self._create_workflow_event(event_type)

        status, completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status.value == expected_status
        assert completed_at == datetime(2025, 1, 20, 12, 0, 0, tzinfo=UTC)
        assert error_details == expected_error

    def test_extract_execution_status_with_failure_message(self) -> None:
        """Test extracting status from FAILED event includes error message."""
        from syntara.workflows.models.execution import ExecutionStatus

        event = self._create_workflow_event(
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED, failure_message="Database connection failed"
        )

        status, _completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status == ExecutionStatus.FAILED
        assert error_details == "Database connection failed"

    def test_extract_execution_status_with_timeout_uses_default_message(self) -> None:
        """Test extracting status from TIMED_OUT event uses default message (not custom)."""
        from syntara.workflows.models.execution import ExecutionStatus

        event = self._create_workflow_event(
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT, failure_message="Workflow exceeded 5 minute timeout"
        )

        status, _completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status == ExecutionStatus.FAILED
        # Implementation uses default message, not custom failure message
        assert error_details == "Workflow execution timed out"

    def test_extract_execution_status_raises_on_invalid_event(self) -> None:
        """Test extraction raises SafeValueError for non-completion events."""
        # Use an activity event instead of a workflow event
        event = self._create_workflow_event(EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED)

        with pytest.raises(SafeValueError, match="is not a workflow completion event"):
            self.service._extract_execution_status_from_event(event)

    def test_extract_execution_status_completed_with_errors_from_result_payload(self) -> None:
        """COMPLETED event with inner status 'completed_with_errors' maps to COMPLETED_WITH_ERRORS."""
        import json

        from syntara.workflows.models.execution import ExecutionStatus

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED)
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "completed_with_errors",
                "execution_id": "exec-1",
                "failed_activities": {"node_2": "Script exited with code 1"},
            }
        ).encode()
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]

        status, _completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status == ExecutionStatus.COMPLETED_WITH_ERRORS
        assert error_details is not None
        assert "node_2" in error_details

    def test_extract_execution_status_completed_with_inner_failed_status(self) -> None:
        """COMPLETED event with inner status 'failed' maps to FAILED (existing behaviour preserved)."""
        import json

        from syntara.workflows.models.execution import ExecutionStatus

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED)
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "failed",
                "execution_id": "exec-1",
                "failed_activities": {"node_2": "Unhandled error"},
            }
        ).encode()
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]

        status, _completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status == ExecutionStatus.FAILED
        assert error_details is not None

    def test_extract_execution_status_cancelled_from_result_payload(self) -> None:
        """COMPLETED event with inner status 'cancelled' maps to CANCELLED."""
        import json

        from syntara.workflows.models.execution import ExecutionStatus

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED)
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "cancelled",
                "execution_id": "exec-1",
                "failed_activities": {},
            }
        ).encode()
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]

        status, _completed_at, error_details = self.service._extract_execution_status_from_event(event)

        assert status == ExecutionStatus.CANCELLED
        assert error_details is None


class TestExecutionStatusUpdates:
    """Test execution status updates during monitoring."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)
        self.execution_id = uuid4()

    def _create_mock_execution(
        self,
        execution_id: UUID,
        status: str = "PENDING",
        created_at: datetime | None = None,
    ) -> Mock:
        """Create a mock Execution object."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = Mock(spec=Execution)
        execution.id = execution_id
        execution.status = ExecutionStatus[status]
        execution.temporal_workflow_id = f"exec-{execution_id}"
        execution.created_at = created_at or datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)
        execution.updated_at = execution.created_at
        execution.completed_at = None
        execution.error_details = None
        execution.activities = []
        return execution

    def _create_workflow_event(
        self,
        event_type: int,
        event_id: int = 1,
        event_time: datetime | None = None,
        failure_message: str | None = None,
    ) -> Mock:
        """Create a mock workflow event."""
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        event.event_time = event_time or datetime(2025, 1, 20, 12, 0, 0, tzinfo=UTC)

        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED:
            attrs = Mock()
            attrs.workflow_run_timeout = None
            event.workflow_execution_started_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            attrs = Mock()
            attrs.failure = Mock(message=failure_message) if failure_message else None
            event.workflow_execution_failed_event_attributes = attrs

        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            attrs = Mock()
            event.workflow_execution_completed_event_attributes = attrs

        return event

    @pytest.mark.asyncio
    async def test_update_execution_to_running_from_pending(self) -> None:
        """Test updating execution status from PENDING to RUNNING."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="PENDING")
        parent_execution_id = uuid4()
        execution.execution_metadata = {"parent_execution_id": str(parent_execution_id)}

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED, event_id=5)

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_to_running(metadata, event)

        # Verify status changed to RUNNING
        assert execution.status == ExecutionStatus.RUNNING
        assert execution.last_processed_event_id == 5
        assert execution.execution_metadata["workflow_started_at"] == event.event_time.isoformat()
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_update_execution_to_running_skips_if_already_running(self) -> None:
        """Test updating to RUNNING is idempotent (service restart scenario)."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="RUNNING")
        original_status = execution.status

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED)

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_to_running(metadata, event)

        # Verify status unchanged (idempotent)
        assert execution.status == original_status
        assert execution.status == ExecutionStatus.RUNNING
        # Commit should not be called since no changes
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_update_execution_to_running_skips_if_terminal_state(self) -> None:
        """Test updating to RUNNING skips if execution already in terminal state."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="COMPLETED")
        original_status = execution.status

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED)

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_to_running(metadata, event)

        # Verify status unchanged
        assert execution.status == original_status
        assert execution.status == ExecutionStatus.COMPLETED
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_update_execution_status_on_completion(self) -> None:
        """Test updating execution status to COMPLETED when workflow completes."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="RUNNING")

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event_time = datetime(2025, 1, 20, 12, 30, 0, tzinfo=UTC)
        event = self._create_workflow_event(
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=100, event_time=event_time
        )

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_status_from_event(metadata, event)

        # Verify status changed to COMPLETED
        assert execution.status == ExecutionStatus.COMPLETED
        assert execution.completed_at == event_time
        assert execution.last_processed_event_id == 100
        assert execution.error_details is None
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_update_execution_status_on_failure_with_error(self) -> None:
        """Test updating execution status to FAILED with error message."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="RUNNING")

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event = self._create_workflow_event(
            EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
            event_id=100,
            failure_message="Database connection timeout",
        )

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_status_from_event(metadata, event)

        # Verify status changed to FAILED with error
        assert execution.status == ExecutionStatus.FAILED
        assert execution.completed_at is not None
        assert execution.error_details == "Database connection timeout"
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_update_execution_status_skips_if_already_terminal(self) -> None:
        """Test updating status is idempotent (service restart after completion)."""
        from syntara.workflows.models.execution import ExecutionStatus

        execution = self._create_mock_execution(self.execution_id, status="COMPLETED")
        execution.completed_at = datetime(2025, 1, 20, 12, 0, 0, tzinfo=UTC)
        original_status = execution.status
        original_completed_at = execution.completed_at

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED)

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_status_from_event(metadata, event)

        # Verify execution not modified (idempotent)
        assert execution.status == original_status
        assert execution.status == ExecutionStatus.COMPLETED
        assert execution.completed_at == original_completed_at
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_update_execution_status_adjusts_timestamp_if_before_created_at(self) -> None:
        """Test completion timestamp is adjusted if before created_at (database constraint)."""
        from syntara.workflows.models.execution import ExecutionStatus

        created_at = datetime(2025, 1, 20, 12, 0, 0, tzinfo=UTC)
        execution = self._create_mock_execution(self.execution_id, status="RUNNING", created_at=created_at)

        # Mock session
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session

        # Completion time before creation time (edge case)
        event_time = datetime(2025, 1, 20, 11, 0, 0, tzinfo=UTC)
        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_time=event_time)

        # Create metadata
        metadata = create_test_metadata(execution_id=self.execution_id)

        # Execute
        await self.service._update_execution_status_from_event(metadata, event)

        # Verify completed_at was adjusted to be after created_at
        assert execution.status == ExecutionStatus.COMPLETED
        assert execution.completed_at > created_at
        # Should be created_at + 1 microsecond
        assert execution.completed_at == created_at + datetime.resolution
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_update_execution_status_from_event_reraises_db_error(self) -> None:
        """DB errors during terminal-event processing must propagate so the retry loop can handle them."""
        from sqlalchemy.exc import TimeoutError as SATimeoutError

        metadata = create_test_metadata(execution_id=self.execution_id)
        event = self._create_workflow_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=99)
        # Patch completed event attrs so _extract_execution_status_from_event works
        attrs = Mock()
        attrs.result = None
        event.workflow_execution_completed_event_attributes = attrs

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=SATimeoutError("QueuePool limit reached"))
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session

        with pytest.raises(SATimeoutError):
            await self.service._update_execution_status_from_event(metadata, event)


class TestAgenticActivityFinalizationOnWorkflowCompletion:
    """Test that RUNNING agentic activities are finalized when the workflow completes."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        from syntara.workflows.models.execution import ExecutionStatus

        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)
        self.execution_id = uuid4()
        self.ExecutionStatus = ExecutionStatus

    def _create_mock_execution(self, status: str = "RUNNING", activities: list[Mock] | None = None) -> Mock:
        execution = Mock(spec=Execution)
        execution.id = self.execution_id
        execution.status = self.ExecutionStatus[status]
        execution.temporal_workflow_id = f"exec-{self.execution_id}"
        execution.created_at = datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)
        execution.updated_at = execution.created_at
        execution.completed_at = None
        execution.error_details = None
        execution.activities = activities or []
        return execution

    def _create_mock_activity(self, status: ActivityStatus, executor: str = "agentic") -> Mock:
        # NOTE: Accepts strings for node_type in tests for backward compatibility.
        # Production code uses NodeType enum. Tracked for migration in ANSTRAT-1845.
        act = Mock()
        act.id = uuid4()
        act.activity_name = "test-activity"
        act.temporal_activity_id = "test-activity"
        act.status = status
        act.completed_at = None
        act.error_details = None
        act.output_data = None
        act.node_type = executor
        return act

    def _create_workflow_event(self, event_type: int, failure_message: str | None = None) -> Mock:
        event = Mock()
        event.event_type = event_type
        event.event_id = 100
        event.event_time = datetime(2025, 1, 20, 12, 30, 0, tzinfo=UTC)

        if event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED:
            attrs = Mock()
            attrs.result = Mock(payloads=[])
            event.workflow_execution_completed_event_attributes = attrs
        elif event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            attrs = Mock()
            attrs.failure = Mock(message=failure_message) if failure_message else None
            event.workflow_execution_failed_event_attributes = attrs

        return event

    def _mock_session(self, execution: Mock) -> Mock:
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session
        return mock_session

    @staticmethod
    def _mock_handle(output_data: dict[str, object] | None = None) -> Mock:
        """Create a mock workflow handle that returns output_data for queries."""
        handle = AsyncMock()
        handle.query = AsyncMock(return_value=output_data)
        return handle


class TestIsAgenticActivity:
    """Test _is_agentic_activity with v1 and v2 formats."""

    @pytest.mark.parametrize(
        ("activity_def", "expected"),
        [
            ({"type": "agentic"}, True),
            ({"type": "script_python"}, False),
            ({"type": "aap_job_template"}, False),
            ({}, False),
        ],
        ids=["agentic", "script", "aap", "empty"],
    )
    def test_is_agentic_activity(self, activity_def: dict[str, object], expected: bool) -> None:  # noqa: FBT001
        """Test agentic detection for activity definitions."""
        assert ActivitySyncService._is_agentic_activity(activity_def) == expected


class TestExtractTriggerActivityType:
    """Test _extract_trigger_activity_type static method."""

    @pytest.mark.parametrize(
        ("activity_definitions_map", "expected"),
        [
            ({"trigger-1": {"type": "manual_trigger"}}, "manual_trigger"),
            ({"trigger-1": {"type": "scheduled_trigger"}}, "scheduled_trigger"),
            ({"trigger-1": {"type": "webhook_trigger"}}, "webhook_trigger"),
            ({"trigger-1": {"type": "eda_trigger"}}, "eda_trigger"),
            ({"trigger-1": {"type": "form_trigger"}}, ActivityName.FORM_TRIGGER),
            (
                {
                    "node-1": {"type": "script_python"},
                    "trigger-1": {"type": "manual_trigger"},
                    "node-2": {"type": "condition"},
                },
                "manual_trigger",
            ),
            ({"node-1": {"type": "script_python"}, "node-2": {"type": "agentic"}}, None),
            ({}, None),
            ({"node-1": {"type": 123}}, None),
            ({"node-1": {"name": "test"}}, None),
            ({"node-1": {}}, None),
            ({"trigger-1": {"type": "unknown_trigger"}}, None),
        ],
        ids=[
            "manual_trigger",
            "scheduled_trigger",
            "webhook_trigger",
            "eda_trigger",
            "form_trigger",
            "mixed_nodes_with_trigger",
            "no_trigger_nodes",
            "empty_map",
            "non_string_type",
            "missing_type_key",
            "empty_definition",
            "unknown_trigger_type_not_matched",
        ],
    )
    def test_extract_trigger_activity_type(
        self, activity_definitions_map: dict[str, dict[str, Any]], expected: ActivityName | None
    ) -> None:
        """Test trigger type extraction from various activity definition maps."""
        assert ActivitySyncService._extract_trigger_activity_type(activity_definitions_map) == expected


class TestActivitySyncTerminalCleanup:
    """Test terminal activity cleanup logic in _sync_activities_to_db."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.execution_id = uuid4()
        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)

    def _create_mock_activity_execution(
        self,
        activity_name: str = "approval-node",
        status: ActivityStatus = ActivityStatus.PENDING,
    ) -> Mock:
        """Create a mock ActivityExecution database record."""
        activity = Mock()
        activity.activity_name = activity_name
        activity.status = status
        activity.started_at = None
        activity.completed_at = None
        activity.error_details = None
        activity.retry_count = 0
        activity.input_data = {}
        activity.output_data = None
        activity.updated_at = None
        return activity

    def _mock_session_with_activities(self, activities: list[Mock]) -> Mock:
        """Create a mock session that returns the given activities and a mock execution."""
        from syntara.workflows.models.execution import Execution

        # Mock for the activity query
        mock_activity_result = Mock()
        mock_activity_result.all.return_value = activities

        # Mock for the execution query (used to update last_processed_event_id)
        mock_execution = Mock(spec=Execution)
        mock_execution.id = self.execution_id
        mock_execution.last_processed_event_id = 0
        mock_execution_result = Mock()
        mock_execution_result.one_or_none.return_value = mock_execution

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=[mock_activity_result, mock_execution_result])
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session
        return mock_session

    def _create_mock_handle(
        self,
        input_data: dict[str, Any] | None = None,
        output_data: dict[str, Any] | None = None,
    ) -> AsyncMock:
        """Create a mock workflow handle that returns given data for queries and updates."""
        handle = AsyncMock()

        async def mock_query(query_name: str, activity_id: str) -> dict[str, object] | None:
            if query_name == "get_activity_input":
                return input_data or {}
            if query_name == "get_activity_output":
                return output_data
            # Any other query is the replayed-state read, which has nothing to
            # restore on a run that is not retrying.
            return None

        handle.query = AsyncMock(side_effect=mock_query)

        async def mock_update(update_name: str, activity_id: str) -> dict[str, object] | None:
            if update_name == "get_activity_output_when_ready":
                return output_data
            return None

        handle.execute_update = AsyncMock(side_effect=mock_update)
        return handle

    @pytest.mark.asyncio
    async def test_completed_activity_cleared_from_pending(self) -> None:
        """A completed activity with output_data is cleared from pending_activity_updates."""
        activity = self._create_mock_activity_execution(activity_name="script-node")
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(output_data={"stdout": "hello", "exit_code": 0})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"script-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "script-node",
                    "activity_name": "script-node",
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        # Should be cleared from pending (terminal + has output)
        assert 10 not in metadata.pending_activity_updates

    @pytest.mark.asyncio
    async def test_non_completed_activity_stays_in_pending(self) -> None:
        """Activities in non-terminal states (RUNNING, FAILED) remain in pending_activity_updates."""
        activity = self._create_mock_activity_execution(activity_name="running-node")
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(output_data=None)

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"running-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "running-node",
                    "activity_name": "running-node",
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        # RUNNING activity should remain in pending (not terminal)
        assert 10 in metadata.pending_activity_updates

    @pytest.mark.asyncio
    async def test_waiting_approval_stays_waiting_when_no_output(self) -> None:
        """WAITING approval activity remains WAITING when output_data is still None."""
        activity = self._create_mock_activity_execution(
            activity_name="approval-node",
            status=ActivityStatus.WAITING,
        )
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(output_data=None)

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"approval-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "approval-node",
                    "activity_name": "approval-node",
                    "status": ActivityStatus.WAITING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.WAITING
        assert activity.completed_at is None

    @pytest.mark.asyncio
    async def test_running_agentic_stays_running_when_no_output(self) -> None:
        """RUNNING agentic activity remains RUNNING when output_data is still None."""
        activity = self._create_mock_activity_execution(
            activity_name="agent-node",
            status=ActivityStatus.RUNNING,
        )
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(output_data=None)

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"agent-node": 0},
            activity_definitions_map={
                "agent-node": {"type": "agentic"},
            },
            pending_activity_updates={
                10: {
                    "activity_id": "agent-node",
                    "activity_name": "agent-node",
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.RUNNING
        assert activity.completed_at is None


class TestLoopIterationSync:
    """Test loop iteration handling in _sync_activities_to_db."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.execution_id = uuid4()
        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)

    def _create_mock_activity_execution(
        self,
        activity_name: str = "loop-node",
        status: ActivityStatus = ActivityStatus.PENDING,
    ) -> Mock:
        """Create a mock ActivityExecution database record."""
        activity = Mock()
        activity.activity_name = activity_name
        activity.status = status
        activity.started_at = None
        activity.completed_at = None
        activity.error_details = None
        activity.retry_count = 0
        activity.input_data = {}
        activity.output_data = None
        activity.updated_at = None
        activity.iteration = None
        activity.node_type = NodeType.SCRIPT_PYTHON
        return activity

    def _mock_session_with_activities(self, activities: list[Mock]) -> Mock:
        """Create a mock session that returns the given activities and a mock execution."""
        mock_activity_result = Mock()
        mock_activity_result.all.return_value = activities

        mock_execution = Mock(spec=Execution)
        mock_execution.id = self.execution_id
        mock_execution.last_processed_event_id = 0
        mock_execution_result = Mock()
        mock_execution_result.one_or_none.return_value = mock_execution

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=[mock_activity_result, mock_execution_result])
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session
        return mock_session

    def _create_mock_handle(
        self,
        input_data: dict[str, Any] | None = None,
        output_data: dict[str, Any] | None = None,
    ) -> AsyncMock:
        """Create a mock workflow handle that returns given data for queries and updates."""
        handle = AsyncMock()

        async def mock_query(query_name: str, activity_id: str) -> dict[str, object] | None:
            if query_name == "get_activity_input":
                return input_data or {}
            if query_name == "get_activity_output":
                return output_data
            return None

        handle.query = AsyncMock(side_effect=mock_query)

        async def mock_update(update_name: str, activity_id: str) -> dict[str, object] | None:
            if update_name == "get_activity_output_when_ready":
                return output_data
            return None

        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(side_effect=mock_update)
        return handle

    @pytest.mark.asyncio
    async def test_terminal_status_blocks_non_loop_update(self) -> None:
        """A completed non-loop activity should not be updated by a later event."""
        activity = self._create_mock_activity_execution(activity_name="action-node", status=ActivityStatus.COMPLETED)
        self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(output_data={"result": "done"})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"action-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "action-node",
                    "activity_name": "action-node",
                    "status": ActivityStatus.CANCELLED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_terminal_body_child_creates_per_iteration_record(self) -> None:
        """A completed body child with _is_loop_iteration creates a new per-iteration record."""
        activity = self._create_mock_activity_execution(activity_name="body-node", status=ActivityStatus.COMPLETED)
        mock_session = self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(output_data={"result": "iteration-2"})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"body-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "body-node",
                    "activity_name": "body-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": False,
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        # Original record stays COMPLETED and gets iteration=0
        assert activity.status == ActivityStatus.COMPLETED
        assert activity.iteration == 0

        # A new record was added to the session
        mock_session.add.assert_called_once()
        new_record = mock_session.add.call_args[0][0]
        assert new_record.activity_name == "body-node#iter-1"
        assert new_record.iteration == 1

    @pytest.mark.asyncio
    async def test_loop_control_node_stays_running_between_iterations(self) -> None:
        """A loop control node in terminal status stays RUNNING when iteration_results is absent."""
        activity = self._create_mock_activity_execution(activity_name="loop-node", status=ActivityStatus.PENDING)
        self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(output_data={"iteration_count": 1})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"loop-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "loop-node",
                    "activity_name": "loop-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": True,
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.RUNNING

    @pytest.mark.asyncio
    async def test_loop_control_node_stays_completed_on_final_iteration(self) -> None:
        """A loop control node keeps COMPLETED when iteration_results is present (final iteration)."""
        activity = self._create_mock_activity_execution(activity_name="loop-node", status=ActivityStatus.PENDING)
        self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(
            output_data={"iteration_count": 3, "iteration_results": {"0": {}, "1": {}, "2": {}}}
        )

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"loop-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "loop-node",
                    "activity_name": "loop-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": True,
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_failed_loop_control_node_preserves_failed_status(self) -> None:
        """A FAILED loop control node must not be overridden to RUNNING by a subsequent event."""
        activity = self._create_mock_activity_execution(activity_name="loop-node", status=ActivityStatus.FAILED)
        activity.error_details = "connection timeout"
        self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(output_data={"iteration_count": 1})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"loop-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "loop-node",
                    "activity_name": "loop-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": True,
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.FAILED
        assert activity.error_details == "connection timeout"

    @pytest.mark.asyncio
    async def test_body_node_keeps_real_terminal_status(self) -> None:
        """A loop body node (not control) keeps its real status, not overridden to RUNNING."""
        activity = self._create_mock_activity_execution(activity_name="body-node", status=ActivityStatus.PENDING)
        self._mock_session_with_activities([activity])
        handle = self._create_mock_handle(output_data={"result": "done"})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"body-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "body-node",
                    "activity_name": "body-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": False,
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.status == ActivityStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_commit_failure_restores_all_metadata_fields(self) -> None:
        """All mutable metadata fields must be restored when commit fails."""
        activity = self._create_mock_activity_execution(activity_name="body-node", status=ActivityStatus.COMPLETED)
        mock_session = self._mock_session_with_activities([activity])
        mock_session.commit = AsyncMock(side_effect=RuntimeError("db error"))
        handle = self._create_mock_handle(output_data={"result": "done"})

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"body-node": 0},
            iteration_counters={"body-node": 1},
            next_activity_index=1,
            pending_activity_updates={
                10: {
                    "activity_id": "body-node",
                    "activity_name": "body-node",
                    "_is_loop_iteration": True,
                    "_is_loop_control": False,
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )
        metadata.terminal_activity_ids.add("previously-done")

        saved_counters = dict(metadata.iteration_counters)
        saved_index = metadata.next_activity_index
        saved_map = dict(metadata.activity_index_map)
        saved_terminal = set(metadata.terminal_activity_ids)

        with pytest.raises(RuntimeError, match="db error"):
            await self.service._sync_activities_to_db(metadata, handle)

        assert metadata.iteration_counters == saved_counters
        assert metadata.next_activity_index == saved_index
        assert metadata.activity_index_map == saved_map
        assert metadata.terminal_activity_ids == saved_terminal


class TestCollectTerminalActivitiesTracking:
    """Test that _collect_terminal_activities populates terminal_activity_ids."""

    def test_terminal_activity_ids_populated(self) -> None:
        """Completed activities should be tracked in terminal_activity_ids."""
        metadata = create_test_metadata(
            pending_activity_updates={
                10: {
                    "activity_id": "node-a",
                    "activity_name": "node-a",
                    "status": ActivityStatus.COMPLETED,
                },
                20: {
                    "activity_id": "node-b",
                    "activity_name": "node-b",
                    "status": ActivityStatus.RUNNING,
                },
            },
        )

        ActivitySyncService._collect_terminal_activities(metadata)

        assert "node-a" in metadata.terminal_activity_ids
        assert "node-b" not in metadata.terminal_activity_ids
        assert 10 not in metadata.pending_activity_updates
        assert 20 in metadata.pending_activity_updates

    def test_terminal_activity_ids_accumulates_across_calls(self) -> None:
        """Multiple calls accumulate IDs rather than replacing them."""
        metadata = create_test_metadata(
            pending_activity_updates={
                10: {
                    "activity_id": "node-a",
                    "activity_name": "node-a",
                    "status": ActivityStatus.COMPLETED,
                },
            },
        )
        metadata.terminal_activity_ids.add("previously-completed")

        ActivitySyncService._collect_terminal_activities(metadata)

        assert "previously-completed" in metadata.terminal_activity_ids
        assert "node-a" in metadata.terminal_activity_ids

    def test_stale_cleanup_removes_overridden_loop_control_entries(self) -> None:
        """Loop control entries with _status_overridden should be cleaned up."""
        metadata = create_test_metadata(
            pending_activity_updates={
                10: {
                    "activity_id": "loop-node",
                    "activity_name": "loop-node",
                    "_is_loop_control": True,
                    "_status_overridden": True,
                    "status": ActivityStatus.RUNNING,
                },
            },
        )

        ActivitySyncService._collect_terminal_activities(metadata)

        assert 10 not in metadata.pending_activity_updates

    def test_stale_cleanup_preserves_naturally_running_loop_control(self) -> None:
        """Loop control entries that are naturally RUNNING (not overridden) must be kept."""
        metadata = create_test_metadata(
            pending_activity_updates={
                10: {
                    "activity_id": "loop-node",
                    "activity_name": "loop-node",
                    "_is_loop_control": True,
                    "status": ActivityStatus.RUNNING,
                },
            },
        )

        ActivitySyncService._collect_terminal_activities(metadata)

        assert 10 in metadata.pending_activity_updates

    def test_removed_entries_returned_for_rollback(self) -> None:
        """removed_entries should contain both terminal and stale loop control entries."""
        metadata = create_test_metadata(
            pending_activity_updates={
                10: {
                    "activity_id": "node-a",
                    "activity_name": "node-a",
                    "status": ActivityStatus.COMPLETED,
                },
                20: {
                    "activity_id": "loop-ctl",
                    "activity_name": "loop-ctl",
                    "_is_loop_control": True,
                    "_status_overridden": True,
                    "status": ActivityStatus.RUNNING,
                },
                30: {
                    "activity_id": "node-b",
                    "activity_name": "node-b",
                    "status": ActivityStatus.RUNNING,
                },
            },
        )

        _terminal_ids, _timed_out, removed_entries = ActivitySyncService._collect_terminal_activities(metadata)

        assert 10 in removed_entries
        assert removed_entries[10]["activity_id"] == "node-a"
        assert 20 in removed_entries
        assert removed_entries[20]["activity_id"] == "loop-ctl"
        assert 30 not in removed_entries
        assert 30 in metadata.pending_activity_updates


class TestGetOrCreateIterationRecord:
    """Test _get_or_create_iteration_record static method."""

    def _create_mock_activity(
        self,
        activity_name: str = "body-node",
        status: ActivityStatus = ActivityStatus.COMPLETED,
        iteration: int | None = None,
    ) -> Mock:
        """Create a mock ActivityExecution for iteration record tests."""
        activity = Mock(spec=ActivityExecution)
        activity.activity_name = activity_name
        activity.status = status
        activity.iteration = iteration
        activity.node_type = NodeType.SCRIPT_PYTHON
        return activity

    def test_returns_none_when_original_not_found(self) -> None:
        """Returns (None, False) when the original activity is not in existing_activities."""
        metadata = create_test_metadata(execution_id=uuid4())
        existing_activities: dict[str, ActivityExecution] = {}
        session = Mock()

        result, is_new = ActivitySyncService._get_or_create_iteration_record(
            "missing-node", existing_activities, metadata, session
        )

        assert result is None
        assert is_new is False
        session.add.assert_not_called()

    def test_creates_new_record_when_no_iterations_exist(self) -> None:
        """Creates a new iteration record when only the original exists."""
        metadata = create_test_metadata(execution_id=uuid4(), activity_index_map={"body-node": 0})
        original = self._create_mock_activity()
        existing_activities: dict[str, ActivityExecution] = {"body-node": original}
        session = Mock()

        result, is_new = ActivitySyncService._get_or_create_iteration_record(
            "body-node", existing_activities, metadata, session
        )

        assert is_new is True
        assert result is not None
        assert result.activity_name == "body-node#iter-1"
        assert result.iteration == 1
        assert original.iteration == 0
        session.add.assert_called_once()

    def test_keeps_the_canonical_temporal_id_for_a_new_nested_iteration(self) -> None:
        metadata = create_test_metadata(execution_id=uuid4(), activity_index_map={"body-node": 0})
        original = self._create_mock_activity()
        existing_activities: dict[str, ActivityExecution] = {"body-node": original}
        session = Mock()

        result, is_new = ActivitySyncService._get_or_create_iteration_record(
            "body-node",
            existing_activities,
            metadata,
            session,
            temporal_activity_id="body-node_iter_2_iter_1",
        )

        assert is_new is True
        assert result is not None
        assert result.activity_name == "body-node#iter-1"
        assert result.temporal_activity_id == "body-node_iter_2_iter_1"

    def test_reuses_non_terminal_iteration_record(self) -> None:
        """Returns existing non-terminal iteration record instead of creating a new one."""
        metadata = create_test_metadata(
            execution_id=uuid4(),
            activity_index_map={"body-node": 0, "body-node#iter-1": 1},
            iteration_counters={"body-node": 1},
        )
        original = self._create_mock_activity(iteration=0)
        running_iter = self._create_mock_activity(
            activity_name="body-node#iter-1", status=ActivityStatus.RUNNING, iteration=1
        )
        existing_activities: dict[str, ActivityExecution] = {
            "body-node": original,
            "body-node#iter-1": running_iter,
        }
        session = Mock()

        result, is_new = ActivitySyncService._get_or_create_iteration_record(
            "body-node", existing_activities, metadata, session
        )

        assert is_new is False
        assert result is running_iter
        session.add.assert_not_called()

    def test_creates_new_record_when_latest_iteration_is_terminal(self) -> None:
        """Creates a new record when the latest iteration has reached terminal status."""
        metadata = create_test_metadata(
            execution_id=uuid4(),
            activity_index_map={"body-node": 0, "body-node#iter-1": 1},
            iteration_counters={"body-node": 1},
        )
        original = self._create_mock_activity(iteration=0)
        completed_iter = self._create_mock_activity(
            activity_name="body-node#iter-1", status=ActivityStatus.COMPLETED, iteration=1
        )
        existing_activities: dict[str, ActivityExecution] = {
            "body-node": original,
            "body-node#iter-1": completed_iter,
        }
        session = Mock()

        result, is_new = ActivitySyncService._get_or_create_iteration_record(
            "body-node", existing_activities, metadata, session
        )

        assert is_new is True
        assert result is not None
        assert result.activity_name == "body-node#iter-2"
        assert result.iteration == 2
        session.add.assert_called_once()


class TestExtractFailedActivityErrors:
    """Test _extract_failed_activity_errors static method."""

    def test_with_failed_activities(self) -> None:
        """Test extraction from failed_activities dict."""
        result_data = {"failed_activities": {"node-1": "error A", "node-2": "error B"}}
        result = ActivitySyncService._extract_failed_activity_errors(result_data)
        assert "node-1: error A" in result
        assert "node-2: error B" in result

    def test_empty_failed_activities(self) -> None:
        """Test fallback when failed_activities is empty."""
        result_data: dict[str, object] = {"failed_activities": {}}
        result = ActivitySyncService._extract_failed_activity_errors(result_data)
        assert result == "One or more workflow activities failed"

    def test_no_failed_activities_key(self) -> None:
        """Test fallback when no failed_activities key."""
        result = ActivitySyncService._extract_failed_activity_errors({})
        assert result == "One or more workflow activities failed"


class TestExtractCancelledActivitiesFromEvent:
    """Test _extract_cancelled_activities_from_event static method (P2-2 fallback)."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(
            temporal_client=AsyncMock(),
            session_factory=AsyncMock(),
        )

    def _make_completed_event(self, result_data: dict[str, object]) -> Mock:
        import json

        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        payload = Mock()
        payload.data = json.dumps(result_data).encode()
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        return event

    def test_extracts_cancelled_activities(self) -> None:
        event = self._make_completed_event(
            {"status": "completed_with_errors", "cancelled_activities": {"sub-1": "Sub-workflow cancelled"}}
        )
        result = self.service._extract_cancelled_activities_from_event(event)
        assert result == {"sub-1": "Sub-workflow cancelled"}

    def test_returns_empty_without_cancelled_activities(self) -> None:
        event = self._make_completed_event({"status": "completed", "failed_activities": {}})
        result = self.service._extract_cancelled_activities_from_event(event)
        assert result == {}

    def test_returns_empty_for_non_completed_event(self) -> None:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED
        result = self.service._extract_cancelled_activities_from_event(event)
        assert result == {}


class TestExtractFailedActivitiesFromEvent:
    """Test _extract_failed_activities_from_event static method."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(
            temporal_client=AsyncMock(),
            session_factory=AsyncMock(),
        )

    def _make_completed_event(self, result_data: dict[str, object]) -> Mock:
        import json

        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        payload = Mock()
        payload.data = json.dumps(result_data).encode()
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        return event

    def test_extracts_failed_activities(self) -> None:
        event = self._make_completed_event(
            {
                "status": "failed",
                "failed_activities": {"loop-1": "exceeded max_iterations", "loop-2": "exceeded max_iterations"},
            }
        )
        result = self.service._extract_failed_activities_from_event(event)
        assert result == {"loop-1": "exceeded max_iterations", "loop-2": "exceeded max_iterations"}

    def test_extracts_failed_activity_inputs(self) -> None:
        event = self._make_completed_event(
            {
                "failed_activity_inputs": {
                    "rest-api": {"method": "GET", "credential_id": "[REDACTED]"},
                    "malformed": "not a dict",
                }
            }
        )

        result = self.service._extract_failed_activity_inputs_from_event(event)

        assert result == {"rest-api": {"method": "GET", "credential_id": "[REDACTED]"}}

    def test_extracts_failed_activity_occurrences(self) -> None:
        event = self._make_completed_event(
            {
                "failed_activity_occurrences": {
                    "rest-api": "rest-api_iter_1",
                    "malformed": 1,
                }
            }
        )

        result = self.service._extract_failed_activity_occurrences_from_event(event)

        assert result == {"rest-api": "rest-api_iter_1"}

    def test_returns_empty_for_non_completed_event(self) -> None:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED
        result = self.service._extract_failed_activities_from_event(event)
        assert result == {}

    def test_returns_empty_when_no_failed_activities(self) -> None:
        event = self._make_completed_event({"status": "completed", "failed_activities": {}})
        result = self.service._extract_failed_activities_from_event(event)
        assert result == {}

    def test_returns_empty_when_no_payloads(self) -> None:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        event.workflow_execution_completed_event_attributes.result.payloads = []
        result = self.service._extract_failed_activities_from_event(event)
        assert result == {}

    def test_returns_empty_on_malformed_payload(self) -> None:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        payload = Mock()
        payload.data = b"not valid json"
        event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        result = self.service._extract_failed_activities_from_event(event)
        assert result == {}


class TestSyncNodesToTerminalStatus:
    """Test _sync_nodes_to_terminal_status shared method and its callers.

    Both _sync_skipped_nodes and _sync_failed_nodes delegate to a shared
    method that handles DB updates and WebSocket patch publishing.
    """

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.execution_id = uuid4()
        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)

    def _create_metadata(
        self,
        activity_index_map: dict[str, int] | None = None,
    ) -> ExecutionMonitorMetadata:
        return create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map=activity_index_map or {},
        )

    def _create_mock_activity_execution(
        self,
        activity_name: str,
        status: ActivityStatus = ActivityStatus.PENDING,
    ) -> Mock:
        """Create a mock ActivityExecution database record."""
        activity = Mock()
        activity.activity_name = activity_name
        activity.temporal_activity_id = activity_name
        activity.status = status
        activity.started_at = None
        activity.completed_at = None
        activity.error_details = None
        activity.updated_at = None
        activity.input_data = {}
        return activity

    def _mock_session(
        self,
        activities: list[Mock],
        actually_updated_names: set[str] | None = None,
    ) -> Mock:
        """Create a mock session returning given activities.

        activities: PENDING activities returned by the SELECT (Phase 1).
        actually_updated_names: names returned by the RETURNING clause of the atomic
            UPDATE (Phase 2). Defaults to all activity names, simulating every
            activity being updated successfully.
        """
        mock_result = Mock()
        mock_result.all.return_value = activities
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)

        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session
        return mock_session

    # -- _sync_failed_nodes tests --

    @pytest.mark.asyncio
    async def test_failed_node_marked_as_failed_in_database(self) -> None:
        """Node that failed during expression resolution should be marked FAILED."""
        activity = self._create_mock_activity_execution("node-A")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"node-A": 0})

        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[{"node-A": "Key 'output' not found in namespace path"}, None])

        result = await self.service._sync_failed_nodes(metadata, handle)

        handle.query.assert_has_awaits([call("get_failed_nodes"), call("get_activity_input", "node-A")])
        assert activity.status == ActivityStatus.FAILED
        assert activity.completed_at is not None
        assert activity.error_details == "Key 'output' not found in namespace path"
        assert result == {"node-A": "Key 'output' not found in namespace path"}

    @pytest.mark.asyncio
    async def test_failed_converge_inputs_are_persisted_for_retry_review(self) -> None:
        """Synthetic gate failures persist queried inputs on the activity record."""
        activity = self._create_mock_activity_execution("converge_node")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"converge_node": 0})
        metadata.activity_definitions_map = {"converge_node": {"type": "converge"}}
        converge_inputs = {"strategy": "any", "n_required": 2, "wait_duration": 30}
        handle = AsyncMock()
        handle.query = AsyncMock(
            side_effect=[{"converge_node": "branch failure made the gate impossible"}, converge_inputs]
        )

        result = await self.service._sync_failed_nodes(metadata, handle)

        assert result == {"converge_node": "branch failure made the gate impossible"}
        assert activity.status == ActivityStatus.FAILED
        assert activity.input_data == converge_inputs
        handle.query.assert_any_await("get_activity_input", "converge_node")

    @pytest.mark.asyncio
    async def test_failed_converge_input_query_error_does_not_block_failure_sync(self) -> None:
        """An unavailable input query must not prevent a converge failure from syncing."""
        activity = self._create_mock_activity_execution("converge_node")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"converge_node": 0})
        metadata.activity_definitions_map = {"converge_node": {"type": "converge"}}
        handle = AsyncMock()
        input_query_error = RuntimeError("input query unavailable")
        handle.query = AsyncMock(
            side_effect=[{"converge_node": "branch failure made the gate impossible"}, input_query_error]
        )

        result = await self.service._sync_failed_nodes(metadata, handle)

        assert result == {"converge_node": "branch failure made the gate impossible"}
        assert activity.status == ActivityStatus.FAILED
        assert activity.input_data == {}

    @pytest.mark.asyncio
    async def test_failed_http_node_persists_scrubbed_inputs_before_activity_starts(self) -> None:
        """HTTP nodes failing during credential resolution retain their scrubbed inputs."""
        from syntara.workflow_core.utils.credential_scrubber import REDACTED

        activity = self._create_mock_activity_execution("rest-api")
        activity.output_data = {"previous": "[REDACTED]"}
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})
        metadata.activity_definitions_map = {"rest-api": {"type": "http_request"}}
        resolved_inputs = {
            "method": "GET",
            "url": "https://httpbin.org/anything",
            "credential_id": REDACTED,
        }
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[{"rest-api": "Failed to decrypt credential"}, resolved_inputs])

        await self.service._sync_failed_nodes(metadata, handle)

        assert activity.status == ActivityStatus.FAILED
        assert activity.input_data == resolved_inputs
        assert activity.output_data == {"previous": "[REDACTED]"}
        handle.query.assert_any_await("get_activity_input", "rest-api")

    @pytest.mark.asyncio
    async def test_failed_nodes_of_different_types_persist_available_inputs(self) -> None:
        """Pre-activity failures persist inputs without a node-type-specific exception."""
        approval = self._create_mock_activity_execution("approval")
        script = self._create_mock_activity_execution("script")
        self._mock_session([approval, script])
        metadata = self._create_metadata(activity_index_map={"approval": 0, "script": 1})
        metadata.activity_definitions_map = {
            "approval": {"type": "approval"},
            "script": {"type": "script_python"},
        }
        approval_inputs = {"decision_window": 60}
        script_inputs = {"code": "print('hello')"}
        handle = AsyncMock()
        handle.query = AsyncMock(
            side_effect=[
                {"approval": "approval setup failed", "script": "script setup failed"},
                approval_inputs,
                script_inputs,
            ]
        )

        await self.service._sync_failed_nodes(metadata, handle)

        assert approval.input_data == approval_inputs
        assert script.input_data == script_inputs

    @pytest.mark.asyncio
    async def test_failed_inputs_from_completion_event_persist_when_temporal_query_is_rejected(self) -> None:
        """The completion payload restores inputs when closed workflows reject queries."""
        activity = self._create_mock_activity_execution("rest-api")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow is already closed"))
        fallback_error = {"rest-api": "Failed to decrypt credential"}
        fallback_inputs = {"rest-api": {"method": "GET", "credential_id": "[REDACTED]"}}

        result = await self.service._sync_failed_nodes(
            metadata,
            handle,
            fallback_failed_nodes=fallback_error,
            fallback_input_data=fallback_inputs,
        )

        assert result is None
        assert activity.status == ActivityStatus.FAILED
        assert activity.error_details == "Failed to decrypt credential"
        assert activity.input_data == fallback_inputs["rest-api"]

    @pytest.mark.asyncio
    async def test_missing_failed_loop_occurrence_is_created_from_completion_fallback(self) -> None:
        """Closed-workflow fallback preserves a later loop failure as a separate row."""
        completed = self._create_mock_activity_execution("rest-api", status=ActivityStatus.COMPLETED)
        completed.temporal_activity_id = "rest-api_iter_0"
        completed.node_type = NodeType.HTTP_REQUEST
        completed.iteration = 0
        completed.input_data = {"method": "GET", "url": "https://example.com/item-0"}
        session = self._session_with_result([completed])
        session.add = Mock()
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow is already closed"))
        fallback_error = {"rest-api": "Key 'host' not found"}
        fallback_inputs = {"rest-api": {"method": "GET", "url": "https://example.com/${loop.item.host}"}}

        result = await self.service._sync_failed_nodes(
            metadata,
            handle,
            fallback_failed_nodes=fallback_error,
            fallback_input_data=fallback_inputs,
            fallback_occurrence_ids={"rest-api": "rest-api_iter_1"},
        )

        new_activity = session.add.call_args.args[0]
        assert result is None
        assert completed.status == ActivityStatus.COMPLETED
        assert new_activity.activity_name == "rest-api#iter-1"
        assert new_activity.temporal_activity_id == "rest-api_iter_1"
        assert new_activity.status == ActivityStatus.FAILED
        assert new_activity.error_details == "Key 'host' not found"
        assert new_activity.input_data == fallback_inputs["rest-api"]

    @pytest.mark.asyncio
    async def test_already_failed_row_backfills_empty_inputs_without_changing_status(self) -> None:
        """A Temporal-failed row with empty inputs still receives the completion-payload fallback."""
        activity = self._create_mock_activity_execution("rest-api", status=ActivityStatus.FAILED)
        activity.error_details = "Failed to decrypt credential"
        activity.input_data = {}
        session = self._session_with_result([activity])
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})
        fallback_inputs = {"rest-api": {"method": "GET", "credential_id": "[REDACTED]"}}

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["rest-api"],
            ActivityStatus.FAILED,
            error_map={"rest-api": "expression fallback must not replace Temporal error"},
            input_data_map=fallback_inputs,
        )

        assert activity.status == ActivityStatus.FAILED
        assert activity.error_details == "Failed to decrypt credential"
        assert activity.completed_at is None
        assert activity.input_data == fallback_inputs["rest-api"]
        session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_already_failed_row_keeps_existing_inputs(self) -> None:
        """Backfill must not overwrite inputs Temporal already persisted on a FAILED row."""
        existing_inputs = {"method": "POST", "url": "https://example.com"}
        activity = self._create_mock_activity_execution("rest-api", status=ActivityStatus.FAILED)
        activity.error_details = "HTTP 500"
        activity.input_data = existing_inputs
        session = self._session_with_result([activity])
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["rest-api"],
            ActivityStatus.FAILED,
            error_map={"rest-api": "must not replace Temporal error"},
            input_data_map={"rest-api": {"method": "GET"}},
        )

        assert activity.status == ActivityStatus.FAILED
        assert activity.error_details == "HTTP 500"
        assert activity.input_data == existing_inputs
        session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_completed_row_is_not_backfilled_from_failed_input_map(self) -> None:
        """Completed earlier iterations must keep their own inputs when a later occurrence fails."""
        completed = self._create_mock_activity_execution("rest-api#iter-0", status=ActivityStatus.COMPLETED)
        completed.input_data = {"method": "GET", "url": "https://example.com/item-0"}
        failed = self._create_mock_activity_execution("rest-api#iter-1", status=ActivityStatus.FAILED)
        failed.error_details = "Key 'host' not found"
        failed.input_data = {}
        session = self._session_with_result([completed, failed])
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"rest-api#iter-0": 0, "rest-api#iter-1": 1})
        fallback_inputs = {"rest-api": {"method": "GET", "url": "https://example.com/${loop.item.host}"}}

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["rest-api"],
            ActivityStatus.FAILED,
            error_map={"rest-api": "Key 'host' not found"},
            input_data_map=fallback_inputs,
        )

        assert completed.status == ActivityStatus.COMPLETED
        assert completed.input_data == {"method": "GET", "url": "https://example.com/item-0"}
        assert failed.status == ActivityStatus.FAILED
        assert failed.error_details == "Key 'host' not found"
        assert failed.input_data == fallback_inputs["rest-api"]

    @pytest.mark.asyncio
    async def test_missing_failed_loop_occurrence_creates_row_and_preserves_completed_row(self) -> None:
        """A pre-dispatch loop failure gets its own row without changing an earlier success."""
        completed = self._create_mock_activity_execution("rest-api", status=ActivityStatus.COMPLETED)
        completed.temporal_activity_id = "rest-api_iter_0"
        completed.node_type = NodeType.HTTP_REQUEST
        completed.iteration = 0
        completed.input_data = {"method": "GET", "url": "https://example.com/item-0"}
        session = self._session_with_result([completed])
        session.add = Mock()
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"rest-api": 0})
        fallback_inputs = {"rest-api": {"method": "GET", "url": "https://example.com/${loop.item.host}"}}

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["rest-api"],
            ActivityStatus.FAILED,
            error_map={"rest-api": "Key 'host' not found"},
            input_data_map=fallback_inputs,
            occurrence_id_map={"rest-api": "rest-api_iter_1"},
        )

        new_activity = session.add.call_args.args[0]
        assert completed.status == ActivityStatus.COMPLETED
        assert completed.input_data == {"method": "GET", "url": "https://example.com/item-0"}
        assert new_activity.activity_name == "rest-api#iter-1"
        assert new_activity.temporal_activity_id == "rest-api_iter_1"
        assert new_activity.status == ActivityStatus.FAILED
        assert new_activity.error_details == "Key 'host' not found"
        assert new_activity.input_data == fallback_inputs["rest-api"]
        assert new_activity.iteration == 1
        session.commit.assert_awaited_once()
        self.mock_activity_publisher.publish_activity_patch.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_retry_converge_failure_uses_current_run_timestamp(self) -> None:
        """A converge that fails instead of replaying keeps the retry's timestamp."""
        activity = self._create_mock_activity_execution("converge_1")
        session = self._session_with_result([activity])
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"converge_1": 0})
        metadata.is_retry_from_failure = True

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["converge_1"],
            ActivityStatus.FAILED,
            error_map={"converge_1": "converge gate failed"},
        )

        assert activity.status == ActivityStatus.FAILED
        assert activity.started_at is None
        assert activity.completed_at is not None

    @pytest.mark.asyncio
    async def test_loop_converge_failure_uses_current_run_timestamp(self) -> None:
        """A failed nested converge no longer borrows timestamps from its source row."""
        activity = self._create_mock_activity_execution("converge_1#iter-2#iter-4")
        session = self._session_with_result([activity])
        self.mock_session_factory.side_effect = [self._session_context(session)]
        metadata = self._create_metadata(activity_index_map={"converge_1": 0})
        metadata.is_retry_from_failure = True

        await self.service._sync_nodes_to_terminal_status(
            metadata,
            ["converge_1"],
            ActivityStatus.FAILED,
            error_map={"converge_1": "converge gate failed"},
        )

        assert activity.status == ActivityStatus.FAILED
        assert activity.started_at is None
        assert activity.completed_at is not None

    def _session_context(self, session: Mock) -> Mock:
        context = Mock()
        context.__aenter__ = AsyncMock(return_value=session)
        context.__aexit__ = AsyncMock(return_value=False)
        return context

    @staticmethod
    def _session_with_result(rows: list[Any]) -> Mock:
        result = Mock()
        result.all.return_value = rows
        session = Mock()
        session.exec = AsyncMock(return_value=result)
        session.commit = AsyncMock()
        session.rollback = AsyncMock()
        return session

    @pytest.mark.asyncio
    async def test_multiple_failed_nodes_all_marked(self) -> None:
        """Multiple failed nodes should each get the correct error message."""
        activity_a = self._create_mock_activity_execution("node-A")
        activity_b = self._create_mock_activity_execution("node-B")
        self._mock_session([activity_a, activity_b])
        metadata = self._create_metadata(activity_index_map={"node-A": 0, "node-B": 1})

        handle = AsyncMock()
        handle.query = AsyncMock(
            side_effect=[
                {"node-A": "Key 'output' not found", "node-B": "Namespace 'missing' not found"},
                None,
                None,
            ]
        )

        await self.service._sync_failed_nodes(metadata, handle)

        assert activity_a.status == ActivityStatus.FAILED
        assert activity_a.error_details == "Key 'output' not found"
        assert activity_b.status == ActivityStatus.FAILED
        assert activity_b.error_details == "Namespace 'missing' not found"

    @pytest.mark.asyncio
    async def test_no_failed_nodes_is_noop(self) -> None:
        """When no nodes failed, no database operations should occur."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(return_value={})

        await self.service._sync_failed_nodes(metadata, handle)

        self.mock_session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_failed_sync_skips_already_failed_node(self) -> None:
        """Node already in FAILED status is filtered out by the PENDING WHERE clause.

        The SELECT in Phase 1 filters to status=PENDING, so Temporal-synced FAILED
        activities are never loaded and the atomic UPDATE never runs.
        """
        mock_session = self._mock_session([])  # FAILED activity excluded by WHERE status=PENDING
        metadata = self._create_metadata()

        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[{"node-A": "some error"}, None])

        await self.service._sync_failed_nodes(metadata, handle)

        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_failed_sync_preserves_temporal_error_details(self) -> None:
        """Temporal-synced FAILED activities must not be overwritten by query-based sync.

        In production the SELECT WHERE status=PENDING excludes already-FAILED records.
        This test verifies that when no PENDING activities are found (because Temporal
        already synced them), no UPDATE is executed and no patches are published —
        preserving the rich Temporal error details.
        """
        mock_session = self._mock_session([])  # Temporal-synced FAILED not in PENDING results
        metadata = self._create_metadata()

        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[{"node-A": "Key 'output' not found in namespace path"}, None])

        with patch.object(self.service, "_publish_activity_patches", new_callable=AsyncMock) as mock_publish:
            await self.service._sync_failed_nodes(metadata, handle)

        mock_session.commit.assert_not_awaited()
        mock_publish.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_failed_sync_publishes_websocket_patches(self) -> None:
        """Status changes should be published to WebSocket via activity patches."""
        activity = self._create_mock_activity_execution("node-A")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"node-A": 0})

        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[{"node-A": "expression error"}, None])

        with patch.object(self.service, "_publish_activity_patches", new_callable=AsyncMock) as mock_publish:
            await self.service._sync_failed_nodes(metadata, handle)

            mock_publish.assert_awaited_once()
            call_args = mock_publish.call_args
            assert call_args[0][0] is metadata
            updated = call_args[0][1]
            assert len(updated) == 1
            assert updated[0][0] is activity
            assert updated[0][1]["status"] == ActivityStatus.PENDING

    @pytest.mark.asyncio
    async def test_failed_sync_query_error_does_not_propagate(self) -> None:
        """Errors during failed node sync should be logged, not raised, and return None."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow not reachable"))

        result = await self.service._sync_failed_nodes(metadata, handle)

        assert result is None

    # -- _sync_skipped_nodes tests --

    @pytest.mark.asyncio
    async def test_skipped_node_marked_as_skipped_in_database(self) -> None:
        """Node on non-taken condition branch should be marked SKIPPED."""
        activity = self._create_mock_activity_execution("node-B")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"node-B": 1})

        handle = AsyncMock()
        skipped_return = ["node-B"]
        pre_resolved_return: list[str] = []
        handle.query = AsyncMock(side_effect=[skipped_return, pre_resolved_return])

        await self.service._sync_skipped_nodes(metadata, handle)

        assert handle.query.await_count == 2
        handle.query.assert_any_await("get_skipped_nodes")
        handle.query.assert_any_await("get_pre_resolved_nodes")
        assert activity.status == ActivityStatus.SKIPPED
        assert activity.completed_at is not None
        assert activity.error_details is None

    @pytest.mark.asyncio
    async def test_skipped_sync_publishes_websocket_patches(self) -> None:
        """Skipped nodes should trigger WebSocket activity patches after DB commit."""
        activity = self._create_mock_activity_execution("node-B")
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"node-B": 1})

        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[["node-B"], []])

        with patch.object(self.service, "_publish_activity_patches", new_callable=AsyncMock) as mock_publish:
            await self.service._sync_skipped_nodes(metadata, handle)

            mock_publish.assert_awaited_once()
            call_args = mock_publish.call_args
            assert call_args[0][0] is metadata
            updated = call_args[0][1]
            assert len(updated) == 1
            assert updated[0][0] is activity
            assert updated[0][1]["status"] == ActivityStatus.PENDING

    @pytest.mark.asyncio
    async def test_no_skipped_nodes_is_noop(self) -> None:
        """When no nodes skipped, no database operations should occur."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=[[], []])

        await self.service._sync_skipped_nodes(metadata, handle)

        self.mock_session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_skipped_sync_query_error_does_not_propagate(self) -> None:
        """Errors during skipped node sync should be logged, not raised."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow not reachable"))

        await self.service._sync_skipped_nodes(metadata, handle)

    # -- _sync_detached_nodes tests --

    @pytest.mark.asyncio
    async def test_detached_node_marked_as_cancelled_not_skipped(self) -> None:
        """In-flight node detached by converge ANY strategy should be marked CANCELLED, not SKIPPED."""
        activity = self._create_mock_activity_execution("node-slow", status=ActivityStatus.RUNNING)
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"node-slow": 2})

        handle = AsyncMock()
        handle.query = AsyncMock(return_value=["node-slow"])

        await self.service._sync_detached_nodes(metadata, handle)

        handle.query.assert_awaited_once_with("get_detached_nodes")
        assert activity.status == ActivityStatus.CANCELLED

    @pytest.mark.asyncio
    async def test_detached_sync_noop_when_no_detached_nodes(self) -> None:
        """_sync_detached_nodes is a no-op when the workflow has no detached nodes."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(return_value=[])

        await self.service._sync_detached_nodes(metadata, handle)

        self.mock_session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_detached_sync_query_error_does_not_propagate(self) -> None:
        """Errors during detached node sync should be logged, not raised."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow not reachable"))

        await self.service._sync_detached_nodes(metadata, handle)

    # -- _sync_cancelled_step_nodes tests --

    @pytest.mark.asyncio
    async def test_cancelled_step_node_marked_as_cancelled(self) -> None:
        """A cancelled sub-workflow step is persisted CANCELLED (not FAILED), with its message."""
        activity = self._create_mock_activity_execution("sub-node", status=ActivityStatus.RUNNING)
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"sub-node": 3})

        handle = AsyncMock()
        handle.query = AsyncMock(return_value={"sub-node": "Sub-workflow cancelled"})

        await self.service._sync_cancelled_step_nodes(metadata, handle)

        handle.query.assert_awaited_once_with("get_cancelled_step_nodes")
        assert activity.status == ActivityStatus.CANCELLED
        assert activity.error_details == "Sub-workflow cancelled"

    @pytest.mark.asyncio
    async def test_cancelled_step_sync_does_not_overwrite_terminal_status(self) -> None:
        """An already-terminal row is left untouched (CANCELLED cannot clobber a terminal state)."""
        activity = self._create_mock_activity_execution("sub-node", status=ActivityStatus.COMPLETED)
        self._mock_session([activity])
        metadata = self._create_metadata(activity_index_map={"sub-node": 3})

        handle = AsyncMock()
        handle.query = AsyncMock(return_value={"sub-node": "Sub-workflow cancelled"})

        await self.service._sync_cancelled_step_nodes(metadata, handle)

        assert activity.status == ActivityStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_cancelled_step_sync_noop_when_none(self) -> None:
        """_sync_cancelled_step_nodes is a no-op when the workflow has no cancelled steps."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(return_value={})

        await self.service._sync_cancelled_step_nodes(metadata, handle)

        self.mock_session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_cancelled_step_sync_query_error_does_not_propagate(self) -> None:
        """Errors during cancelled step sync should be logged, not raised."""
        metadata = self._create_metadata()
        handle = AsyncMock()
        handle.query = AsyncMock(side_effect=RuntimeError("workflow not reachable"))

        await self.service._sync_cancelled_step_nodes(metadata, handle)

    # -- _ensure_activity_records_exist tests --

    @pytest.mark.asyncio
    async def test_ensure_activity_records_creates_missing_records(self) -> None:
        """Pre-resolved nodes without existing records get SKIPPED ActivityExecution rows."""
        mock_result = Mock()
        mock_result.all.return_value = []
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.add = Mock()
        mock_session.commit = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session

        node_def = {"id": "node-A", "type": "script_python"}
        metadata = self._create_metadata()
        metadata.activity_definitions_map = {"node-A": node_def}

        await self.service._ensure_activity_records_exist(metadata, ["node-A"], ActivityStatus.SKIPPED)

        mock_session.add.assert_called_once()
        record = mock_session.add.call_args[0][0]
        assert record.activity_name == "node-A"
        assert record.status == ActivityStatus.SKIPPED
        assert record.node_type == node_def.get("type", "internal_activity")
        assert record.temporal_activity_id.startswith("pre-resolved-")
        assert record.started_at is not None
        assert record.completed_at is not None
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_ensure_activity_records_handles_invalid_node_type(self) -> None:
        """Invalid node types fall back to INTERNAL_ACTIVITY instead of crashing."""
        mock_result = Mock()
        mock_result.all.return_value = []
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.add = Mock()
        mock_session.commit = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session

        # Provide an invalid node type that will trigger ValueError
        node_def = {"id": "node-invalid", "type": "not_a_valid_node_type"}
        metadata = self._create_metadata()
        metadata.activity_definitions_map = {"node-invalid": node_def}

        # Should not raise ValueError - should fall back to INTERNAL_ACTIVITY
        await self.service._ensure_activity_records_exist(metadata, ["node-invalid"], ActivityStatus.SKIPPED)

        mock_session.add.assert_called_once()
        record = mock_session.add.call_args[0][0]
        assert record.activity_name == "node-invalid"
        assert record.status == ActivityStatus.SKIPPED
        # Should have fallen back to INTERNAL_ACTIVITY
        assert record.node_type == NodeType.INTERNAL_ACTIVITY
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_ensure_activity_records_skips_existing(self) -> None:
        """Nodes that already have records are not duplicated."""
        mock_result = Mock()
        mock_result.all.return_value = ["node-A"]
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.add = Mock()
        mock_session.commit = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session

        metadata = self._create_metadata()

        await self.service._ensure_activity_records_exist(metadata, ["node-A"], ActivityStatus.SKIPPED)

        mock_session.add.assert_not_called()
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_ensure_activity_records_mixed_existing_and_missing(self) -> None:
        """Only missing nodes get new records when some already exist."""
        mock_result = Mock()
        mock_result.all.return_value = ["node-A"]
        mock_session = Mock()
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.add = Mock()
        mock_session.commit = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.mock_session_factory.return_value = mock_session

        metadata = self._create_metadata()

        await self.service._ensure_activity_records_exist(metadata, ["node-A", "node-B"], ActivityStatus.SKIPPED)

        mock_session.add.assert_called_once()
        record = mock_session.add.call_args[0][0]
        assert record.activity_name == "node-B"
        mock_session.commit.assert_awaited_once()


# ---------------------------------------------------------------------------
# Tests: input_data credential scrubbing before DB persistence (AAP-74431)
# ---------------------------------------------------------------------------


class TestInputDataCredentialScrubbing(TestActivitySyncTerminalCleanup):
    """Verify pre-scrubbed input_data flows through to ActivityExecution (AAP-74431).

    Credential scrubbing happens in the workflow's query handler (get_activity_input)
    before data reaches the sync service. These tests verify the already-scrubbed
    data is persisted correctly.
    """

    @pytest.mark.asyncio
    async def test_scrubbed_credential_fields_persisted(self) -> None:
        """Pre-scrubbed input data from the workflow query should be persisted as-is."""
        from syntara.workflow_core.utils.credential_scrubber import REDACTED

        activity = self._create_mock_activity_execution(activity_name="approval-node")
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(
            input_data={"url": "http://example.com", "bearer_token": REDACTED},
            output_data={"status": "ok"},
        )

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"approval-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "approval-node",
                    "activity_name": "approval-node",
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.input_data["bearer_token"] == REDACTED
        assert activity.input_data["url"] == "http://example.com"

    @pytest.mark.asyncio
    async def test_clean_input_data_preserved(self) -> None:
        """Input data without credential fields should pass through unchanged."""
        activity = self._create_mock_activity_execution(activity_name="approval-node")
        self._mock_session_with_activities([activity])

        handle = self._create_mock_handle(
            input_data={"url": "http://example.com", "method": "GET"},
            output_data={"status": "ok"},
        )

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"approval-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "approval-node",
                    "activity_name": "approval-node",
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.input_data == {"url": "http://example.com", "method": "GET"}


class TestSyntheticActivityStarted:
    """Test synthetic STARTED event processing from describe() probing."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()

    @pytest.mark.asyncio
    async def test_updates_pending_activity_to_running(self) -> None:
        """Test that a synthetic STARTED event transitions PENDING to RUNNING."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_definitions_map={"my-activity": {"type": "script_python"}},
            pending_activity_updates={
                5: {
                    "activity_id": "my-activity",
                    "activity_name": "my-activity",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="my-activity", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
            await self.service._process_synthetic_activity_started(event, metadata, Mock())

        assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.RUNNING
        assert metadata.pending_activity_updates[5]["started_at"] is not None

    @pytest.mark.asyncio
    async def test_updates_approval_activity_to_waiting(self) -> None:
        """Test that a synthetic STARTED event transitions approval nodes to WAITING."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_definitions_map={"approval-node": {"type": "approval"}},
            pending_activity_updates={
                5: {
                    "activity_id": "approval-node",
                    "activity_name": "approval-node",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="approval-node", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
            await self.service._process_synthetic_activity_started(event, metadata, Mock())

        assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.WAITING
        assert metadata.pending_activity_updates[5]["started_at"] is not None

    @pytest.mark.asyncio
    async def test_updates_form_prompt_activity_to_waiting(self) -> None:
        """Synthetic STARTED transitions form prompt nodes to WAITING."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_definitions_map={"form-node": {"type": "form_prompt"}},
            pending_activity_updates={
                5: {
                    "activity_id": "form-node",
                    "activity_name": "form-node",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="form-node", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
            await self.service._process_synthetic_activity_started(event, metadata, Mock())

        assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.WAITING
        assert metadata.pending_activity_updates[5]["started_at"] is not None

    @pytest.mark.asyncio
    async def test_loop_iteration_approval_id_maps_to_waiting(self) -> None:
        """Suffixed Temporal ids still resolve to WAITING via the canvas node type."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_definitions_map={"approval-node": {"type": "approval"}},
            pending_activity_updates={
                5: {
                    "activity_id": "approval-node",
                    "activity_name": "approval-node",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="approval-node_iter_1_iter_0", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock):
            await self.service._process_synthetic_activity_started(event, metadata, Mock())

        assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.WAITING

    @pytest.mark.asyncio
    async def test_skips_if_already_running(self) -> None:
        """Test that synthetic STARTED is a no-op if activity is already RUNNING."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            pending_activity_updates={
                5: {
                    "activity_id": "my-activity",
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="my-activity", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            await self.service._process_synthetic_activity_started(event, metadata, Mock())
            mock_sync.assert_not_called()

    @pytest.mark.asyncio
    async def test_skips_if_already_completed(self) -> None:
        """Test that synthetic STARTED is a no-op if activity is already COMPLETED."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            pending_activity_updates={
                5: {
                    "activity_id": "my-activity",
                    "status": ActivityStatus.COMPLETED,
                },
            },
        )

        event = SyntheticActivityStarted(activity_id="my-activity", scheduled_event_id=5)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            await self.service._process_synthetic_activity_started(event, metadata, Mock())
            mock_sync.assert_not_called()

    @pytest.mark.asyncio
    async def test_skips_if_not_in_pending_updates(self) -> None:
        """Test that synthetic STARTED is a no-op if activity not found in pending updates."""
        metadata = create_test_metadata(execution_id=self.execution_id)
        event = SyntheticActivityStarted(activity_id="unknown", scheduled_event_id=99)

        with patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync:
            await self.service._process_synthetic_activity_started(event, metadata, Mock())
            mock_sync.assert_not_called()


class TestScheduleDescribeProbe:
    """Test _schedule_describe_probe describe() polling logic."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())

    @staticmethod
    def _make_started_pa_with_heartbeat(
        activity_id: str = "my-activity",
        partial_output: dict[str, Any] | None = None,
    ) -> Mock:
        """Create a STARTED pending activity mock with STOP_MONITOR heartbeat."""
        pa = Mock()
        pa.activity_id = activity_id
        pa.state = STARTED_STATE
        payload = Mock()
        payload.data = json.dumps({"stop_monitor": True, "partial_output": partial_output})
        pa.heartbeat_details.payloads = [payload]
        return pa

    @pytest.mark.asyncio
    async def test_pushes_started_then_partial_output(self) -> None:
        """Test that probe pushes SyntheticActivityStarted then SyntheticPartialOutput as separate events."""
        pa = self._make_started_pa_with_heartbeat(partial_output={"job_id": 42})
        mock_desc = Mock()
        mock_desc.raw_description.pending_activities = [pa]
        mock_handle = AsyncMock()
        mock_handle.describe.return_value = mock_desc

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="my-activity",
                scheduled_event_id=5,
            )

        # First event: status → RUNNING
        item1 = await queue.get()
        assert isinstance(item1, SyntheticActivityStarted)
        assert item1.activity_id == "my-activity"
        assert item1.scheduled_event_id == 5

        # Second event: partial output
        item2 = await queue.get()
        assert isinstance(item2, SyntheticPartialOutput)
        assert item2.partial_output == {"job_id": 42}

    @pytest.mark.asyncio
    async def test_matches_pending_activity_by_raw_loop_iteration_id(self) -> None:
        """Probe looks up Temporal's real activity_id, including _iter_N suffixes."""
        pa = self._make_started_pa_with_heartbeat(
            activity_id="approval-node_iter_1",
            partial_output={"approval_id": "apr-1"},
        )
        mock_desc = Mock()
        mock_desc.raw_description.pending_activities = [pa]
        mock_handle = AsyncMock()
        mock_handle.describe.return_value = mock_desc

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="approval-node_iter_1",
                scheduled_event_id=5,
            )

        item1 = await queue.get()
        assert isinstance(item1, SyntheticActivityStarted)
        assert item1.activity_id == "approval-node_iter_1"
        item2 = await queue.get()
        assert isinstance(item2, SyntheticPartialOutput)
        assert item2.partial_output == {"approval_id": "apr-1"}

    @pytest.mark.asyncio
    async def test_stops_when_activity_no_longer_pending(self) -> None:
        """Test that probe pushes event and stops when activity disappears before STARTED."""
        mock_handle = AsyncMock()
        mock_desc = Mock()
        mock_desc.raw_description.pending_activities = []
        mock_handle.describe.return_value = mock_desc

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="my-activity",
                scheduled_event_id=5,
            )

        # Activity disappeared before STARTED — probe pushes a synthetic event
        # so the DB still gets the status transition.
        assert not queue.empty()
        item = await queue.get()
        assert isinstance(item, SyntheticActivityStarted)
        mock_handle.describe.assert_called_once()

    @pytest.mark.asyncio
    async def test_retries_with_backoff_when_still_scheduled(self) -> None:
        """Test that probe retries with backoff when activity is still SCHEDULED."""
        pa_scheduled = Mock()
        pa_scheduled.activity_id = "my-activity"
        pa_scheduled.state = 1  # SCHEDULED

        pa_started = self._make_started_pa_with_heartbeat(partial_output={"job_id": 99})

        desc_scheduled = Mock()
        desc_scheduled.raw_description.pending_activities = [pa_scheduled]

        desc_started = Mock()
        desc_started.raw_description.pending_activities = [pa_started]

        mock_handle = AsyncMock()
        mock_handle.describe.side_effect = [desc_scheduled, desc_scheduled, desc_started]

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="my-activity",
                scheduled_event_id=5,
            )

        assert mock_handle.describe.call_count == 3
        item1 = await queue.get()
        assert isinstance(item1, SyntheticActivityStarted)
        item2 = await queue.get()
        assert isinstance(item2, SyntheticPartialOutput)

    @pytest.mark.asyncio
    async def test_retries_on_exception(self) -> None:
        """Test that probe retries when describe() raises an exception."""
        pa_started = self._make_started_pa_with_heartbeat(partial_output={"job_id": 77})
        desc_started = Mock()
        desc_started.raw_description.pending_activities = [pa_started]

        mock_handle = AsyncMock()
        mock_handle.describe.side_effect = [RuntimeError("connection failed"), desc_started]

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="my-activity",
                scheduled_event_id=5,
            )

        assert mock_handle.describe.call_count == 2
        item1 = await queue.get()
        assert isinstance(item1, SyntheticActivityStarted)
        item2 = await queue.get()
        assert isinstance(item2, SyntheticPartialOutput)

    @pytest.mark.asyncio
    async def test_stops_on_shutdown(self) -> None:
        """Test that probe stops when service is shutting down."""
        self.service._shutdown = True

        mock_handle = AsyncMock()
        queue: asyncio.Queue[Any] = asyncio.Queue()

        await self.service._schedule_describe_probe(
            handle=mock_handle,
            queue=queue,
            activity_id="my-activity",
            scheduled_event_id=5,
        )

        assert queue.empty()
        mock_handle.describe.assert_not_called()

    @pytest.mark.asyncio
    async def test_partial_output_is_scrubbed_at_source(self) -> None:
        """Partial output containing credential fields should be scrubbed before entering the queue."""
        from syntara.workflow_core.utils.credential_scrubber import REDACTED

        pa = self._make_started_pa_with_heartbeat(
            partial_output={"job_id": 42, "bearer_token": "sk-secret-123"},
        )
        mock_desc = Mock()
        mock_desc.raw_description.pending_activities = [pa]
        mock_handle = AsyncMock()
        mock_handle.describe.return_value = mock_desc

        queue: asyncio.Queue[Any] = asyncio.Queue()

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep",
            new_callable=AsyncMock,
        ):
            await self.service._schedule_describe_probe(
                handle=mock_handle,
                queue=queue,
                activity_id="my-activity",
                scheduled_event_id=5,
            )

        _ = await queue.get()  # SyntheticActivityStarted
        item2 = await queue.get()
        assert isinstance(item2, SyntheticPartialOutput)
        assert item2.partial_output["job_id"] == 42
        assert item2.partial_output["bearer_token"] == REDACTED


class TestExtractHeartbeatData:
    """Test _extract_heartbeat_data static method."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())

    def test_returns_decoded_dict_from_valid_payload(self) -> None:
        """Test decoding a valid JSON heartbeat payload."""
        import json

        pa = Mock()
        payload = Mock()
        payload.data = json.dumps({"stop_monitor": True, "partial_output": {"job_id": 42}}).encode()
        pa.heartbeat_details = Mock()
        pa.heartbeat_details.payloads = [payload]

        result = ActivitySyncService._extract_heartbeat_data(pa)

        assert result is not None
        assert result["stop_monitor"] is True
        assert result["partial_output"]["job_id"] == 42

    def test_returns_none_when_no_heartbeat_details(self) -> None:
        """Test returns None when heartbeat_details is None."""
        pa = Mock()
        pa.heartbeat_details = None

        result = ActivitySyncService._extract_heartbeat_data(pa)

        assert result is None

    def test_returns_none_when_no_payloads(self) -> None:
        """Test returns None when heartbeat_details has empty payloads."""
        pa = Mock()
        pa.heartbeat_details = Mock()
        pa.heartbeat_details.payloads = []

        result = ActivitySyncService._extract_heartbeat_data(pa)

        assert result is None

    def test_returns_none_on_malformed_json(self) -> None:
        """Test returns None when payload contains invalid JSON."""
        pa = Mock()
        payload = Mock()
        payload.data = b"not valid json"
        pa.heartbeat_details = Mock()
        pa.heartbeat_details.payloads = [payload]

        result = ActivitySyncService._extract_heartbeat_data(pa)

        assert result is None

    def test_returns_none_when_heartbeat_details_falsy(self) -> None:
        """Test returns None when heartbeat_details is falsy (empty object)."""
        pa = Mock()
        pa.heartbeat_details = Mock()
        pa.heartbeat_details.__bool__ = Mock(return_value=False)
        pa.heartbeat_details.payloads = []

        result = ActivitySyncService._extract_heartbeat_data(pa)

        assert result is None

    def test_returns_none_on_attribute_error(self) -> None:
        """Test returns None when payload data attribute raises AttributeError."""
        pa = Mock()
        payload = Mock()
        payload.data = None  # json.loads(None) will raise TypeError, but we mock it
        pa.heartbeat_details = Mock()
        pa.heartbeat_details.payloads = [payload]

        # When data is None, json.loads will raise TypeError which is not caught,
        # but AttributeError on accessing .data is caught
        pa2 = Mock()
        pa2.heartbeat_details = Mock()
        pa2.heartbeat_details.payloads = [Mock(spec=[])]  # spec=[] means no 'data' attribute

        result = ActivitySyncService._extract_heartbeat_data(pa2)

        assert result is None


class TestHistoryEventProducer:
    """Test _history_event_producer streaming into queue."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())

    @pytest.mark.asyncio
    async def test_uses_page_size_100(self) -> None:
        """fetch_history_events must be called with page_size=100 to cap per-request memory."""
        mock_handle = AsyncMock()
        captured: list[dict[str, int]] = []

        async def mock_fetch(**kwargs: int) -> AsyncIterator[None]:
            captured.append(dict(kwargs))
            return
            yield  # type: ignore[unreachable]

        mock_handle.fetch_history_events = mock_fetch

        queue: asyncio.Queue[Any] = asyncio.Queue()
        await self.service._history_event_producer(mock_handle, queue, uuid4())

        assert captured == [{"page_size": 100, "wait_new_event": True}]

    @pytest.mark.asyncio
    async def test_streams_events_into_queue(self) -> None:
        """Test that history events are pushed into the queue."""
        event1 = Mock()
        event2 = Mock()

        mock_handle = AsyncMock()

        async def mock_fetch(**kwargs: int) -> AsyncIterator[Mock]:
            yield event1
            yield event2

        mock_handle.fetch_history_events = mock_fetch

        queue: asyncio.Queue[Any] = asyncio.Queue()
        await self.service._history_event_producer(mock_handle, queue, uuid4())

        items = []
        while not queue.empty():
            items.append(await queue.get())

        assert items == [event1, event2, None]

    @pytest.mark.asyncio
    async def test_pushes_none_sentinel_on_completion(self) -> None:
        """Test that None sentinel is pushed when history stream ends."""
        mock_handle = AsyncMock()

        async def mock_fetch(**kwargs: int) -> AsyncIterator[Mock]:
            return
            yield

        mock_handle.fetch_history_events = mock_fetch

        queue: asyncio.Queue[Any] = asyncio.Queue()
        await self.service._history_event_producer(mock_handle, queue, uuid4())

        item = await queue.get()
        assert item is None

    @pytest.mark.asyncio
    async def test_pushes_none_sentinel_on_error(self) -> None:
        """Test that None sentinel is pushed even when producer encounters an error."""
        mock_handle = AsyncMock()

        async def mock_fetch(**kwargs: int) -> AsyncIterator[Mock]:
            yield Mock()
            msg = "connection lost"
            raise RuntimeError(msg)

        mock_handle.fetch_history_events = mock_fetch

        queue: asyncio.Queue[Any] = asyncio.Queue()
        await self.service._history_event_producer(mock_handle, queue, uuid4())

        items = []
        while not queue.empty():
            items.append(await queue.get())

        assert len(items) == 2
        assert items[-1] is None

    @pytest.mark.asyncio
    async def test_stops_on_shutdown(self) -> None:
        """Test that producer stops streaming when shutdown is requested."""
        self.service._shutdown = True

        event1 = Mock()
        mock_handle = AsyncMock()

        async def mock_fetch(**kwargs: int) -> AsyncIterator[Mock]:
            yield event1

        mock_handle.fetch_history_events = mock_fetch

        queue: asyncio.Queue[Any] = asyncio.Queue()
        await self.service._history_event_producer(mock_handle, queue, uuid4())

        items = []
        while not queue.empty():
            items.append(await queue.get())

        assert items == [None]


class TestProcessHistoryEvent:
    """Test _process_history_event dispatching logic."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.metadata = create_test_metadata(
            execution_id=self.execution_id,
            last_processed_event_id=0,
        )
        self.mock_handle = AsyncMock()
        self.queue: asyncio.Queue[Any] = asyncio.Queue()
        self.probe_tasks: list[asyncio.Task[None]] = []

    def _create_event(self, event_type: int, event_id: int, activity_id: str = "test-activity") -> Mock:
        """Create a mock Temporal history event."""
        event = Mock()
        event.event_type = event_type
        event.event_id = event_id
        event.event_time = datetime.now(UTC)

        attrs = Mock()
        if event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
            attrs.activity_id = activity_id
            attrs.start_to_close_timeout = None
            event.activity_task_scheduled_event_attributes = attrs
        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED:
            attrs.scheduled_event_id = 1
            attrs.attempt = 1
            attrs.last_failure = None
            event.activity_task_started_event_attributes = attrs
        elif event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            attrs.scheduled_event_id = 1
            attrs.result = None
            event.activity_task_completed_event_attributes = attrs

        return event

    @pytest.mark.asyncio
    async def test_skips_already_processed_events(self) -> None:
        """Test that events with IDs <= last_processed are skipped."""
        self.metadata.last_processed_event_id = 10
        event = self._create_event(EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED, event_id=5)

        with patch.object(self.service, "_process_activity_event") as mock_process:
            result = await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert result is True
        mock_process.assert_not_called()

    @pytest.mark.asyncio
    async def test_handles_workflow_started_event(self) -> None:
        """Test that WORKFLOW_EXECUTION_STARTED updates execution to RUNNING."""
        event = self._create_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED, event_id=1)

        with patch.object(self.service, "_update_execution_to_running", new_callable=AsyncMock) as mock_update:
            result = await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert result is True
        mock_update.assert_called_once_with(self.metadata, event)
        assert self.metadata.last_processed_event_id == 1

    @pytest.mark.asyncio
    async def test_handles_workflow_completion_event(self) -> None:
        """Test that workflow completion events trigger final sync.

        Order matters: _sync_failed_nodes, _sync_skipped_nodes, and
        _sync_detached_nodes must run BEFORE _update_execution_status_from_event
        so that _finalize_non_terminal_activities (called inside the latter)
        does not overwrite already-synced terminal statuses (e.g. a converge
        node that is FAILED or a branch that is CANCELLED).
        """
        event = self._create_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=20)

        call_order: list[str] = []

        async def track_failed(*_args: object, **_kwargs: object) -> dict[str, str]:
            call_order.append("failed")
            return {}

        async def track_skipped(*_args: object, **_kwargs: object) -> None:
            call_order.append("skipped")

        async def track_detached(*_args: object, **_kwargs: object) -> None:
            call_order.append("detached")

        async def track_status(*_args: object, **_kwargs: object) -> None:
            call_order.append("status")

        with (
            patch.object(self.service, "_update_execution_status_from_event", side_effect=track_status) as mock_status,
            patch.object(self.service, "_sync_skipped_nodes", side_effect=track_skipped) as mock_skipped,
            patch.object(self.service, "_sync_failed_nodes", side_effect=track_failed) as mock_failed,
            patch.object(self.service, "_sync_detached_nodes", side_effect=track_detached) as mock_detached,
        ):
            result = await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert result is True
        mock_status.assert_called_once()
        mock_skipped.assert_called_once()
        mock_failed.assert_called_once()
        mock_detached.assert_called_once()
        assert call_order == ["failed", "skipped", "detached", "status"]
        assert self.metadata.last_processed_event_id == 20

    @pytest.mark.asyncio
    async def test_sync_failed_nodes_none_falls_back_to_event_extraction(self) -> None:
        """Completion fallback forwards the failed node, inputs, and loop occurrence ID."""
        event = self._create_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=20)
        fallback_map = {"node-X": "expression error"}
        fallback_inputs = {"node-X": {"method": "GET"}}
        fallback_occurrences = {"node-X": "node-X_iter_1"}

        with (
            patch.object(self.service, "_sync_failed_nodes", new_callable=AsyncMock, return_value=None) as mock_failed,
            patch.object(
                self.service, "_extract_failed_activities_from_event", return_value=fallback_map
            ) as mock_extract,
            patch.object(
                self.service, "_extract_failed_activity_inputs_from_event", return_value=fallback_inputs
            ) as mock_extract_inputs,
            patch.object(
                self.service,
                "_extract_failed_activity_occurrences_from_event",
                return_value=fallback_occurrences,
            ) as mock_extract_occurrences,
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_update_execution_status_from_event", new_callable=AsyncMock) as mock_update,
        ):
            result = await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert result is True
        mock_extract.assert_called_once_with(event)
        mock_extract_inputs.assert_called_once_with(event)
        mock_extract_occurrences.assert_called_once_with(event)
        mock_failed.assert_awaited_once_with(
            self.metadata,
            self.mock_handle,
            fallback_failed_nodes=fallback_map,
            fallback_input_data=fallback_inputs,
            fallback_occurrence_ids=fallback_occurrences,
        )
        mock_update.assert_called_once()
        passed_failed_map = mock_update.call_args[0][2]
        assert passed_failed_map == fallback_map

    @pytest.mark.asyncio
    async def test_query_completed_nodes_none_falls_back_to_event_extraction(self) -> None:
        """When _query_completed_nodes returns None, _extract_completed_nodes_from_event is used."""
        event = self._create_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=21)
        fallback_completed = {"sub_wf_node"}

        with (
            patch.object(self.service, "_sync_failed_nodes", new_callable=AsyncMock, return_value={}),
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_query_completed_nodes", new_callable=AsyncMock, return_value=None),
            patch.object(
                self.service, "_extract_completed_nodes_from_event", return_value=fallback_completed
            ) as mock_extract,
            patch.object(self.service, "_update_execution_status_from_event", new_callable=AsyncMock) as mock_update,
        ):
            result = await self.service._process_history_event(
                event, self.metadata, self.mock_handle, self.queue, self.probe_tasks
            )

        assert result is True
        mock_extract.assert_called_once_with(event)
        assert mock_update.call_args[0][3] == fallback_completed

    @pytest.mark.asyncio
    async def test_query_completed_nodes_success_skips_event_extraction(self) -> None:
        """When the completion query succeeds, the payload fallback is NOT used."""
        event = self._create_event(EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED, event_id=22)

        with (
            patch.object(self.service, "_sync_failed_nodes", new_callable=AsyncMock, return_value={}),
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_query_completed_nodes", new_callable=AsyncMock, return_value={"sub_wf_node"}),
            patch.object(self.service, "_extract_completed_nodes_from_event") as mock_extract,
            patch.object(self.service, "_update_execution_status_from_event", new_callable=AsyncMock) as mock_update,
        ):
            await self.service._process_history_event(
                event, self.metadata, self.mock_handle, self.queue, self.probe_tasks
            )

        mock_extract.assert_not_called()
        assert mock_update.call_args[0][3] == {"sub_wf_node"}

    @pytest.mark.asyncio
    async def test_processes_activity_events(self) -> None:
        """Test that activity events are processed and post-processed."""
        event = self._create_event(EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED, event_id=5)

        with (
            patch.object(self.service, "_process_activity_event") as mock_process,
            patch.object(
                self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=5
            ) as mock_post,
        ):
            result = await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert result is True
        mock_process.assert_called_once_with(event, self.metadata)
        mock_post.assert_called_once()
        assert self.metadata.last_processed_event_id == 5

    @pytest.mark.asyncio
    async def test_launches_probe_on_scheduled_event(self) -> None:
        """Test that SCHEDULED events launch a describe probe task."""
        event = self._create_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id="my-activity",
        )

        with (
            patch.object(self.service, "_process_activity_event"),
            patch.object(self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=10),
            patch.object(self.service, "_schedule_describe_probe", new_callable=AsyncMock) as mock_probe,
        ):
            await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert len(self.probe_tasks) == 1
        # Wait for the task and verify it called the probe
        await self.probe_tasks[0]
        mock_probe.assert_called_once()

    @pytest.mark.asyncio
    async def test_launches_probe_with_raw_loop_iteration_activity_id(self) -> None:
        """Describe probe uses Temporal's activity_id, not the stripped canvas id."""
        event = self._create_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id="approval-node_iter_1",
        )

        with (
            patch.object(self.service, "_process_activity_event"),
            patch.object(self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=10),
            patch.object(self.service, "_schedule_describe_probe", new_callable=AsyncMock) as mock_probe,
        ):
            await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        await self.probe_tasks[0]
        mock_probe.assert_called_once()
        assert mock_probe.call_args.args[2] == "approval-node_iter_1"

    @pytest.mark.asyncio
    async def test_skips_probe_for_internal_activities(self) -> None:
        """Test that __internal__ activities do not launch probes."""
        event = self._create_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id="__internal__monitoring",
        )

        with (
            patch.object(self.service, "_process_activity_event"),
            patch.object(self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=10),
        ):
            await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        assert len(self.probe_tasks) == 0

    @pytest.mark.asyncio
    async def test_caps_probe_tasks(self) -> None:
        """Test that probe tasks are capped at _DESCRIBE_PROBE_MAX_TASKS."""
        from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import _DESCRIBE_PROBE_MAX_TASKS

        # Fill probe_tasks with non-done tasks to hit the cap
        for _ in range(_DESCRIBE_PROBE_MAX_TASKS):
            self.probe_tasks.append(asyncio.create_task(asyncio.sleep(100)))

        event = self._create_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id="my-activity",
        )

        with (
            patch.object(self.service, "_process_activity_event"),
            patch.object(self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=10),
        ):
            await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        # No new task should have been added
        assert len(self.probe_tasks) == _DESCRIBE_PROBE_MAX_TASKS

        # Cleanup
        for t in self.probe_tasks:
            t.cancel()
        await asyncio.gather(*self.probe_tasks, return_exceptions=True)

    @pytest.mark.asyncio
    async def test_prunes_done_tasks_before_cap_check(self) -> None:
        """Test that completed probe tasks are pruned before checking the cap."""
        from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import _DESCRIBE_PROBE_MAX_TASKS

        # Fill with done tasks
        for _ in range(_DESCRIBE_PROBE_MAX_TASKS):
            task = asyncio.create_task(asyncio.sleep(0))
            await task
            self.probe_tasks.append(task)

        event = self._create_event(
            EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
            event_id=10,
            activity_id="my-activity",
        )

        with (
            patch.object(self.service, "_process_activity_event"),
            patch.object(self.service, "_handle_event_post_processing", new_callable=AsyncMock, return_value=10),
            patch.object(self.service, "_schedule_describe_probe", new_callable=AsyncMock),
        ):
            await self.service._process_history_event(
                event,
                self.metadata,
                self.mock_handle,
                self.queue,
                self.probe_tasks,
            )

        # Done tasks pruned, new one added
        assert len(self.probe_tasks) == 1


def _make_mock_producer(
    *events: Any,  # noqa: ANN401 — queue items are heterogeneous mock objects
) -> Any:  # noqa: ANN401 — mock side_effect callable
    """Return an async function matching _history_event_producer's signature.

    Enqueues each event in order, then pushes the ``None`` sentinel so the
    consumer loop terminates cleanly.
    """

    async def _producer(_handle: Mock, queue: asyncio.Queue[Any], _exec_id: UUID) -> None:
        for ev in events:
            await queue.put(ev)
        await queue.put(None)

    return _producer


class TestMonitorExecutionIntegration:
    """Integration tests for _monitor_execution queue-based consumer."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()

    @pytest.mark.asyncio
    async def test_processes_synthetic_started_events(self) -> None:
        """Test that SyntheticActivityStarted events are processed by the consumer."""
        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_definitions_map={"my-activity": {"type": "script_python"}},
            pending_activity_updates={
                5: {
                    "activity_id": "my-activity",
                    "activity_name": "my-activity",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=metadata),
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock) as mock_sync,
        ):
            producer = _make_mock_producer(SyntheticActivityStarted(activity_id="my-activity", scheduled_event_id=5))

            with patch.object(self.service, "_history_event_producer", side_effect=producer):
                await self.service._monitor_execution(
                    self.execution_id,
                    "temporal-wf-id",
                )

            assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.RUNNING
            assert metadata.pending_activity_updates[5]["started_at"] is not None
            mock_sync.assert_called()

    @pytest.mark.asyncio
    async def test_stops_on_shutdown(self) -> None:
        """Test that the consumer stops when shutdown is requested."""
        metadata = create_test_metadata(execution_id=self.execution_id)
        self.service._shutdown = True

        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        event.event_id = 5

        with patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=metadata):
            with (
                patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer(event)),
                patch.object(self.service, "_process_history_event", new_callable=AsyncMock) as mock_process,
            ):
                await self.service._monitor_execution(
                    self.execution_id,
                    "temporal-wf-id",
                )

            mock_process.assert_not_called()

    @pytest.mark.asyncio
    async def test_cleans_up_tasks_on_completion(self) -> None:
        """Test that producer and probe tasks are cancelled on normal completion."""
        metadata = create_test_metadata(execution_id=self.execution_id)

        with patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=metadata):
            with patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()):
                await self.service._monitor_execution(
                    self.execution_id,
                    "temporal-wf-id",
                )


class TestRunMonitorLoop:
    """Tests for _run_monitor_loop error handling and return values."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.handle = Mock()
        self.metadata = create_test_metadata(execution_id=self.execution_id)

    @pytest.mark.asyncio
    async def test_returns_true_on_normal_completion(self) -> None:
        """Test that _run_monitor_loop returns True when the event stream ends normally."""
        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is True

    @pytest.mark.asyncio
    async def test_returns_false_on_db_error(self) -> None:
        """Test that _run_monitor_loop returns False when a SQLAlchemy error occurs."""
        from sqlalchemy.exc import OperationalError

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=OperationalError("", [], Exception("pool exhausted")),
            ),
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is False

    @pytest.mark.asyncio
    async def test_returns_false_on_pool_timeout(self) -> None:
        """Test that _run_monitor_loop returns False on connection pool timeout."""
        from sqlalchemy.exc import TimeoutError as SATimeoutError

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=SATimeoutError("QueuePool limit reached"),
            ),
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is False

    @pytest.mark.asyncio
    async def test_returns_false_on_os_error(self) -> None:
        """Test that _run_monitor_loop returns False when a network-level OSError occurs."""
        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=ConnectionResetError("Connection reset by peer"),
            ),
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is False

    @pytest.mark.asyncio
    async def test_non_transient_error_propagates(self) -> None:
        """Test that non-transient errors (e.g. programming bugs) propagate instead of being retried."""
        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=TypeError("unexpected keyword argument"),
            ),
        ):
            with pytest.raises(TypeError):
                await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

    @pytest.mark.asyncio
    async def test_integrity_error_propagates(self) -> None:
        """Test that IntegrityError (constraint violation) is not treated as transient."""
        from sqlalchemy.exc import IntegrityError

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=IntegrityError("", [], Exception("unique constraint violated")),
            ),
        ):
            with pytest.raises(IntegrityError):
                await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

    @pytest.mark.asyncio
    async def test_reraises_temporal_error(self) -> None:
        """Test that TemporalError propagates out of _run_monitor_loop without being caught."""
        from temporalio.exceptions import TemporalError

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=TemporalError("workflow not found"),
            ),
        ):
            with pytest.raises(TemporalError):
                await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

    @pytest.mark.asyncio
    async def test_reraises_cancelled_error(self) -> None:
        """Test that CancelledError propagates out of _run_monitor_loop without being caught."""
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        event.event_id = 5

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer(event)),
            patch.object(
                self.service,
                "_dispatch_queue_item",
                new_callable=AsyncMock,
                side_effect=asyncio.CancelledError,
            ),
        ):
            with pytest.raises(asyncio.CancelledError):
                await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

    @pytest.mark.asyncio
    async def test_cleans_up_tasks_on_transient_error(self) -> None:
        """Test that background tasks are cancelled even when a transient error occurs."""
        from sqlalchemy.exc import OperationalError

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer()),
            patch.object(
                self.service,
                "_sync_activities_to_db",
                new_callable=AsyncMock,
                side_effect=OperationalError("", [], Exception("pool exhausted")),
            ),
            patch.object(self.service, "_cancel_background_tasks", new_callable=AsyncMock) as mock_cancel,
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is False
        mock_cancel.assert_called_once()

    @pytest.mark.asyncio
    async def test_returns_false_when_terminal_event_update_fails_transiently(self) -> None:
        """DB error inside _update_execution_status_from_event causes _run_monitor_loop to return False.

        The real _update_execution_status_from_event runs (not mocked). Before the fix it swallowed
        the exception and returned normally, so _run_monitor_loop returned True. After the fix it
        re-raises, which is caught by the SATimeoutError handler and returns False.
        """
        from sqlalchemy.exc import TimeoutError as SATimeoutError
        from temporalio.api.history.v1 import HistoryEvent

        event = Mock(spec=HistoryEvent)
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        event.event_id = 99

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=SATimeoutError("QueuePool limit reached"))
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)
        self.service.session_factory = Mock(return_value=mock_session)

        with (
            patch.object(self.service, "_history_event_producer", side_effect=_make_mock_producer(event)),
            patch.object(self.service, "_sync_activities_to_db", new_callable=AsyncMock),
            patch.object(self.service, "_sync_failed_nodes", new_callable=AsyncMock, return_value={}),
            patch.object(self.service, "_sync_skipped_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_detached_nodes", new_callable=AsyncMock),
            patch.object(self.service, "_sync_cancelled_step_nodes", new_callable=AsyncMock, return_value={}),
            patch.object(self.service, "_query_completed_nodes", new_callable=AsyncMock, return_value=set()),
        ):
            result = await self.service._run_monitor_loop(self.handle, self.metadata, self.execution_id)

        assert result is False
        # The event id must NOT be advanced past the failed COMPLETED event (re-playing it on retry is the fix)
        assert self.metadata.last_processed_event_id != 99


class TestMonitorExecutionRetry:
    """Tests for _monitor_execution retry logic with exponential backoff."""

    _SLEEP_PATH = "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.asyncio.sleep"
    _RANDOM_PATH = (
        "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.secrets.SystemRandom.random"
    )

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.metadata = create_test_metadata(execution_id=self.execution_id)

    @staticmethod
    def _fail_n_times(
        n: int,
    ) -> Any:  # noqa: ANN401 — mock side_effect callable
        call_count = 0

        async def _side_effect(
            handle: Mock,
            metadata: ExecutionMonitorMetadata,
            execution_id: UUID,
        ) -> bool:
            nonlocal call_count
            call_count += 1
            return call_count >= n

        return _side_effect

    @pytest.mark.asyncio
    async def test_retries_then_succeeds(self) -> None:
        """Test that _monitor_execution retries on transient errors and succeeds when the loop recovers."""
        side_effect = self._fail_n_times(3)

        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=side_effect) as mock_loop,
            patch(self._SLEEP_PATH, new_callable=AsyncMock) as mock_sleep,
            patch(self._RANDOM_PATH, return_value=1.0),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        assert mock_loop.call_count == 3
        assert mock_sleep.call_count == 2

    @pytest.mark.asyncio
    async def test_exponential_backoff_delays(self) -> None:
        """Test that retry delays follow exponential backoff pattern."""
        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=self._fail_n_times(5)),
            patch(self._SLEEP_PATH, new_callable=AsyncMock) as mock_sleep,
            patch(self._RANDOM_PATH, return_value=1.0),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        delays = [call.args[0] for call in mock_sleep.call_args_list]
        assert delays == [1.0, 2.0, 4.0, 8.0]

    @pytest.mark.asyncio
    async def test_backoff_caps_at_max_delay(self) -> None:
        """Test that backoff delay does not exceed _MONITOR_RETRY_MAX_DELAY_S."""
        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=self._fail_n_times(8)),
            patch(self._SLEEP_PATH, new_callable=AsyncMock) as mock_sleep,
            patch(self._RANDOM_PATH, return_value=1.0),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        delays = [call.args[0] for call in mock_sleep.call_args_list]
        assert delays == [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0]

    @pytest.mark.asyncio
    async def test_jitter_reduces_delay(self) -> None:
        """Test that jitter randomises sleep within [delay*0.5, delay)."""
        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=self._fail_n_times(3)),
            patch(self._SLEEP_PATH, new_callable=AsyncMock) as mock_sleep,
            patch(self._RANDOM_PATH, return_value=0.0),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        delays = [call.args[0] for call in mock_sleep.call_args_list]
        assert delays == [0.5, 1.0]

    @pytest.mark.asyncio
    async def test_stops_retrying_on_shutdown(self) -> None:
        """Test that the retry loop exits when _shutdown is set between attempts."""

        async def always_fail(
            handle: Mock,
            metadata: ExecutionMonitorMetadata,
            execution_id: UUID,
        ) -> bool:
            self.service._shutdown = True
            return False

        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=always_fail) as mock_loop,
            patch(self._SLEEP_PATH, new_callable=AsyncMock),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        mock_loop.assert_called_once()

    @pytest.mark.asyncio
    async def test_temporal_error_not_retried(self) -> None:
        """Test that TemporalError from _run_monitor_loop is not retried."""
        from temporalio.exceptions import TemporalError

        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(
                self.service,
                "_run_monitor_loop",
                new_callable=AsyncMock,
                side_effect=TemporalError("workflow terminated"),
            ),
            patch(self._SLEEP_PATH, new_callable=AsyncMock) as mock_sleep,
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        mock_sleep.assert_not_called()

    @pytest.mark.asyncio
    async def test_cancelled_error_propagates(self) -> None:
        """Test that CancelledError from _run_monitor_loop propagates without retry."""
        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(
                self.service,
                "_run_monitor_loop",
                new_callable=AsyncMock,
                side_effect=asyncio.CancelledError,
            ),
        ):
            with pytest.raises(asyncio.CancelledError):
                await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

    @pytest.mark.asyncio
    async def test_metadata_preserved_across_retries(self) -> None:
        """Test that the same metadata instance is reused across retries."""
        metadata_instances: list[ExecutionMonitorMetadata] = []

        async def capture_metadata(
            handle: Mock,
            metadata: ExecutionMonitorMetadata,
            execution_id: UUID,
        ) -> bool:
            metadata_instances.append(metadata)
            if len(metadata_instances) < 3:
                metadata.last_processed_event_id = len(metadata_instances) * 10
                return False
            return True

        with (
            patch.object(self.service, "_initialize_monitoring", new_callable=AsyncMock, return_value=self.metadata),
            patch.object(self.service, "_run_monitor_loop", side_effect=capture_metadata),
            patch(self._SLEEP_PATH, new_callable=AsyncMock),
        ):
            await self.service._monitor_execution(self.execution_id, "temporal-wf-id")

        assert len(metadata_instances) == 3
        assert all(m is self.metadata for m in metadata_instances)
        assert self.metadata.last_processed_event_id == 20


class TestPendingSyncEventIds:
    """Test pending_sync_event_ids mechanism."""

    def test_scheduled_event_adds_to_pending_sync(self) -> None:
        """Test that SCHEDULED events add to pending_sync_event_ids."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        metadata = create_test_metadata()
        event = Mock()
        event.event_id = 10
        event.event_type = None
        event.event_time = Mock()
        event.activity_task_scheduled_event_attributes = Mock()
        event.activity_task_scheduled_event_attributes.activity_id = "test_activity"
        event.activity_task_scheduled_event_attributes.start_to_close_timeout = None

        service._process_activity_scheduled(event, metadata)

        assert 10 in metadata.pending_sync_event_ids
        assert metadata.pending_activity_updates[10]["activity_id"] == "test_activity"

    def test_started_event_adds_to_pending_sync(self) -> None:
        """Test that STARTED events add to pending_sync_event_ids."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        metadata = create_test_metadata(
            pending_activity_updates={
                5: {
                    "activity_id": "test_activity",
                    "activity_name": "test_activity",
                    "status": ActivityStatus.PENDING,
                    "started_at": None,
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                }
            }
        )

        event = Mock()
        event.event_id = 11
        event.event_time = Mock()
        event.event_time.ToDatetime = Mock(return_value=datetime.now(UTC))
        event.activity_task_started_event_attributes = Mock()
        event.activity_task_started_event_attributes.scheduled_event_id = 5
        event.activity_task_started_event_attributes.attempt = 1

        service._process_activity_started(event, metadata)

        assert 5 in metadata.pending_sync_event_ids
        assert metadata.pending_activity_updates[5]["status"] == ActivityStatus.RUNNING


class TestUpdateNonTerminalActivitiesOnCancel:
    """Test _update_non_terminal_activities_on_cancel method."""

    def test_in_flight_cancelled_pending_skipped(self) -> None:
        """In-flight activities (RUNNING, WAITING) are CANCELLED; PENDING is SKIPPED."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        cancelled_at = datetime.now(UTC)

        execution = Execution(
            id=execution_id,
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id=f"workflow-{execution_id}",
            status=ExecutionStatus.CANCELLED,
            created_by=uuid4(),
            input_data={},
            labels={},
            project_id=uuid4(),
        )

        pending_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="pending_activity",
            node_type="script_python",
            temporal_activity_id="temporal-pending",
            status=ActivityStatus.PENDING,
        )

        running_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="running_activity",
            node_type="script_python",
            temporal_activity_id="temporal-running",
            status=ActivityStatus.RUNNING,
            started_at=datetime.now(UTC),
        )

        waiting_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="waiting_activity",
            node_type="approval",
            temporal_activity_id="temporal-waiting",
            status=ActivityStatus.WAITING,
            started_at=datetime.now(UTC),
        )

        completed_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="completed_activity",
            node_type="script_python",
            temporal_activity_id="temporal-completed",
            status=ActivityStatus.COMPLETED,
            started_at=datetime.now(UTC),
            completed_at=datetime.now(UTC),
        )

        execution.activities = [pending_activity, running_activity, waiting_activity, completed_activity]

        updated_activities = service._update_non_terminal_activities_on_cancel(execution, cancelled_at)

        assert len(updated_activities) == 3

        assert running_activity.status == ActivityStatus.CANCELLED
        assert running_activity.completed_at == cancelled_at
        assert running_activity.error_details == "Workflow was cancelled"

        assert pending_activity.status == ActivityStatus.SKIPPED
        assert pending_activity.completed_at == cancelled_at
        assert pending_activity.error_details is None

        assert waiting_activity.status == ActivityStatus.CANCELLED
        assert waiting_activity.completed_at == cancelled_at
        assert waiting_activity.error_details == "Workflow was cancelled"

        assert completed_activity.status == ActivityStatus.COMPLETED

    def test_retrying_activity_is_cancelled(self) -> None:
        """A retrying activity is actively in-flight — it should be CANCELLED."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        cancelled_at = datetime.now(UTC)

        execution = Execution(
            id=execution_id,
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id=f"workflow-{execution_id}",
            status=ExecutionStatus.CANCELLED,
            created_by=uuid4(),
            input_data={},
            labels={},
            project_id=uuid4(),
        )

        retrying_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="retrying_activity",
            node_type="script_python",
            temporal_activity_id="temporal-retrying",
            status=ActivityStatus.RETRYING,
            started_at=datetime.now(UTC),
        )

        execution.activities = [retrying_activity]

        updated = service._update_non_terminal_activities_on_cancel(execution, cancelled_at)

        assert len(updated) == 1
        assert retrying_activity.status == ActivityStatus.CANCELLED
        assert retrying_activity.completed_at == cancelled_at
        assert retrying_activity.error_details == "Workflow was cancelled"

    def test_noop_when_all_terminal(self) -> None:
        """Activities already in terminal states are not modified."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        cancelled_at = datetime.now(UTC)

        execution = Execution(
            id=execution_id,
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id=f"workflow-{execution_id}",
            status=ExecutionStatus.CANCELLED,
            created_by=uuid4(),
            input_data={},
            labels={},
            project_id=uuid4(),
        )

        completed_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="completed_activity",
            node_type="script_python",
            temporal_activity_id="temporal-completed",
            status=ActivityStatus.COMPLETED,
            started_at=datetime.now(UTC),
            completed_at=datetime.now(UTC),
        )

        failed_activity = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="failed_activity",
            node_type="script_python",
            temporal_activity_id="temporal-failed",
            status=ActivityStatus.FAILED,
            started_at=datetime.now(UTC),
            completed_at=datetime.now(UTC),
        )

        execution.activities = [completed_activity, failed_activity]

        updated = service._update_non_terminal_activities_on_cancel(execution, cancelled_at)

        assert len(updated) == 0
        assert completed_activity.status == ActivityStatus.COMPLETED
        assert failed_activity.status == ActivityStatus.FAILED

    def test_only_pending_activities_all_skipped(self) -> None:
        """When all non-terminal activities are PENDING, all are SKIPPED."""
        mock_client = Mock()
        mock_session_factory = Mock()
        service = ActivitySyncService(mock_client, mock_session_factory)

        execution_id = uuid4()
        cancelled_at = datetime.now(UTC)

        execution = Execution(
            id=execution_id,
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id=f"workflow-{execution_id}",
            status=ExecutionStatus.CANCELLED,
            created_by=uuid4(),
            input_data={},
            labels={},
            project_id=uuid4(),
        )

        pending_1 = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="pending_1",
            node_type="script_python",
            temporal_activity_id="temporal-pending-1",
            status=ActivityStatus.PENDING,
        )

        pending_2 = ActivityExecution(
            id=uuid4(),
            execution_id=execution_id,
            activity_name="pending_2",
            node_type="script_python",
            temporal_activity_id="temporal-pending-2",
            status=ActivityStatus.PENDING,
        )

        execution.activities = [pending_1, pending_2]

        updated = service._update_non_terminal_activities_on_cancel(execution, cancelled_at)

        assert len(updated) == 2
        assert all(a.status == ActivityStatus.SKIPPED for a, _ in updated)


class TestFinalizeNonTerminalActivities:
    """Tests for _finalize_non_terminal_activities."""

    def test_marks_pending_activities_as_skipped(self) -> None:
        execution = Mock(spec=Execution)
        pending_activity = Mock()
        pending_activity.status = ActivityStatus.PENDING
        pending_activity.activity_name = "task-1"
        completed_activity = Mock()
        completed_activity.status = ActivityStatus.COMPLETED
        execution.activities = [pending_activity, completed_activity]

        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4())

        assert pending_activity.status == ActivityStatus.SKIPPED
        assert pending_activity.completed_at is not None
        assert completed_activity.status == ActivityStatus.COMPLETED

    def test_marks_running_activities_as_skipped(self) -> None:
        execution = Mock(spec=Execution)
        running_activity = Mock()
        running_activity.status = ActivityStatus.RUNNING
        running_activity.activity_name = "task-1"
        execution.activities = [running_activity]

        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4())

        assert running_activity.status == ActivityStatus.SKIPPED

    def test_noop_when_all_terminal(self) -> None:
        execution = Mock(spec=Execution)
        done = Mock()
        done.status = ActivityStatus.COMPLETED
        skipped = Mock()
        skipped.status = ActivityStatus.SKIPPED
        execution.activities = [done, skipped]

        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4())

        assert done.status == ActivityStatus.COMPLETED
        assert skipped.status == ActivityStatus.SKIPPED

    def test_noop_when_no_activities(self) -> None:
        execution = Mock(spec=Execution)
        execution.activities = None
        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4())

    def test_marks_failed_nodes_as_failed_not_skipped(self) -> None:
        """Running activities whose node is in failed_node_map should be FAILED."""
        execution = Mock(spec=Execution)
        loop_activity = Mock()
        loop_activity.status = ActivityStatus.RUNNING
        loop_activity.activity_name = "loop-1"
        pending_activity = Mock()
        pending_activity.status = ActivityStatus.PENDING
        pending_activity.activity_name = "task-2"
        execution.activities = [loop_activity, pending_activity]

        failed_node_map = {"loop-1": "Loop loop-1 exceeded max_iterations (3)"}
        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4(), failed_node_map)

        assert loop_activity.status == ActivityStatus.FAILED
        assert loop_activity.error_details == "Loop loop-1 exceeded max_iterations (3)"
        assert loop_activity.completed_at is not None
        assert pending_activity.status == ActivityStatus.SKIPPED

    def test_failed_node_map_matches_iteration_records(self) -> None:
        """Iteration records whose base ID is in failed_node_map should be FAILED."""
        execution = Mock(spec=Execution)
        iter_activity = Mock()
        iter_activity.status = ActivityStatus.RUNNING
        iter_activity.activity_name = "loop-1#iter-2"
        execution.activities = [iter_activity]

        failed_node_map = {"loop-1": "Loop loop-1 exceeded max_iterations (3)"}
        ActivitySyncService._finalize_non_terminal_activities(execution, uuid4(), failed_node_map)

        assert iter_activity.status == ActivityStatus.FAILED
        assert iter_activity.error_details == "Loop loop-1 exceeded max_iterations (3)"


class TestInitializeMonitoringWorkflowLookup:
    """Test _initialize_monitoring workflow name loading logic."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.mock_temporal_client = AsyncMock()
        # `get_workflow_handle` is synchronous on the real Temporal client, so an
        # AsyncMock would hand back a coroutine. `_initialize_monitoring` asks the
        # workflow once whether it is replaying, so it needs a real handle whose
        # `query` is awaitable.
        handle = Mock()
        handle.query = AsyncMock(return_value=False)
        self.mock_temporal_client.get_workflow_handle = Mock(return_value=handle)
        self.mock_session_factory = Mock()
        self.service = ActivitySyncService(self.mock_temporal_client, self.mock_session_factory)
        self.execution_id = uuid4()
        self.workflow_id = uuid4()
        self.workflow_version_id = uuid4()

    def _create_mock_execution(self) -> Execution:
        """Create a mock Execution object."""
        return Execution(
            id=self.execution_id,
            workflow_id=self.workflow_id,
            workflow_version_id=self.workflow_version_id,
            status=ExecutionStatus.PENDING,
            last_processed_event_id=0,
            project_id=uuid4(),
        )

    def _create_mock_workflow(self, name: str = "test-workflow") -> Mock:
        """Create a mock Workflow object."""
        workflow = Mock()
        workflow.id = self.workflow_id
        workflow.name = name
        return workflow

    def _create_mock_session(
        self,
        execution: Execution | None,
        workflow: Mock | None,
        activity_defs: list[dict[str, str]] | None = None,
    ) -> Mock:
        """Create a mock session that returns execution and workflow from queries."""
        # Mock execution query result
        exec_result = Mock()
        exec_result.one_or_none.return_value = execution

        # Mock workflow query result
        workflow_result = Mock()
        workflow_result.one_or_none.return_value = workflow

        # Mock workflow version number query result (telemetry: workflow_version)
        version_number_result = Mock()
        version_number_result.one_or_none.return_value = 1

        # Mock workflow version query result (for activity definitions)
        wf_version_result = Mock()
        wf_version_result.one_or_none.return_value = Mock(workflow_definition={"nodes": activity_defs or []})

        # Mock activity query result (for building activity index map - empty list)
        activity_result = Mock()
        activity_result.all.return_value = []

        # Mock terminal activity IDs query result (for _load_terminal_activity_ids)
        terminal_result = Mock()
        terminal_result.all.return_value = []

        mock_session = AsyncMock()
        # Order: execution query, workflow query, workflow version number query,
        # workflow_version (definitions) query, activity creation check query,
        # activity index map query, terminal activity IDs query
        mock_session.exec = AsyncMock(
            side_effect=[
                exec_result,
                workflow_result,
                version_number_result,
                wf_version_result,
                Mock(one_or_none=Mock(return_value=None)),
                activity_result,
                terminal_result,
            ]
        )
        mock_session.commit = AsyncMock()
        mock_session.add = Mock()
        mock_session.__aenter__.return_value = mock_session
        mock_session.__aexit__.return_value = None

        self.mock_session_factory.return_value = mock_session
        return mock_session

    @pytest.mark.asyncio
    async def test_workflow_found_uses_workflow_name(self) -> None:
        """When workflow exists, metadata should include workflow.name."""
        execution = self._create_mock_execution()
        workflow = self._create_mock_workflow(name="my-workflow")
        self._create_mock_session(execution, workflow)

        metadata = await self.service._initialize_monitoring(self.execution_id)

        assert metadata.execution_id == self.execution_id
        assert metadata.workflow_id == self.workflow_id
        assert metadata.workflow_name == "my-workflow"

    @pytest.mark.asyncio
    async def test_workflow_not_found_raises_error(self) -> None:
        """When workflow does not exist, should raise RuntimeError."""
        execution = self._create_mock_execution()
        self._create_mock_session(execution, workflow=None)

        with pytest.raises(RuntimeError, match=f"Workflow {self.workflow_id} not found in database"):
            await self.service._initialize_monitoring(self.execution_id)

    @pytest.mark.asyncio
    async def test_execution_not_found_raises_error(self) -> None:
        """When execution does not exist, should raise RuntimeError."""
        self._create_mock_session(execution=None, workflow=None)

        with pytest.raises(RuntimeError, match=f"Execution {self.execution_id} not found in database"):
            await self.service._initialize_monitoring(self.execution_id)

    @pytest.mark.asyncio
    async def test_request_id_threaded_to_metadata(self) -> None:
        """Request ID should be passed through to metadata."""
        request_id = uuid4()
        execution = self._create_mock_execution()
        workflow = self._create_mock_workflow()
        self._create_mock_session(execution, workflow)

        metadata = await self.service._initialize_monitoring(self.execution_id, request_id=request_id)

        assert metadata.request_id == request_id

    @pytest.mark.asyncio
    async def test_iteration_counters_rebuilt_from_composite_keys(self) -> None:
        """When activity_index_map contains #iter-N keys, iteration_counters should be rebuilt."""
        execution = self._create_mock_execution()
        workflow = self._create_mock_workflow()
        self._create_mock_session(execution, workflow)

        index_map = {
            "script-1": 0,
            "script-1#iter-1": 1,
            "script-1#iter-2": 2,
            "script-2": 3,
            "script-2#iter-1": 4,
        }
        terminal_ids = {"script-1", "script-2"}

        with (
            patch.object(self.service, "_build_activity_index_map", new_callable=AsyncMock, return_value=index_map),
            patch.object(
                self.service, "_load_terminal_activity_ids", new_callable=AsyncMock, return_value=terminal_ids
            ),
        ):
            metadata = await self.service._initialize_monitoring(self.execution_id)

        assert metadata.iteration_counters == {"script-1": 2, "script-2": 1}
        assert metadata.terminal_activity_ids == terminal_ids
        assert metadata.next_activity_index == len(index_map)

    @pytest.mark.asyncio
    async def test_iteration_counters_empty_when_no_composite_keys(self) -> None:
        """When no #iter-N keys exist, iteration_counters should be empty."""
        execution = self._create_mock_execution()
        workflow = self._create_mock_workflow()
        self._create_mock_session(execution, workflow)

        index_map = {"script-1": 0, "script-2": 1, "condition-1": 2}

        with patch.object(self.service, "_build_activity_index_map", new_callable=AsyncMock, return_value=index_map):
            metadata = await self.service._initialize_monitoring(self.execution_id)

        assert metadata.iteration_counters == {}

    @pytest.mark.asyncio
    async def test_non_contiguous_iteration_counter_uses_max(self) -> None:
        """When only #iter-3 exists (gaps), the counter should be set to 3."""
        execution = self._create_mock_execution()
        workflow = self._create_mock_workflow()
        self._create_mock_session(execution, workflow)

        index_map = {
            "script-1": 0,
            "script-1#iter-3": 1,
        }
        terminal_ids = {"script-1"}

        with (
            patch.object(self.service, "_build_activity_index_map", new_callable=AsyncMock, return_value=index_map),
            patch.object(
                self.service, "_load_terminal_activity_ids", new_callable=AsyncMock, return_value=terminal_ids
            ),
        ):
            metadata = await self.service._initialize_monitoring(self.execution_id)

        assert metadata.iteration_counters == {"script-1": 3}


class TestUpdateApprovalPendingFlag:
    """Tests for _update_approval_pending_flag method."""

    def setup_method(self) -> None:
        """Set up test fixtures."""
        self.service = ActivitySyncService(
            temporal_client=Mock(),
            session_factory=Mock(),
        )

    def _make_execution(self, *, approval_pending: bool = False) -> Mock:
        execution = Mock(spec=Execution)
        execution.approval_pending = approval_pending
        execution.id = uuid4()
        return execution

    def _make_activity(self, node_type: str, status: ActivityStatus) -> Mock:
        activity = Mock(spec=ActivityExecution)
        activity.node_type = node_type
        activity.status = status
        return activity

    def test_sets_true_when_approval_waiting(self) -> None:
        """Flag should become True when an approval activity is WAITING."""
        execution = self._make_execution(approval_pending=False)
        activities = [
            self._make_activity(NodeType.APPROVAL, ActivityStatus.WAITING),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is True
        assert execution.approval_pending is True

    def test_sets_false_when_approval_completed(self) -> None:
        """Flag should become False when approval activity is completed."""
        execution = self._make_execution(approval_pending=True)
        activities = [
            self._make_activity(NodeType.APPROVAL, ActivityStatus.COMPLETED),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is False
        assert execution.approval_pending is False

    def test_no_change_returns_none(self) -> None:
        """Should return None when flag hasn't changed."""
        execution = self._make_execution(approval_pending=False)
        activities = [
            self._make_activity(NodeType.APPROVAL, ActivityStatus.COMPLETED),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is None

    def test_wait_node_does_not_trigger_flag(self) -> None:
        """Wait nodes in WAITING status should NOT set approval_pending."""
        execution = self._make_execution(approval_pending=False)
        activities = [
            self._make_activity(NodeType.WAIT, ActivityStatus.WAITING),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is None
        assert execution.approval_pending is False

    def test_multiple_activities_one_approval_waiting(self) -> None:
        """Flag should be True if any approval is WAITING among multiple activities."""
        execution = self._make_execution(approval_pending=False)
        activities = [
            self._make_activity(NodeType.SCRIPT_PYTHON, ActivityStatus.COMPLETED),
            self._make_activity(NodeType.APPROVAL, ActivityStatus.WAITING),
            self._make_activity(NodeType.WAIT, ActivityStatus.WAITING),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is True
        assert execution.approval_pending is True

    def test_all_approvals_completed_clears_flag(self) -> None:
        """Flag should clear when all approval activities complete."""
        execution = self._make_execution(approval_pending=True)
        activities = [
            self._make_activity(NodeType.APPROVAL, ActivityStatus.COMPLETED),
            self._make_activity(NodeType.APPROVAL, ActivityStatus.COMPLETED),
        ]

        result = self.service._update_approval_pending_flag(execution, activities)

        assert result is False
        assert execution.approval_pending is False

    def test_non_approval_node_type_does_not_trigger(self) -> None:
        """Non-approval node types in WAITING status should not set flag."""
        execution = self._make_execution(approval_pending=False)
        activity = Mock(spec=ActivityExecution)
        activity.node_type = "script_python"
        activity.status = ActivityStatus.WAITING

        result = self.service._update_approval_pending_flag(execution, [activity])

        assert result is None
        assert execution.approval_pending is False


class TestReconcileStaleExecutions:
    """Tests for reconcile_stale_executions startup recovery."""

    def _make_service(self) -> tuple[ActivitySyncService, AsyncMock, AsyncMock]:
        """Create a service with mocked temporal client and session factory."""
        mock_client = AsyncMock()

        mock_session = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        mock_factory = Mock(return_value=mock_session)

        service = ActivitySyncService(
            temporal_client=mock_client,
            session_factory=mock_factory,
        )
        return service, mock_session, mock_client

    def _make_stale_execution(self, *, execution_id: UUID | None = None) -> Mock:
        """Create a mock execution in RUNNING state."""
        execution = Mock(spec=Execution)
        execution.id = execution_id or uuid4()
        execution.temporal_workflow_id = f"workflow-{execution.id}"
        execution.status = ExecutionStatus.RUNNING
        execution.created_at = datetime(2026, 1, 1, tzinfo=UTC)
        execution.activities = []
        return execution

    @pytest.mark.asyncio
    async def test_no_stale_executions(self) -> None:
        """No-op when no RUNNING executions exist."""
        service, mock_session, _mock_client = self._make_service()
        mock_result = Mock()
        mock_result.all.return_value = []
        mock_session.exec = AsyncMock(return_value=mock_result)

        await service.reconcile_stale_executions()

    def _make_temporal_handle(
        self,
        status_name: str,
        *,
        events: list[Mock] | None = None,
    ) -> AsyncMock:
        """Create a mock Temporal workflow handle with describe() and fetch_history()."""
        mock_handle = AsyncMock()
        mock_description = Mock()
        mock_description.status = Mock()
        mock_description.status.name = status_name
        mock_handle.describe = AsyncMock(return_value=mock_description)
        if events is not None:
            mock_history = Mock()
            mock_history.events = events
            mock_handle.fetch_history = AsyncMock(return_value=mock_history)
        return mock_handle

    @pytest.mark.asyncio
    async def test_completed_workflow_updates_db(self) -> None:
        """Execution is updated to terminal status when Temporal workflow is done."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot:
            await service.reconcile_stale_executions()
            mock_snapshot.assert_awaited_once()

        assert execution.status == ExecutionStatus.COMPLETED
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("execution_status", "expected_reconciliation_message"),
        [
            (ExecutionStatus.RUNNING, "Reconciled stale execution"),
            (ExecutionStatus.PENDING, "Reconciled pending child execution"),
        ],
    )
    async def test_reconciled_subworkflow_child_dispatches_invocation_telemetry(
        self,
        execution_status: ExecutionStatus,
        expected_reconciliation_message: str,
    ) -> None:
        """Startup reconciliation emits the same invocation telemetry as live monitoring."""
        service, mock_session, mock_client = self._make_service()
        child_execution = self._make_stale_execution()
        child_execution.status = execution_status
        parent_execution_id = uuid4()
        parent_workflow_id = uuid4()
        child_workflow_id = uuid4()
        started_at = datetime(2026, 1, 1, tzinfo=UTC)
        completed_at = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        child_execution.workflow_id = child_workflow_id
        child_execution.execution_metadata = {
            "parent_execution_id": str(parent_execution_id),
            "parent_node_id": "invoke_child",
            "workflow_name": "Child workflow",
            "subworkflow_invocation_started_at": started_at.isoformat(),
            "workflow_started_at": started_at.isoformat(),
        }

        parent_execution = Mock(spec=Execution)
        parent_execution.workflow_id = parent_workflow_id
        parent_workflow = Mock(spec=Workflow)
        parent_workflow.name = "Parent workflow"
        mock_session.get = AsyncMock(side_effect=[parent_execution, parent_workflow])

        mock_result_list = Mock()
        mock_result_list.all.return_value = [child_execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = child_execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = completed_at
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )
        telemetry_registry = Mock()
        telemetry_registry.is_initialized.return_value = True

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.services.activity_execution_state.get_telemetry_registry",
                return_value=telemetry_registry,
            ),
            patch.object(service, "_dispatch_audit_event") as dispatch_event,
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
            patch("syntara.workflow_runtime.engines.temporal.services.activity_sync_service.logger.info") as log_info,
        ):
            await service.reconcile_stale_executions()

        dispatch_event.assert_called_once()
        invocation_event = dispatch_event.call_args.args[0]
        assert isinstance(invocation_event, SubWorkflowInvocationCompletedEvent)
        assert invocation_event.parent_execution_id == parent_execution_id
        assert invocation_event.parent_workflow_id == parent_workflow_id
        assert invocation_event.parent_node_id == "invoke_child"
        assert invocation_event.child_execution_id == child_execution.id
        assert invocation_event.child_workflow_id == child_workflow_id
        assert invocation_event.occurred_at == completed_at
        assert any(call.args[0] == expected_reconciliation_message for call in log_info.call_args_list)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("subworkflow_status", [ActivityStatus.RUNNING, ActivityStatus.PENDING])
    async def test_completed_workflow_finalizes_subworkflow_and_downstream_rows(
        self,
        subworkflow_status: ActivityStatus,
    ) -> None:
        """Startup recovery finalizes activity rows from the Temporal close event."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = subworkflow_status
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.WAIT
        downstream_activity.status = ActivityStatus.PENDING
        downstream_activity.started_at = None
        skipped_activity = Mock(spec=ActivityExecution)
        skipped_activity.activity_name = "release_not_ok"
        skipped_activity.node_type = NodeType.WAIT
        skipped_activity.status = ActivityStatus.PENDING
        skipped_activity.started_at = None
        execution.activities = [subworkflow_activity, downstream_activity, skipped_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "completed",
                "completed_nodes": ["invoke_release", "release_ok"],
                "failed_activities": {},
            }
        ).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot,
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED
        assert subworkflow_activity.status == ActivityStatus.COMPLETED
        assert downstream_activity.status == ActivityStatus.COMPLETED
        assert skipped_activity.status == ActivityStatus.SKIPPED
        mock_session.commit.assert_awaited()
        mock_snapshot.assert_awaited_once()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("subworkflow_status", [ActivityStatus.RUNNING, ActivityStatus.PENDING])
    async def test_terminal_execution_repairs_subworkflow_row_without_duplicate_event(
        self,
        subworkflow_status: ActivityStatus,
    ) -> None:
        """A terminal row repair updates history without dispatching completion again."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = ExecutionStatus.COMPLETED
        parent_execution_id = uuid4()
        parent_workflow_id = uuid4()
        execution.workflow_id = uuid4()
        execution.execution_metadata = {
            "parent_execution_id": str(parent_execution_id),
            "parent_node_id": "invoke_release",
            "workflow_name": "Child workflow",
        }
        parent_execution = Mock(spec=Execution)
        parent_execution.workflow_id = parent_workflow_id
        parent_workflow = Mock(spec=Workflow)
        parent_workflow.name = "Parent workflow"
        mock_session.get = AsyncMock(side_effect=[parent_execution, parent_workflow])

        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = subworkflow_status
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.WAIT
        downstream_activity.status = ActivityStatus.PENDING
        downstream_activity.started_at = None
        execution.activities = [subworkflow_activity, downstream_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps({"status": "completed", "completed_nodes": ["invoke_release", "release_ok"]}).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )
        telemetry_registry = Mock()
        telemetry_registry.is_initialized.return_value = True

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.services.activity_execution_state.get_telemetry_registry",
                return_value=telemetry_registry,
            ),
            patch.object(service, "_dispatch_audit_event") as dispatch_event,
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot,
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED
        assert subworkflow_activity.status == ActivityStatus.COMPLETED
        assert downstream_activity.status == ActivityStatus.COMPLETED
        mock_session.commit.assert_awaited()
        mock_snapshot.assert_awaited_once()
        dispatch_event.assert_not_called()

    @pytest.mark.asyncio
    async def test_terminal_execution_status_is_aligned_with_temporal_close_event(self) -> None:
        """When persisted terminal state disagrees, Temporal close history is authoritative."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = ExecutionStatus.COMPLETED
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_child"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = ActivityStatus.PENDING
        subworkflow_activity.started_at = None
        execution.activities = [subworkflow_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])
        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps({"status": "failed", "failed_activities": {"invoke_child": "child failed"}}).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
            patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock) as telemetry,
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.FAILED
        assert execution.error_details == "invoke_child: child failed"
        assert subworkflow_activity.status == ActivityStatus.FAILED
        mock_session.commit.assert_awaited_once()
        telemetry.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("parent_status", "expected_child_status"),
        [
            (ExecutionStatus.FAILED, ExecutionStatus.FAILED),
            (ExecutionStatus.CANCELLED, ExecutionStatus.CANCELLED),
        ],
    )
    async def test_missing_temporal_workflow_terminalizes_orphan_child_from_parent_state(
        self,
        parent_status: ExecutionStatus,
        expected_child_status: ExecutionStatus,
    ) -> None:
        """A prepared child whose terminal parent is done cannot remain PENDING forever."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.status = ExecutionStatus.PENDING
        parent_id = uuid4()
        child.execution_metadata = {"parent_execution_id": str(parent_id)}
        parent = Mock(spec=Execution)
        parent.status = parent_status
        parent.completed_at = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)

        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as publish_snapshot:
            outcome = await service._reconcile_single_execution(child)

        assert outcome == "reconciled"
        assert child.status == expected_child_status
        assert child.completed_at == parent.completed_at
        assert child.error_details
        mock_session.commit.assert_awaited_once()
        publish_snapshot.assert_awaited_once_with(child.id, "final_snapshot")

    @pytest.mark.asyncio
    async def test_missing_temporal_child_is_left_pending_while_parent_is_active(self) -> None:
        """Replay may still schedule the child while its parent workflow remains open."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {"parent_execution_id": str(uuid4())}
        parent = Mock(spec=Execution)
        parent.status = ExecutionStatus.RUNNING

        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        outcome = await service._reconcile_single_execution(child)

        assert outcome == "skipped"
        assert child.status == ExecutionStatus.PENDING
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_missing_temporal_terminal_execution_warns_about_unfinished_activity_rows(self) -> None:
        """A terminal row with a missing Temporal run is left intact but logged for follow-up."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = ExecutionStatus.COMPLETED
        unfinished_activity = Mock(spec=ActivityExecution)
        unfinished_activity.id = uuid4()
        unfinished_activity.activity_name = "invoke_child"
        unfinished_activity.status = ActivityStatus.RUNNING
        execution.activities = [unfinished_activity]

        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        _target = "syntara.workflow_runtime.engines.temporal.services.activity_sync_service.logger.warning"
        with patch(_target) as log_warning:
            outcome = await service._reconcile_single_execution(execution)

        assert outcome == "skipped"
        mock_session.commit.assert_not_awaited()
        log_warning.assert_called_once_with(
            "Temporal workflow is missing for terminal execution with unfinished activity rows",
            execution_id=execution.id,
            execution_status=ExecutionStatus.COMPLETED.value,
            activity_ids=[unfinished_activity.id],
            activity_names=["invoke_child"],
            activity_statuses=[ActivityStatus.RUNNING.value],
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("execution_status", [ExecutionStatus.PENDING, ExecutionStatus.RUNNING])
    async def test_missing_temporal_unscheduled_root_is_terminalized_with_recovery_error(
        self,
        execution_status: ExecutionStatus,
    ) -> None:
        """An unscheduled root with no Temporal history cannot remain falsely active."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = execution_status
        execution.execution_metadata = {}

        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        outcome = await service._reconcile_single_execution(execution)

        assert outcome == "reconciled"
        assert execution.status == ExecutionStatus.FAILED
        assert "outcome could not be confirmed" in execution.error_details
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_missing_temporal_subworkflow_child_dispatches_recovery_telemetry(self) -> None:
        """D5: a sub-workflow child recovered without a Temporal workflow still emits telemetry.

        So recovered children are not a blind spot in adoption/invocation metrics.
        """
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {
            "parent_execution_id": str(uuid4()),
            "parent_node_id": "invoke_child",
        }
        parent_execution = Mock(spec=Execution)
        parent_execution.status = ExecutionStatus.COMPLETED
        parent_execution.completed_at = datetime.now(UTC)
        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent_execution)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        with (
            patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock) as telemetry,
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            outcome = await service._reconcile_single_execution(child)

        assert outcome == "reconciled"
        assert child.status in {ExecutionStatus.FAILED, ExecutionStatus.CANCELLED}
        telemetry.assert_awaited_once()
        # recovery telemetry carries a terminal status (expected event + execution context)
        assert telemetry.await_args is not None
        assert any(arg in {ExecutionStatus.FAILED, ExecutionStatus.CANCELLED} for arg in telemetry.await_args.args)

    @pytest.mark.asyncio
    async def test_missing_temporal_scheduled_root_remains_pending(self) -> None:
        """The scheduler owns pending records that have not yet been started in Temporal."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = ExecutionStatus.PENDING
        execution.execution_metadata = {"schedule_id": "scheduled-workflow"}
        mock_result = Mock()
        mock_result.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        outcome = await service._reconcile_single_execution(execution)

        assert outcome == "skipped"
        assert execution.status == ExecutionStatus.PENDING
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_missing_temporal_child_with_invalid_parent_id_is_failed_explicitly(self) -> None:
        """Corrupt child lineage must be surfaced rather than left PENDING on every restart."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {"parent_execution_id": "not-a-uuid"}
        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            outcome = await service._reconcile_single_execution(child)

        assert outcome == "reconciled"
        assert child.status == ExecutionStatus.FAILED
        assert "invalid parent ID" in child.error_details
        mock_session.get.assert_not_awaited()
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_missing_temporal_running_child_is_not_terminalized_from_parent_state(self) -> None:
        """A RUNNING row without retained Temporal history cannot be safely reconstructed."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.execution_metadata = {"parent_execution_id": str(uuid4()), "sub_workflow_depth": 1}
        parent = Mock(spec=Execution)
        parent.status = ExecutionStatus.RUNNING

        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        outcome = await service._reconcile_single_execution(child)

        assert outcome == "skipped"
        assert child.status == ExecutionStatus.RUNNING
        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_missing_temporal_running_child_is_failed_when_parent_is_terminal(self) -> None:
        """Unrecoverable child history is surfaced as failure, not left running indefinitely."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.execution_metadata = {"parent_execution_id": str(uuid4()), "sub_workflow_depth": 1}
        active_child_node = Mock(spec=ActivityExecution)
        active_child_node.activity_name = "child_action"
        active_child_node.status = ActivityStatus.RUNNING
        active_child_node.started_at = None
        pending_child_node = Mock(spec=ActivityExecution)
        pending_child_node.activity_name = "child_later"
        pending_child_node.status = ActivityStatus.PENDING
        pending_child_node.started_at = None
        child.activities = [active_child_node, pending_child_node]
        parent = Mock(spec=Execution)
        parent.status = ExecutionStatus.FAILED
        parent.completed_at = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)

        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            outcome = await service._reconcile_single_execution(child)

        assert outcome == "reconciled"
        assert child.status == ExecutionStatus.FAILED
        assert active_child_node.status == ActivityStatus.FAILED
        assert "completion could not be confirmed" in active_child_node.error_details
        assert pending_child_node.status == ActivityStatus.SKIPPED
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_missing_temporal_child_is_cancelled_when_parent_was_cancelled(self) -> None:
        """A cancelled parent leaves its unrecoverable in-flight child CANCELLED, not FAILED."""
        service, mock_session, mock_client = self._make_service()
        child = self._make_stale_execution()
        child.execution_metadata = {"parent_execution_id": str(uuid4()), "sub_workflow_depth": 1}
        active_child_node = Mock(spec=ActivityExecution)
        active_child_node.activity_name = "child_action"
        active_child_node.status = ActivityStatus.RUNNING
        active_child_node.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        pending_child_node = Mock(spec=ActivityExecution)
        pending_child_node.activity_name = "child_later"
        pending_child_node.status = ActivityStatus.PENDING
        pending_child_node.started_at = None
        child.activities = [active_child_node, pending_child_node]
        parent = Mock(spec=Execution)
        parent.status = ExecutionStatus.CANCELLED
        parent.completed_at = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)

        mock_result = Mock()
        mock_result.one_or_none.return_value = child
        mock_session.exec = AsyncMock(return_value=mock_result)
        mock_session.get = AsyncMock(return_value=parent)
        mock_handle = AsyncMock()
        mock_handle.describe = AsyncMock(side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b""))
        mock_client.get_workflow_handle = Mock(return_value=mock_handle)

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            outcome = await service._reconcile_single_execution(child)

        assert outcome == "reconciled"
        assert child.status == ExecutionStatus.CANCELLED
        assert active_child_node.status == ActivityStatus.CANCELLED
        assert pending_child_node.status == ActivityStatus.SKIPPED
        assert child.completed_at == parent.completed_at
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_pending_child_is_rechecked_after_parent_terminalizes(self) -> None:
        """A parent closing in this scan cannot leave its prepared child orphaned."""
        service, mock_session, mock_client = self._make_service()
        parent = self._make_stale_execution()
        parent.execution_metadata = {}
        child = self._make_stale_execution()
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {
            "parent_execution_id": str(parent.id),
            "sub_workflow_depth": 1,
        }
        parent_activity = Mock(spec=ActivityExecution)
        parent_activity.node_type = NodeType.SUB_WORKFLOW
        parent_activity.status = ActivityStatus.PENDING
        parent_activity.activity_name = "invoke_child"
        parent.activities = [parent_activity]
        parent.completed_at = None

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps(
            {"status": "failed", "failed_activities": {"invoke_child": "child did not start"}}
        ).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]

        parent_handle = self._make_temporal_handle("COMPLETED", events=[mock_event])
        missing_child_handle = AsyncMock()
        missing_child_handle.describe = AsyncMock(
            side_effect=RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b"")
        )
        mock_client.get_workflow_handle = Mock(
            side_effect=lambda workflow_id: (
                missing_child_handle if workflow_id == child.temporal_workflow_id else parent_handle
            ),
        )

        mock_result_list = Mock()
        mock_result_list.all.return_value = [parent, child]
        mock_result_parent = Mock()
        mock_result_parent.one_or_none.return_value = parent
        mock_result_child = Mock()
        mock_result_child.one_or_none.return_value = child
        mock_session.exec = AsyncMock(
            side_effect=[mock_result_list, mock_result_child, mock_result_parent, mock_result_child]
        )
        mock_session.get = AsyncMock(side_effect=[parent, parent])

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            await service.reconcile_stale_executions()

        assert parent.status == ExecutionStatus.FAILED
        assert parent_activity.status == ActivityStatus.FAILED
        assert child.status == ExecutionStatus.FAILED
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    async def test_nested_children_are_rechecked_parent_first(self) -> None:
        """A parent terminalized in the scan lets recovery cascade through nested children."""
        service, _mock_session, _mock_client = self._make_service()
        root = cast("Execution", self._make_stale_execution())
        root.execution_metadata = {}
        child = cast("Execution", self._make_stale_execution())
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {
            "parent_execution_id": str(root.id),
            "sub_workflow_depth": 1,
        }
        grandchild = cast("Execution", self._make_stale_execution())
        grandchild.status = ExecutionStatus.PENDING
        grandchild.execution_metadata = {
            "parent_execution_id": str(child.id),
            "sub_workflow_depth": 2,
        }
        executions = [grandchild, child, root]
        execution_by_id = {execution.id: execution for execution in executions}
        reconciliation_order: list[tuple[UUID, bool]] = []

        async def reconcile(execution: Execution, *, recheck: bool = False) -> Literal["reconciled", "skipped"]:
            reconciliation_order.append((execution.id, recheck))
            if execution is root:
                execution.status = ExecutionStatus.COMPLETED
                return "reconciled"
            parent_metadata = execution.execution_metadata
            assert isinstance(parent_metadata, dict)
            parent_id = UUID(parent_metadata["parent_execution_id"])
            parent = execution_by_id[parent_id]
            if parent.status not in TERMINAL_EXECUTION_STATUSES:
                return "skipped"
            execution.status = ExecutionStatus.FAILED
            return "reconciled"

        with patch.object(service, "_reconcile_one_safely", side_effect=reconcile):
            reconciled_count = await service._reconcile_execution_batch(executions)

        assert reconciled_count == 3
        assert child.status == ExecutionStatus.FAILED
        assert grandchild.status == ExecutionStatus.FAILED
        assert reconciliation_order == [
            (grandchild.id, False),
            (child.id, False),
            (root.id, False),
            (child.id, True),
            (grandchild.id, True),
        ]

    @pytest.mark.asyncio
    async def test_timed_out_temporal_run_marks_active_subworkflow_failed(self) -> None:
        """A Temporal workflow timeout must not turn an in-flight node into SKIPPED."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        active_subworkflow = Mock(spec=ActivityExecution)
        active_subworkflow.activity_name = "invoke_child"
        active_subworkflow.node_type = NodeType.SUB_WORKFLOW
        active_subworkflow.status = ActivityStatus.RUNNING
        active_subworkflow.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        pending_node = Mock(spec=ActivityExecution)
        pending_node.activity_name = "after_child"
        pending_node.node_type = NodeType.SCRIPT_PYTHON
        pending_node.status = ActivityStatus.PENDING
        pending_node.started_at = None
        execution.activities = [active_subworkflow, pending_node]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])
        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("TIMED_OUT", events=[mock_event]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.FAILED
        assert active_subworkflow.status == ActivityStatus.FAILED
        assert active_subworkflow.error_details == "Workflow execution timed out before the activity completed."
        assert pending_node.status == ActivityStatus.SKIPPED

    @pytest.mark.asyncio
    async def test_completed_workflow_finalizes_detached_subworkflow_and_downstream_rows(self) -> None:
        """Stale reconciliation closes activity rows using the Temporal close-event result."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = ActivityStatus.RUNNING
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.WAIT
        downstream_activity.status = ActivityStatus.PENDING
        downstream_activity.started_at = None
        skipped_activity = Mock(spec=ActivityExecution)
        skipped_activity.activity_name = "release_not_ok"
        skipped_activity.node_type = NodeType.WAIT
        skipped_activity.status = ActivityStatus.PENDING
        skipped_activity.started_at = None
        detached_activity = Mock(spec=ActivityExecution)
        detached_activity.activity_name = "slow_branch"
        detached_activity.node_type = NodeType.SCRIPT_PYTHON
        detached_activity.status = ActivityStatus.RUNNING
        detached_activity.started_at = datetime(2026, 1, 1, 0, 2, tzinfo=UTC)
        execution.activities = [subworkflow_activity, downstream_activity, skipped_activity, detached_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "completed",
                "completed_nodes": ["invoke_release", "release_ok"],
                "failed_activities": {},
                "detached_nodes": ["slow_branch"],
            }
        ).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot,
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED
        assert subworkflow_activity.status == ActivityStatus.COMPLETED
        assert downstream_activity.status == ActivityStatus.COMPLETED
        assert skipped_activity.status == ActivityStatus.SKIPPED
        assert detached_activity.status == ActivityStatus.CANCELLED
        assert detached_activity.completed_at == mock_event.event_time
        mock_session.commit.assert_awaited()
        mock_snapshot.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_legacy_completion_recovers_started_detached_row_as_cancelled(self) -> None:
        """Older completion payloads still preserve already-started detached work."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        parent_completed_at = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        detached_activity = Mock(spec=ActivityExecution)
        detached_activity.activity_name = "slow_branch"
        detached_activity.node_type = NodeType.SCRIPT_PYTHON
        detached_activity.status = ActivityStatus.RUNNING
        detached_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        detached_activity.completed_at = None
        not_started_activity = Mock(spec=ActivityExecution)
        not_started_activity.activity_name = "never_started"
        not_started_activity.node_type = NodeType.SCRIPT_PYTHON
        not_started_activity.status = ActivityStatus.PENDING
        not_started_activity.started_at = None
        not_started_activity.completed_at = None
        execution.activities = [detached_activity, not_started_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = parent_completed_at
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps({"status": "completed", "completed_nodes": [], "failed_activities": {}}).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert detached_activity.status == ActivityStatus.CANCELLED
        assert detached_activity.completed_at == parent_completed_at
        assert not_started_activity.status == ActivityStatus.SKIPPED
        assert not_started_activity.completed_at == parent_completed_at
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    async def test_recovery_preserves_cancelled_subworkflow_step_and_reason(self) -> None:
        """A cancelled Sub-workflow step remains CANCELLED instead of becoming SKIPPED."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        cancellation_reason = "Child execution was cancelled by the parent"
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = ActivityStatus.RUNNING
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.WAIT
        downstream_activity.status = ActivityStatus.PENDING
        downstream_activity.started_at = None
        execution.activities = [subworkflow_activity, downstream_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps(
            {
                "status": "completed_with_errors",
                "failed_activities": {},
                "completed_nodes": [],
                "cancelled_activities": {"invoke_release": cancellation_reason},
            }
        ).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED_WITH_ERRORS
        assert subworkflow_activity.status == ActivityStatus.CANCELLED
        assert subworkflow_activity.error_details == cancellation_reason
        assert downstream_activity.status == ActivityStatus.SKIPPED
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("parent_close_event_type", "temporal_status", "expected_error"),
        [
            (EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED, "FAILED", "Downstream operation failed"),
            (
                EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
                "TIMED_OUT",
                "Workflow execution timed out before the activity completed.",
            ),
        ],
    )
    async def test_recovery_preserves_completed_child_and_fails_active_downstream_without_parent_result(
        self,
        parent_close_event_type: int,
        temporal_status: str,
        expected_error: str,
    ) -> None:
        """A completed child stays completed while active downstream work fails with its parent."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        child_execution_id = str(uuid4())
        child_completed_at = datetime(2026, 1, 1, 0, 3, tzinfo=UTC)
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = ActivityStatus.RUNNING
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        subworkflow_activity.runtime_metadata = {"child_execution_id": child_execution_id}
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.SCRIPT_PYTHON
        downstream_activity.status = ActivityStatus.RUNNING
        downstream_activity.started_at = datetime(2026, 1, 1, 0, 4, tzinfo=UTC)
        execution.activities = [subworkflow_activity, downstream_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        child_completed_event = Mock()
        child_completed_event.event_type = EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED
        child_completed_event.event_time = child_completed_at
        child_payload = Mock()
        child_payload.data = json.dumps({"status": "completed"}).encode()
        child_attrs = Mock()
        child_attrs.workflow_execution = Mock(workflow_id=f"release-child-{child_execution_id}")
        child_attrs.result = Mock(payloads=[child_payload])
        child_completed_event.child_workflow_execution_completed_event_attributes = child_attrs

        parent_failed_event = Mock()
        parent_failed_event.event_type = parent_close_event_type
        parent_failed_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        if parent_close_event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED:
            parent_failed_event.workflow_execution_failed_event_attributes = Mock(
                failure=Mock(message="Downstream operation failed")
            )
        handle = self._make_temporal_handle(temporal_status, events=[parent_failed_event])

        async def fetch_history_events() -> AsyncIterator[Mock]:
            for event in (child_completed_event, parent_failed_event):
                yield event

        handle.fetch_history_events = fetch_history_events
        mock_client.get_workflow_handle = Mock(return_value=handle)

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.FAILED
        assert subworkflow_activity.status == ActivityStatus.COMPLETED
        assert subworkflow_activity.completed_at == child_completed_at
        assert downstream_activity.status == ActivityStatus.FAILED
        assert downstream_activity.error_details == expected_error
        assert downstream_activity.completed_at == parent_failed_event.event_time
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    async def test_terminal_execution_with_running_subworkflow_row_is_repaired(self) -> None:
        """Recovery repairs old terminal execution rows without duplicating invocation events."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = ExecutionStatus.COMPLETED
        parent_execution_id = uuid4()
        parent_workflow_id = uuid4()
        execution.workflow_id = uuid4()
        execution.execution_metadata = {
            "parent_execution_id": str(parent_execution_id),
            "parent_node_id": "invoke_release",
            "workflow_name": "Child workflow",
        }
        parent_execution = Mock(spec=Execution)
        parent_execution.workflow_id = parent_workflow_id
        parent_workflow = Mock(spec=Workflow)
        parent_workflow.name = "Parent workflow"
        mock_session.get = AsyncMock(side_effect=[parent_execution, parent_workflow])
        subworkflow_activity = Mock(spec=ActivityExecution)
        subworkflow_activity.activity_name = "invoke_release"
        subworkflow_activity.node_type = NodeType.SUB_WORKFLOW
        subworkflow_activity.status = ActivityStatus.RUNNING
        subworkflow_activity.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        downstream_activity = Mock(spec=ActivityExecution)
        downstream_activity.activity_name = "release_ok"
        downstream_activity.node_type = NodeType.WAIT
        downstream_activity.status = ActivityStatus.PENDING
        downstream_activity.started_at = None
        execution.activities = [subworkflow_activity, downstream_activity]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = Mock()
        payload = Mock()
        payload.data = json.dumps({"status": "completed", "completed_nodes": ["invoke_release", "release_ok"]}).encode()
        mock_event.workflow_execution_completed_event_attributes.result.payloads = [payload]
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )
        telemetry_registry = Mock()
        telemetry_registry.is_initialized.return_value = True

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.services.activity_execution_state.get_telemetry_registry",
                return_value=telemetry_registry,
            ),
            patch.object(service, "_dispatch_audit_event") as dispatch_event,
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot,
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED
        assert subworkflow_activity.status == ActivityStatus.COMPLETED
        assert downstream_activity.status == ActivityStatus.COMPLETED
        mock_session.commit.assert_awaited()
        mock_snapshot.assert_awaited_once()
        dispatch_event.assert_not_called()

    @pytest.mark.asyncio
    async def test_completed_at_before_created_at_is_adjusted(self) -> None:
        """When event_time <= created_at, completed_at is bumped to created_at + 1 microsecond."""
        from datetime import timedelta

        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        created_at = execution.created_at

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2025, 12, 31, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED
        assert execution.completed_at == created_at + timedelta(microseconds=1)

    @pytest.mark.asyncio
    async def test_failed_workflow_updates_db(self) -> None:
        """Execution is updated to FAILED when Temporal workflow failed."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_failed_event_attributes = Mock()
        mock_event.workflow_execution_failed_event_attributes.failure = Mock()
        mock_event.workflow_execution_failed_event_attributes.failure.message = "activity timed out"
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("FAILED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.FAILED
        assert execution.error_details == "activity timed out"

    @pytest.mark.asyncio
    async def test_still_running_in_temporal_is_skipped(self) -> None:
        """Executions still running in Temporal are skipped to avoid duplicate monitoring."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()

        mock_result = Mock()
        mock_result.all.return_value = [execution]
        mock_session.exec = AsyncMock(return_value=mock_result)

        mock_client.get_workflow_handle = Mock(return_value=self._make_temporal_handle("RUNNING"))

        await service.reconcile_stale_executions()

        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_temporal_error_continues_to_next(self) -> None:
        """A Temporal error on one execution doesn't block reconciling others."""
        from temporalio.exceptions import TemporalError

        service, mock_session, mock_client = self._make_service()
        exec_bad = self._make_stale_execution()
        exec_good = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [exec_bad, exec_good]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = exec_good
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_handle_bad = AsyncMock()
        mock_handle_bad.describe = AsyncMock(side_effect=TemporalError("connection lost"))

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None

        mock_client.get_workflow_handle = Mock(
            side_effect=lambda wf_id: (
                mock_handle_bad
                if wf_id == exec_bad.temporal_workflow_id
                else self._make_temporal_handle("COMPLETED", events=[mock_event])
            ),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert exec_good.status == ExecutionStatus.COMPLETED

    @pytest.mark.asyncio
    @pytest.mark.parametrize("persisted_status", [ExecutionStatus.RUNNING, ExecutionStatus.FAILED])
    async def test_missing_close_event_forces_failed_and_finalizes_subworkflow(
        self,
        persisted_status: ExecutionStatus,
    ) -> None:
        """A missing close event does not leave a terminal Sub-workflow row running."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()
        execution.status = persisted_status
        if persisted_status == ExecutionStatus.FAILED:
            execution.error_details = "existing terminal failure"
        active_subworkflow = Mock(spec=ActivityExecution)
        active_subworkflow.activity_name = "invoke_child"
        active_subworkflow.node_type = NodeType.SUB_WORKFLOW
        active_subworkflow.status = ActivityStatus.RUNNING
        active_subworkflow.started_at = datetime(2026, 1, 1, 0, 1, tzinfo=UTC)
        pending_node = Mock(spec=ActivityExecution)
        pending_node.activity_name = "after_child"
        pending_node.node_type = NodeType.SCRIPT_PYTHON
        pending_node.status = ActivityStatus.PENDING
        pending_node.started_at = None
        execution.activities = [active_subworkflow, pending_node]

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[]),
        )

        with (
            patch.object(service, "_child_completion_times", new_callable=AsyncMock, return_value={}),
            patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock),
            patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        ):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.FAILED
        if persisted_status == ExecutionStatus.RUNNING:
            assert "close event could not be retrieved" in execution.error_details
        else:
            assert execution.error_details == "existing terminal failure"
        assert active_subworkflow.status == ActivityStatus.FAILED
        assert active_subworkflow.error_details == "Temporal close event could not be retrieved."
        assert pending_node.status == ActivityStatus.SKIPPED
        mock_session.commit.assert_awaited()

    @pytest.mark.asyncio
    async def test_generic_exception_continues_to_next(self) -> None:
        """A non-Temporal exception on one execution doesn't block others."""
        service, mock_session, mock_client = self._make_service()
        exec_bad = self._make_stale_execution()
        exec_good = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [exec_bad, exec_good]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = exec_good
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_handle_bad = AsyncMock()
        mock_handle_bad.describe = AsyncMock(side_effect=RuntimeError("unexpected"))

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None

        mock_client.get_workflow_handle = Mock(
            side_effect=lambda wf_id: (
                mock_handle_bad
                if wf_id == exec_bad.temporal_workflow_id
                else self._make_temporal_handle("COMPLETED", events=[mock_event])
            ),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert exec_good.status == ExecutionStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_db_query_failure_is_caught(self) -> None:
        """Exception during initial DB query is caught and logged."""
        service, mock_session, _mock_client = self._make_service()
        mock_session.exec = AsyncMock(side_effect=RuntimeError("db connection lost"))

        await service.reconcile_stale_executions()

    @pytest.mark.asyncio
    async def test_already_reconciled_execution_skipped(self) -> None:
        """Execution that was already updated by another worker is skipped."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]

        fresh_execution = self._make_stale_execution(execution_id=execution.id)
        fresh_execution.status = ExecutionStatus.FAILED
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = fresh_execution
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot:
            await service.reconcile_stale_executions()
            mock_snapshot.assert_not_awaited()

        mock_session.commit.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_deleted_execution_during_reconcile_skipped(self) -> None:
        """Execution deleted between initial query and re-fetch is skipped."""
        service, mock_session, mock_client = self._make_service()
        execution = self._make_stale_execution()

        mock_result_list = Mock()
        mock_result_list.all.return_value = [execution]
        mock_result_single = Mock()
        mock_result_single.one_or_none.return_value = None
        mock_session.exec = AsyncMock(side_effect=[mock_result_list, mock_result_single])

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock) as mock_snapshot:
            await service.reconcile_stale_executions()
            mock_snapshot.assert_not_awaited()

        mock_session.commit.assert_not_awaited()

    def _make_paused_approval_execution(self) -> Mock:
        """Create a mock execution PAUSED awaiting an approval decision."""
        execution = Mock(spec=Execution)
        execution.id = uuid4()
        execution.temporal_workflow_id = f"workflow-{execution.id}"
        execution.status = ExecutionStatus.PAUSED
        execution.created_at = datetime(2026, 1, 1, tzinfo=UTC)
        execution.activities = []
        return execution

    @staticmethod
    def _status_query_matches(stmt: Select[tuple[Execution]], status: ExecutionStatus) -> bool:
        """Return True if a status-filtering ``select(Execution)`` statement matches ``status``.

        Compiles the real statement with literal binds so this holds regardless
        of whether the filter is a plain equality, an ``IN`` clause, or an
        ``OR`` chain of equalities.
        """
        compiled = str(stmt.compile(compile_kwargs={"literal_binds": True})).lower()
        return f"'{status.value}'" in compiled

    @pytest.mark.asyncio
    async def test_paused_approval_execution_is_reconciled_after_worker_restart(self) -> None:
        """A worker restart must not leave an approval-paused execution stuck forever.

        The underlying Temporal workflow can finish (the approval gets decided
        and downstream nodes run) while the worker that was monitoring it is
        down. Startup reconciliation must bring a PAUSED execution's DB status
        in line with Temporal's terminal status, the same way it already does
        for RUNNING (see test_completed_workflow_updates_db above) — otherwise
        the run is stuck showing "Paused - Pending Approval" forever even
        though it finished.
        """
        service, mock_session, mock_client = self._make_service()
        execution = self._make_paused_approval_execution()

        mock_event = Mock()
        mock_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
        mock_event.event_time = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
        mock_event.workflow_execution_completed_event_attributes = None
        mock_client.get_workflow_handle = Mock(
            return_value=self._make_temporal_handle("COMPLETED", events=[mock_event]),
        )

        async def _exec(stmt: Select[tuple[Execution]]) -> Mock:
            result = Mock()
            result.all.return_value = [execution] if self._status_query_matches(stmt, execution.status) else []
            result.one_or_none.return_value = execution
            return result

        mock_session.exec = _exec

        with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
            await service.reconcile_stale_executions()

        assert execution.status == ExecutionStatus.COMPLETED


class TestQueryActivityIoOutputMerge:
    """Test _query_activity_io merges partial output with final output."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())

    @pytest.mark.asyncio
    async def test_merges_partial_output_with_queried_output(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {"param": "value"},
            {"status": "completed", "result": "done"},
        ]
        initial_partial = {"invocation_id": "abc-123"}
        activity_data: dict[str, Any] = {"status": ActivityStatus.FAILED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data is not None
        assert output_data["invocation_id"] == "abc-123"
        assert output_data["status"] == "completed"
        assert output_data["result"] == "done"

    @pytest.mark.asyncio
    async def test_queried_output_takes_precedence_on_conflict(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            {"status": "completed", "invocation_id": "updated-id"},
        ]
        initial_partial = {"invocation_id": "original-id", "status": "running"}
        activity_data: dict[str, Any] = {"status": ActivityStatus.FAILED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data is not None
        assert output_data["invocation_id"] == "updated-id"
        assert output_data["status"] == "completed"

    @pytest.mark.asyncio
    async def test_no_partial_output_returns_queried_output_only(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            {"status": "completed"},
        ]
        activity_data: dict[str, Any] = {"status": ActivityStatus.FAILED}

        _, output_data = await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

        assert output_data == {"status": "completed"}

    @pytest.mark.asyncio
    async def test_no_queried_output_returns_partial_output(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
        ]
        initial_partial = {"invocation_id": "abc-123"}
        activity_data: dict[str, Any] = {"status": ActivityStatus.FAILED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data == {"invocation_id": "abc-123"}

    @pytest.mark.asyncio
    async def test_queries_loop_iteration_with_named_args(self) -> None:
        """Loop I/O queries pass both activity ID and iteration via ``args``."""
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [{"value": 2}, {"stdout": "2\\n"}]
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED, "iteration": 1}

        input_data, output_data = await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

        assert input_data == {"value": 2}
        assert output_data == {"stdout": "2\\n"}
        assert mock_handle.query.await_args_list == [
            call("get_activity_input", args=["my-activity", 1]),
            call("get_activity_output", args=["my-activity", 1]),
        ]

    @pytest.mark.asyncio
    async def test_completed_query_returns_output_skips_update(self) -> None:
        """When query returns output for a completed activity, no update is needed."""
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {"param": "value"},
            {"status": "completed", "output": "result"},
        ]
        initial_partial = {"job_id": 42}
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        mock_handle.execute_update.assert_not_awaited()
        assert output_data is not None
        assert output_data["job_id"] == 42
        assert output_data["status"] == "completed"
        assert output_data["output"] == "result"

    @pytest.mark.asyncio
    async def test_completed_query_none_falls_back_to_update(self) -> None:
        """When query returns None for a completed activity, fall back to update."""
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
        ]
        mock_handle.execute_update.return_value = {"status": "completed", "output": "result"}
        initial_partial = {"job_id": 42}
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        mock_handle.execute_update.assert_awaited_once_with("get_activity_output_when_ready", "my-activity")
        assert output_data is not None
        assert output_data["job_id"] == 42
        assert output_data["status"] == "completed"
        assert output_data["output"] == "result"

    @pytest.mark.asyncio
    async def test_completed_update_fails_workflow_done_retries_query(self) -> None:
        """When update fails with NOT_FOUND (workflow completed), retry query immediately."""
        from temporalio.service import RPCError, RPCStatusCode

        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
            {"status": "completed", "output": "result"},
        ]
        mock_handle.execute_update.side_effect = RPCError(
            "workflow execution not found",
            RPCStatusCode.NOT_FOUND,
            b"",
        )
        initial_partial = {"job_id": 42}
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data is not None
        assert output_data["job_id"] == 42
        assert output_data["status"] == "completed"
        assert output_data["output"] == "result"
        assert mock_handle.query.await_count == 3

    @pytest.mark.asyncio
    async def test_completed_update_fails_non_not_found_propagates(self) -> None:
        """When update fails with a non-NOT_FOUND RPCError, it propagates to the outer handler."""
        from temporalio.service import RPCError, RPCStatusCode

        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
        ]
        mock_handle.execute_update.side_effect = RPCError(
            "internal server error",
            RPCStatusCode.INTERNAL,
            b"",
        )
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

        assert output_data is None

    @pytest.mark.asyncio
    async def test_completed_update_timeout_returns_partial(self) -> None:
        """When wait_condition times out (30s), output falls back to initial_output_data."""
        from temporalio.exceptions import ApplicationError

        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
        ]
        mock_handle.execute_update.side_effect = ApplicationError("timed out")
        initial_partial = {"job_id": 42}
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data == {"job_id": 42}

    @pytest.mark.asyncio
    async def test_completed_retry_query_returns_none(self) -> None:
        """When workflow completed but retry query still returns None, falls back to partial."""
        from temporalio.service import RPCError, RPCStatusCode

        mock_handle = AsyncMock()
        mock_handle.query.side_effect = [
            {},
            None,
            None,
        ]
        mock_handle.execute_update.side_effect = RPCError(
            "workflow execution not found",
            RPCStatusCode.NOT_FOUND,
            b"",
        )
        initial_partial = {"job_id": 42}
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        _, output_data = await self.service._query_activity_io(
            mock_handle, "my-activity", activity_data, initial_partial
        )

        assert output_data == {"job_id": 42}


class TestNonTerminalIoQuerySkip:
    """_query_activity_io must not be called for non-terminal activity status updates."""

    def setup_method(self) -> None:
        self.mock_session_factory = Mock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory)
        self.execution_id = uuid4()

    def _build_activity_data(self, status: ActivityStatus) -> dict[str, Any]:
        return {
            "activity_id": "script_1",
            "activity_name": "script_1",
            "_is_loop_iteration": False,
            "_is_loop_control": False,
            "status": status,
            "started_at": None,
            "completed_at": None,
            "error_details": None,
            "retry_count": 0,
            "iteration": None,
            "scheduled_at": datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC),
            "configured_timeout_seconds": None,
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "status",
        [ActivityStatus.PENDING, ActivityStatus.RUNNING, ActivityStatus.WAITING, ActivityStatus.RETRYING],
    )
    async def test_query_activity_io_skipped_for_non_terminal_with_input_already_stored(
        self, status: ActivityStatus
    ) -> None:
        """No Temporal query on subsequent non-terminal events once input is stored (query-storm guard)."""
        existing = Mock(spec=ActivityExecution)
        existing.activity_name = "script_1"
        existing.status = ActivityStatus.RUNNING  # already past first event
        existing.node_type = NodeType.SCRIPT_PYTHON
        existing.started_at = None
        existing.completed_at = None
        existing.input_data = {"host": "server-1"}  # input already fetched on the first event
        existing.output_data = None
        existing.error_details = None
        existing.retry_count = 0
        existing.iteration = None
        existing.updated_at = datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)

        metadata = create_test_metadata(execution_id=self.execution_id)
        session = Mock()

        with patch.object(self.service, "_query_activity_io", new_callable=AsyncMock) as mock_query:
            result = await self.service._process_single_activity_sync(
                metadata,
                Mock(),  # handle — should not be used
                self._build_activity_data(status),
                {"script_1": existing},
                session,
            )

        mock_query.assert_not_called()
        assert result is not None
        activity, _old_values, _is_new = result
        assert activity.status == status
        assert activity.input_data == {"host": "server-1"}  # preserved, not blanked

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "status",
        [ActivityStatus.PENDING, ActivityStatus.RUNNING, ActivityStatus.WAITING, ActivityStatus.RETRYING],
    )
    async def test_query_activity_io_fetches_input_once_on_first_non_terminal_event(
        self, status: ActivityStatus
    ) -> None:
        """First non-terminal event fetches input once so the UI input panel is populated mid-run."""
        existing = Mock(spec=ActivityExecution)
        existing.activity_name = "script_1"
        existing.status = ActivityStatus.PENDING  # initial DB status, input not yet stored
        existing.node_type = NodeType.SCRIPT_PYTHON
        existing.started_at = None
        existing.completed_at = None
        existing.input_data = {}  # empty → first event
        existing.output_data = None
        existing.error_details = None
        existing.retry_count = 0
        existing.iteration = None
        existing.updated_at = datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)

        metadata = create_test_metadata(execution_id=self.execution_id)
        session = Mock()

        with patch.object(
            self.service,
            "_query_activity_io",
            new_callable=AsyncMock,
            return_value=({"host": "server-1"}, None),
        ) as mock_query:
            result = await self.service._process_single_activity_sync(
                metadata,
                Mock(),
                self._build_activity_data(status),
                {"script_1": existing},
                session,
            )

        mock_query.assert_called_once()
        assert result is not None
        activity, _old_values, _is_new = result
        assert activity.status == status
        assert activity.input_data == {"host": "server-1"}

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "status",
        [ActivityStatus.COMPLETED, ActivityStatus.FAILED, ActivityStatus.CANCELLED],
    )
    async def test_query_activity_io_called_for_terminal(self, status: ActivityStatus) -> None:
        """Temporal I/O query IS made for terminal status updates."""
        existing = Mock(spec=ActivityExecution)
        existing.activity_name = "script_1"
        existing.status = ActivityStatus.RUNNING  # pre-terminal DB status
        existing.node_type = NodeType.SCRIPT_PYTHON
        existing.started_at = datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)
        existing.completed_at = None
        existing.input_data = {}
        existing.output_data = None
        existing.error_details = None
        existing.retry_count = 0
        existing.iteration = None
        existing.updated_at = datetime(2025, 1, 20, 10, 0, 0, tzinfo=UTC)

        activity_data = self._build_activity_data(status)
        if status == ActivityStatus.FAILED:
            activity_data["error_details"] = "Script failed"
        if status == ActivityStatus.CANCELLED:
            activity_data["error_details"] = "Activity was canceled"
        activity_data["completed_at"] = datetime(2025, 1, 20, 10, 5, 0, tzinfo=UTC)

        metadata = create_test_metadata(execution_id=self.execution_id)
        session = Mock()

        with patch.object(
            self.service,
            "_query_activity_io",
            new_callable=AsyncMock,
            return_value=({"input": "data"}, {"output": "data"}),
        ) as mock_query:
            result = await self.service._process_single_activity_sync(
                metadata,
                Mock(),
                activity_data,
                {"script_1": existing},
                session,
            )

        mock_query.assert_called_once()
        assert result is not None


class TestQueryActivityIoQueryFailure:
    """A failed Temporal query must be distinguishable from an empty answer."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())

    @pytest.mark.asyncio
    async def test_rpc_error_is_reraised(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = RPCError(
            "worker unreachable", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b""
        )
        activity_data: dict[str, Any] = {"status": ActivityStatus.RUNNING}

        with pytest.raises(RPCError):
            await self.service._query_activity_io(
                mock_handle, "my-activity", activity_data, {"invocation_id": "abc-123"}
            )

    @pytest.mark.asyncio
    async def test_workflow_query_rejected_error_is_reraised(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = WorkflowQueryRejectedError(WorkflowExecutionStatus.COMPLETED)
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}

        with pytest.raises(WorkflowQueryRejectedError):
            await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

    @pytest.mark.asyncio
    async def test_value_error_is_reraised(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = ValueError("query args mismatch")
        activity_data: dict[str, Any] = {"status": ActivityStatus.RUNNING}

        with pytest.raises(ValueError, match="query args mismatch"):
            await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

    @pytest.mark.asyncio
    async def test_query_failure_is_logged_at_warning_not_debug(self) -> None:
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = RPCError(
            "worker unreachable", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b""
        )
        activity_data: dict[str, Any] = {"status": ActivityStatus.RUNNING}

        with patch("syntara.workflow_runtime.engines.temporal.services.activity_execution_sync.logger") as mock_logger:
            with pytest.raises(RPCError):
                await self.service._query_activity_io(mock_handle, "my-activity", activity_data, None)

        mock_logger.warning.assert_called_once()
        mock_logger.debug.assert_not_called()


class TestResolveActivityIoOnQueryFailure:
    """_resolve_activity_io must return safe-to-persist I/O when queries fail."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())

    def _existing_activity(self) -> Mock:
        activity = Mock(spec=ActivityExecution)
        activity.input_data = {"param": "already-recorded"}
        activity.output_data = {"result": "already-recorded"}
        return activity

    @pytest.mark.asyncio
    async def test_terminal_query_failure_preserves_existing_io(self) -> None:
        existing = self._existing_activity()
        activity_data: dict[str, Any] = {"status": ActivityStatus.COMPLETED}
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = RPCError(
            "sticky cache evicted", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b""
        )

        input_data, output_data = await self.service._resolve_activity_io(
            mock_handle, "my-activity", activity_data, existing
        )

        assert input_data == {"param": "already-recorded"}
        assert output_data == {"result": "already-recorded"}

    @pytest.mark.asyncio
    async def test_first_non_terminal_query_failure_preserves_stored_input(self) -> None:
        existing = self._existing_activity()
        existing.input_data = {}
        existing.output_data = None
        activity_data: dict[str, Any] = {
            "status": ActivityStatus.RUNNING,
            "output_data": {"job_id": 42},
        }
        mock_handle = AsyncMock()
        mock_handle.query.side_effect = RPCError(
            "worker unreachable", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b""
        )

        input_data, output_data = await self.service._resolve_activity_io(
            mock_handle, "my-activity", activity_data, existing
        )

        assert input_data == {}
        assert output_data == {"job_id": 42}

    def test_io_after_query_failure_applies_event_sourced_output_when_stored_empty(self) -> None:
        existing = self._existing_activity()
        existing.output_data = None

        input_data, output_data = ActivitySyncService._io_after_query_failure(
            existing,
            {"output_data": {"job_id": 42}},
        )

        assert input_data == {"param": "already-recorded"}
        assert output_data == {"job_id": 42}

    def test_io_after_query_failure_merges_heartbeat_without_clobbering_stored_output(self) -> None:
        existing = self._existing_activity()
        existing.output_data = {"job_id": 42, "result": "complete"}

        input_data, output_data = ActivitySyncService._io_after_query_failure(
            existing,
            {"output_data": {"job_id": 7, "job_url": "https://example.com/jobs/7"}},
        )

        assert input_data == {"param": "already-recorded"}
        assert output_data == {
            "job_id": 42,
            "job_url": "https://example.com/jobs/7",
            "result": "complete",
        }


class TestResolveActivityControl:
    """Control resolution must handle workflow-state races without stale loop data."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())

    @staticmethod
    def _existing(control_data: dict[str, Any] | None = None) -> Mock:
        existing = Mock(spec=ActivityExecution)
        existing.control_data = control_data
        return existing

    @pytest.mark.asyncio
    async def test_terminal_query_returns_control_without_update(self) -> None:
        handle = AsyncMock()
        handle.query.return_value = {"next_port": "true"}

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(),
        )

        assert result == {"next_port": "true"}
        handle.query.assert_awaited_once_with("get_activity_control", "condition-1")
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_control_query_failure_returns_no_control(self) -> None:
        handle = AsyncMock()
        handle.query.side_effect = ValueError("query unavailable")

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(),
        )

        assert result is None
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_terminal_query_race_waits_for_new_loop_control(self) -> None:
        previous = {"next_port": "iterate", "current_index": 1, "next_index": 2}
        current = {"next_port": "complete", "current_index": 2, "next_index": 2}
        handle = AsyncMock()
        handle.query.return_value = None
        handle.execute_update.return_value = current

        result = await self.service._resolve_activity_control(
            handle,
            "loop-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(previous),
        )

        assert result == current
        handle.execute_update.assert_awaited_once_with(
            "get_activity_control_when_ready",
            args=["loop-1", previous],
        )

    @pytest.mark.asyncio
    async def test_terminal_query_race_waits_for_completed_control_node(self) -> None:
        current = {"next_port": "false"}
        handle = AsyncMock()
        handle.query.return_value = None
        handle.execute_update.return_value = current

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(),
        )

        assert result == current
        handle.execute_update.assert_awaited_once_with(
            "get_activity_control_when_ready",
            args=["condition-1", None],
        )

    @pytest.mark.asyncio
    async def test_nonterminal_event_preserves_existing_control_without_query(self) -> None:
        previous = {"next_port": "iterate", "current_index": 1, "next_index": 2}
        handle = AsyncMock()

        result = await self.service._resolve_activity_control(
            handle,
            "loop-1",
            {"status": ActivityStatus.RUNNING},
            self._existing(previous),
        )

        assert result == previous
        handle.query.assert_not_awaited()
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_control_update_failure_returns_no_new_control(self) -> None:
        handle = AsyncMock()
        handle.query.return_value = None
        handle.execute_update.side_effect = RPCError(
            "workflow unavailable",
            RPCStatusCode.UNAVAILABLE,
            b"",
        )

        result = await self.service._resolve_activity_control(
            handle,
            "loop-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing({"next_port": "false"}),
        )

        assert result is None

    @pytest.mark.asyncio
    async def test_non_loop_control_does_not_wait_for_missing_control(self) -> None:
        handle = AsyncMock()
        handle.query.return_value = None

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.FAILED},
            self._existing(),
        )

        assert result is None
        handle.query.assert_awaited_once_with("get_activity_control", "condition-1")
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_missing_control_update_failure_does_not_raise(self) -> None:
        handle = AsyncMock()
        handle.query.return_value = None
        handle.execute_update.side_effect = RPCError(
            "workflow not found",
            RPCStatusCode.NOT_FOUND,
            b"",
        )

        result = await self.service._resolve_activity_control(
            handle,
            "loop-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing({"next_port": "false"}),
        )

        assert result is None
        assert handle.query.await_count == 2
        handle.query.assert_any_await("get_activity_control", "loop-1")

    @pytest.mark.asyncio
    async def test_control_update_not_found_retries_query(self) -> None:
        handle = AsyncMock()
        handle.query.side_effect = [None, {"next_port": "true"}]
        handle.execute_update.side_effect = RPCError(
            "workflow execution not found",
            RPCStatusCode.NOT_FOUND,
            b"",
        )

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(),
        )

        assert result == {"next_port": "true"}
        assert handle.query.await_count == 2
        handle.query.assert_any_await("get_activity_control", "condition-1")

    @pytest.mark.asyncio
    async def test_control_update_timeout_returns_no_control(self) -> None:
        handle = AsyncMock()
        handle.query.return_value = None
        handle.execute_update.side_effect = ApplicationError("control data timeout")

        result = await self.service._resolve_activity_control(
            handle,
            "condition-1",
            {"status": ActivityStatus.COMPLETED},
            self._existing(),
        )

        assert result is None


class TestActivitySyncPreservesIoOnQueryFailure:
    """End-to-end regression: a query failure at terminal transition must not erase recorded I/O."""

    def setup_method(self) -> None:
        self.execution_id = uuid4()
        self.mock_session_factory = Mock()
        self.mock_activity_publisher = AsyncMock()
        self.service = ActivitySyncService(Mock(), self.mock_session_factory, self.mock_activity_publisher)

    def _create_mock_activity_execution(
        self,
        activity_name: str = "script-node",
        status: ActivityStatus = ActivityStatus.RUNNING,
        input_data: dict[str, Any] | None = None,
        output_data: dict[str, Any] | None = None,
    ) -> Mock:
        activity = Mock()
        activity.activity_name = activity_name
        activity.status = status
        activity.started_at = datetime.now(UTC)
        activity.completed_at = None
        activity.error_details = None
        activity.retry_count = 0
        activity.input_data = input_data if input_data is not None else {}
        activity.output_data = output_data
        activity.iteration = None
        activity.updated_at = None
        return activity

    def _mock_session_with_activities(self, activities: list[Mock]) -> Mock:
        mock_activity_result = Mock()
        mock_activity_result.all.return_value = activities

        mock_execution = Mock(spec=Execution)
        mock_execution.id = self.execution_id
        mock_execution.last_processed_event_id = 0
        mock_execution_result = Mock()
        mock_execution_result.one_or_none.return_value = mock_execution

        mock_session = Mock()
        mock_session.exec = AsyncMock(side_effect=[mock_activity_result, mock_execution_result])
        mock_session.commit = AsyncMock()
        mock_session.rollback = AsyncMock()
        mock_session.__aenter__ = AsyncMock(return_value=mock_session)
        mock_session.__aexit__ = AsyncMock(return_value=None)

        self.mock_session_factory.return_value = mock_session
        return mock_session

    @pytest.mark.asyncio
    async def test_failed_query_at_terminal_transition_preserves_recorded_io(self) -> None:
        """Recorded I/O survives a query failure at completion."""
        recorded_input = {"param": "value"}
        recorded_output = {"result": "already-recorded"}
        activity = self._create_mock_activity_execution(
            activity_name="script-node",
            status=ActivityStatus.RUNNING,
            input_data=recorded_input,
            output_data=recorded_output,
        )
        self._mock_session_with_activities([activity])

        handle = AsyncMock()
        # The replayed-state query fails here, which is what this test is about.
        handle.query.side_effect = RPCError(
            "sticky cache evicted", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b""
        )
        handle.execute_update = AsyncMock(return_value=None)

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"script-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "script-node",
                    "activity_name": "script-node",
                    "status": ActivityStatus.COMPLETED,
                    "started_at": datetime.now(UTC),
                    "completed_at": datetime.now(UTC),
                    "error_details": None,
                    "retry_count": 0,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.input_data == recorded_input
        assert activity.output_data == recorded_output
        # Status still advances to terminal even though the query failed.
        assert activity.status == ActivityStatus.COMPLETED

    @pytest.mark.asyncio
    async def test_failed_query_on_running_activity_still_persists_heartbeat_partial(self) -> None:
        """Heartbeat partial output is written even when the workflow query fails."""
        heartbeat_partial = {"job_id": 42, "job_url": "https://example.com/jobs/42"}
        activity = self._create_mock_activity_execution(
            activity_name="script-node",
            status=ActivityStatus.RUNNING,
            output_data=None,
        )
        self._mock_session_with_activities([activity])

        handle = AsyncMock()
        handle.query.side_effect = RPCError("worker unreachable", status=RPCStatusCode.UNAVAILABLE, raw_grpc_status=b"")

        metadata = create_test_metadata(
            execution_id=self.execution_id,
            activity_index_map={"script-node": 0},
            pending_activity_updates={
                10: {
                    "activity_id": "script-node",
                    "activity_name": "script-node",
                    "status": ActivityStatus.RUNNING,
                    "started_at": datetime.now(UTC),
                    "completed_at": None,
                    "error_details": None,
                    "retry_count": 0,
                    "output_data": heartbeat_partial,
                },
            },
        )

        await self.service._sync_activities_to_db(metadata, handle)

        assert activity.output_data == heartbeat_partial
        assert activity.status == ActivityStatus.RUNNING


class TestFormPromptResumeDispatchMetric:
    """Temporal event times measure dispatch latency after form activity completion."""

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())
        self.metadata = create_test_metadata(
            activity_definitions_map={"form-node": {"id": "form-node", "type": NodeType.FORM_PROMPT}},
        )
        self.recorder = MetricsRecorder(prometheus_registry=CollectorRegistry())
        self.queue: asyncio.Queue[Any] = asyncio.Queue()

    def _scheduled_event(self, event_id: int, activity_id: str = "form-node_iter_2") -> Mock:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        event.event_id = event_id
        attrs = Mock()
        attrs.activity_id = activity_id
        event.activity_task_scheduled_event_attributes = attrs
        return event

    @staticmethod
    def _completed_event(event_id: int, scheduled_event_id: int, event_time: datetime) -> Mock:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED
        event.event_id = event_id
        event.event_time = event_time
        attrs = Mock()
        attrs.scheduled_event_id = scheduled_event_id
        event.activity_task_completed_event_attributes = attrs
        return event

    @staticmethod
    def _workflow_task_started_event(event_id: int, event_time: datetime) -> Mock:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED
        event.event_id = event_id
        event.event_time = event_time
        return event

    @staticmethod
    def _activity_failed_event(event_id: int, scheduled_event_id: int) -> Mock:
        event = Mock()
        event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED
        event.event_id = event_id
        attrs = Mock()
        attrs.scheduled_event_id = scheduled_event_id
        event.activity_task_failed_event_attributes = attrs
        return event

    @pytest.mark.asyncio
    async def test_records_completion_to_first_resumed_workflow_task(self) -> None:
        """The metric uses two timestamps from the same Temporal history."""
        completed_at = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
        self.service._track_scheduled_form_prompt(self._scheduled_event(10), self.metadata)
        completed_event = self._completed_event(
            event_id=11,
            scheduled_event_id=10,
            event_time=completed_at,
        )
        self.service._track_completed_form_prompt(completed_event, self.metadata)

        resume_event = self._workflow_task_started_event(
            event_id=12,
            event_time=datetime(2026, 1, 1, 12, 0, 1, 250_000, tzinfo=UTC),
        )
        session_factory = Mock()
        self.service.session_factory = session_factory
        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.get_metrics_recorder",
            return_value=self.recorder,
        ):
            result = await self.service._process_history_event(
                resume_event,
                self.metadata,
                AsyncMock(),
                self.queue,
                [],
            )

        assert result is True
        records = list(self.recorder.query(metric_types={MetricType.FORM_PROMPT_RESUME_DISPATCH}))
        assert len(records) == 1
        assert records[0].value == pytest.approx(1250.0)
        assert records[0].unit == "ms"
        assert records[0].labels == {"component": ComponentLabel.WORKFLOW_ENGINE.value}
        sample = self.recorder.prometheus.form_prompt_resume_dispatch_seconds.labels(
            component=ComponentLabel.WORKFLOW_ENGINE.value,
        )
        assert sample._sum.get() == pytest.approx(1.25)
        assert self.metadata.pending_form_prompt_completed_at == []
        assert self.metadata.last_form_prompt_resume_metric_event_id == resume_event.event_id
        session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_replay_does_not_reobserve_resume_in_same_monitor(self) -> None:
        """A monitor retry replays history without recording the same resume twice."""
        self.metadata.last_processed_event_id = 10
        completion_time = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
        schedule_event = self._scheduled_event(event_id=8)
        completion_event = self._completed_event(
            event_id=9,
            scheduled_event_id=8,
            event_time=completion_time,
        )
        resume_event = self._workflow_task_started_event(
            event_id=11,
            event_time=datetime(2026, 1, 1, 12, 0, 2, tzinfo=UTC),
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.get_metrics_recorder",
            return_value=self.recorder,
        ):
            for _ in range(2):
                self.service._track_scheduled_form_prompt(schedule_event, self.metadata)
                self.service._track_completed_form_prompt(completion_event, self.metadata)
                await self.service._process_history_event(
                    resume_event,
                    self.metadata,
                    AsyncMock(),
                    self.queue,
                    [],
                )

        records = list(self.recorder.query(metric_types={MetricType.FORM_PROMPT_RESUME_DISPATCH}))
        assert len(records) == 1
        assert self.metadata.pending_form_prompt_completed_at == []

    @pytest.mark.asyncio
    async def test_skips_negative_temporal_event_interval(self) -> None:
        completed_at = datetime(2026, 1, 1, 12, 0, 2, tzinfo=UTC)
        self.service._track_scheduled_form_prompt(self._scheduled_event(30), self.metadata)
        self.service._track_completed_form_prompt(
            self._completed_event(event_id=31, scheduled_event_id=30, event_time=completed_at),
            self.metadata,
        )
        resume_event = self._workflow_task_started_event(
            event_id=32,
            event_time=datetime(2026, 1, 1, 12, 0, 1, tzinfo=UTC),
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.get_metrics_recorder",
            return_value=self.recorder,
        ):
            await self.service._process_history_event(resume_event, self.metadata, AsyncMock(), self.queue, [])

        assert list(self.recorder.query(metric_types={MetricType.FORM_PROMPT_RESUME_DISPATCH})) == []
        assert self.metadata.pending_form_prompt_completed_at == []
        assert self.metadata.last_form_prompt_resume_metric_event_id == resume_event.event_id

    @pytest.mark.asyncio
    async def test_failed_form_activity_does_not_record_resume_dispatch(self) -> None:
        self.service._track_scheduled_form_prompt(self._scheduled_event(40), self.metadata)
        self.service._forget_scheduled_form_prompt(
            self._activity_failed_event(event_id=41, scheduled_event_id=40),
            self.metadata,
        )
        resume_event = self._workflow_task_started_event(
            event_id=42,
            event_time=datetime(2026, 1, 1, 12, 0, 1, tzinfo=UTC),
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.get_metrics_recorder",
            return_value=self.recorder,
        ):
            await self.service._process_history_event(resume_event, self.metadata, AsyncMock(), self.queue, [])

        assert list(self.recorder.query(metric_types={MetricType.FORM_PROMPT_RESUME_DISPATCH})) == []
        assert self.metadata.pending_form_prompt_completed_at == []

    @pytest.mark.asyncio
    async def test_recorder_failure_does_not_escape_history_processing(self) -> None:
        completed_at = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
        self.service._track_scheduled_form_prompt(self._scheduled_event(50), self.metadata)
        self.service._track_completed_form_prompt(
            self._completed_event(event_id=51, scheduled_event_id=50, event_time=completed_at),
            self.metadata,
        )
        resume_event = self._workflow_task_started_event(
            event_id=52,
            event_time=datetime(2026, 1, 1, 12, 0, 1, tzinfo=UTC),
        )
        failing_recorder = Mock()
        failing_recorder.record.side_effect = RuntimeError("metrics disabled")

        with patch(
            "syntara.workflow_runtime.engines.temporal.services.activity_sync_monitor.get_metrics_recorder",
            return_value=failing_recorder,
        ):
            result = await self.service._process_history_event(resume_event, self.metadata, AsyncMock(), self.queue, [])

        assert result is True
        failing_recorder.record.assert_called_once()
        assert self.metadata.pending_form_prompt_completed_at == []


class TestLogicalLoopRecordSync:
    """A loop's visible ActivityExecution row represents all its iterations."""

    def test_loop_keeps_first_start_and_record_restore_keeps_temporal_row_key(self) -> None:
        first_started = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        next_started = datetime(2026, 1, 1, 0, 0, 30, tzinfo=UTC)
        existing = Mock(spec=ActivityExecution)
        existing.status = ActivityStatus.PENDING
        existing.started_at = None
        existing.completed_at = None
        existing.error_details = None
        existing.retry_count = 0
        existing.output_data = None
        existing.iteration = None
        existing.temporal_activity_id = "loop-node_iter_0"
        existing.updated_at = None

        ActivitySyncService._update_activity_record(
            existing,
            {
                "status": ActivityStatus.RUNNING,
                "started_at": first_started,
                "completed_at": None,
                "error_details": None,
                "retry_count": 0,
                "iteration": 0,
                "temporal_activity_id": retry_loop_record_activity_id("loop-node"),
                "_is_retry_loop_record_restore": True,
            },
            {},
            {},
            None,
            is_loop_control=True,
        )

        assert existing.started_at == first_started
        assert existing.temporal_activity_id == "loop-node_iter_0"

        ActivitySyncService._update_activity_record(
            existing,
            {
                "status": ActivityStatus.RUNNING,
                "started_at": next_started,
                "completed_at": None,
                "error_details": None,
                "retry_count": 0,
                "iteration": 1,
                "temporal_activity_id": "loop-node_iter_1",
            },
            {},
            {},
            None,
            is_loop_control=True,
        )

        assert existing.started_at == first_started
        assert existing.temporal_activity_id == "loop-node_iter_1"


class TestReplayedNodeStateOverride:
    """A restored node must report what the source run recorded, not the replay.

    A restored node is replayed under its own id, so the normal event path records
    it node-by-node from the replay activity's *own* successful completion. As each
    one completes, the sync service asks the workflow for the recorded state and
    applies it over the event: the source times, the status the source run ended in,
    and for a failure the reason it failed. Without the status, a restored skip and
    an unselected failure would both be written as successful work.
    """

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.source_times = {
            "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC).isoformat(),
            "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC).isoformat(),
        }

    def _handle(self, returned: object = None, *, queried: object = "unset") -> Mock:
        """A workflow handle that answers the query, and the update if asked.

        ``queried`` defaults to whatever the update would return, so a test about the
        update's behaviour keeps exercising the update: the query answers first and
        the update is the fallback.
        """
        handle = Mock()
        handle.query = AsyncMock(return_value=returned if queried == "unset" else queried)
        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(return_value=returned)
        return handle

    async def test_asks_the_workflow_for_that_one_activity(self) -> None:
        """One update per activity, carrying that activity's id."""
        metadata = create_test_metadata(execution_id=self.execution_id)
        handle = self._handle({**self.source_times, "status": "completed"})

        result = await self.service._replayed_node_timestamps(metadata, handle, "script_1")

        handle.execute_update.assert_awaited_once_with("get_replayed_node_timestamps_when_ready", "script_1")
        assert result == {
            "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
            "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            "status": "completed",
        }

    async def test_the_recorded_status_and_error_survive_the_round_trip(self) -> None:
        """The workflow's status and error must reach the value applied to the row.

        Regression guard. Resolution used to rebuild the workflow's answer into a
        fresh timestamps-only dict, so ``status`` and ``error_details`` were dropped
        between the update and ``_apply_replayed_state`` — which then read ``None``
        for both and left every restored node persisting as COMPLETED. The unit tests
        for ``_apply_replayed_state`` built their own dicts, so they never exercised
        this hop; a real restore of a skipped or unselected failure wrote the wrong
        status to the database while the workflow's in-memory state stayed correct.
        """
        for source_status, error_details in (("skipped", None), ("failed", "exit code 1")):
            metadata = create_test_metadata(execution_id=self.execution_id)
            handle = self._handle(
                {
                    "started_at": "2026-01-01T00:00:00+00:00",
                    "completed_at": "2026-01-01T00:00:10+00:00",
                    "status": source_status,
                    "error_details": error_details,
                }
            )
            metadata.pending_sync_event_ids = {1}
            temporal_activity_id = "script_1_iter_2_iter_0"
            metadata.pending_activity_updates = {
                1: {
                    "activity_id": "script_1",
                    "temporal_activity_id": temporal_activity_id,
                    "status": ActivityStatus.COMPLETED,
                }
            }

            resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

            state = resolved[temporal_activity_id]
            handle.query.assert_awaited_with("get_replayed_node_timestamps_if_ready", temporal_activity_id)
            assert state["status"] == source_status, source_status
            assert state.get("error_details") == error_details, source_status

            activity_data = {"status": ActivityStatus.COMPLETED, "started_at": "event", "completed_at": "event"}
            self.service._apply_replayed_state(state, activity_data)
            assert activity_data["status"] == ActivityStatus(source_status), source_status
            if error_details is not None:
                assert activity_data["error_details"] == error_details, source_status

    async def test_normal_execution_returns_none_so_temporal_times_are_kept(self) -> None:
        """A node the workflow did not replay has no source times to apply."""
        metadata = create_test_metadata(execution_id=self.execution_id)

        assert (
            await self.service._replayed_node_timestamps(metadata, self._handle(None, queried=None), "script_1") is None
        )

    async def test_workflow_closed_falls_back_to_temporal_times(self) -> None:
        """NOT_FOUND means the workflow is gone; the row is still written."""
        metadata = create_test_metadata(execution_id=self.execution_id)
        handle = self._handle()
        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(
            side_effect=RPCError("workflow execution not found", RPCStatusCode.NOT_FOUND, b"")
        )

        assert await self.service._replayed_node_timestamps(metadata, handle, "script_1") is None

    async def test_update_timeout_falls_back_to_temporal_times(self) -> None:
        """A replay that never reports its times must not lose the node's row."""
        from temporalio.exceptions import ApplicationError

        metadata = create_test_metadata(execution_id=self.execution_id)
        handle = self._handle()
        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(side_effect=ApplicationError("timeout"))

        assert await self.service._replayed_node_timestamps(metadata, handle, "script_1") is None

    def test_parse_source_timestamp_round_trips_iso(self) -> None:
        parsed = self.service._parse_source_timestamp("2026-01-01T00:00:00+00:00")

        assert parsed == datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)

    def test_parse_source_timestamp_handles_none_and_garbage(self) -> None:
        assert self.service._parse_source_timestamp(None) is None
        assert self.service._parse_source_timestamp("") is None
        assert self.service._parse_source_timestamp("not-a-date") is None

    def test_parse_source_timestamp_never_raises_on_a_non_string(self) -> None:
        """A bad timestamp must not fail the node's sync, whatever shape it arrives in."""
        assert self.service._parse_source_timestamp(object()) is None  # type: ignore[arg-type]

    def test_apply_swaps_event_times_for_source_times(self) -> None:
        activity_data = {"status": ActivityStatus.COMPLETED, "started_at": "event", "completed_at": "event"}

        self.service._apply_replayed_state(
            {
                "status": "completed",
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            },
            activity_data,
        )

        assert activity_data["started_at"] == datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        assert activity_data["completed_at"] == datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC)

    def test_apply_restores_a_skipped_node_as_skipped(self) -> None:
        """A source skip must not be written as a successful replay.

        The replay activity completes, so the event reports COMPLETED. Writing that
        would report a node the source run never ran as work this run performed.
        """
        activity_data = {
            "status": ActivityStatus.COMPLETED,
            "started_at": "event",
            "completed_at": "event",
            "error_details": None,
        }

        self.service._apply_replayed_state(
            {
                "status": "skipped",
                # A skipped source node never started; do not keep the replay
                # activity's later start time beside this earlier completion.
                "started_at": None,
                "completed_at": datetime(2026, 1, 1, 0, 1, 0, tzinfo=UTC),
            },
            activity_data,
        )

        assert activity_data["status"] == ActivityStatus.SKIPPED
        assert activity_data["started_at"] is None
        assert activity_data["completed_at"] == datetime(2026, 1, 1, 0, 1, 0, tzinfo=UTC)

    def test_apply_restores_an_unselected_failure_with_its_reason(self) -> None:
        """A failure the caller did not select stays a failure, and keeps its error."""
        activity_data = {
            "status": ActivityStatus.COMPLETED,
            "started_at": "event",
            "completed_at": "event",
            "error_details": None,
        }

        self.service._apply_replayed_state(
            {
                "status": "failed",
                "error_details": "exit code 1",
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 2, 0, tzinfo=UTC),
            },
            activity_data,
        )

        assert activity_data["status"] == ActivityStatus.FAILED
        assert activity_data["error_details"] == "exit code 1"
        assert activity_data["completed_at"] == datetime(2026, 1, 1, 0, 2, 0, tzinfo=UTC)

    def test_apply_keeps_the_event_status_for_a_non_terminal_source_state(self) -> None:
        """Only a terminal source status may overwrite what the event reported.

        A node that really executed in this run must never be re-stamped from the
        source run, however the recorded state arrives.
        """
        activity_data = {"status": ActivityStatus.RUNNING, "started_at": "event", "completed_at": None}

        self.service._apply_replayed_state(
            {
                "status": "running",
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": None,
            },
            activity_data,
        )

        assert activity_data["status"] == ActivityStatus.RUNNING
        assert activity_data["completed_at"] is None

    def test_loop_record_restore_can_reset_an_unfinished_loop_to_running(self) -> None:
        activity_data = {
            "status": ActivityStatus.COMPLETED,
            "started_at": "restore-event-start",
            "completed_at": "restore-event-complete",
            "error_details": "stale",
            "_is_retry_loop_record_restore": True,
        }

        self.service._apply_replayed_state(
            {
                "status": "running",
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": None,
                "error_details": None,
            },
            activity_data,
        )

        assert activity_data["status"] == ActivityStatus.RUNNING
        assert activity_data["started_at"] == datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        assert activity_data["completed_at"] is None
        assert activity_data["error_details"] is None

    def test_apply_keeps_the_event_status_for_an_unrecognised_status(self) -> None:
        """An unknown status must not fail the node's sync."""
        activity_data = {"status": ActivityStatus.COMPLETED, "started_at": "event", "completed_at": "event"}

        self.service._apply_replayed_state(
            {"status": "not-a-status", "started_at": None, "completed_at": None},
            activity_data,
        )

        assert activity_data["status"] == ActivityStatus.COMPLETED

    def test_apply_is_a_no_op_for_an_ordinary_execution(self) -> None:
        activity_data = {"status": ActivityStatus.COMPLETED, "started_at": "event", "completed_at": "event"}

        self.service._apply_replayed_state(None, activity_data)

        assert activity_data == {
            "status": ActivityStatus.COMPLETED,
            "started_at": "event",
            "completed_at": "event",
        }


class TestReplayedTimestampResolution:
    """Timestamps are resolved once per completed node, before the transaction.

    The workflow update blocks until it can answer. Two things follow from that:
    it must not be asked about a node that will never have source times, and it
    must not happen while a database transaction is open.

    Asked only on a retry — ``is_retry`` gates it — and within a retry every
    completed node is asked. An ordinary node is answered from the workflow's
    second wait-condition branch without blocking.
    """

    def setup_method(self) -> None:
        self.service = ActivitySyncService(Mock(), Mock())
        self.execution_id = uuid4()
        self.source_times = {
            "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC).isoformat(),
            "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC).isoformat(),
        }

    def _metadata(self, entries: list[tuple[int, str, ActivityStatus]]) -> ExecutionMonitorMetadata:
        metadata = create_test_metadata(execution_id=self.execution_id)
        for event_id, activity_id, status in entries:
            metadata.pending_sync_event_ids.add(event_id)
            metadata.pending_activity_updates[event_id] = {
                "activity_id": activity_id,
                "activity_name": activity_id,
                "status": status,
                "_is_loop_iteration": False,
                "_is_loop_control": False,
            }
        return metadata

    def _handle(self, returned: object = None, *, queried: object = "unset") -> Mock:
        """Query-first handle; ``queried=None`` forces the update to be the fallback."""
        handle = Mock()
        handle.query = AsyncMock(return_value=returned if queried == "unset" else queried)
        handle.execute_update = AsyncMock(return_value=returned)
        return handle

    @pytest.mark.asyncio
    async def test_a_run_that_is_not_retrying_from_failure_asks_nothing(self) -> None:
        """The workflow said no once at monitor start, so no per-activity ask follows.

        An update is written to Temporal's history. On an ordinary run, or a
        whole-execution retry, there is nothing to replay, so asking per node would
        record a history event per node for a run that replays nothing.
        """
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        metadata.is_retry_from_failure = False
        handle = self._handle(self.source_times)

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}
        handle.query.assert_not_awaited()
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_the_query_is_tried_before_the_update(self) -> None:
        """A query reads state the workflow already has and records no history.

        The update is the fallback for the node whose state has not landed yet —
        which is the only case where waiting is what makes the answer correct.
        """
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(self.source_times, queried=self.source_times)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.query.assert_awaited_once_with("get_replayed_node_timestamps_if_ready", "script_1")
        handle.execute_update.assert_not_awaited()
        assert resolved == {
            "script_1": {
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            }
        }

    @pytest.mark.asyncio
    async def test_reexecuted_trigger_uses_source_times_but_keeps_current_outcome(self) -> None:
        metadata = self._metadata([(1, "trigger", ActivityStatus.COMPLETED)])
        metadata.activity_definitions_map = {"trigger": {"type": "manual_trigger"}}
        source = {
            "started_at": "2026-01-01T00:00:00+00:00",
            "completed_at": "2026-01-01T00:05:00+00:00",
        }
        handle = self._handle(source)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        assert resolved == {
            "trigger": {
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            }
        }
        activity_data = {
            "status": ActivityStatus.COMPLETED,
            "started_at": "retry-start",
            "completed_at": "retry-end",
            "output_data": {"fresh": True},
        }
        self.service._apply_replayed_state(resolved["trigger"], activity_data)

        assert activity_data == {
            "status": ActivityStatus.COMPLETED,
            "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
            "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            "output_data": {"fresh": True},
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize("event_status", [ActivityStatus.COMPLETED, ActivityStatus.FAILED])
    async def test_converge_rerun_keeps_current_run_timestamps(self, event_status: ActivityStatus) -> None:
        metadata = self._metadata([(1, "converge_1", event_status)])
        metadata.activity_definitions_map = {"converge_1": {"type": NodeType.CONVERGE}}
        handle = self._handle()

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        assert resolved == {}
        self.service.session_factory.assert_not_called()
        handle.query.assert_not_awaited()
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_replayed_loop_converge_uses_source_times_for_exact_occurrence(self) -> None:
        temporal_activity_id = "converge_1_iter_2_iter_4"
        metadata = self._metadata([(1, "converge_1", ActivityStatus.COMPLETED)])
        metadata.pending_activity_updates[1]["temporal_activity_id"] = temporal_activity_id
        metadata.pending_activity_updates[1]["_is_loop_iteration"] = True
        metadata.pending_activity_updates[1]["_is_retry_node_replay"] = True
        metadata.activity_definitions_map = {"converge_1": {"type": NodeType.CONVERGE}}
        handle = self._handle(self.source_times, queried=self.source_times)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        assert resolved == {
            temporal_activity_id: {
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            }
        }
        handle.query.assert_awaited_once_with("get_replayed_node_timestamps_if_ready", temporal_activity_id)

    @pytest.mark.asyncio
    async def test_loop_converge_rerun_keeps_retry_times(self) -> None:
        metadata = self._metadata([(1, "converge_1", ActivityStatus.COMPLETED)])
        metadata.pending_activity_updates[1]["temporal_activity_id"] = "converge_1_iter_2_iter_4"
        metadata.pending_activity_updates[1]["_is_loop_iteration"] = True
        metadata.activity_definitions_map = {"converge_1": {"type": NodeType.CONVERGE}}
        handle = self._handle()
        handle.query = AsyncMock(return_value=False)

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}

        handle.query.assert_not_awaited()
        self.service.session_factory.assert_not_called()

    @pytest.mark.asyncio
    async def test_converge_rerun_does_not_read_source_timestamps(self) -> None:
        metadata = self._metadata([(1, "converge_1", ActivityStatus.COMPLETED)])
        metadata.activity_definitions_map = {"converge_1": {"type": NodeType.CONVERGE}}
        handle = self._handle()

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}
        self.service.session_factory.assert_not_called()
        handle.query.assert_not_awaited()
        handle.execute_update.assert_not_awaited()

    def test_apply_preserves_explicit_none_for_replayed_timestamps(self) -> None:
        activity_data = {"status": ActivityStatus.COMPLETED, "started_at": "retry", "completed_at": "retry"}

        self.service._apply_replayed_state(
            {"started_at": None, "completed_at": None, "_preserve_timestamp_values": True},
            activity_data,
        )

        assert activity_data == {"status": ActivityStatus.COMPLETED, "started_at": None, "completed_at": None}

    @pytest.mark.asyncio
    async def test_the_update_is_used_when_the_query_cannot_answer_yet(self) -> None:
        """Query returns None for state that has not landed, so the update waits."""
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(self.source_times, queried=None)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.query.assert_awaited_once()
        handle.execute_update.assert_awaited_once_with("get_replayed_node_timestamps_when_ready", "script_1")
        assert resolved == {
            "script_1": {
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            }
        }

    async def test_the_update_is_asked_exactly_once(self) -> None:
        """A second ask cannot help, so there is no second ask.

        If the update does not return, the fault is in the path that answers it: a
        closed workflow cannot be asked again, an unreachable one is equally
        unreachable, and a wait that expired expired because the state was not
        there — an immediate retry would wait out the same timeout for the same
        reason. The row keeps this run's times, so the node reports when it was
        replayed rather than when the work ran.
        """
        from temporalio.exceptions import ApplicationError

        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(None, queried=None)
        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(side_effect=ApplicationError("timeout"))

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.execute_update.assert_awaited_once()
        assert resolved == {}

    @pytest.mark.asyncio
    async def test_an_rpc_failure_is_not_retried(self) -> None:
        """An unreachable workflow is equally unreachable on the second ask."""
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(None, queried=None)
        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(side_effect=RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b""))

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.execute_update.assert_awaited_once()
        assert resolved == {}

    @pytest.mark.asyncio
    async def test_an_ordinary_node_is_asked_once(self) -> None:
        """None is an answer, not a failure — the second branch of the condition.

        A node that really executed inside a retry has no source state, so the
        workflow returns None at once.
        """
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(None, queried=None)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.execute_update.assert_awaited_once()
        assert resolved == {}

    @pytest.mark.asyncio
    async def test_asks_once_per_node_for_its_completed_event(self) -> None:
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(self.source_times, queried=None)

        resolved = await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.execute_update.assert_awaited_once_with("get_replayed_node_timestamps_when_ready", "script_1")
        assert resolved == {
            "script_1": {
                "started_at": datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC),
                "completed_at": datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC),
            }
        }

    @pytest.mark.asyncio
    async def test_only_completed_events_are_asked_about(self) -> None:
        """A node that did not complete has no source completion time to restore.

        Asking would wait for timestamps that are never coming, stalling the sync
        for the full timeout on every failed, timed-out or cancelled node.
        """
        metadata = self._metadata(
            [
                (1, "script_1", ActivityStatus.PENDING),
                (2, "script_1", ActivityStatus.RUNNING),
                (3, "script_2", ActivityStatus.FAILED),
                (4, "script_3", ActivityStatus.CANCELLED),
                (5, "script_4", ActivityStatus.SKIPPED),
            ]
        )
        handle = self._handle(self.source_times)

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}
        handle.execute_update.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_node_is_asked_once_across_repeated_completed_events(self) -> None:
        metadata = self._metadata(
            [
                (1, "script_1", ActivityStatus.COMPLETED),
                (2, "script_1", ActivityStatus.COMPLETED),
            ]
        )
        handle = self._handle(self.source_times, queried=None)

        await self.service._resolve_replayed_timestamps(metadata, handle)

        handle.execute_update.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_an_ordinary_run_still_asks_and_gets_nothing_back(self) -> None:
        """Every completed activity asks, retry or not.

        A gate on ``is_retry`` would skip this entirely and remove a request per
        node from every ordinary run, but it would also make two behaviours out of
        one path. The workflow answers immediately off a retry — it holds no replay
        candidates, so the second branch of its wait condition is satisfied — which
        makes the ask a request rather than a stall.
        """
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        metadata.is_retry = False
        handle = self._handle(None)

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}
        handle.execute_update.assert_awaited_once_with("get_replayed_node_timestamps_when_ready", "script_1")

    @pytest.mark.asyncio
    async def test_every_completed_node_is_asked_about(self) -> None:
        """One rule for both kinds of run: ask each completed node once.

        Within a retry every node still goes through the same path, so there is one
        rule rather than two that behave differently.
        """
        metadata = self._metadata(
            [
                (1, "script_1", ActivityStatus.COMPLETED),
                (2, "script_2", ActivityStatus.FAILED),
                (3, "script_3", ActivityStatus.RUNNING),
            ]
        )
        metadata.is_retry = True
        handle = self._handle(self.source_times)

        await self.service._resolve_replayed_timestamps(metadata, handle)

        asked = [call.args[1] for call in handle.query.await_args_list]
        # Only COMPLETED is asked: a node that failed, timed out or was cancelled
        # has no source completion time to restore.
        assert asked == ["script_1"]

    @pytest.mark.asyncio
    async def test_a_node_the_workflow_does_not_replay_is_left_out_of_the_map(self) -> None:
        """The workflow reporting "not a replay" means no override, not a failure."""
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])
        handle = self._handle(None)

        assert await self.service._resolve_replayed_timestamps(metadata, handle) == {}

    @pytest.mark.asyncio
    async def test_the_workflow_ask_happens_before_the_transaction_opens(self) -> None:
        """Ordering, asserted directly: no session is held while the update waits.

        The update blocks until the workflow can answer. If it ran inside the
        transaction, a pooled connection would be held for that whole wait on
        every batch containing a completed activity.
        """
        order: list[str] = []
        metadata = self._metadata([(1, "script_1", ActivityStatus.COMPLETED)])

        handle = Mock()

        async def _update(*_args: object, **_kwargs: object) -> dict[str, str]:
            order.append("workflow-update")
            return self.source_times

        handle.query = AsyncMock(return_value=None)
        handle.execute_update = AsyncMock(side_effect=_update)

        class _Session:
            async def __aenter__(self) -> "_Session":
                order.append("session-open")
                return self

            async def __aexit__(self, *_exc: object) -> None:
                order.append("session-close")

            async def exec(self, *_args: object, **_kwargs: object) -> Mock:
                return Mock(all=Mock(return_value=[]), one_or_none=Mock(return_value=None))

            async def commit(self) -> None:
                return None

            async def rollback(self) -> None:
                return None

        self.service.session_factory = Mock(side_effect=lambda: _Session())

        sync = ActivityExecutionSynchronizer(self.service)
        with (
            patch.object(self.service, "_process_single_activity_sync", new=AsyncMock(return_value=None)),
            patch.object(self.service, "_collect_terminal_activities", return_value=([], [], {})),
            patch.object(self.service, "_publish_patches_and_emit_telemetry", new=AsyncMock()),
        ):
            await sync.sync(metadata, handle)

        assert order[0] == "workflow-update", f"transaction opened first: {order}"
        assert "session-open" in order


class TestInitializeMonitoringSetsRetryFlag:
    """The real `_initialize_monitoring`, with nothing stubbed at its boundary.

    Every other test in this module mocks `_initialize_monitoring` wholesale and
    hand-builds `ExecutionMonitorMetadata` with `is_retry_from_failure=True`.
    That leaves the wiring between the monitor and the flag untested, which is how
    a defined-but-never-called query helper shipped with the feature inert: the gate
    in `_resolve_replayed_timestamps` read the field's default `False` on every run.
    """

    @staticmethod
    def _session_factory(execution: Execution, workflow: Mock, version: int | None) -> tuple[Mock, AsyncMock]:
        """Session whose three `exec` calls answer Execution, Workflow, version."""
        results = []
        for value in (execution, workflow, version):
            row = Mock()
            row.one_or_none.return_value = value
            results.append(row)

        session = AsyncMock()
        session.exec = AsyncMock(side_effect=results)
        session_ctx = AsyncMock()
        session_ctx.__aenter__ = AsyncMock(return_value=session)
        session_ctx.__aexit__ = AsyncMock(return_value=False)

        factory = Mock()
        factory.return_value = session_ctx
        return factory, session

    @staticmethod
    def _service(execution: Execution, query_result: object) -> tuple[ActivitySyncService, Mock]:
        workflow = Mock()
        workflow.name = "wf"
        workflow.published_version_id = execution.workflow_version_id
        session_factory, _ = TestInitializeMonitoringSetsRetryFlag._session_factory(execution, workflow, 7)

        client = Mock()
        handle = Mock()
        handle.query = AsyncMock(return_value=query_result)
        client.get_workflow_handle = Mock(return_value=handle)

        service = ActivitySyncService(client, session_factory)
        for name, value in (
            ("_fetch_activity_definitions_map", AsyncMock(return_value={})),
            ("_create_all_activities_upfront", AsyncMock(return_value=None)),
            ("_build_activity_index_map", AsyncMock(return_value={})),
            ("_load_terminal_activity_ids", AsyncMock(return_value=set())),
        ):
            setattr(service, name, value)
        return service, client

    @staticmethod
    def _execution() -> Execution:
        return Execution(
            id=uuid4(),
            workflow_id=uuid4(),
            workflow_version_id=uuid4(),
            temporal_workflow_id="temporal-exec-1",
            status=ExecutionStatus.RUNNING,
            created_by=uuid4(),
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
        )

    async def test_flag_true_when_workflow_reports_retry(self) -> None:
        service, _ = self._service(self._execution(), query_result=True)

        metadata = await service._initialize_monitoring(uuid4())

        assert metadata.is_retry_from_failure is True, "retry must not restore nothing"

    async def test_flag_false_for_an_ordinary_run(self) -> None:
        service, _ = self._service(self._execution(), query_result=False)

        metadata = await service._initialize_monitoring(uuid4())

        assert metadata.is_retry_from_failure is False

    async def test_flag_defaults_false_when_the_query_cannot_be_answered(self) -> None:
        """A closed or pre-query workflow must not be treated as a retry."""
        service, client = self._service(self._execution(), query_result=True)
        client.get_workflow_handle().query = AsyncMock(
            side_effect=WorkflowQueryRejectedError(WorkflowExecutionStatus.COMPLETED)
        )

        metadata = await service._initialize_monitoring(uuid4())

        assert metadata.is_retry_from_failure is False

    async def test_query_is_asked_once_not_per_node(self) -> None:
        """The ask writes to Temporal history, so it must not scale with node count."""
        service, client = self._service(self._execution(), query_result=True)
        handle = client.get_workflow_handle()

        await service._initialize_monitoring(uuid4())

        handle.query.assert_awaited_once_with("is_retry_from_failure")


class TestOccurrenceQueryId:
    """Loop body I/O must be loaded from the Temporal ID, not the live canvas slot."""

    def test_loop_body_uses_temporal_id(self) -> None:
        assert (
            ActivityExecutionSyncMixin._occurrence_query_id(
                {"activity_id": "body", "temporal_activity_id": "body_iter_0"},
                is_body_iteration=True,
            )
            == "body_iter_0"
        )

    def test_non_body_keeps_canvas_id(self) -> None:
        assert (
            ActivityExecutionSyncMixin._occurrence_query_id(
                {"activity_id": "loop", "temporal_activity_id": "loop_iter_0"},
                is_body_iteration=False,
            )
            == "loop"
        )
