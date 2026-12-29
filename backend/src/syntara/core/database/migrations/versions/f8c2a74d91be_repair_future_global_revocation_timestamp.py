"""Repair future global revocation cutoffs written by skewed application clocks.

Revision ID: f8c2a74d91be
Revises: 0ffe5b098ea7
Create Date: 2026-12-17

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f8c2a74d91be"
down_revision: str | Sequence[str] | None = "0ffe5b098ea7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Move any cutoff beyond database time back to the migration time."""
    # CUSTOM: Older application versions could persist a future cutoff from a
    # fast pod clock. Clamp only those values so token issuance can recover.
    op.execute(
        sa.text(
            """
            UPDATE global_revocation_timestamp
            SET revoked_before = statement_timestamp(),
                updated_at = statement_timestamp()
            WHERE revoked_before > statement_timestamp()
            """
        )
    )
    # END CUSTOM


def downgrade() -> None:
    """Keep the repaired cutoff; restoring the erroneous future value is unsafe."""
