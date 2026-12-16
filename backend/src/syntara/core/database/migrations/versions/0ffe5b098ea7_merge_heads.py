"""merge heads

Revision ID: 0ffe5b098ea7
Revises: 2a78b3c49c72, 51b91cffe64c
Create Date: 2026-12-16 13:56:17.447798

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "0ffe5b098ea7"
down_revision: str | Sequence[str] | None = ("2a78b3c49c72", "51b91cffe64c")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
