"""Integration tests for shared OIDC flow-state storage and consumption."""

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any, cast
from uuid import uuid4

import pytest
from sqlalchemy import update
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.auth.models.oidc_flow_state import OIDCFlowState
from syntara.auth.oidc_state_cleanup import cleanup_expired_oidc_flow_states
from syntara.auth.services.oidc_state_store import consume_oidc_flow_state, register_oidc_flow_state

pytestmark = pytest.mark.integration
_FLOW_STATE_ID = cast("Any", OIDCFlowState.id)


@pytest.mark.asyncio
async def test_oidc_flow_state_can_only_be_consumed_once(test_db_session: AsyncSession) -> None:
    """A flow marker is shared and removed atomically after its first callback."""
    flow_id = uuid4()
    await register_oidc_flow_state(test_db_session, flow_id)

    assert await consume_oidc_flow_state(test_db_session, flow_id)
    assert not await consume_oidc_flow_state(test_db_session, flow_id)


@pytest.mark.asyncio
async def test_concurrent_oidc_flow_state_consumers_only_allow_one(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Separate backend sessions cannot both consume the same flow marker."""
    flow_id = uuid4()
    await register_oidc_flow_state(test_db_session, flow_id)
    barrier = asyncio.Barrier(2)

    async def consume_in_own_session() -> bool:
        async with test_db_session_factory() as session:
            await barrier.wait()
            return await consume_oidc_flow_state(session, flow_id)

    outcomes = await asyncio.gather(consume_in_own_session(), consume_in_own_session())

    assert sorted(outcomes) == [False, True]


@pytest.mark.asyncio
async def test_expired_oidc_flow_state_cannot_be_consumed(test_db_session: AsyncSession) -> None:
    """An expired marker is rejected and remains for the cleanup worker."""
    flow_id = uuid4()
    await register_oidc_flow_state(test_db_session, flow_id)
    await test_db_session.exec(
        update(OIDCFlowState)
        .where(flow_id == _FLOW_STATE_ID)
        .values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
    )
    await test_db_session.commit()

    assert not await consume_oidc_flow_state(test_db_session, flow_id)
    marker = await test_db_session.exec(select(OIDCFlowState).where(flow_id == _FLOW_STATE_ID))
    assert marker.one_or_none() is not None


@pytest.mark.asyncio
async def test_oidc_flow_state_cleanup_removes_expired_but_keeps_active_markers(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Periodic cleanup deletes only expired flow markers."""
    expired_flow_id = uuid4()
    active_flow_id = uuid4()
    await register_oidc_flow_state(test_db_session, expired_flow_id)
    await register_oidc_flow_state(test_db_session, active_flow_id)
    await test_db_session.exec(
        update(OIDCFlowState)
        .where(expired_flow_id == _FLOW_STATE_ID)
        .values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
    )
    await test_db_session.commit()

    await cleanup_expired_oidc_flow_states(test_db_session_factory)

    async with test_db_session_factory() as session:
        result = await session.exec(select(_FLOW_STATE_ID).where(_FLOW_STATE_ID.in_([expired_flow_id, active_flow_id])))
        remaining_flow_ids = set(result.all())
    assert remaining_flow_ids == {active_flow_id}
