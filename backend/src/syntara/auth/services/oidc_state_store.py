"""Shared, one-time storage for OIDC authorization flows."""

from typing import Any, cast
from uuid import UUID

from sqlalchemy import delete, func, insert
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.auth.models.oidc_flow_state import OIDCFlowState
from syntara.auth.services.oidc_service import OIDC_STATE_TTL_SECONDS


async def register_oidc_flow_state(db: AsyncSession, flow_id: UUID) -> None:
    """Persist a short-lived marker before redirecting to the identity provider."""
    await db.exec(delete(OIDCFlowState).where(OIDCFlowState.expires_at <= func.now()))
    await db.exec(
        insert(OIDCFlowState).values(
            id=flow_id,
            expires_at=func.now() + func.make_interval(0, 0, 0, 0, 0, 0, OIDC_STATE_TTL_SECONDS),
        )
    )
    await db.commit()


async def consume_oidc_flow_state(db: AsyncSession, flow_id: UUID) -> bool:
    """Atomically consume an unexpired OIDC flow marker exactly once."""
    flow_id_column = cast("Any", OIDCFlowState.id)
    expires_at_column = cast("Any", OIDCFlowState.expires_at)
    statement = (
        delete(OIDCFlowState).where(flow_id_column == flow_id, expires_at_column > func.now()).returning(flow_id_column)
    )
    result = await db.exec(statement)
    if result.scalar_one_or_none() is None:
        return False

    await db.commit()
    return True
