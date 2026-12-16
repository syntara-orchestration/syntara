"""allow service accounts without an owning project

Revision ID: 51b91cffe64c
Revises: a3d4f6b8c9e0
Create Date: 2026-12-01 12:38:40.563415

Downgrade refuses to run while any global (project-less) service account
exists, because restoring mandatory ownership would otherwise require
deleting that account's credentials and role assignments — authentication
state an operator cannot reconstruct.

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
    """Restore mandatory ownership, refusing if global accounts still exist."""
    # CUSTOM: Fail closed instead of silently deleting authentication state.
    if not op.get_context().as_sql:
        connection = op.get_bind()
        global_accounts = connection.scalar(sa.text("SELECT count(*) FROM service_accounts WHERE project_id IS NULL"))
        if global_accounts:
            msg = (
                f"Refusing to downgrade: {global_accounts} global service account(s) have no "
                "owning project. Assign each one to a project, or delete it along with its "
                "credentials and role assignments, before downgrading this migration."
            )
            raise RuntimeError(msg)
    # END CUSTOM
    op.alter_column("service_accounts", "project_id", existing_type=sa.UUID(), nullable=False)
