"""merge reconciled devel foundations and sub-workflow heads

Revision ID: b7e9d2c4a6f8
Revises: 0ffe5b098ea7, f1a2b3c4d5e6
Create Date: 2026-12-18

Unifies the two migration heads left after merging the devel foundations
branch into the Sub-workflow feature branch:

  devel foundations: 0ffe5b098ea7 (merge of 2a78b3c49c72, 51b91cffe64c)
  sub-workflow:      f1a2b3c4d5e6 (merge of 2a78b3c49c72, c7f2a1b9e3d4)

No schema change: each branch's migrations are independently valid and
already share the 2a78b3c49c72 ancestor. This merge only rejoins the graph
so ``alembic upgrade head`` resolves to a single head.
"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "b7e9d2c4a6f8"
down_revision: str | Sequence[str] | None = ("0ffe5b098ea7", "f1a2b3c4d5e6")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """No-op merge: both branches are independently valid."""


def downgrade() -> None:
    """No-op merge."""
