"""merge devel and sub-workflow migration branches

Revision ID: f1a2b3c4d5e6
Revises: a3d4f6b8c9e0, c7f2a1b9e3d4
Create Date: 2026-12-11

Merges the two independent migration branches created during the
ANSTRAT-2347 sub-workflow feature integration:

  devel:   d5b8c2f04e71 -> e7f4a1b2c3d4 -> a3d4f6b8c9e0
  feature: d5b8c2f04e71 -> a536880d7fa9 -> c7f2a1b9e3d4

No schema conflicts: the branches add non-overlapping enum labels
(script_python/script_bash vs sub_workflow/subworkflow_trigger) and
different columns to activity_execution (control_data vs
runtime_metadata). Both use IF NOT EXISTS guards on enum additions.
"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "f1a2b3c4d5e6"
down_revision: str | Sequence[str] | None = ("a3d4f6b8c9e0", "c7f2a1b9e3d4")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """No-op merge: both branches are independently valid."""


def downgrade() -> None:
    """No-op merge."""
