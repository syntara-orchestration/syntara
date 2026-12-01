"""allow service accounts without an owning project

Revision ID: 51b91cffe64c
Revises: a3d4f6b8c9e0
Create Date: 2026-12-01 12:38:40.563415

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "51b91cffe64c"
down_revision: str | Sequence[str] | None = "a3d4f6b8c9e0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.alter_column("service_accounts", "project_id", existing_type=sa.UUID(), nullable=True)


def downgrade() -> None:
    """Restore mandatory ownership only when every account still has an owner."""
    # CUSTOM: Assigning arbitrary owners during downgrade would change management authority.
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM service_accounts WHERE project_id IS NULL)")):
        msg = "Cannot downgrade while global service accounts exist."
        raise RuntimeError(msg)
    # END CUSTOM
    op.alter_column("service_accounts", "project_id", existing_type=sa.UUID(), nullable=False)
