"""merge devel and sub-workflow migration heads

Revision ID: f1c8d3a5b7e9
Revises: 2a78b3c49c72, c7f2a1b9e3d4
Create Date: 2026-12-15

``devel`` (control_data, Execution Plane registries, form prompts) and the
Sub-workflow feature line (nodetype enum labels, ``runtime_metadata``) both
branch from ``d5b8c2f04e71``. The two chains touch independent objects
(``ADD VALUE IF NOT EXISTS`` on ``nodetype`` and a new nullable column versus
new tables/columns), so this revision only joins the heads. A database already
at ``c7f2a1b9e3d4`` still applies the devel chain before this revision.
"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "f1c8d3a5b7e9"
down_revision: str | Sequence[str] | None = ("2a78b3c49c72", "c7f2a1b9e3d4")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Join the devel and Sub-workflow migration heads (no schema change)."""


def downgrade() -> None:
    """Split the merged heads (no schema change)."""
