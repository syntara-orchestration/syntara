"""Short-lived markers used to enforce one-time OIDC callbacks."""

from datetime import datetime
from uuid import UUID

from sqlalchemy import DateTime
from sqlmodel import Field, SQLModel


class OIDCFlowState(SQLModel, table=True):
    """A short-lived OIDC authorization transaction that has not been consumed."""

    __tablename__ = "oidc_flow_states"

    id: UUID = Field(primary_key=True, description="Opaque identifier for one OIDC authorization flow")
    expires_at: datetime = Field(
        sa_type=DateTime(timezone=True),  # type: ignore[call-overload]
        index=True,
        description="When this OIDC authorization flow can no longer be completed",
    )
