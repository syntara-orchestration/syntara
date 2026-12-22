"""Periodic cleanup for expired OIDC flow markers."""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog
from sqlalchemy import text

from syntara.core.database.session import AsyncSessionLocal
from syntara.core.workers.periodic import PeriodicWorker

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

logger = structlog.stdlib.get_logger(__name__)

_CLEANUP_BATCH_SIZE = 1000
_CLEANUP_MAX_BATCHES = 100
_CLEANUP_SQL = """
    DELETE FROM oidc_flow_states
    WHERE id IN (
        SELECT id FROM oidc_flow_states
        WHERE expires_at <= NOW()
        ORDER BY expires_at
        LIMIT :batch_size
    )
"""


async def cleanup_expired_oidc_flow_states(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Delete expired flow markers in bounded batches."""
    total_deleted = 0
    async with session_factory() as session:
        for _ in range(_CLEANUP_MAX_BATCHES):
            result = await session.exec(text(_CLEANUP_SQL), params={"batch_size": _CLEANUP_BATCH_SIZE})  # type: ignore[call-overload]
            deleted = result.rowcount
            if deleted:
                await session.commit()
                total_deleted += deleted
            if deleted < _CLEANUP_BATCH_SIZE:
                break
        else:
            logger.warning("oidc_flow_state_cleanup_hit_cap", deleted_so_far=total_deleted)

    if total_deleted:
        logger.info("oidc_flow_state_cleanup_completed", markers_deleted=total_deleted)


def get_oidc_flow_state_cleanup_worker() -> PeriodicWorker:
    """Create the coordinated OIDC flow-state cleanup worker."""
    return PeriodicWorker(
        name="oidc-flow-state-cleanup",
        interval_seconds=300,
        session_factory=AsyncSessionLocal,
        callback=cleanup_expired_oidc_flow_states,
        coordinate=True,
    )
