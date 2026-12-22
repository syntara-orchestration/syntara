"""Persist task-agent operation attempts and model turn progress."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "4f9c2a1d7b30"
down_revision: str | Sequence[str] | None = "9e2a6c4b7d10"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add per-invocation operation replay protection."""
    op.add_column("invocations", sa.Column("agent_operation_attempt", sa.Integer(), server_default="0", nullable=False))
    op.add_column("invocations", sa.Column("last_model_turn_index", sa.Integer(), server_default="0", nullable=False))


def downgrade() -> None:
    """Remove per-invocation operation replay protection."""
    op.drop_column("invocations", "last_model_turn_index")
    op.drop_column("invocations", "agent_operation_attempt")
