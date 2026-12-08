"""Make loopback HTTP compatibility explicit for legacy integrations.

Revision ID: f2a4c6d8e9b1
Revises: a3d4f6b8c9e0
Create Date: 2026-12-04

Existing AAP and LLM configurations could use loopback HTTP while storing
``allow_http=false`` because the old validator enabled that exception globally.
The new validator requires an explicit opt-in, so preserve those rows by making
their existing behavior visible through ``allow_http=true``.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f2a4c6d8e9b1"
down_revision: str | Sequence[str] | None = "a3d4f6b8c9e0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Convert implicit legacy loopback HTTP use to an explicit setting."""
    # CUSTOM: Data-only compatibility update for JSONB integration configurations.
    op.execute(
        sa.text(
            """
            UPDATE integrations
            SET configuration = jsonb_set(
                configuration,
                '{allow_http}',
                'true'::jsonb,
                true
            )
            WHERE integration_type IN ('ansible_automation_platform', 'llm_provider')
              AND configuration ->> 'allow_http' = 'false'
              AND configuration ->> 'base_url' ~*
                  '^http://(localhost|127(\\.[0-9]{1,3}){3}|\\[::1\\])(:[0-9]+)?([/#?].*)?$'
            """
        )
    )
    # END CUSTOM


def downgrade() -> None:
    """No-op.

    A downgrade cannot identify which rows originally had an explicit
    ``allow_http=true`` setting before this compatibility update ran.
    """
