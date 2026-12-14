"""Integration tests for the executions.input_pending backfills.

Tests the custom SQL from migrations 2a78b3c49c72 and
f6d8a2c4e1b7. The first copies approval_pending into input_pending. The repair
revision restores the flag from waiting approval and form-prompt activities.

``make check-migrations`` only round-trips migrations against an *empty*
database, so the backfill statement is never exercised there. This is the only
coverage it has.

Both SQL statements are copied verbatim below and run against the live schema,
following the pattern of ``test_invocation_agent_execution_backfill.py``.
"""

from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflow_core.models import NodeType
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution, ExecutionStatus

# The exact SQL from the alembic migration upgrade()
_BACKFILL_SQL = "UPDATE executions SET input_pending = true WHERE approval_pending"

_ACTIVITY_BACKFILL_SQL = """
UPDATE executions AS e
SET input_pending = true
WHERE EXISTS (
    SELECT 1
    FROM activity_execution AS a
    WHERE a.execution_id = e.id
      AND a.node_type::text IN ('approval', 'form_prompt')
      AND a.status::text = 'waiting'
)
"""


async def _make_sibling_execution(session: AsyncSession, source: Execution) -> Execution:
    sibling = Execution(
        workflow_id=source.workflow_id,
        workflow_version_id=source.workflow_version_id,
        temporal_workflow_id=f"exec-{uuid4()}",
        status=ExecutionStatus.PENDING,
        input_data={},
        created_by=source.created_by,
        project_id=source.project_id,
    )
    session.add(sibling)
    await session.flush()
    return sibling


async def _set_flags(session: AsyncSession, execution: Execution, *, approval_pending: bool) -> None:
    await session.exec(
        text(  # type: ignore[call-overload]
            "UPDATE executions SET approval_pending = :approval_pending, input_pending = false WHERE id = :eid"
        ).bindparams(approval_pending=approval_pending, eid=execution.id)
    )
    await session.flush()


async def _run_backfill(session: AsyncSession) -> None:
    await session.exec(text(_BACKFILL_SQL))  # type: ignore[call-overload]
    await session.flush()


async def _run_activity_backfill(session: AsyncSession) -> None:
    await session.exec(text(_ACTIVITY_BACKFILL_SQL))  # type: ignore[call-overload]
    await session.flush()


async def _input_pending(session: AsyncSession, execution: Execution) -> bool:
    result = await session.exec(
        text("SELECT input_pending FROM executions WHERE id = :eid").bindparams(eid=execution.id)  # type: ignore[call-overload]
    )
    value: bool = result.scalar_one()
    return value


@pytest.mark.asyncio
class TestExecutionInputPendingBackfill:
    """The backfill carries approval_pending over to input_pending."""

    async def test_sets_flag_for_execution_waiting_on_approval(
        self, test_db_session: AsyncSession, test_execution: Execution
    ) -> None:
        """A run already waiting on an approval keeps its badge after the upgrade."""
        await _set_flags(test_db_session, test_execution, approval_pending=True)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True

    async def test_leaves_flag_unset_without_pending_approval(
        self, test_db_session: AsyncSession, test_execution: Execution
    ) -> None:
        """A run with no pending approval stays not waiting for input."""
        await _set_flags(test_db_session, test_execution, approval_pending=False)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is False

    async def test_leaves_other_executions_unchanged(
        self, test_db_session: AsyncSession, test_execution: Execution
    ) -> None:
        """Only executions with a pending approval receive the backfilled flag."""
        sibling = await _make_sibling_execution(test_db_session, test_execution)
        await _set_flags(test_db_session, test_execution, approval_pending=True)
        await _set_flags(test_db_session, sibling, approval_pending=False)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True
        assert await _input_pending(test_db_session, sibling) is False

    async def test_is_idempotent(self, test_db_session: AsyncSession, test_execution: Execution) -> None:
        """Re-running leaves the flag set."""
        await _set_flags(test_db_session, test_execution, approval_pending=True)

        await _run_backfill(test_db_session)
        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True


@pytest.mark.asyncio
class TestExecutionInputPendingActivityBackfill:
    """The repair backfill only marks executions with a waiting human-input activity."""

    async def test_leaves_sibling_without_waiting_activity_unchanged(
        self,
        test_db_session: AsyncSession,
        test_execution: Execution,
        test_activity: ActivityExecution,
    ) -> None:
        sibling = await _make_sibling_execution(test_db_session, test_execution)
        test_activity.node_type = NodeType.FORM_PROMPT
        test_activity.status = ActivityStatus.WAITING
        test_activity.completed_at = None
        test_db_session.add(test_activity)
        await test_db_session.flush()
        await _set_flags(test_db_session, test_execution, approval_pending=False)
        await _set_flags(test_db_session, sibling, approval_pending=False)

        await _run_activity_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True
        assert await _input_pending(test_db_session, sibling) is False
