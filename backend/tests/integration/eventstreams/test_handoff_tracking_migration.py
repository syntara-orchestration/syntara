"""Handoff fences cannot be erased by a downgrade while acceptance is unresolved."""

from importlib import import_module

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import text

MODULE = "syntara.core.database.migrations.versions.e0b259f80479_track_unresolved_event_source_handoffs"


async def test_downgrade_refuses_to_erase_unresolved_handoff(eventstream_migration_engine, delivery_context) -> None:
    migration = import_module(MODULE)
    async with eventstream_migration_engine.begin() as connection:
        await connection.execute(
            text(
                "INSERT INTO event_source_handoffs (id, source_id, execution_id) "
                "VALUES (gen_random_uuid(), :source_id, gen_random_uuid())"
            ),
            {"source_id": delivery_context.snapshot.source_id},
        )

    def downgrade(connection) -> None:
        with Operations.context(MigrationContext.configure(connection)):
            migration.downgrade()

    with pytest.raises(RuntimeError, match="unresolved event source handoffs"):
        async with eventstream_migration_engine.begin() as connection:
            await connection.run_sync(downgrade)
    async with eventstream_migration_engine.connect() as connection:
        assert (await connection.execute(text("SELECT count(*) FROM event_source_handoffs"))).scalar_one() == 1


async def test_upgrade_does_not_invent_historical_handoff_evidence(
    eventstream_migration_engine, delivery_context
) -> None:
    migration = import_module(MODULE)

    def round_trip(connection) -> None:
        with Operations.context(MigrationContext.configure(connection)):
            migration.downgrade()
            migration.upgrade()

    async with eventstream_migration_engine.begin() as connection:
        await connection.run_sync(round_trip)
        tracked = (
            await connection.execute(
                text("SELECT handoff_tracking FROM event_subscription_sources WHERE id = :source_id"),
                {"source_id": delivery_context.snapshot.source_id},
            )
        ).scalar_one()
        assert tracked is False
