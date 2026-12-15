"""Integration tests for shared OIDC flow-state consumption."""

from uuid import uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.auth.services.oidc_state_store import consume_oidc_flow_state, register_oidc_flow_state

pytestmark = pytest.mark.integration


@pytest.mark.asyncio
async def test_oidc_flow_state_can_only_be_consumed_once(test_db_session: AsyncSession) -> None:
    """A flow marker is shared and removed atomically after its first callback."""
    flow_id = uuid4()
    await register_oidc_flow_state(test_db_session, flow_id)

    assert await consume_oidc_flow_state(test_db_session, flow_id)
    assert not await consume_oidc_flow_state(test_db_session, flow_id)
