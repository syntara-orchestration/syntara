"""Unit tests for admin revocation service functions."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, tzinfo
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import jwt
import pytest
from sqlalchemy import func
from sqlmodel import select

from syntara.admin.services import (
    find_idp_by_name,
    find_user_by_username,
    get_revocation_timestamp,
    revoke_idp_sessions,
    revoke_user_sessions,
    set_global_revocation_timestamp,
)
from syntara.auth.models.global_revocation_timestamp import GlobalRevocationTimestamp
from syntara.auth.services.global_revocation import clear_global_revocation_cache, is_token_globally_revoked
from syntara.auth.services.token_service import TokenService, get_database_time

if TYPE_CHECKING:
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User


pytestmark = pytest.mark.asyncio


class TestSetGlobalRevocationTimestamp:
    """Tests for set_global_revocation_timestamp."""

    async def test_updates_existing_row(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        old_time = datetime(2024, 1, 1, tzinfo=UTC)
        test_db_session.add(GlobalRevocationTimestamp(id=1, revoked_before=old_time, updated_at=old_time))
        await test_db_session.commit()

        with patch("syntara.admin.services.AuditEventDispatcher"):
            result = await set_global_revocation_timestamp(test_db_session, actor_username="admin", actor_source="api")
            await test_db_session.commit()

        assert result > old_time
        row = await get_revocation_timestamp(test_db_session)
        assert row is not None
        assert row.revoked_before == result
        assert row.updated_by == "admin"

    async def test_inserts_row_when_none_exists(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        with patch("syntara.admin.services.AuditEventDispatcher"):
            result = await set_global_revocation_timestamp(test_db_session, actor_username="admin", actor_source="cli")
            await test_db_session.commit()

        row = await get_revocation_timestamp(test_db_session)
        assert row is not None
        assert row.revoked_before == result
        assert row.updated_by == "admin"

    async def test_dispatches_global_revocation_audit_event(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
            await set_global_revocation_timestamp(test_db_session, actor_username="testadmin", actor_source="api")

        mock_dispatcher.dispatch.assert_called_once()
        event = mock_dispatcher.dispatch.call_args[0][0]
        assert event.actor_username == "testadmin"
        assert event.actor_source == "api"
        assert event.revocation_timestamp is not None

    async def test_audit_dispatch_failure_does_not_raise(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
            mock_dispatcher.dispatch.side_effect = RuntimeError("audit down")
            result = await set_global_revocation_timestamp(test_db_session, actor_username="admin", actor_source="api")

        assert isinstance(result, datetime)

    async def test_returns_utc_datetime(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        with patch("syntara.admin.services.AuditEventDispatcher"):
            result = await set_global_revocation_timestamp(test_db_session, actor_username="admin", actor_source="api")

        assert result.tzinfo is UTC

    async def test_database_timestamps_advance_within_a_transaction(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        transaction_started = (await test_db_session.exec(select(func.transaction_timestamp()))).one()
        await test_db_session.exec(select(func.pg_sleep(0.1)))

        statement_time = await get_database_time(test_db_session)
        with patch("syntara.admin.services.AuditEventDispatcher"):
            revocation_time = await set_global_revocation_timestamp(
                test_db_session,
                actor_username="admin",
                actor_source="api",
            )

        assert statement_time > transaction_started
        assert revocation_time > transaction_started

    @pytest.mark.parametrize("clock_skew_minutes", [-10, 10])
    async def test_tokens_use_database_clock_and_are_revoked_with_skewed_app_clock(
        self,
        test_db_session: AsyncSession,
        clock_skew_minutes: int,
    ) -> None:
        database_now = await get_database_time(test_db_session)

        class SkewedClock:
            @staticmethod
            def now(tz: tzinfo | None = None) -> datetime:
                skewed_now = database_now + timedelta(minutes=clock_skew_minutes)
                return skewed_now if tz is None else skewed_now.astimezone(tz)

        token_service = TokenService()
        clear_global_revocation_cache()
        with patch("syntara.auth.services.token_service.datetime", SkewedClock):
            issued_at = await get_database_time(test_db_session)
            access_token = token_service.create_access_token(
                subject_id=uuid4(),
                username="clock-skew-test",
                issued_at=issued_at,
            )
            refresh_token, _, _ = token_service.create_refresh_token(uuid4(), issued_at=issued_at)

        access_claims = jwt.decode(access_token, options={"verify_signature": False})
        refresh_claims = jwt.decode(refresh_token, options={"verify_signature": False})
        access_issued_at = datetime.fromtimestamp(access_claims["iat"], tz=UTC)
        refresh_issued_at = datetime.fromtimestamp(refresh_claims["iat"], tz=UTC)
        assert abs((access_issued_at - database_now).total_seconds()) < 1
        assert abs((refresh_issued_at - database_now).total_seconds()) < 1

        with patch("syntara.admin.services.AuditEventDispatcher"):
            cutoff = await set_global_revocation_timestamp(
                test_db_session,
                actor_username="admin",
                actor_source="api",
            )

        clear_global_revocation_cache()
        assert await is_token_globally_revoked(access_issued_at, test_db_session) == cutoff
        assert await is_token_globally_revoked(refresh_issued_at, test_db_session) == cutoff

    async def test_does_not_move_revocation_cutoff_backwards(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        future_cutoff = datetime.now(UTC) + timedelta(minutes=10)
        test_db_session.add(GlobalRevocationTimestamp(id=1, revoked_before=future_cutoff, updated_at=future_cutoff))
        await test_db_session.commit()

        with patch("syntara.admin.services.AuditEventDispatcher"):
            result = await set_global_revocation_timestamp(
                test_db_session,
                actor_username="admin",
                actor_source="api",
            )

        row = await get_revocation_timestamp(test_db_session)
        assert row is not None
        assert result == future_cutoff
        assert row.revoked_before == future_cutoff


class TestGetRevocationTimestamp:
    """Tests for get_revocation_timestamp."""

    async def test_returns_none_when_no_row(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        result = await get_revocation_timestamp(test_db_session)
        assert result is None

    async def test_returns_row_when_set(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        now = datetime.now(UTC)
        test_db_session.add(GlobalRevocationTimestamp(id=1, revoked_before=now, updated_at=now))
        await test_db_session.commit()

        result = await get_revocation_timestamp(test_db_session)
        assert result is not None
        assert result.id == 1


class TestFindUserByUsername:
    """Tests for find_user_by_username."""

    async def test_returns_user_by_username(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        result = await find_user_by_username(test_db_session, test_user.username)
        assert result is not None
        assert result.id == test_user.id

    async def test_case_insensitive_lookup(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        result = await find_user_by_username(test_db_session, test_user.username.upper())
        assert result is not None
        assert result.id == test_user.id

    async def test_returns_none_for_nonexistent_user(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        result = await find_user_by_username(test_db_session, "no_such_user_xyz")
        assert result is None

    async def test_excludes_soft_deleted_users(
        self,
        test_db_session: AsyncSession,
        user_factory,
    ) -> None:
        user = await user_factory(username="deleteduser", email="deleted@test.com")
        await test_db_session.delete(user)
        await test_db_session.commit()

        result = await find_user_by_username(test_db_session, "deleteduser")
        assert result is None


class TestRevokeUserSessions:
    """Tests for revoke_user_sessions."""

    async def test_returns_revoked_count(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_all_for_user.return_value = 3
            mock_store.increment_token_version.return_value = 2
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher"):
                count = await revoke_user_sessions(
                    test_db_session,
                    test_user,
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 3
        mock_store.revoke_all_for_user.assert_awaited_once_with(test_user.id)
        mock_store.increment_token_version.assert_awaited_once_with(test_user.id)

    async def test_dispatches_session_revocation_event(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_all_for_user.return_value = 2
            mock_store.increment_token_version.return_value = 1
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
                await revoke_user_sessions(
                    test_db_session,
                    test_user,
                    actor_username="revoker",
                    actor_source="cli",
                )

        mock_dispatcher.dispatch.assert_called_once()
        event = mock_dispatcher.dispatch.call_args[0][0]
        assert event.target_type == "user"
        assert event.target_identifier == test_user.username
        assert event.sessions_revoked == 2
        assert event.actor_username == "revoker"
        assert event.actor_source == "cli"

    async def test_returns_zero_when_no_sessions(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_all_for_user.return_value = 0
            mock_store.increment_token_version.return_value = 1
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher"):
                count = await revoke_user_sessions(
                    test_db_session,
                    test_user,
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 0

    async def test_audit_dispatch_failure_does_not_raise(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_all_for_user.return_value = 1
            mock_store.increment_token_version.return_value = 1
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
                mock_dispatcher.dispatch.side_effect = RuntimeError("audit broken")
                count = await revoke_user_sessions(
                    test_db_session,
                    test_user,
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 1


class TestFindIdpByName:
    """Tests for find_idp_by_name."""

    async def test_returns_provider_by_name(
        self,
        test_db_session: AsyncSession,
        test_user: User,
    ) -> None:
        from syntara.identity_providers.models.identity_provider import IdentityProvider

        provider = IdentityProvider(
            id=uuid4(),
            name="Test OIDC",
            created_by=test_user.id,
            configuration={
                "provider_type": "oidc",
                "issuer_url": "https://example.com",
                "client_id": "c",
                "client_secret": "s",
                "redirect_uri": "http://localhost/cb",
            },
        )
        test_db_session.add(provider)
        await test_db_session.commit()

        result = await find_idp_by_name(test_db_session, "Test OIDC")
        assert result is not None
        assert result.id == provider.id

    async def test_returns_none_for_nonexistent_provider(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        result = await find_idp_by_name(test_db_session, "No Such Provider")
        assert result is None


class TestRevokeIdpSessions:
    """Tests for revoke_idp_sessions."""

    async def test_returns_revoked_count(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        idp_id = uuid4()
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_by_idp.return_value = 5
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher"):
                count = await revoke_idp_sessions(
                    test_db_session,
                    idp_id,
                    idp_name="MyIdP",
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 5
        mock_store.revoke_by_idp.assert_awaited_once_with(str(idp_id))

    async def test_dispatches_session_revocation_event(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        idp_id = uuid4()
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_by_idp.return_value = 4
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
                await revoke_idp_sessions(
                    test_db_session,
                    idp_id,
                    idp_name="AuditIdP",
                    actor_username="adminuser",
                    actor_source="cli",
                )

        mock_dispatcher.dispatch.assert_called_once()
        event = mock_dispatcher.dispatch.call_args[0][0]
        assert event.target_type == "idp"
        assert event.target_identifier == "AuditIdP"
        assert event.sessions_revoked == 4
        assert event.actor_username == "adminuser"
        assert event.actor_source == "cli"

    async def test_returns_zero_when_no_sessions(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        idp_id = uuid4()
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_by_idp.return_value = 0
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher"):
                count = await revoke_idp_sessions(
                    test_db_session,
                    idp_id,
                    idp_name="EmptyIdP",
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 0

    async def test_audit_dispatch_failure_does_not_raise(
        self,
        test_db_session: AsyncSession,
    ) -> None:
        idp_id = uuid4()
        with patch("syntara.admin.services.create_session_store") as mock_create:
            mock_store = AsyncMock()
            mock_store.revoke_by_idp.return_value = 2
            mock_create.return_value = mock_store

            with patch("syntara.admin.services.AuditEventDispatcher") as mock_dispatcher:
                mock_dispatcher.dispatch.side_effect = RuntimeError("audit failed")
                count = await revoke_idp_sessions(
                    test_db_session,
                    idp_id,
                    idp_name="FailIdP",
                    actor_username="admin",
                    actor_source="api",
                )

        assert count == 2
