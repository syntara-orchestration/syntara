"""Integration tests for bootstrap admin password resync audit attribution."""

from __future__ import annotations

from contextlib import contextmanager
from typing import TYPE_CHECKING
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import text

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.auth.audit.account_management import PasswordResetEvent, PasswordResetHandler
from syntara.auth.passwords import hash_password, verify_password
from syntara.authz.seed import (
    BOOTSTRAP_ADMIN_FIRST_NAME,
    BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME,
    BOOTSTRAP_ADMIN_USERNAME,
    _bootstrap_secret_marker,
    _maybe_resync_bootstrap_admin_password_from_secret,
)
from syntara.core.models.user import User
from syntara.core.seed_context import current_seeder_context_var

if TYPE_CHECKING:
    from collections.abc import Generator, Iterator

    from sqlmodel.ext.asyncio.session import AsyncSession

pytestmark = pytest.mark.integration

_OLD_SECRET = "BootstrapOldSec1!"  # noqa: S105
_NEW_SECRET = "BootstrapNewSec1!"  # noqa: S105


@contextmanager
def _bootstrap_admin_sync_seeder_context() -> Iterator[None]:
    token = current_seeder_context_var.set(BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME)
    try:
        yield
    finally:
        current_seeder_context_var.reset(token)


def _mock_resync_settings() -> MagicMock:
    mock_settings = MagicMock()
    mock_settings.bootstrap_admin_auto_resync = True
    mock_settings.bootstrap_admin_realign_from_mounted_secret = False
    return mock_settings


@pytest.fixture(autouse=True)
def _register_password_reset_handler() -> Generator[None, None, None]:
    """Ensure PasswordResetHandler is registered without clearing other handlers."""
    snapshot = {event_type: list(handlers) for event_type, handlers in AuditEventDispatcher._registry.items()}
    AuditEventDispatcher.register({PasswordResetEvent: PasswordResetHandler()})
    try:
        yield
    finally:
        AuditEventDispatcher._registry.clear()
        for event_type, handlers in snapshot.items():
            AuditEventDispatcher._registry[event_type] = list(handlers)


@pytest.fixture(autouse=True)
async def _ensure_users_audit_metadata(test_db_session: AsyncSession) -> None:
    await test_db_session.exec(  # type: ignore[call-overload]
        text("""
            INSERT INTO audit_table_metadata (table_name, model_name, audit_level, auditable_fields)
            VALUES ('users', 'User', 'full', NULL)
            ON CONFLICT (table_name) DO NOTHING
        """)
    )
    await test_db_session.commit()


async def _latest_password_hash_user_update(
    session: AsyncSession,
    *,
    resource_id: str,
) -> dict[str, object]:
    result = await session.exec(  # type: ignore[call-overload]
        text(
            """
            SELECT event_payload
            FROM audit_outbox
            WHERE event_source = 'crud_event'
              AND event_payload->>'event_action' = 'user_update'
              AND event_payload->'structured_data'->>'resource_id' = :resource_id
              AND event_payload->'structured_data'->'changes' ? 'password_hash'
            ORDER BY created_at DESC
            LIMIT 1
            """
        ),
        params={"resource_id": resource_id},
    )
    row = result.first()
    assert row is not None, f"No password_hash user_update CRUD outbox row for resource_id={resource_id}"
    payload = row[0]
    assert isinstance(payload, dict)
    return payload


async def _count_business_password_resets(session: AsyncSession) -> int:
    result = await session.exec(  # type: ignore[call-overload]
        text(
            """
            SELECT COUNT(*)
            FROM audit_outbox
            WHERE event_source = 'business_event'
              AND event_payload->>'event_action' = 'password_reset'
            """
        )
    )
    row = result.one()
    return int(row[0])


@pytest.mark.asyncio
async def test_bootstrap_resync_password_hash_crud_carries_seed_actor(
    test_db_session: AsyncSession,
) -> None:
    """Resync must attribute the users.password_hash UPDATE to bootstrap-seed."""
    admin = User(
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=hash_password(_OLD_SECRET),
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(_OLD_SECRET),
        },
    )
    test_db_session.add(admin)
    await test_db_session.commit()
    await test_db_session.refresh(admin)

    with (
        _bootstrap_admin_sync_seeder_context(),
        patch("syntara.authz.seed.get_settings", return_value=_mock_resync_settings()),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_NEW_SECRET),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(test_db_session, admin)
        await test_db_session.commit()

    stored_hash = admin.password_hash
    assert stored_hash is not None
    assert verify_password(_NEW_SECRET, stored_hash)
    payload = await _latest_password_hash_user_update(test_db_session, resource_id=str(admin.id))
    assert payload["actor_username"] == "bootstrap-seed"
    assert payload["actor_type"] == "user"
    assert payload["source_component"] == "database.trigger"


@pytest.mark.asyncio
async def test_bootstrap_resync_business_audit_rolls_back_with_transaction(
    test_db_session: AsyncSession,
) -> None:
    """password_reset outbox rows must not commit outside the seed transaction."""
    admin = User(
        username=f"admin-{uuid4().hex[:8]}",
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=hash_password(_OLD_SECRET),
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(_OLD_SECRET),
        },
    )
    test_db_session.add(admin)
    await test_db_session.commit()
    await test_db_session.refresh(admin)

    before = await _count_business_password_resets(test_db_session)

    with (
        _bootstrap_admin_sync_seeder_context(),
        patch("syntara.authz.seed.get_settings", return_value=_mock_resync_settings()),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_NEW_SECRET),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(test_db_session, admin)
        await test_db_session.rollback()

    after = await _count_business_password_resets(test_db_session)
    assert after == before
