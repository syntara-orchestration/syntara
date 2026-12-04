"""Integration tests for the loopback HTTP compatibility data migration."""

import json
from uuid import UUID

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.database.migrations.versions.f2a4c6d8e9b1_make_loopback_http_opt_in import (
    upgrade as make_loopback_http_opt_in,
)
from syntara.core.models import User
from syntara.integrations.models.integration import IntegrationType
from tests.integration.helpers.integration import IntegrationFactory


async def _set_configuration(
    session: AsyncSession,
    integration_id: UUID,
    *,
    integration_type: str,
    base_url: str,
    allow_http: bool = False,
    provider_hint: str | None = None,
) -> None:
    configuration: dict[str, object] = {
        "integration_type": integration_type,
        "base_url": base_url,
        "allow_http": allow_http,
        "insecure_skip_tls_verify": False,
        "ca_certificate": None,
    }
    if provider_hint is not None:
        configuration["provider_hint"] = provider_hint

    await session.exec(
        text("UPDATE integrations SET configuration = CAST(:configuration AS jsonb) WHERE id = :id").bindparams(
            configuration=json.dumps(configuration),
            id=integration_id,
        )  # type: ignore[call-overload]
    )


async def _run_migration(session: AsyncSession) -> None:
    connection = await session.connection()

    def run_migration(sync_connection: Connection) -> None:
        migration_context = MigrationContext.configure(sync_connection)
        with Operations.context(migration_context):
            make_loopback_http_opt_in()

    await connection.run_sync(run_migration)


async def test_migration_updates_only_legacy_non_mcp_loopback_rows(
    test_db_session: AsyncSession,
    test_user: User,
) -> None:
    factory = IntegrationFactory(test_db_session, test_user)
    aap = await factory.create(
        integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
        base_url="https://aap.example.com",
    )
    llm = await factory.create(
        integration_type=IntegrationType.LLM_PROVIDER,
        base_url="https://llm.example.com",
    )
    mcp = await factory.create(
        integration_type=IntegrationType.MCP_SERVER,
        base_url="https://mcp.example.com",
    )
    remote_aap = await factory.create(
        integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
        base_url="https://remote-aap.example.com",
    )

    await _set_configuration(
        test_db_session,
        aap.id,
        integration_type="ansible_automation_platform",
        base_url="http://localhost:8080",
    )
    await _set_configuration(
        test_db_session,
        llm.id,
        integration_type="llm_provider",
        base_url="http://[::1]:11434",
        provider_hint="openai",
    )
    await _set_configuration(
        test_db_session,
        mcp.id,
        integration_type="mcp_server",
        base_url="http://127.0.0.1:8765/mcp",
    )
    await _set_configuration(
        test_db_session,
        remote_aap.id,
        integration_type="ansible_automation_platform",
        base_url="http://remote-aap.example.com",
    )

    await _run_migration(test_db_session)

    statement = text("SELECT configuration -> 'allow_http' AS allow_http FROM integrations WHERE id = :id")
    aap_result = await test_db_session.exec(statement.bindparams(id=aap.id))  # type: ignore[call-overload]
    llm_result = await test_db_session.exec(statement.bindparams(id=llm.id))  # type: ignore[call-overload]
    mcp_result = await test_db_session.exec(statement.bindparams(id=mcp.id))  # type: ignore[call-overload]
    remote_result = await test_db_session.exec(statement.bindparams(id=remote_aap.id))  # type: ignore[call-overload]

    assert aap_result.scalar_one() is True
    assert llm_result.scalar_one() is True
    assert mcp_result.scalar_one() is False
    assert remote_result.scalar_one() is False

    await test_db_session.refresh(aap)
    await test_db_session.refresh(llm)
    assert aap.configuration.allow_http is True
    assert llm.configuration.allow_http is True
