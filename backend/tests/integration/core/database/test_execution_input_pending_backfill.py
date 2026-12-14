"""Integration tests for the executions.input_pending backfill.

Tests the custom SQL from migration 2a78b3c49c72, which copies the existing
approval_pending flag into the new input_pending column. No form prompt can be
waiting before that migration, so approval_pending covers every waiting run.

``make check-migrations`` only round-trips migrations against an *empty*
database, so the backfill statement is never exercised there. This is the only
coverage it has.

The SQL is copied verbatim from the migration into ``_BACKFILL_SQL`` below and
run against the live schema, following the pattern of
``test_invocation_agent_execution_backfill.py``.
"""

import pytest
from sqlalchemy import text
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflows.models.execution import Execution

# The exact SQL from the alembic migration upgrade()
_BACKFILL_SQL = "UPDATE executions SET input_pending = true WHERE approval_pending"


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

    async def test_is_idempotent(self, test_db_session: AsyncSession, test_execution: Execution) -> None:
        """Re-running leaves the flag set."""
        await _set_flags(test_db_session, test_execution, approval_pending=True)

        await _run_backfill(test_db_session)
        await _run_backfill(test_db_session)

        assert await _input_pending(test_db_session, test_execution) is True
