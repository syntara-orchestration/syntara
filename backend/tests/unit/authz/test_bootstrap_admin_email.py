"""Tests for bootstrap admin email seeding."""

from __future__ import annotations

from contextlib import contextmanager
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

if TYPE_CHECKING:
    from collections.abc import Iterator
from sqlalchemy.exc import IntegrityError

from syntara.auth.exceptions import AdminModifyError
from syntara.auth.passwords import hash_password, verify_password
from syntara.authz.seed import (
    BOOTSTRAP_ADMIN_EMAIL,
    BOOTSTRAP_ADMIN_FIRST_NAME,
    BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME,
    BOOTSTRAP_ADMIN_USERNAME,
    _bootstrap_secret_marker,
    _bootstrap_secret_marker_matches,
    _seed_assignments_and_admin,
    seed_bootstrap_admin_password_sync,
    try_set_bootstrap_admin_email,
)
from syntara.core.models import User
from syntara.core.seed_context import current_seeder_context_var
from syntara.users.services.user_service import UNSET, UsersService


def _add_begin_nested(session: AsyncMock) -> None:
    """Configure begin_nested() as an async context manager on a mock session."""
    mock_nested = AsyncMock()
    mock_nested.__aenter__ = AsyncMock(return_value=None)
    mock_nested.__aexit__ = AsyncMock(return_value=None)
    session.begin_nested = MagicMock(return_value=mock_nested)


class TestBootstrapAdminEmailConstants:
    """Sanity checks for bootstrap admin placeholder constants."""

    def test_placeholder_email_is_example_dot_com(self) -> None:
        assert BOOTSTRAP_ADMIN_EMAIL == "admin@example.com"
        assert BOOTSTRAP_ADMIN_USERNAME == "admin"
        assert BOOTSTRAP_ADMIN_FIRST_NAME == "Administrator"


class TestGuardBuiltinUpdateEmail:
    """Builtin admin may replace email on self; name fields stay protected."""

    def test_self_may_update_email(self) -> None:
        UsersService._guard_builtin_update(
            is_self=True,
            is_enabled=None,
            username=None,
            first_name=None,
            last_name=UNSET,
            email="ops@example.com",
            password=None,
        )

    def test_self_still_blocked_from_renaming(self) -> None:
        with pytest.raises(AdminModifyError):
            UsersService._guard_builtin_update(
                is_self=True,
                is_enabled=None,
                username=None,
                first_name="Nope",
                last_name=UNSET,
                email=None,
                password=None,
            )

    def test_non_self_cannot_update_email(self) -> None:
        with pytest.raises(AdminModifyError):
            UsersService._guard_builtin_update(
                is_self=False,
                is_enabled=None,
                username=None,
                first_name=None,
                last_name=UNSET,
                email="ops@example.com",
                password=None,
            )


def _mock_seed_session(*, admin: User | None) -> AsyncMock:
    session = AsyncMock()
    session.exec = AsyncMock(return_value=MagicMock(one_or_none=MagicMock(return_value=admin)))
    session.get = AsyncMock(return_value=MagicMock())
    session.flush = AsyncMock()
    session.commit = AsyncMock()
    session.add = MagicMock()
    _add_begin_nested(session)
    return session


@contextmanager
def _bootstrap_admin_sync_context() -> Iterator[None]:
    token = current_seeder_context_var.set(BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME)
    try:
        yield
    finally:
        current_seeder_context_var.reset(token)


async def _run_bootstrap_password_sync(session: AsyncMock, *, auto_resync: bool = True) -> None:
    mock_settings = MagicMock()
    mock_settings.bootstrap_admin_auto_resync = auto_resync
    mock_settings.bootstrap_admin_realign_from_mounted_secret = False
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=0)
    mock_store.increment_token_version = AsyncMock()
    with (
        _bootstrap_admin_sync_context(),
        patch("syntara.authz.seed.get_settings", return_value=mock_settings),
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch"),
    ):
        await seed_bootstrap_admin_password_sync(session)


async def _run_seed(session: AsyncMock) -> None:
    auth_group = MagicMock()
    admin_group = MagicMock()
    auditors_group = MagicMock()
    users_group = MagicMock()
    default_project = MagicMock()
    default_project.id = uuid4()
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=0)
    mock_store.increment_token_version = AsyncMock()
    with (
        patch("syntara.authz.seed._ensure_role_assignment", new_callable=AsyncMock),
        patch("syntara.authz.seed._ensure_group_membership", new_callable=AsyncMock),
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch"),
    ):
        await _seed_assignments_and_admin(
            session, auth_group, admin_group, auditors_group, users_group, default_project
        )


@pytest.mark.asyncio
async def test_seed_backfills_null_admin_email() -> None:
    """Existing admin with email=NULL gets the placeholder on seed."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email=None,
        is_enabled=True,
        is_builtin=True,
    )
    session = _mock_seed_session(admin=admin)
    await _run_seed(session)
    assert admin.email == BOOTSTRAP_ADMIN_EMAIL


@pytest.mark.asyncio
async def test_seed_preserves_existing_admin_email() -> None:
    """Seed must not overwrite a non-null admin email with the placeholder."""
    existing_email = "ops@example.com"
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email=existing_email,
        is_enabled=True,
        is_builtin=True,
    )
    session = _mock_seed_session(admin=admin)
    await _run_seed(session)
    assert admin.email == existing_email


_BOOTSTRAP_TEST_PASSWORD = "BootstrapResync1!"  # noqa: S105


@pytest.mark.asyncio
async def test_seed_preserves_legacy_password_without_fingerprint() -> None:
    """Pre-upgrade operator passwords must survive when no fingerprint was stored."""
    operator_password = "OperatorChanged1!"  # noqa: S105
    stored_hash = hash_password(operator_password)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD):
        await _run_seed(session)

    assert admin.password_hash == stored_hash
    assert verify_password(operator_password, admin.password_hash)
    assert "bootstrap_admin_secret_fingerprint" not in admin.preferences


@pytest.mark.asyncio
async def test_seed_leaves_stale_pre_marker_argon2_hash_without_realign_flag() -> None:
    """Valid Argon2 hash of an old deployment secret must not change without opt-in."""
    old_secret = "BootstrapOldSec1!"  # noqa: S105
    stored_hash = hash_password(old_secret)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD):
        await _run_seed(session)

    assert admin.password_hash == stored_hash
    assert verify_password(old_secret, stored_hash)
    assert "bootstrap_admin_secret_fingerprint" not in admin.preferences


@pytest.mark.asyncio
async def test_seed_adopts_mounted_secret_when_admin_password_hash_is_null() -> None:
    """Admin rows created without a password file must adopt the secret when it appears."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=None,
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD):
        await _run_bootstrap_password_sync(session, auto_resync=False)

    assert admin.password_hash is not None
    assert verify_password(_BOOTSTRAP_TEST_PASSWORD, admin.password_hash)
    marker = admin.preferences["bootstrap_admin_secret_fingerprint"]
    assert _bootstrap_secret_marker_matches(_BOOTSTRAP_TEST_PASSWORD, marker)


@pytest.mark.asyncio
async def test_seed_resyncs_legacy_row_with_malformed_hash_and_no_fingerprint() -> None:
    """Incomplete seeds (null/malformed hash) must align to the mounted secret."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash="stale-hash-from-failed-deployment",  # noqa: S106
    )
    session = _mock_seed_session(admin=admin)

    async def _apply_resync(_session: object, user: User, secret: str) -> None:
        user.password_hash = hash_password(secret)

    mock_effects = AsyncMock(side_effect=_apply_resync)

    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _run_bootstrap_password_sync(session)

    mock_effects.assert_awaited_once()
    assert admin.password_hash is not None
    assert verify_password(_BOOTSTRAP_TEST_PASSWORD, admin.password_hash)


@pytest.mark.asyncio
async def test_seed_skips_password_resync_when_hash_verifies_secret() -> None:
    """Matching secret must not rewrite the Argon2 hash on every startup."""
    stored_hash = hash_password(_BOOTSTRAP_TEST_PASSWORD)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD):
        await _run_bootstrap_password_sync(session, auto_resync=False)

    assert admin.password_hash == stored_hash
    marker = admin.preferences["bootstrap_admin_secret_fingerprint"]
    assert _bootstrap_secret_marker_matches(_BOOTSTRAP_TEST_PASSWORD, marker)


@pytest.mark.asyncio
async def test_seed_preserves_password_when_secret_unchanged_but_hash_differs() -> None:
    """CLI/API password changes must survive restart when the mounted secret is the same."""
    operator_password = "OperatorChanged1!"  # noqa: S105
    stored_hash = hash_password(operator_password)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(_BOOTSTRAP_TEST_PASSWORD),
        },
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD):
        await _run_seed(session)

    assert admin.password_hash == stored_hash
    assert verify_password(operator_password, admin.password_hash)


@pytest.mark.asyncio
async def test_seed_resyncs_when_deployment_secret_fingerprint_changes() -> None:
    """A new mounted secret after redeploy must realign the bootstrap admin hash."""
    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=hash_password(old_secret),
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(old_secret),
        },
    )
    session = _mock_seed_session(admin=admin)
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=3)
    mock_store.increment_token_version = AsyncMock()
    mock_dispatch = MagicMock()

    mock_settings = MagicMock()
    mock_settings.bootstrap_admin_auto_resync = True
    mock_settings.bootstrap_admin_realign_from_mounted_secret = False
    with (
        _bootstrap_admin_sync_context(),
        patch("syntara.authz.seed.get_settings", return_value=mock_settings),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=new_secret),
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch", mock_dispatch),
    ):
        await seed_bootstrap_admin_password_sync(session)

    assert admin.password_hash is not None
    assert verify_password(new_secret, admin.password_hash)
    assert _bootstrap_secret_marker_matches(new_secret, admin.preferences["bootstrap_admin_secret_fingerprint"])
    mock_store.revoke_all_for_user.assert_awaited_once_with(admin.id)
    mock_store.increment_token_version.assert_awaited_once_with(admin.id)
    mock_dispatch.assert_called_once()


@pytest.mark.asyncio
async def test_seed_skips_security_effects_when_fingerprint_unchanged() -> None:
    """Operator password changes must not revoke sessions when the secret file is unchanged."""
    mock_effects = AsyncMock()
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=hash_password("OperatorChanged1!"),
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(_BOOTSTRAP_TEST_PASSWORD),
        },
    )
    session = _mock_seed_session(admin=admin)
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_BOOTSTRAP_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _run_seed(session)

    mock_effects.assert_not_awaited()


@pytest.mark.asyncio
async def test_seed_preserves_password_when_secret_unavailable() -> None:
    """Missing secret file must not clear an existing bootstrap admin hash."""
    stored_hash = hash_password(_BOOTSTRAP_TEST_PASSWORD)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
    )
    session = _mock_seed_session(admin=admin)

    with patch("syntara.authz.seed._read_admin_password_plain", return_value=None):
        await _run_seed(session)

    assert admin.password_hash == stored_hash


@pytest.mark.asyncio
async def test_try_set_bootstrap_admin_email_skips_on_unique_conflict() -> None:
    """Taken placeholder email leaves admin.email unchanged and returns False."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email=None,
        is_enabled=True,
        is_builtin=True,
    )
    session = AsyncMock()
    session.flush = AsyncMock(side_effect=IntegrityError("ix_users_email_unique violated", None, BaseException()))
    _add_begin_nested(session)

    assigned = await try_set_bootstrap_admin_email(session, admin)

    assert assigned is False
    assert admin.email is None
