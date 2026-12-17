"""Add private host-side task-agent callback counters."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "9e2a6c4b7d10"
down_revision: str | Sequence[str] | None = "ba7c1d9e43f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add invocation counters used to enforce configurable host budgets."""
    op.add_column(
        "invocations",
        sa.Column("model_call_count", sa.Integer(), server_default="0", nullable=False),
    )
    op.add_column(
        "invocations",
        sa.Column("tool_call_count", sa.Integer(), server_default="0", nullable=False),
    )


def downgrade() -> None:
    """Remove private callback counters."""
    op.drop_column("invocations", "tool_call_count")
    op.drop_column("invocations", "model_call_count")
