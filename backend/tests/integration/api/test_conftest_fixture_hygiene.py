"""Regression tests for the conftest authz evaluator override cleanup.

``_mock_evaluator`` in ``tests/integration/api/conftest.py`` and
``_mock_evaluator_allow_all`` in ``tests/integration/conftest.py`` both register
their ``app.dependency_overrides[get_authz_evaluator]`` entry through
``install_authz_evaluator_mock`` and monkeypatch, so the entry is popped at
teardown; leaving it behind works only because the other conftest overwrites the
same key per test.

Three cases pin the chain: the shared installer, and each conftest fixture. The
fixture cases exist because pinning only the installer stays green if a fixture
stops calling it and goes back to a bare ``app.dependency_overrides``
assignment; the per-test teardown hook is then the only guard left.

pytest 9 forbids calling a fixture object directly, so each test reaches the
plain function behind the fixture decoration through ``__wrapped__`` and drives
it with a private MonkeyPatch. Undoing that MonkeyPatch runs the fixture's own
teardown inside the test.
"""

from collections.abc import Callable
from typing import cast
from unittest.mock import AsyncMock

import pytest

from syntara.api.main import app
from syntara.authz.dependencies import get_authz_evaluator
from tests.integration.api.conftest import _mock_evaluator
from tests.integration.conftest import _mock_evaluator_allow_all
from tests.integration.helpers.authz import install_authz_evaluator_mock


def _drive_fixture(fixture: object, monkeypatch: pytest.MonkeyPatch) -> None:
    """Invoke the plain function behind a pytest fixture decoration."""
    raw = getattr(fixture, "__wrapped__", None)
    assert raw is not None, f"{fixture!r} does not expose its wrapped function"
    cast("Callable[[pytest.MonkeyPatch], None]", raw)(monkeypatch)


def _assert_override_removed_after_undo(drive: Callable[[pytest.MonkeyPatch], None], failure: str) -> None:
    """Drive a fixture with a private MonkeyPatch and assert its entry is popped."""
    saved_overrides = dict(app.dependency_overrides)
    # Clear first: the autouse fixture already set this key for THIS test, and
    # setitem-based teardown restores the pre-setitem value rather than deleting,
    # so the entry must be absent before the drive for undo to remove it.
    app.dependency_overrides.clear()
    monkeypatch = pytest.MonkeyPatch()
    try:
        drive(monkeypatch)
        # The override is keyed on the real function: the helper module imports
        # get_authz_evaluator at collection time, before any patch can replace the
        # definition module's attribute.
        assert get_authz_evaluator in app.dependency_overrides
        monkeypatch.undo()
        assert get_authz_evaluator not in app.dependency_overrides, failure
    finally:
        monkeypatch.undo()
        app.dependency_overrides.clear()
        app.dependency_overrides.update(saved_overrides)


def test_install_authz_evaluator_mock_pops_dependency_override_on_undo() -> None:
    """The installer's dependency_overrides entry must be removed at MonkeyPatch undo."""
    _assert_override_removed_after_undo(
        lambda monkeypatch: install_authz_evaluator_mock(monkeypatch, AsyncMock()),
        "install_authz_evaluator_mock left its dependency_overrides entry behind; only the "
        "other conftest overwriting the same key per test keeps this harmless",
    )


def test_api_conftest_mock_evaluator_pops_dependency_override_on_teardown() -> None:
    """_mock_evaluator in the api conftest must pop its override at fixture teardown."""
    _assert_override_removed_after_undo(
        lambda monkeypatch: _drive_fixture(_mock_evaluator, monkeypatch),
        "_mock_evaluator left its dependency_overrides entry behind; only the root conftest "
        "overwriting the same key per test keeps this harmless",
    )


def test_root_conftest_mock_evaluator_pops_dependency_override_on_teardown() -> None:
    """_mock_evaluator_allow_all must pop its override at fixture teardown."""
    _assert_override_removed_after_undo(
        lambda monkeypatch: _drive_fixture(_mock_evaluator_allow_all, monkeypatch),
        "_mock_evaluator_allow_all left its dependency_overrides entry behind; only the api "
        "conftest overwriting the same key per test keeps this harmless",
    )
