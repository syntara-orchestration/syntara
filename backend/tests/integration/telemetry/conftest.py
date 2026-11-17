"""Fixtures for telemetry integration tests."""

from collections.abc import AsyncGenerator, Callable, Generator
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.database.session import get_db
from tests.fixtures.settings import enable_script_nodes


@pytest.fixture(autouse=True)
def _enable_script_nodes() -> Generator[None, None, None]:
    """Enable script nodes for telemetry tests that call execute_script_activity directly."""
    with enable_script_nodes():
        yield


@pytest.fixture
def override_get_db(
    test_db_session: AsyncSession, session_app: FastAPI
) -> Generator[Callable[[], AsyncGenerator[AsyncSession, None]], None, None]:
    """Create a get_db override that yields the test database session.

    Mirrors the app.dependency_overrides[get_db] pattern used elsewhere
    in the test suite. Sets the override on the FastAPI app and returns
    the callable for direct injection into services that accept a
    session_factory parameter. The entry is restored at teardown: a test
    that uses this fixture without base_client would otherwise leave it
    behind for the rest of the pytest-xdist worker.
    """

    async def _override() -> AsyncGenerator[AsyncSession, None]:
        yield test_db_session

    had_prior = get_db in session_app.dependency_overrides
    prior = session_app.dependency_overrides.get(get_db)
    session_app.dependency_overrides[get_db] = _override
    try:
        yield _override
    finally:
        if had_prior:
            assert prior is not None
            session_app.dependency_overrides[get_db] = prior
        else:
            session_app.dependency_overrides.pop(get_db, None)


@pytest.fixture
def mock_session_factory(
    test_db_session: AsyncSession,
) -> async_sessionmaker[AsyncSession]:
    """Create a mock async_sessionmaker that returns the test database session.

    This fixture creates a callable that mimics async_sessionmaker behavior
    for use with PeriodicCollector and other services that expect a
    session factory rather than a generator-based dependency.
    """
    factory = MagicMock(spec=async_sessionmaker)

    # Make the factory callable and return an async context manager
    # that yields the test session
    class _SessionContextManager:
        async def __aenter__(self) -> AsyncSession:
            return test_db_session

        async def __aexit__(self, *args: object) -> None:
            pass

    factory.return_value = _SessionContextManager()
    factory.side_effect = lambda: _SessionContextManager()

    return factory
