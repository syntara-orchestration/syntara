"""merge workflow audit metadata and execution plane registries heads

Revision ID: f51e7a9c3d2b
Revises: 5aa985915e65, a3d4f6b8c9e0
Create Date: 2026-12-10

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "f51e7a9c3d2b"
down_revision: str | Sequence[str] | None = ("5aa985915e65", "a3d4f6b8c9e0")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
