"""merge subscription and revocation repair heads

Revision ID: b6a3ba896896
Revises: addc14f3b9f2, f8c2a74d91be
Create Date: 2026-12-29 11:21:14.249180

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "b6a3ba896896"
down_revision: str | Sequence[str] | None = ("addc14f3b9f2", "f8c2a74d91be")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""


def downgrade() -> None:
    """Downgrade schema."""
