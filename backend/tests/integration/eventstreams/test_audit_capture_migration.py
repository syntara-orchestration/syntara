"""Existing audit triggers adopt the workflow field policy during upgrade."""

from importlib import import_module
from uuid import uuid4

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncEngine
from sqlmodel import col, select

from syntara.audit.crud_fields import CRUD_METADATA_FIELDS
from syntara.audit.outbox.models import AuditOutboxRecord
from syntara.eventstreams.models.subscription import EventSubscription
from tests.integration.eventstreams.conftest import DeliveryContext

pytestmark = pytest.mark.integration

migration = import_module(
    "syntara.core.database.migrations.versions.5aa985915e65_restrict_workflow_audit_capture_metadata"
)
_AUDITED_TABLES = {
    "event_subscriptions": "EventSubscription",
    "event_subscription_sources": "EventSubscriptionSource",
    "workflow_versions": "WorkflowVersion",
    "executions": "Execution",
    "activity_execution": "ActivityExecution",
}


def _upgrade(connection: Connection) -> None:
    with Operations.context(MigrationContext.configure(connection)):
        migration.upgrade()


@pytest.mark.parametrize("previous_level", ["full", "meta"])
async def test_upgrade_restricts_crud_capture_without_reseeding(
    eventstream_migration_engine: AsyncEngine, delivery_context: DeliveryContext, previous_level: str
) -> None:
    async with eventstream_migration_engine.begin() as connection:
        for table_name, model_name in _AUDITED_TABLES.items():
            await connection.execute(
                text(
                    "INSERT INTO audit_table_metadata (table_name, model_name, audit_level, auditable_fields) "
                    "VALUES (:table_name, :model_name, :level, ARRAY['id', 'input_data', 'output_data']) "
                    "ON CONFLICT (table_name) DO UPDATE SET audit_level = EXCLUDED.audit_level, "
                    "auditable_fields = EXCLUDED.auditable_fields"
                ),
                {"table_name": table_name, "model_name": model_name, "level": previous_level},
            )
        await connection.execute(text("SELECT audit_trigger_enable('event_subscriptions')"))
        await connection.run_sync(_upgrade)
        rows = await connection.execute(
            text(
                "SELECT table_name, audit_level, auditable_fields FROM audit_table_metadata "
                "WHERE table_name = ANY(:tables)"
            ),
            {"tables": list(_AUDITED_TABLES)},
        )
        for table_name, level, fields in rows:
            assert level == "meta"
            assert fields == list(CRUD_METADATA_FIELDS[_AUDITED_TABLES[table_name]])

    new_id = uuid4()
    async with delivery_context.session_factory() as session, session.begin():
        original = await session.get(EventSubscription, delivery_context.snapshot.subscription_id)
        assert original is not None
        session.add(
            EventSubscription(
                **{
                    **original.model_dump(),
                    "id": new_id,
                    "trigger_node_id": "audit-capture-test",
                    "filter": {"expression": 'input.key.text == "private"'},
                    "input_schema": {"const": "private"},
                }
            )
        )
    async with delivery_context.session_factory() as session:
        records = await session.exec(
            select(AuditOutboxRecord).where(
                col(AuditOutboxRecord.event_payload)["event_action"].as_string() == "eventsubscription_create",
                col(AuditOutboxRecord.event_payload)["structured_data"]["resource_id"].as_string() == str(new_id),
            )
        )
        captured = records.one().event_payload["structured_data"]["resource_data"]
        assert captured["id"] == str(new_id)
        assert captured["workflow_id"] == str(delivery_context.snapshot.workflow_id)
        assert {"filter", "input_schema", "runtime_credential_id"}.isdisjoint(captured)


async def test_upgrade_preserves_unconfigured_and_disabled_auditing(eventstream_migration_engine: AsyncEngine) -> None:
    async with eventstream_migration_engine.begin() as connection:
        await connection.execute(text("DELETE FROM audit_table_metadata WHERE table_name = 'workflow_versions'"))
        await connection.execute(
            text(
                "INSERT INTO audit_table_metadata (table_name, model_name, audit_level, auditable_fields) "
                "VALUES ('activity_execution', 'ActivityExecution', 'none', NULL) "
                "ON CONFLICT (table_name) DO UPDATE SET audit_level = 'none', auditable_fields = NULL"
            )
        )
        await connection.run_sync(_upgrade)
        assert (
            await connection.execute(
                text("SELECT count(*) FROM audit_table_metadata WHERE table_name = 'workflow_versions'")
            )
        ).scalar_one() == 0
        level = await connection.execute(
            text("SELECT audit_level FROM audit_table_metadata WHERE table_name = 'activity_execution'")
        )
        assert level.scalar_one() == "none"
