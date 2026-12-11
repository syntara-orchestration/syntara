"""allow service accounts without an owning project

Revision ID: 51b91cffe64c
Revises: a3d4f6b8c9e0
Create Date: 2026-12-01 12:38:40.563415

Downgrade permanently deletes global service accounts and their credentials and
grants because the previous schema requires every account to have an owner.

"""

from collections.abc import Sequence

import sqlalchemy as sa
import structlog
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
    """Delete global accounts and restore mandatory ownership."""
    # CUSTOM: Remove account dependencies before restoring mandatory ownership.
    if not op.get_context().as_sql:
        connection = op.get_bind()
        accounts = connection.scalar(sa.text("SELECT count(*) FROM service_accounts WHERE project_id IS NULL"))
        credentials = connection.scalar(
            sa.text(
                "SELECT count(*) FROM service_account_credentials WHERE service_account_id IN "
                "(SELECT id FROM service_accounts WHERE project_id IS NULL)"
            )
        )
        grants = connection.scalar(
            sa.text(
                "SELECT count(*) FROM role_assignments WHERE principal_id IN "
                "(SELECT id FROM service_accounts WHERE project_id IS NULL)"
            )
        )
        structlog.stdlib.get_logger(__name__).info(
            "Removing global service accounts on downgrade",
            revision=revision,
            global_accounts=accounts,
            credentials=credentials,
            role_assignments=grants,
        )
    op.execute(
        sa.text(
            "DELETE FROM service_account_credentials WHERE service_account_id IN "
            "(SELECT id FROM service_accounts WHERE project_id IS NULL)"
        )
    )
    op.execute(
        sa.text(
            "DELETE FROM role_assignments WHERE principal_id IN "
            "(SELECT id FROM service_accounts WHERE project_id IS NULL)"
        )
    )
    # Keep principals for audit attribution. Webhook associations cascade.
    op.execute(sa.text("DELETE FROM service_accounts WHERE project_id IS NULL"))
    # END CUSTOM
    op.alter_column("service_accounts", "project_id", existing_type=sa.UUID(), nullable=False)
