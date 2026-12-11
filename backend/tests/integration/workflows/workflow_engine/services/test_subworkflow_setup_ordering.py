"""Per-iteration for_each sub-workflow rows under event-ordered sync (DB-backed).

Every for_each iteration of a sub-workflow node persists its own ActivityExecution
row: the canvas row for iteration 0 and ``{node}#iter-{n}`` for later iterations.
Each row is keyed by the Temporal iteration index, so an iteration always maps to
the same row and keeps its own input_data/output_data and child link, regardless of
the order its scheduled events arrive in.

These drive the real event processor + synchronizer against the alembic-built schema.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from sqlmodel import select
from temporalio.api.enums.v1 import EventType

from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import ActivitySyncService
from syntara.workflow_runtime.engines.temporal.services.activity_sync_types import ExecutionMonitorMetadata
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

_PREFIX = "__internal__setup_sub_workflow_"
_NODE = "sub_wf_node"
_EMPTY_DEF: dict[str, Any] = {"schema_version": "2.0.0", "triggers": [], "nodes": [], "edges": []}


def _nn(d: dict[str, Any] | None) -> dict[str, Any]:
    """Narrow an optional I/O dict so it can be indexed in assertions (mypy --strict)."""
    assert d is not None
    return d


def _setup_result(child_workflow_id: str, input_data: dict[str, Any]) -> dict[str, Any]:
    return {
        "execution_id": f"child-exec-{child_workflow_id}",
        "child_workflow_id": child_workflow_id,
        "child_workflow_name": f"child-{child_workflow_id}",
        "child_workflow_version": 1,
        "trigger_node_id": "child_trigger",
        "input_data": input_data,
        "workflow_definition": {"nodes": []},
        "task_queue": "tq",
    }


def _scheduled(event_id: int, activity_id: str) -> Mock:
    event = Mock()
    event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
    event.event_id = event_id
    event.event_time = datetime.now(UTC)
    attrs = Mock()
    attrs.activity_id = activity_id
    attrs.start_to_close_timeout = None
    event.activity_task_scheduled_event_attributes = attrs
    return event


def _started(event_id: int, scheduled_event_id: int) -> Mock:
    event = Mock()
    event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED
    event.event_id = event_id
    event.event_time = datetime.now(UTC)
    attrs = Mock()
    attrs.scheduled_event_id = scheduled_event_id
    attrs.attempt = 1
    attrs.last_failure = None
    event.activity_task_started_event_attributes = attrs
    return event


def _completed(event_id: int, scheduled_event_id: int, result: dict[str, Any]) -> Mock:
    event = Mock()
    event.event_type = EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED
    event.event_id = event_id
    event.event_time = datetime.now(UTC)
    attrs = Mock()
    attrs.scheduled_event_id = scheduled_event_id
    payload = Mock()
    payload.data = json.dumps(result).encode()
    attrs.result = Mock(payloads=[payload])
    event.activity_task_completed_event_attributes = attrs
    return event


async def _seed_parent_with_node_row(session: AsyncSession, *, created_by: UUID, project_id: UUID) -> UUID:
    """Create a parent Execution + the aggregate sub_workflow node row; return execution id."""
    wf_id = uuid4()
    session.add(Workflow(id=wf_id, name=f"parent-{wf_id.hex[:8]}", created_by=created_by, project_id=project_id))
    await session.flush()
    ver_id = uuid4()
    session.add(
        WorkflowVersion(
            id=ver_id,
            workflow_id=wf_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=_EMPTY_DEF,
            created_by=created_by,
        )
    )
    await session.flush()
    exec_id = uuid4()
    session.add(
        Execution(
            id=exec_id,
            workflow_id=wf_id,
            workflow_version_id=ver_id,
            temporal_workflow_id=f"tmp-{exec_id.hex[:8]}",
            created_by=created_by,
            updated_by=created_by,
            project_id=project_id,
        )
    )
    await session.flush()
    session.add(
        ActivityExecution(
            execution_id=exec_id,
            activity_name=_NODE,
            node_type="sub_workflow",
            temporal_activity_id=_NODE,
            status=ActivityStatus.RUNNING,
        )
    )
    await session.commit()
    return exec_id


def _metadata(exec_id: UUID) -> ExecutionMonitorMetadata:
    return ExecutionMonitorMetadata(
        execution_id=exec_id,
        last_processed_event_id=0,
        activity_definitions_map={},
        activity_index_map={_NODE: 0},
        pending_activity_updates={},
        next_activity_index=1,
    )


def _drive_iteration(
    service: ActivitySyncService, metadata: ExecutionMonitorMetadata, *, sched: int, iter_idx: int, child_wf: str
) -> None:
    """Feed SCHEDULED/STARTED/COMPLETED for one for_each iteration through the real processor."""
    activity_id = f"{_PREFIX}{_NODE}_iter_{iter_idx}"
    service._process_activity_scheduled(_scheduled(sched, activity_id), metadata)
    service._process_activity_started(_started(sched + 1000, sched), metadata)
    service._process_activity_completed(
        _completed(sched + 2000, sched, _setup_result(child_wf, {"iter": iter_idx})), metadata
    )


@pytest.mark.integration
@pytest.mark.asyncio
async def test_for_each_each_iteration_persists_its_own_row(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Each iteration persists its own row + child link, independent of event order."""
    exec_id = await _seed_parent_with_node_row(test_db_session, created_by=test_user.id, project_id=test_project_id)
    publisher = AsyncMock()
    service = ActivitySyncService(Mock(), test_db_session_factory, publisher)
    metadata = _metadata(exec_id)

    # Scheduled ids out of iteration order: rows key on the iteration index, not the
    # event order ([16, 1, 2] vs sorted [1, 2, 16]).
    assert list({16, 1, 2}) != sorted({16, 1, 2})
    _drive_iteration(service, metadata, sched=16, iter_idx=0, child_wf="wf-HIGH")
    _drive_iteration(service, metadata, sched=1, iter_idx=1, child_wf="wf-low")
    _drive_iteration(service, metadata, sched=2, iter_idx=2, child_wf="wf-mid")

    await service._sync_activities_to_db(metadata, Mock())

    async with test_db_session_factory() as session:
        result = await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == exec_id))
        rows = {r.activity_name: r for r in result.all()}

    # One row per iteration: the canvas row (iteration 0) plus #iter-1, #iter-2.
    assert set(rows) == {_NODE, f"{_NODE}#iter-1", f"{_NODE}#iter-2"}
    # Each row carries its OWN iteration's child, not a single "latest wins" value.
    assert rows[_NODE].iteration == 0
    assert _nn(rows[_NODE].input_data)["workflow_id"] == "wf-HIGH"
    assert _nn(rows[_NODE].input_data)["input_parameters"] == {"iter": 0}
    assert _nn(rows[_NODE].output_data)["workflow_id"] == "wf-HIGH"
    assert rows[f"{_NODE}#iter-1"].iteration == 1
    assert _nn(rows[f"{_NODE}#iter-1"].input_data)["workflow_id"] == "wf-low"
    assert _nn(rows[f"{_NODE}#iter-1"].input_data)["input_parameters"] == {"iter": 1}
    assert rows[f"{_NODE}#iter-2"].iteration == 2
    assert _nn(rows[f"{_NODE}#iter-2"].input_data)["workflow_id"] == "wf-mid"
    assert _nn(rows[f"{_NODE}#iter-2"].input_data)["input_parameters"] == {"iter": 2}


@pytest.mark.integration
@pytest.mark.asyncio
async def test_for_each_iterations_persist_across_batches(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Per-iteration rows accumulate across sync batches; each keeps its own child.

    Manually invokes synchronization twice to validate cross-batch update behaviour.
    Batch monotonicity itself is enforced by the monitor's ``last_processed_event_id``
    skip and is not exercised here.
    """
    exec_id = await _seed_parent_with_node_row(test_db_session, created_by=test_user.id, project_id=test_project_id)
    service = ActivitySyncService(Mock(), test_db_session_factory, AsyncMock())
    metadata = _metadata(exec_id)

    # Batch 1: iterations 0 and 1.
    _drive_iteration(service, metadata, sched=10, iter_idx=0, child_wf="wf-batch1-a")
    _drive_iteration(service, metadata, sched=20, iter_idx=1, child_wf="wf-batch1-b")
    await service._sync_activities_to_db(metadata, Mock())  # clears pending

    # Batch 2: iterations 2 and 3, higher scheduled ids, out of iteration order.
    _drive_iteration(service, metadata, sched=130, iter_idx=2, child_wf="wf-batch2-a")
    _drive_iteration(service, metadata, sched=120, iter_idx=3, child_wf="wf-batch2-b")
    await service._sync_activities_to_db(metadata, Mock())

    async with test_db_session_factory() as session:
        result = await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == exec_id))
        rows = {r.activity_name: r for r in result.all()}

    # Four rows, one per iteration across both batches, each with its own child.
    assert set(rows) == {_NODE, f"{_NODE}#iter-1", f"{_NODE}#iter-2", f"{_NODE}#iter-3"}
    assert _nn(rows[_NODE].input_data)["workflow_id"] == "wf-batch1-a"
    assert _nn(rows[f"{_NODE}#iter-1"].input_data)["workflow_id"] == "wf-batch1-b"
    assert _nn(rows[f"{_NODE}#iter-2"].input_data)["workflow_id"] == "wf-batch2-a"
    assert _nn(rows[f"{_NODE}#iter-3"].input_data)["workflow_id"] == "wf-batch2-b"


def _child_completed(event_id: int, workflow_id: str, result: dict[str, Any] | None) -> Mock:
    """Build a CHILD_WORKFLOW_EXECUTION_COMPLETED event carrying the child's result."""
    event = Mock()
    event.event_type = EventType.EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED
    event.event_id = event_id
    event.event_time = datetime.now(UTC)
    attrs = Mock()
    attrs.workflow_execution = Mock(workflow_id=workflow_id)
    if result is None:
        attrs.result = None
    else:
        payload = Mock()
        payload.data = json.dumps(result).encode()
        attrs.result = Mock(payloads=[payload])
    event.child_workflow_execution_completed_event_attributes = attrs
    return event


@pytest.mark.integration
@pytest.mark.asyncio
async def test_non_looped_node_terminalizes_before_downstream(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Non-looped node is persisted COMPLETED when its child completes, before downstream.

    Exercises the real sync pipeline end-to-end and validates actual persisted
    ActivityExecution state plus emitted status patches; completion within one
    consistent sync batch is acceptable (AAP-104797).
    """
    exec_id = await _seed_parent_with_node_row(test_db_session, created_by=test_user.id, project_id=test_project_id)
    # Seed the downstream node row that runs after the sub-workflow node.
    test_db_session.add(
        ActivityExecution(
            execution_id=exec_id,
            activity_name="downstream",
            node_type="script",
            temporal_activity_id="downstream",
            status=ActivityStatus.RUNNING,
        )
    )
    await test_db_session.commit()

    publisher = AsyncMock()
    service = ActivitySyncService(Mock(), test_db_session_factory, publisher)
    metadata = _metadata(exec_id)
    metadata.activity_index_map["downstream"] = 1
    metadata.next_activity_index = 2

    child_wf = "child-exec-wf"
    setup = _setup_result(child_wf, {})
    setup["temporal_workflow_id"] = child_wf

    # 1) Sub-workflow setup (non-looped) registers the child correlation.
    service._process_activity_scheduled(_scheduled(10, f"{_PREFIX}{_NODE}"), metadata)
    service._process_activity_started(_started(11, 10), metadata)
    service._process_activity_completed(_completed(12, 10, setup), metadata)
    assert metadata.subworkflow_child_index.get(child_wf) == 10

    # 2) Child workflow completes -> handler terminalizes the sub-workflow node.
    service._process_child_workflow_completed(_child_completed(20, child_wf, {"status": "completed"}), metadata)

    # 3) Downstream node runs AFTER the child completes (later event ids/times).
    service._process_activity_scheduled(_scheduled(30, "downstream"), metadata)
    service._process_activity_started(_started(31, 30), metadata)
    service._process_activity_completed(_completed(32, 30, {"status": "completed"}), metadata)

    # 4) One consistent sync batch persists + emits both. The downstream script node is terminal,
    # so IO resolution queries Temporal; a configured AsyncMock handle returns no IO (input {},
    # output from the event) so the sync runs without a real worker.
    handle = AsyncMock()
    handle.query = AsyncMock(return_value=None)
    handle.execute_update = AsyncMock(return_value=None)
    await service._sync_activities_to_db(metadata, handle)

    async with test_db_session_factory() as session:
        result = await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == exec_id))
        rows = {r.activity_name: r for r in result.all()}

    # Persisted state: both terminal; the sub-workflow node is COMPLETED.
    assert rows[_NODE].status == ActivityStatus.COMPLETED
    assert rows["downstream"].status == ActivityStatus.COMPLETED
    # Ordering: the node completed at its child's completion, before downstream.
    node_completed = rows[_NODE].completed_at
    downstream_completed = rows["downstream"].completed_at
    assert node_completed is not None
    assert downstream_completed is not None
    assert node_completed <= downstream_completed
    # Status notifications were emitted through the real publisher path.
    assert publisher.publish_activity_patch.await_count >= 1
