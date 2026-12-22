"""Tests for the OIDC flow-state cleanup worker."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from syntara.auth.oidc_state_cleanup import cleanup_expired_oidc_flow_states, get_oidc_flow_state_cleanup_worker


@pytest.mark.asyncio
async def test_cleanup_expired_oidc_flow_states_deletes_in_batches() -> None:
    """The cleanup callback commits each bounded batch and stops when drained."""
    session = AsyncMock()
    session.exec = AsyncMock(side_effect=[MagicMock(rowcount=1000), MagicMock(rowcount=12)])
    session_factory = MagicMock()
    session_factory.return_value.__aenter__ = AsyncMock(return_value=session)
    session_factory.return_value.__aexit__ = AsyncMock(return_value=False)

    await cleanup_expired_oidc_flow_states(session_factory)

    assert session.exec.await_count == 2
    assert session.commit.await_count == 2


def test_oidc_flow_state_cleanup_worker_is_coordinated() -> None:
    """Only one API process runs OIDC marker cleanup per interval."""
    with patch("syntara.auth.oidc_state_cleanup.AsyncSessionLocal"):
        worker = get_oidc_flow_state_cleanup_worker()

    assert worker._name == "oidc-flow-state-cleanup"
    assert worker._interval_seconds == 300
    assert worker._coordinate is True
