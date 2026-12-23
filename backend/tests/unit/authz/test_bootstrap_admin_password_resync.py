"""Unit tests for bootstrap admin password resync helpers."""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

if TYPE_CHECKING:
    from collections.abc import Iterator
from pydantic import SecretStr

from syntara.audit.emitter import AuditActorContext, actor_context_var
from syntara.auth.audit.account_management import PasswordResetEvent
from syntara.auth.passwords import verify_password
from syntara.authz.seed import (
    _ARGON2_MARKER_PREFIX,
    BOOTSTRAP_ADMIN_FIRST_NAME,
    BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME,
    BOOTSTRAP_ADMIN_USERNAME,
    _bootstrap_admin_password_verifies,
    _bootstrap_secret_marker,
    _bootstrap_secret_marker_matches,
    _legacy_bootstrap_secret_fingerprint,
    _maybe_resync_bootstrap_admin_password_from_secret,
    _persist_bootstrap_secret_marker,
    _read_admin_password_plain,
    _record_bootstrap_password_resync_security_effects,
)
from syntara.core.models import User
from syntara.core.seed_context import current_seeder_context_var

_TEST_ENCRYPTION_KEY = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
_TEST_PASSWORD = "BootstrapResync1!"  # noqa: S105


@contextmanager
def _bootstrap_admin_sync_seeder_context() -> Iterator[None]:
    token = current_seeder_context_var.set(BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME)
    try:
        yield
    finally:
        current_seeder_context_var.reset(token)


def _mock_resync_settings(*, auto_resync: bool = True, realign: bool = False) -> MagicMock:
    mock_settings = MagicMock()
    mock_settings.bootstrap_admin_auto_resync = auto_resync
    mock_settings.bootstrap_admin_realign_from_mounted_secret = realign
    return mock_settings


@pytest.mark.asyncio
async def test_record_bootstrap_password_resync_security_effects() -> None:
    """Resync must revoke sessions, bump token_version, and emit password_reset audit."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
    )
    session = AsyncMock()
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=2)
    mock_store.increment_token_version = AsyncMock()
    mock_dispatch = MagicMock()

    with (
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch", mock_dispatch),
    ):
        await _record_bootstrap_password_resync_security_effects(session, admin, _TEST_PASSWORD)

    mock_store.revoke_all_for_user.assert_awaited_once_with(admin.id)
    mock_store.increment_token_version.assert_awaited_once_with(admin.id)
    session.flush.assert_awaited_once()
    mock_dispatch.assert_called_once()
    assert mock_dispatch.call_args.args[1] is session
    event = mock_dispatch.call_args.args[0]
    assert isinstance(event, PasswordResetEvent)
    assert event.actor_username == "bootstrap-seed"
    assert event.actor_source == "seed"
    assert event.target_username == BOOTSTRAP_ADMIN_USERNAME
    assert event.sessions_revoked == 2


@pytest.mark.asyncio
async def test_record_bootstrap_password_resync_flush_runs_under_seed_actor() -> None:
    """Password hash updates must flush under actor_context so CRUD audit is attributed."""
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
    )
    session = AsyncMock()
    seen_actor: AuditActorContext | None = None

    async def capture_flush() -> None:
        nonlocal seen_actor
        seen_actor = actor_context_var.get()

    session.flush = AsyncMock(side_effect=capture_flush)
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=0)
    mock_store.increment_token_version = AsyncMock()

    with (
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch"),
    ):
        await _record_bootstrap_password_resync_security_effects(session, admin, _TEST_PASSWORD)

    assert seen_actor is not None
    assert seen_actor.actor_username == "bootstrap-seed"


def test_bootstrap_secret_marker_is_argon2_not_keyed_fingerprint() -> None:
    marker = _bootstrap_secret_marker(_TEST_PASSWORD)
    assert marker.startswith(_ARGON2_MARKER_PREFIX)
    assert _bootstrap_secret_marker_matches(_TEST_PASSWORD, marker)


def test_bootstrap_admin_password_verifies_rejects_invalid_hash() -> None:
    assert _bootstrap_admin_password_verifies(_TEST_PASSWORD, "not-an-argon2-hash") is False


def test_bootstrap_admin_password_verifies_rejects_structurally_invalid_argon2() -> None:
    """VerificationError from argon2 must not abort seeding."""
    invalid = "$argon2id$v=19$m=65536,t=3,p=4$invalidparams$invalidhash"
    assert _bootstrap_admin_password_verifies(_TEST_PASSWORD, invalid) is False


@pytest.mark.asyncio
async def test_record_bootstrap_password_resync_logs_when_audit_dispatch_fails() -> None:
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
    )
    session = AsyncMock()
    mock_store = MagicMock()
    mock_store.revoke_all_for_user = AsyncMock(return_value=0)
    mock_store.increment_token_version = AsyncMock()

    with (
        patch("syntara.auth.session.create_session_store", return_value=mock_store),
        patch("syntara.audit.dispatcher.AuditEventDispatcher.dispatch", side_effect=RuntimeError("audit down")),
        patch("syntara.authz.seed.logger.exception") as mock_log,
    ):
        await _record_bootstrap_password_resync_security_effects(session, admin, _TEST_PASSWORD)

    mock_log.assert_called_once()


def test_get_bootstrap_secret_fingerprint_ignores_non_string_values() -> None:
    from syntara.authz.seed import _get_bootstrap_secret_fingerprint

    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        preferences={"bootstrap_admin_secret_fingerprint": 12345},
    )
    assert _get_bootstrap_secret_fingerprint(admin) is None


@pytest.mark.asyncio
async def test_maybe_resync_skips_when_fingerprint_unchanged() -> None:
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash="not-matching-hash",  # noqa: S106
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(_TEST_PASSWORD),
        },
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    assert admin.password_hash == "not-matching-hash"  # noqa: S105


@pytest.mark.asyncio
async def test_persist_bootstrap_secret_marker_flush_runs_under_seed_actor() -> None:
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
    )
    session = AsyncMock()
    seen_actor: AuditActorContext | None = None

    async def capture_flush() -> None:
        nonlocal seen_actor
        seen_actor = actor_context_var.get()

    session.flush = AsyncMock(side_effect=capture_flush)

    await _persist_bootstrap_secret_marker(session, admin, _TEST_PASSWORD)

    session.flush.assert_awaited_once()
    assert seen_actor is not None
    assert seen_actor.actor_username == "bootstrap-seed"


@pytest.mark.asyncio
async def test_maybe_resync_realigns_when_history_matches_but_hash_does_not_verify_mount() -> None:
    from syntara.auth.passwords import hash_password

    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
    stored_hash = hash_password(new_secret)
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(new_secret),
            "bootstrap_admin_secret_markers_history": [_bootstrap_secret_marker(old_secret)],
        },
    )
    session = AsyncMock()

    async def _apply_resync(_session: object, user: User, secret: str) -> None:
        from syntara.auth.passwords import hash_password

        user.password_hash = hash_password(secret)

    mock_effects = AsyncMock(side_effect=_apply_resync)
    with (
        _bootstrap_admin_sync_seeder_context(),
        patch("syntara.authz.seed.get_settings", return_value=_mock_resync_settings()),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=old_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_awaited_once()
    stored_hash_after = admin.password_hash
    assert stored_hash_after is not None
    assert verify_password(old_secret, stored_hash_after)


@pytest.mark.asyncio
async def test_maybe_resync_skips_when_mounted_secret_fails_complexity() -> None:
    from syntara.auth.passwords import hash_password

    current_secret = "BootstrapNewSec1!"  # noqa: S105
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=hash_password(current_secret),
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(current_secret),
        },
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=None),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()


def test_read_admin_password_plain_returns_none_when_complexity_fails(tmp_path) -> None:
    weak_password = "short"  # noqa: S105
    password_file = tmp_path / "admin-password"
    password_file.write_text(weak_password, encoding="utf-8")

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(password_file)
    with patch("syntara.authz.seed.get_settings", return_value=mock_settings):
        assert _read_admin_password_plain() is None


@pytest.mark.asyncio
async def test_maybe_resync_preserves_operator_password_when_marker_matches_mounted_file() -> None:
    """Encryption-key rotation must not reset an admin password changed via the API."""
    from syntara.auth.passwords import hash_password

    deployment_secret = _TEST_PASSWORD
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
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(deployment_secret),
        },
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=deployment_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
        patch(
            "syntara.core.config.base.get_encryption_key",
            return_value=SecretStr("feedbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    assert admin.password_hash == stored_hash
    assert verify_password(operator_password, stored_hash)


@pytest.mark.asyncio
async def test_maybe_resync_realigns_pre_marker_row_when_flag_enabled() -> None:
    from syntara.auth.passwords import hash_password

    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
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
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        _bootstrap_admin_sync_seeder_context(),
        patch(
            "syntara.authz.seed.get_settings",
            return_value=_mock_resync_settings(auto_resync=False, realign=True),
        ),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=new_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_awaited_once()


@pytest.mark.asyncio
async def test_maybe_resync_leaves_stale_pre_marker_hash_when_realign_disabled() -> None:
    from syntara.auth.passwords import hash_password

    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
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
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=new_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    assert admin.password_hash == stored_hash
    assert verify_password(old_secret, stored_hash)


@pytest.mark.asyncio
async def test_maybe_resync_refreshes_marker_when_hash_verifies_after_legacy_hmac() -> None:
    """Encryption-key rotation can invalidate HMAC markers without changing the secret."""
    from syntara.auth.passwords import hash_password

    stored_hash = hash_password(_TEST_PASSWORD)
    wrong_key = "feedbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    with patch(
        "syntara.core.config.base.get_encryption_key",
        return_value=SecretStr(wrong_key),
    ):
        stale_marker = _legacy_bootstrap_secret_fingerprint(_TEST_PASSWORD)

    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
        preferences={"bootstrap_admin_secret_fingerprint": stale_marker},
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
        patch("syntara.authz.seed._persist_bootstrap_secret_marker", new_callable=AsyncMock) as mock_persist,
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    mock_persist.assert_awaited_once_with(session, admin, _TEST_PASSWORD)
    assert admin.password_hash == stored_hash


@pytest.mark.asyncio
async def test_maybe_resync_leaves_matching_keyed_marker_unchanged() -> None:
    """Keyed deployment fingerprints that still match must not resync the password."""
    from syntara.auth.passwords import hash_password

    stored_hash = hash_password(_TEST_PASSWORD)
    with patch(
        "syntara.core.config.base.get_encryption_key",
        return_value=SecretStr(_TEST_ENCRYPTION_KEY),
    ):
        legacy_marker = _legacy_bootstrap_secret_fingerprint(_TEST_PASSWORD)

    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
        preferences={"bootstrap_admin_secret_fingerprint": legacy_marker},
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    assert admin.password_hash == stored_hash
    upgraded = admin.preferences["bootstrap_admin_secret_fingerprint"]
    assert upgraded.startswith(_ARGON2_MARKER_PREFIX)
    assert _bootstrap_secret_marker_matches(_TEST_PASSWORD, upgraded)


@pytest.mark.asyncio
async def test_maybe_resync_upgrades_legacy_keyed_marker_to_argon2() -> None:
    """Keyed HMAC preference markers from earlier releases upgrade to Argon2id."""
    from syntara.auth.passwords import hash_password

    stored_hash = hash_password(_TEST_PASSWORD)
    with patch(
        "syntara.core.config.base.get_encryption_key",
        return_value=SecretStr(_TEST_ENCRYPTION_KEY),
    ):
        legacy_marker = _legacy_bootstrap_secret_fingerprint(_TEST_PASSWORD)

    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash=stored_hash,
        preferences={"bootstrap_admin_secret_fingerprint": legacy_marker},
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed._read_admin_password_plain", return_value=_TEST_PASSWORD),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()
    upgraded = admin.preferences["bootstrap_admin_secret_fingerprint"]
    assert upgraded.startswith(_ARGON2_MARKER_PREFIX)
    assert _bootstrap_secret_marker_matches(_TEST_PASSWORD, upgraded)


def test_read_admin_password_plain_reads_in_mount_symlink_without_data_dir(tmp_path) -> None:
    """Symlinks that stay inside the mount directory are accepted without a ..data sibling."""
    target = tmp_path / "actual-password"
    target.write_text(_TEST_PASSWORD, encoding="utf-8")
    symlink_path = tmp_path / "admin-password"
    symlink_path.symlink_to(target.name)

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(symlink_path)
    with patch("syntara.authz.seed.get_settings", return_value=mock_settings):
        assert _read_admin_password_plain() == _TEST_PASSWORD


def test_read_admin_password_plain_reads_kubernetes_style_symlink(tmp_path) -> None:
    """Secret mounts expose the key as a symlink through a timestamped ..data target."""
    timestamp_dir = tmp_path / "..2026_12_09_12_00_00"
    timestamp_dir.mkdir()
    real_file = timestamp_dir / "admin-password"
    real_file.write_text(_TEST_PASSWORD, encoding="utf-8")
    data_link = tmp_path / "..data"
    data_link.symlink_to(timestamp_dir, target_is_directory=True)
    symlink_path = tmp_path / "admin-password"
    symlink_path.symlink_to(Path("..data") / "admin-password")

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(symlink_path)
    with patch("syntara.authz.seed.get_settings", return_value=mock_settings):
        assert _read_admin_password_plain() == _TEST_PASSWORD


def test_read_admin_password_plain_rejects_symlink_outside_mount(tmp_path) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}-outside-mount"
    outside.mkdir(exist_ok=True)
    escaped = outside / "leaked-password"
    escaped.write_text(_TEST_PASSWORD, encoding="utf-8")
    symlink_path = tmp_path / "admin-password"
    symlink_path.symlink_to(escaped)

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(symlink_path)
    with patch("syntara.authz.seed.get_settings", return_value=mock_settings):
        assert _read_admin_password_plain() is None


def test_read_admin_password_plain_returns_none_when_read_fails(tmp_path) -> None:
    password_file = tmp_path / "admin-password"
    password_file.write_text(_TEST_PASSWORD, encoding="utf-8")

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(password_file)
    with (
        patch("syntara.authz.seed.get_settings", return_value=mock_settings),
        patch("pathlib.Path.read_text", side_effect=OSError("stale mount")),
    ):
        assert _read_admin_password_plain() is None


@pytest.mark.asyncio
async def test_maybe_resync_skips_password_write_when_auto_resync_disabled() -> None:
    """Hardened installs may disable automatic password rewrites from the mounted secret."""
    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash="existing-hash",  # noqa: S106
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(old_secret),
        },
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        _bootstrap_admin_sync_seeder_context(),
        patch("syntara.authz.seed.get_settings", return_value=_mock_resync_settings(auto_resync=False)),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=new_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()


@pytest.mark.asyncio
async def test_maybe_resync_skips_password_write_when_bootstrap_admin_sync_seeder_inactive() -> None:
    """Authz and dependency-only seed runs must not resync credentials."""
    old_secret = "BootstrapOldSec1!"  # noqa: S105
    new_secret = "BootstrapNewSec1!"  # noqa: S105
    admin = User(
        id=uuid4(),
        username=BOOTSTRAP_ADMIN_USERNAME,
        first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
        email="admin@example.com",
        is_enabled=True,
        is_builtin=True,
        password_hash="existing-hash",  # noqa: S106
        preferences={
            "bootstrap_admin_secret_fingerprint": _bootstrap_secret_marker(old_secret),
        },
    )
    session = AsyncMock()
    mock_effects = AsyncMock()
    with (
        patch("syntara.authz.seed.get_settings", return_value=_mock_resync_settings()),
        patch("syntara.authz.seed._read_admin_password_plain", return_value=new_secret),
        patch(
            "syntara.authz.seed._record_bootstrap_password_resync_security_effects",
            mock_effects,
        ),
    ):
        await _maybe_resync_bootstrap_admin_password_from_secret(session, admin)

    mock_effects.assert_not_awaited()


def test_read_admin_password_plain_reads_regular_file(tmp_path) -> None:
    password_file = tmp_path / "admin-password"
    password_file.write_text(_TEST_PASSWORD, encoding="utf-8")

    mock_settings = MagicMock()
    mock_settings.admin_password_path = str(password_file)
    with patch("syntara.authz.seed.get_settings", return_value=mock_settings):
        assert _read_admin_password_plain() == _TEST_PASSWORD
