"""merge form prompt and workflow audit metadata heads

Revision ID: 65b1c58625b2
Revises: 2a78b3c49c72, f51e7a9c3d2b
Create Date: 2026-12-16 14:02:10.138328

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "65b1c58625b2"
down_revision: str | Sequence[str] | None = ("2a78b3c49c72", "f51e7a9c3d2b")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
