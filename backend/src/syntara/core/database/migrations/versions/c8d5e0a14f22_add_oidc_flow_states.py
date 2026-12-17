"""add short-lived OIDC flow state markers

Revision ID: c8d5e0a14f22
Revises: 51b91cffe64c
Create Date: 2026-12-15 00:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "c8d5e0a14f22"
down_revision: str | Sequence[str] | None = "0ffe5b098ea7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create the shared one-time state markers used by OIDC callbacks."""
    op.create_table(
        "oidc_flow_states",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_oidc_flow_states_expires_at", "oidc_flow_states", ["expires_at"], unique=False)


def downgrade() -> None:
    """Drop the OIDC flow state markers."""
    op.drop_index("ix_oidc_flow_states_expires_at", table_name="oidc_flow_states")
    op.drop_table("oidc_flow_states")
