"""merge subscription head and workflow audit heads

Revision ID: addc14f3b9f2
Revises: 0ffe5b098ea7, 65b1c58625b2
Create Date: 2026-12-17 09:46:47.027791

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "addc14f3b9f2"
down_revision: str | Sequence[str] | None = ("0ffe5b098ea7", "65b1c58625b2")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
