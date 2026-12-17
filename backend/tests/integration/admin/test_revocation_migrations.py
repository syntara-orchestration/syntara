"""Migration coverage for global token revocation state."""

from __future__ import annotations

from datetime import timedelta
from importlib import import_module
from typing import TYPE_CHECKING

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations

from syntara.auth.models.global_revocation_timestamp import GlobalRevocationTimestamp
from syntara.auth.services.token_service import get_database_time

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection
    from sqlmodel.ext.asyncio.session import AsyncSession


pytestmark = pytest.mark.asyncio


def _migration_upgrade(connection: Connection) -> None:
    migration = import_module(
        "syntara.core.database.migrations.versions.f8c2a74d91be_repair_future_global_revocation_timestamp"
    )
    with Operations.context(MigrationContext.configure(connection)):
        migration.upgrade()


async def test_upgrade_clamps_future_global_revocation_cutoff(test_db_session: AsyncSession) -> None:
    database_now = await get_database_time(test_db_session)
    test_db_session.add(
        GlobalRevocationTimestamp(
            id=1,
            revoked_before=database_now + timedelta(days=1),
            updated_at=database_now,
            updated_by="admin",
        )
    )
    await test_db_session.flush()

    connection = await test_db_session.connection()
    await connection.run_sync(_migration_upgrade)

    row = await test_db_session.get(GlobalRevocationTimestamp, 1, populate_existing=True)
    assert row is not None
    assert row.revoked_before is not None
    assert row.revoked_before < database_now + timedelta(seconds=1)
    assert row.updated_at == row.revoked_before
    assert row.updated_by == "admin"


async def test_upgrade_preserves_past_global_revocation_cutoff(test_db_session: AsyncSession) -> None:
    database_now = await get_database_time(test_db_session)
    original_cutoff = database_now - timedelta(days=1)
    original_updated_at = database_now - timedelta(days=2)
    test_db_session.add(
        GlobalRevocationTimestamp(
            id=1,
            revoked_before=original_cutoff,
            updated_at=original_updated_at,
            updated_by="admin",
        )
    )
    await test_db_session.flush()

    connection = await test_db_session.connection()
    await connection.run_sync(_migration_upgrade)

    row = await test_db_session.get(GlobalRevocationTimestamp, 1, populate_existing=True)
    assert row is not None
    assert row.revoked_before == original_cutoff
    assert row.updated_at == original_updated_at
