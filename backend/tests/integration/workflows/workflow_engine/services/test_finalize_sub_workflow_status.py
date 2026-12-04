"""Persisted-status integration tests for sub-workflow node finalization.

A sub-workflow node executes via an internal setup activity plus a Temporal
child workflow, so no ACTIVITY_TASK_COMPLETED event reaches its per-node
activity row; the row stays PENDING until ``_finalize_non_terminal_activities``.
These tests drive that finalizer against the real, alembic-built PostgreSQL
schema and assert the **persisted** ``activity_execution.status`` after commit,
covering the FAILED > COMPLETED > SKIPPED precedence and mixed ``for_each``
outcomes in both iteration orders.

Note: these tests seed composite iteration rows (``{node}#iter-{n}``) directly to
pin the finalizer's base-node precedence behaviour. The setup-sync path produces
those per-iteration rows for a ``for_each`` sub-workflow, and the finalizer applies
the base-node status to each of them.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import pytest
from sqlalchemy.orm import selectinload
from sqlmodel import select
from temporalio.api.enums.v1 import EventType
from temporalio.service import RPCError, RPCStatusCode

from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.workflow_engine.models.workflow_definition import NodeType
from syntara.workflows.workflow_engine.services.activity_sync_service import ActivitySyncService
from syntara.workflows.workflow_engine.services.activity_sync_types import ExecutionMonitorMetadata

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

_EMPTY_DEF = {"schema_version": "2.0.0", "triggers": [], "nodes": [], "edges": []}
# One activity row to seed: its name, node type, and initial status.
ActivitySpec = tuple[str, NodeType, ActivityStatus]


async def _create_execution_with_activities(
    session: AsyncSession,
    *,
    created_by: UUID,
    project_id: UUID,
    activities: list[ActivitySpec],
) -> UUID:
    """Persist a workflow + version + execution and the given activity rows; return the execution id."""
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

    for name, node_type, status in activities:
        session.add(
            ActivityExecution(
                execution_id=exec_id,
                activity_name=name,
                node_type=node_type,
                temporal_activity_id=name,
                status=status,
            )
        )
    await session.commit()
    return exec_id


async def _load_and_finalize(
    session: AsyncSession,
    exec_id: UUID,
    failed_map: dict[str, str] | None,
    completed_ids: set[str] | None,
) -> None:
    """Load the execution with its activities, run the finalizer, and commit."""
    loaded = await session.exec(
        select(Execution).where(Execution.id == exec_id).options(selectinload(Execution.activities))  # type: ignore[arg-type]
    )
    ActivitySyncService._finalize_non_terminal_activities(loaded.one(), exec_id, failed_map, completed_ids)
    await session.commit()


async def _read_rows(session: AsyncSession, exec_id: UUID) -> list[ActivityExecution]:
    """Re-read persisted activity rows for an execution."""
    rows = (await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == exec_id))).all()
    for row in rows:
        await session.refresh(row)
    return list(rows)


async def _finalize_and_read(
    session: AsyncSession,
    *,
    created_by: UUID,
    project_id: UUID,
    activities: list[ActivitySpec],
    failed_map: dict[str, str] | None = None,
    completed_ids: set[str] | None = None,
) -> dict[str, ActivityStatus]:
    """Persist, finalize, and return the persisted {activity_name: status} map."""
    exec_id = await _create_execution_with_activities(
        session, created_by=created_by, project_id=project_id, activities=activities
    )
    await _load_and_finalize(session, exec_id, failed_map, completed_ids)
    return {row.activity_name: row.status for row in await _read_rows(session, exec_id)}


_PENDING_SUB_WF: list[ActivitySpec] = [("sub_wf_node", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING)]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_successful_sub_workflow_persists_completed(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """A PENDING sub-workflow row in completed_ids is persisted COMPLETED (not SKIPPED)."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
        completed_ids={"sub_wf_node"},
    )
    assert statuses["sub_wf_node"] == ActivityStatus.COMPLETED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_started_at_not_fabricated(test_db_session: AsyncSession, test_user: User, test_project_id: UUID) -> None:
    """Marking COMPLETED must not fabricate a started_at timestamp."""
    exec_id = await _create_execution_with_activities(
        test_db_session, created_by=test_user.id, project_id=test_project_id, activities=_PENDING_SUB_WF
    )
    await _load_and_finalize(test_db_session, exec_id, None, {"sub_wf_node"})

    row = (await _read_rows(test_db_session, exec_id))[0]
    assert row.status == ActivityStatus.COMPLETED
    assert row.started_at is None
    assert row.completed_at is not None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_failed_child_persists_failed(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """A failed sub-workflow node is persisted FAILED."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
        failed_map={"sub_wf_node": "child failed"},
    )
    assert statuses["sub_wf_node"] == ActivityStatus.FAILED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_cancelled_subworkflow_step_status_and_reason_persist_to_history(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """The activity-sync cancellation path persists the cancelled step and its message."""
    exec_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
    )
    service = ActivitySyncService(Mock(), test_db_session_factory, AsyncMock())
    metadata = ExecutionMonitorMetadata(
        execution_id=exec_id,
        last_processed_event_id=0,
        activity_definitions_map={"sub_wf_node": {"id": "sub_wf_node", "type": NodeType.SUB_WORKFLOW}},
        activity_index_map={"sub_wf_node": 0},
        pending_activity_updates={},
    )
    handle = AsyncMock()
    handle.query = AsyncMock(return_value={"sub_wf_node": "Sub-workflow cancelled"})

    await service._sync_cancelled_step_nodes(metadata, handle)

    [row] = await _read_rows(test_db_session, exec_id)
    assert row.status == ActivityStatus.CANCELLED
    assert row.error_details == "Sub-workflow cancelled"
    assert row.completed_at is not None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_subworkflow_timeout_reason_persists_to_activity_history(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """The activity-sync failure path preserves timeout detail in the node history row."""
    exec_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
    )
    service = ActivitySyncService(Mock(), test_db_session_factory, AsyncMock())
    metadata = ExecutionMonitorMetadata(
        execution_id=exec_id,
        last_processed_event_id=0,
        activity_definitions_map={"sub_wf_node": {"id": "sub_wf_node", "type": NodeType.SUB_WORKFLOW}},
        activity_index_map={"sub_wf_node": 0},
        pending_activity_updates={},
    )
    timeout_message = "Sub-workflow timed out"
    handle = AsyncMock()
    handle.query = AsyncMock(return_value={"sub_wf_node": timeout_message})

    await service._sync_failed_nodes(metadata, handle)

    [row] = await _read_rows(test_db_session, exec_id)
    assert row.status == ActivityStatus.FAILED
    assert row.error_details == timeout_message
    assert row.completed_at is not None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_unexecuted_node_persists_skipped(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """A node absent from both sets is persisted SKIPPED (legacy behavior preserved)."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
    )
    assert statuses["sub_wf_node"] == ActivityStatus.SKIPPED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_failed_precedence_over_completed(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """A node in both sets is persisted FAILED (FAILED > COMPLETED)."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=_PENDING_SUB_WF,
        failed_map={"sub_wf_node": "boom"},
        completed_ids={"sub_wf_node"},
    )
    assert statuses["sub_wf_node"] == ActivityStatus.FAILED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_for_each_all_success_persists_completed(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """All composite iteration rows for a completed base node persist COMPLETED."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[(f"sub_wf_node#iter-{i}", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING) for i in range(3)],
        completed_ids={"sub_wf_node"},
    )
    assert all(s == ActivityStatus.COMPLETED for s in statuses.values())


@pytest.mark.integration
@pytest.mark.asyncio
async def test_for_each_mixed_order_a_fail_then_success(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """iter0 fails, iter1 succeeds: failure retained in failed_map -> aggregate FAILED.

    Engine state: base in failed_map (failures never cleared) AND in completed_ids
    (last iteration's namespace is 'completed'). Must not persist COMPLETED.
    """
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[(f"sub_wf_node#iter-{i}", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING) for i in range(2)],
        failed_map={"sub_wf_node": "iter0 failed"},
        completed_ids={"sub_wf_node"},
    )
    assert all(s == ActivityStatus.FAILED for s in statuses.values())


@pytest.mark.integration
@pytest.mark.asyncio
async def test_for_each_mixed_order_b_success_then_fail(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """iter0 succeeds, iter1 fails: last namespace 'failed' -> not in completed_ids -> FAILED."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[(f"sub_wf_node#iter-{i}", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING) for i in range(2)],
        failed_map={"sub_wf_node": "iter1 failed"},
        completed_ids=set(),
    )
    assert all(s == ActivityStatus.FAILED for s in statuses.values())


@pytest.mark.integration
@pytest.mark.asyncio
async def test_existing_terminal_rows_untouched(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """A row already terminal is not changed; only the PENDING sub-workflow row is reconciled."""
    statuses = await _finalize_and_read(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[
            ("normal_node", NodeType.SCRIPT, ActivityStatus.COMPLETED),
            ("sub_wf_node", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING),
        ],
        completed_ids={"sub_wf_node"},
    )
    assert statuses["normal_node"] == ActivityStatus.COMPLETED
    assert statuses["sub_wf_node"] == ActivityStatus.COMPLETED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_idempotent_second_finalize(
    test_db_session: AsyncSession, test_user: User, test_project_id: UUID
) -> None:
    """Re-running the finalizer does not regress the already-terminal row."""
    exec_id = await _create_execution_with_activities(
        test_db_session, created_by=test_user.id, project_id=test_project_id, activities=_PENDING_SUB_WF
    )
    await _load_and_finalize(test_db_session, exec_id, None, {"sub_wf_node"})
    await _load_and_finalize(test_db_session, exec_id, None, {"sub_wf_node"})

    row = (await _read_rows(test_db_session, exec_id))[0]
    assert row.status == ActivityStatus.COMPLETED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_startup_reconciles_terminal_parent_activity_and_orphan_child(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Recovery repairs persisted rows against PostgreSQL and Temporal close history."""
    parent_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[("invoke_child", NodeType.SUB_WORKFLOW, ActivityStatus.PENDING)],
    )
    child_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[],
    )
    parent_completed_at = datetime.now(UTC)
    async with test_db_session_factory() as session:
        parent = await session.get(Execution, parent_id)
        child = await session.get(Execution, child_id)
        assert parent is not None
        assert child is not None
        parent.status = ExecutionStatus.FAILED
        parent.completed_at = parent_completed_at
        child.status = ExecutionStatus.PENDING
        child.execution_metadata = {
            "parent_execution_id": str(parent_id),
            "parent_node_id": "invoke_child",
            "sub_workflow_depth": 1,
        }
        await session.commit()

    close_event = Mock()
    close_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED
    close_event.event_time = parent_completed_at
    close_event.workflow_execution_completed_event_attributes = Mock()
    payload = Mock()
    payload.data = json.dumps(
        {
            "status": "failed",
            "failed_activities": {"invoke_child": "child invocation failed before start"},
            "completed_nodes": [],
        }
    ).encode()
    close_event.workflow_execution_completed_event_attributes.result = Mock(payloads=[payload])

    parent_handle = AsyncMock()
    parent_handle.describe.return_value = SimpleNamespace(status=SimpleNamespace(name="COMPLETED"))
    parent_handle.fetch_history.return_value = Mock(events=[close_event])
    child_handle = AsyncMock()
    child_handle.describe.side_effect = RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b"")
    temporal_client = Mock()
    temporal_client.get_workflow_handle.side_effect = lambda workflow_id: (
        child_handle if workflow_id == f"tmp-{child_id.hex[:8]}" else parent_handle
    )
    service = ActivitySyncService(temporal_client, test_db_session_factory)

    with (
        patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock),
    ):
        await service.reconcile_stale_executions()

    async with test_db_session_factory() as session:
        parent = await session.get(Execution, parent_id)
        child = await session.get(Execution, child_id)
        assert parent is not None
        assert child is not None
        parent_activity = (
            await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == parent_id))
        ).one()

    assert parent.status == ExecutionStatus.FAILED
    assert parent_activity.status == ActivityStatus.FAILED
    assert parent_activity.error_details == "child invocation failed before start"
    assert child.status == ExecutionStatus.FAILED
    assert child.completed_at == parent_completed_at


@pytest.mark.integration
@pytest.mark.asyncio
async def test_startup_recovery_terminalizes_unscheduled_root_without_temporal_history(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A pending root without Temporal history is failed with an explicit recovery reason."""
    execution_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[],
    )
    temporal_client = Mock()
    missing_temporal_handle = AsyncMock()
    missing_temporal_handle.describe.side_effect = RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b"")
    temporal_client.get_workflow_handle.return_value = missing_temporal_handle
    service = ActivitySyncService(temporal_client, test_db_session_factory)

    with patch.object(service, "_publish_snapshot", new_callable=AsyncMock):
        await service.reconcile_stale_executions()

    temporal_client.get_workflow_handle.assert_called_once()
    async with test_db_session_factory() as session:
        execution = await session.get(Execution, execution_id)
    assert execution is not None
    assert execution.status == ExecutionStatus.FAILED
    assert execution.error_details is not None
    assert "outcome could not be confirmed" in execution.error_details


@pytest.mark.integration
@pytest.mark.asyncio
async def test_startup_recovery_retries_terminal_parent_with_retrying_subworkflow_row(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Retrying rows stay recoverable until persisted child state resolves them."""
    parent_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[("invoke_child", NodeType.SUB_WORKFLOW, ActivityStatus.RETRYING)],
    )
    child_id = await _create_execution_with_activities(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        activities=[],
    )
    created_at = datetime.now(UTC)
    child_completed_at = created_at + timedelta(seconds=5)
    parent_completed_at = created_at + timedelta(seconds=10)
    async with test_db_session_factory() as session:
        parent = await session.get(Execution, parent_id)
        child = await session.get(Execution, child_id)
        assert parent is not None
        assert child is not None
        parent.status = ExecutionStatus.FAILED
        parent.completed_at = parent_completed_at
        child.status = ExecutionStatus.RUNNING
        child.execution_metadata = {
            "parent_execution_id": str(parent_id),
            "parent_node_id": "invoke_child",
            "sub_workflow_depth": 1,
        }
        parent_activity = (
            await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == parent_id))
        ).one()
        parent_activity.runtime_metadata = {"child_execution_id": str(child_id)}
        parent_activity.started_at = created_at
        await session.commit()

    close_event = Mock()
    close_event.event_type = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED
    close_event.event_time = parent_completed_at
    close_event.workflow_execution_failed_event_attributes = Mock(failure=Mock(message="Parent failed"))
    parent_handle = AsyncMock()
    parent_handle.describe.return_value = SimpleNamespace(status=SimpleNamespace(name="FAILED"))
    parent_handle.fetch_history.return_value = Mock(events=[close_event])
    parent_handle.fetch_history_events = Mock(side_effect=RuntimeError("Temporal history temporarily unavailable"))
    child_handle = AsyncMock()
    child_handle.describe.return_value = SimpleNamespace(status=SimpleNamespace(name="RUNNING"))
    temporal_client = Mock()
    temporal_client.get_workflow_handle.side_effect = lambda workflow_id: (
        child_handle if workflow_id == f"tmp-{child_id.hex[:8]}" else parent_handle
    )
    service = ActivitySyncService(temporal_client, test_db_session_factory)

    with (
        patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock),
    ):
        await service.reconcile_stale_executions()

    async with test_db_session_factory() as session:
        parent_activity = (
            await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == parent_id))
        ).one()
        child = await session.get(Execution, child_id)
        assert child is not None
        assert parent_activity.status == ActivityStatus.RETRYING
        assert parent_activity.completed_at is None

        child.status = ExecutionStatus.COMPLETED
        child.completed_at = child_completed_at
        await session.commit()

    with (
        patch.object(service, "_publish_snapshot", new_callable=AsyncMock),
        patch.object(service, "_dispatch_subworkflow_invocation_telemetry", new_callable=AsyncMock),
    ):
        await service.reconcile_stale_executions()

    async with test_db_session_factory() as session:
        parent_activity = (
            await session.exec(select(ActivityExecution).where(ActivityExecution.execution_id == parent_id))
        ).one()

    assert parent_activity.status == ActivityStatus.COMPLETED
    assert parent_activity.completed_at == child_completed_at
