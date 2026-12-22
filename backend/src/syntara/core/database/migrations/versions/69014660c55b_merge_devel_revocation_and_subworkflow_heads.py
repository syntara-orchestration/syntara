"""merge devel revocation repair and sub-workflow reconciled heads

Revision ID: 69014660c55b
Revises: b7e9d2c4a6f8, f8c2a74d91be
Create Date: 2026-12-22

Unifies the two migration heads present after merging the latest devel into the
Sub-workflow feature branch:

  sub-workflow reconcile:  b7e9d2c4a6f8 (merge of devel foundations 0ffe5b098ea7
                           and sub-workflow f1a2b3c4d5e6)
  devel revocation repair: f8c2a74d91be (on 0ffe5b098ea7)

No schema change: both heads are independently valid and already share the
0ffe5b098ea7 ancestor. This merge only rejoins the graph so
``alembic upgrade head`` resolves to a single head.
"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "69014660c55b"
down_revision: str | Sequence[str] | None = ("b7e9d2c4a6f8", "f8c2a74d91be")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """No-op merge: both branches are independently valid."""


def downgrade() -> None:
    """No-op merge."""
