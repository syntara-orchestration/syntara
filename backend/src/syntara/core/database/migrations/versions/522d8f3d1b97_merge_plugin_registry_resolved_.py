"""merge plugin registry resolved execution and event stream heads

Revision ID: 522d8f3d1b97
Revises: ba7c1d9e43f2, f51e7a9c3d2b
Create Date: 2026-12-15

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "522d8f3d1b97"
down_revision: str | Sequence[str] | None = ("ba7c1d9e43f2", "f51e7a9c3d2b")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
