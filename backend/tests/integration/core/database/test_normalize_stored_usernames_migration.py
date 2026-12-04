"""Integration tests for the stored-username normalization migration.

Migration fc4105c655ef rewrites usernames stored before login and the user write
paths started comparing names in normalized form. Without it, those accounts
could no longer sign in with a password.

``make check-migrations`` only round-trips migrations against an empty
database, so the data rewrite is never exercised there. These tests load the
migration module itself and run its rewrite against the live schema, so they
test the shipped code rather than a copy of it.
"""

import importlib.util
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import ModuleType
from uuid import UUID

import pytest
from sqlalchemy import text
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.lib.sanitization import normalize_username
from syntara.core.models import User

_MIGRATION_FILE = (
    Path(__file__).resolve().parents[4]
    / "src/syntara/core/database/migrations/versions/fc4105c655ef_normalize_stored_usernames.py"
)
_BASE_TIME = datetime(2026, 1, 1, tzinfo=UTC)


def _load_migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location("normalize_stored_usernames_migration", _MIGRATION_FILE)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def _run_migration(session: AsyncSession) -> list[tuple[UUID, str]]:
    migration = _load_migration()
    renamed: list[tuple[UUID, str]] = await session.run_sync(
        lambda sync_session: migration.normalize_stored_usernames(sync_session.connection())
    )
    await session.commit()
    return renamed


async def _stored_username(session: AsyncSession, user_id: UUID) -> str:
    result = await session.exec(text("SELECT username FROM users WHERE id = :id").bindparams(id=user_id))  # type: ignore[call-overload]
    username: str = result.scalar_one()
    return username


@pytest.fixture
def make_user(user_factory: Callable[..., Awaitable[User]]) -> Callable[..., Awaitable[User]]:
    """Create a user with a raw stored username and a fixed creation order."""
    counter = iter(range(1000))

    async def _make(username: str) -> User:
        n = next(counter)
        return await user_factory(
            username=username,
            email=f"migration-user-{n}@example.com",
            created_at=_BASE_TIME + timedelta(minutes=n),
        )

    return _make


class TestNormalizeStoredUsernamesMigration:
    """The migration brings every stored username into normalized form."""

    @pytest.mark.asyncio
    async def test_rewrites_non_normalized_names(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        padded = await make_user("bob ")
        decomposed = await make_user("jose\u0301")
        zero_width = await make_user("car\u200bol")
        fullwidth = await make_user("\uff44\uff41\uff56\uff45")

        await _run_migration(test_db_session)

        assert await _stored_username(test_db_session, padded.id) == "bob"
        assert await _stored_username(test_db_session, decomposed.id) == "jos\u00e9"
        assert await _stored_username(test_db_session, zero_width.id) == "carol"
        assert await _stored_username(test_db_session, fullwidth.id) == "dave"

    @pytest.mark.asyncio
    async def test_leaves_normalized_names_untouched(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        plain = await make_user("erin")
        before = (
            await test_db_session.exec(text("SELECT updated_at FROM users WHERE id = :id").bindparams(id=plain.id))  # type: ignore[call-overload]
        ).scalar_one()

        renamed = await _run_migration(test_db_session)

        assert await _stored_username(test_db_session, plain.id) == "erin"
        after = (
            await test_db_session.exec(text("SELECT updated_at FROM users WHERE id = :id").bindparams(id=plain.id))  # type: ignore[call-overload]
        ).scalar_one()
        assert after == before
        assert plain.id not in {user_id for user_id, _ in renamed}

    @pytest.mark.asyncio
    async def test_collision_with_existing_name_gets_id_suffix(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        """A planted lookalike keeps its row but no longer renders as the real account."""
        real = await make_user("frank")
        planted = await make_user("frank\u200b")

        await _run_migration(test_db_session)

        assert await _stored_username(test_db_session, real.id) == "frank"
        assert await _stored_username(test_db_session, planted.id) == f"frank-{planted.id.hex[:8]}"

    @pytest.mark.asyncio
    async def test_oldest_wins_when_two_rewritten_names_collide(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        older = await make_user("gina ")
        newer = await make_user(" gina")

        await _run_migration(test_db_session)

        assert await _stored_username(test_db_session, older.id) == "gina"
        assert await _stored_username(test_db_session, newer.id) == f"gina-{newer.id.hex[:8]}"

    @pytest.mark.asyncio
    async def test_invisible_only_name_gets_placeholder(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        blank = await make_user("\u200b\u200b")

        await _run_migration(test_db_session)

        assert await _stored_username(test_db_session, blank.id) == f"user-{blank.id.hex[:8]}"

    @pytest.mark.asyncio
    async def test_name_that_grows_past_the_limit_is_shortened_with_suffix(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        # U+0130 lowercases to two code points: 200 stored characters become 400
        long_name = await make_user("\u0130" * 200)

        await _run_migration(test_db_session)

        stored = await _stored_username(test_db_session, long_name.id)
        assert len(stored) <= 255
        assert stored.endswith(f"-{long_name.id.hex[:8]}")
        assert normalize_username(stored) == stored

    @pytest.mark.asyncio
    async def test_every_stored_name_is_normalized_and_unique_afterwards(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        for name in ("hal", "hal ", " hal", "hal\u200b", "\uff48\uff41\uff4c", "HAL\u2800", "ha\u00adl"):
            await make_user(name)

        await _run_migration(test_db_session)

        rows = (await test_db_session.exec(text("SELECT username FROM users"))).scalars().all()  # type: ignore[call-overload]
        assert all(normalize_username(name) == name for name in rows), rows
        assert len(rows) == len(set(rows))

    @pytest.mark.asyncio
    async def test_running_twice_renames_nothing_the_second_time(
        self, make_user: Callable[..., Awaitable[User]], test_db_session: AsyncSession
    ) -> None:
        await make_user("ivan ")
        await make_user("ivan\u200b")

        first = await _run_migration(test_db_session)
        second = await _run_migration(test_db_session)

        assert len(first) == 2
        assert second == []
