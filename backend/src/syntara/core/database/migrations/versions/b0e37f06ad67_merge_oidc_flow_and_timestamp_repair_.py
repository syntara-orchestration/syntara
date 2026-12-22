"""merge OIDC flow and timestamp repair heads

Revision ID: b0e37f06ad67
Revises: c8d5e0a14f22, f8c2a74d91be
Create Date: 2026-12-22 10:35:02.950883

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "b0e37f06ad67"
down_revision: str | Sequence[str] | None = ("c8d5e0a14f22", "f8c2a74d91be")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
