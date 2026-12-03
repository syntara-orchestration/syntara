"""Restrict workflow audit capture metadata.

Revision ID: 5aa985915e65
Revises: e0b259f80479
Create Date: 2026-12-03 09:41:44.279185

CUSTOM data correction applies the safe field policy to existing installations
before new CRUD events are captured. Disabled and unconfigured auditing stays
disabled. Field lists are frozen here so later application changes cannot alter
this revision. Downgrade retains the restrictions because the previous field
policy may have been customized and cannot be reconstructed.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "5aa985915e65"
down_revision: str | Sequence[str] | None = "e0b259f80479"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_IDENTITY_FIELDS = ("id", "created_at", "updated_at")
_CAPTURE_FIELDS = {
    "event_subscriptions": (
        *_IDENTITY_FIELDS,
        "workflow_id",
        "project_id",
        "published_version_id",
        "active_source_generation",
        "configuration_revision",
        "desired_enabled",
        "paused",
        "retired",
        "enabled_by",
    ),
    "event_subscription_sources": (*_IDENTITY_FIELDS, "subscription_id", "generation", "transport", "retired_at"),
    "workflow_versions": (*_IDENTITY_FIELDS, "workflow_id", "version", "schema_version", "created_by", "updated_by"),
    "executions": (
        *_IDENTITY_FIELDS,
        "workflow_id",
        "workflow_version_id",
        "project_id",
        "trigger_type",
        "status",
        "mode",
        "completed_at",
        "created_by",
        "updated_by",
    ),
    "activity_execution": (
        *_IDENTITY_FIELDS,
        "execution_id",
        "activity_name",
        "node_type",
        "status",
        "started_at",
        "completed_at",
        "retry_count",
        "iteration",
    ),
}


def upgrade() -> None:
    """Apply metadata-only capture to already configured workflow audit triggers."""
    # CUSTOM: Configure existing triggers without waiting for a seeder run.
    metadata = sa.table(
        "audit_table_metadata",
        sa.column("table_name", sa.Text),
        sa.column("audit_level", sa.Text),
        sa.column("auditable_fields", sa.ARRAY(sa.Text)),
    )
    for table_name, fields in _CAPTURE_FIELDS.items():
        op.execute(
            metadata.update()
            .where(
                metadata.c.table_name == op.inline_literal(table_name),
                metadata.c.audit_level.in_([op.inline_literal("full"), op.inline_literal("meta")]),
            )
            .values(
                audit_level=op.inline_literal("meta"),
                auditable_fields=postgresql.array([op.inline_literal(field) for field in fields], type_=sa.Text),
            )
        )
    # END CUSTOM


def downgrade() -> None:
    """Retain safe capture because previous per-table field policies are unknown."""
