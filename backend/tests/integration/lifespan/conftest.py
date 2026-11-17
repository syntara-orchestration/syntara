"""Guards for the dedicated lifecycle suite invocation.

The app is a process-wide singleton and the tests in this directory boot its
lifespan repeatedly. Sharing a pytest process with the session-scoped
``session_app`` fixture, or distributing the directory across xdist workers,
makes each entry fight workers another fixture owns, so the suite must run in
its own single-process invocation (``make test-lifespan``). These guards refuse
an unsupported invocation instead of letting the helpers skip or misreport.
"""

from collections.abc import AsyncGenerator

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncEngine

from tests.integration.helpers.lifespan import running_singleton_worker_labels

_LIFESPAN_PREFIX = "tests/integration/lifespan/"


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Refuse to run the lifecycle suite alongside other tests or under xdist."""
    if config.getoption("numprocesses", default=None) or config.getoption("dist", default="no") != "no":
        msg = (
            "the lifecycle suite must run without pytest-xdist because each worker would boot "
            "the process-wide app independently; use `make test-lifespan`"
        )
        raise pytest.UsageError(msg)
    shared = sorted(
        item.nodeid
        for item in items
        if item.nodeid.startswith("tests/integration/") and not item.nodeid.startswith(_LIFESPAN_PREFIX)
    )
    if shared:
        msg = (
            "the lifecycle suite must run in its own pytest invocation; this run also collects "
            f"{len(shared)} other integration test(s), first {shared[0]}. "
            "Run `make test-lifespan` separately."
        )
        raise pytest.UsageError(msg)


@pytest_asyncio.fixture(scope="session", autouse=True)
async def _no_live_workers_at_session_end(test_db_engine: AsyncEngine) -> AsyncGenerator[None, None]:
    """Fail when a process-wide worker survives the suite.

    Depends on ``test_db_engine`` so this finalizer runs before the async engine
    fixture, which keeps it inside the live session event loop; a plain
    session-scoped sync finalizer would run after pytest-asyncio closed the loop,
    where every task already reports done and the check could never fail.
    """
    yield

    running = running_singleton_worker_labels()
    assert not running, (
        "process-wide workers survived the lifecycle suite: "
        f"{running}. The entry that started them did not restore the state it found."
    )
