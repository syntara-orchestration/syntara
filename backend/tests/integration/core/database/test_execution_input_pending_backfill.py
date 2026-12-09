"""Integration tests for the executions.input_pending backfill.

Tests the custom SQL from migration 5eb1da75e66a, which sets the new flag for
executions that already have an approval or form prompt step waiting.

``make check-migrations`` only round-trips migrations against an *empty*
database, so the backfill statement is never exercised there. This is the only
coverage it has.

The SQL is copied verbatim from the migration into ``_BACKFILL_SQL`` below and
run against the live schema, following the pattern of
``test_invocation_agent_execution_backfill.py``.
"""

import uuid

import pytest
from sqlalchemy import text
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflow_core.models import NodeType
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution

# The exact SQL from the alembic migration upgrade()
_BACKFILL_SQL = """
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


async def _add_activity(
    session: AsyncSession, execution: Execution, node_type: NodeType, status: ActivityStatus
) -> None:
    session.add(
        ActivityExecution(
            execution_id=execution.id,
            activity_name=f"{node_type.value}-{uuid.uuid4().hex[:8]}",
            node_type=node_type,
            temporal_activity_id=f"temporal-activity-{uuid.uuid4()}",
            status=status,
        )
    )
    await session.flush()


async def _run_backfill(session: AsyncSession) -> None:
    await session.exec(text(_BACKFILL_SQL))  # type: ignore[call-overload]
    await session.flush()


async def _input_pending(session: AsyncSession, execution: Execution) -> bool:
    result = await session.exec(
        text("SELECT input_pending FROM executions WHERE id = :eid").bindparams(eid=execution.id)  # type: ignore[call-overload]
    )
    value: bool = result.scalar_one()
    return value


@pytest.mark.asyncio
class TestExecutionInputPendingBackfill:
    """The backfill derives input_pending from waiting human-input activities."""

    @pytest.mark.parametrize("node_type", [NodeType.APPROVAL, NodeType.FORM_PROMPT])
    async def test_sets_flag_for_waiting_human_input_step(
        self, test_db_session: AsyncSession, test_execution: Execution, node_type: NodeType
    ) -> None:
        """An execution with a waiting approval or form prompt gets the flag."""
        await _add_activity(test_db_session, test_execution, node_type, ActivityStatus.WAITING)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True

    async def test_ignores_waiting_timed_wait_step(
        self, test_db_session: AsyncSession, test_execution: Execution
    ) -> None:
        """A timed wait pauses the run but does not need a person."""
        await _add_activity(test_db_session, test_execution, NodeType.WAIT, ActivityStatus.WAITING)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is False

    @pytest.mark.parametrize("node_type", [NodeType.APPROVAL, NodeType.FORM_PROMPT])
    async def test_ignores_finished_human_input_step(
        self, test_db_session: AsyncSession, test_execution: Execution, node_type: NodeType
    ) -> None:
        """A completed approval or form prompt no longer needs input."""
        await _add_activity(test_db_session, test_execution, node_type, ActivityStatus.COMPLETED)

        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is False

    async def test_is_idempotent(self, test_db_session: AsyncSession, test_execution: Execution) -> None:
        """Re-running leaves the flag set."""
        await _add_activity(test_db_session, test_execution, NodeType.FORM_PROMPT, ActivityStatus.WAITING)

        await _run_backfill(test_db_session)
        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True
