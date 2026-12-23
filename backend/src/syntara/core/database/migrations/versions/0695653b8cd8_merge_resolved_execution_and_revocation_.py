"""Merge resolved_execution and revocation-repair Alembic heads.

Revision ID: 0695653b8cd8
Revises: ba7c1d9e43f2, f8c2a74d91be
Create Date: 2026-12-23 17:47:51.986673
"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "0695653b8cd8"
down_revision: str | Sequence[str] | None = ("ba7c1d9e43f2", "f8c2a74d91be")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """No schema changes; join divergent heads from the devel sync."""


def downgrade() -> None:
    """No schema changes on merge revisions."""
