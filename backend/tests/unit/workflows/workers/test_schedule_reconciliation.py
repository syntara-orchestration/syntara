"""Unit tests for the schedule reconciliation worker.

Tests the diff-based reconciliation callback that creates missing
Temporal Schedules, deletes orphans and re-routes builtin schedules that
are on the wrong task queue.
"""

import asyncio
from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any, ClassVar
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import Select
from temporalio.client import ScheduleActionStartWorkflow, ScheduleAlreadyRunningError, ScheduleState

import syntara.workflows.services.scheduled_trigger_service as scheduled_trigger_service_mod
from syntara.core.config.base import get_settings
from syntara.workflow_runtime.engines.temporal.schedule_parser import build_schedule_id
from syntara.workflow_runtime.workers.schedule_reconciliation import (
    _extract_expected_schedules,
    reconcile_scheduled_triggers,
)

_PATCH_SVC = "syntara.workflow_runtime.workers.schedule_reconciliation.ScheduledTriggerService"


def _make_triggers(
    scheduled_triggers: list[dict[str, Any]] | None = None,
    other_triggers: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Build a triggers array with optional scheduled triggers."""
    triggers: list[dict[str, Any]] = []
    for t in scheduled_triggers or []:
        triggers.append(
            {
                "id": t["id"],
                "type": "scheduled_trigger",
                "parameters": t.get("parameters", {"interval": "1h"}),
            }
        )
    triggers.extend(other_triggers or [])
    return triggers


def _session_ctx(rows: list[tuple[str, list[dict[str, Any]]]]) -> MagicMock:
    """Async session context manager that returns the given query rows."""
    mock_result = MagicMock()
    mock_result.all.return_value = rows

    mock_session = AsyncMock()
    mock_session.exec = AsyncMock(return_value=mock_result)

    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=mock_session)
    ctx.__aexit__ = AsyncMock(return_value=False)
    return ctx


def _make_session_factory(rows: list[tuple[str, list[dict[str, Any]]]]) -> MagicMock:
    """Create a mock session factory that returns the given (workflow_id, triggers) rows.

    ``async_sessionmaker()`` is a *sync* call that returns an async context
    manager, so we use ``MagicMock`` (not ``AsyncMock``) for the factory
    and attach ``__aenter__``/``__aexit__`` to its return value.
    """
    return MagicMock(return_value=_session_ctx(rows))


class TestExtractExpectedSchedules:
    """Tests for the _extract_expected_schedules helper."""

    def test_empty_rows(self) -> None:
        lookup = _extract_expected_schedules([])
        assert lookup == {}

    def test_extracts_scheduled_triggers(self) -> None:
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}, {"id": "t2"}])
        lookup = _extract_expected_schedules([(wf_id, triggers)])

        assert len(lookup) == 2
        assert f"orchestrator-sched-{wf_id}-t1" in lookup
        assert f"orchestrator-sched-{wf_id}-t2" in lookup

    def test_ignores_non_scheduled_triggers(self) -> None:
        wf_id = str(uuid4())
        triggers = [
            {"id": "m1", "type": "manual_trigger", "parameters": {}},
            {"id": "f1", "type": "form_trigger", "parameters": {}},
        ]
        lookup = _extract_expected_schedules([(wf_id, triggers)])
        assert lookup == {}

    def test_skips_triggers_without_id(self) -> None:
        wf_id = str(uuid4())
        triggers = [{"type": "scheduled_trigger", "parameters": {"interval": "1h"}}]
        lookup = _extract_expected_schedules([(wf_id, triggers)])
        assert lookup == {}


class TestReconcileScheduledTriggers:
    """Tests for the reconcile_scheduled_triggers callback."""

    @pytest.mark.asyncio
    async def test_steady_state_no_mutations(self) -> None:
        """When expected == actual, no creates or deletes happen."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        expected_schedule_id = f"orchestrator-sched-{wf_id}-t1"

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=MagicMock())
            mock_svc.list_all_schedules = AsyncMock(return_value={expected_schedule_id})
            mock_svc.create_schedule = AsyncMock()
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            mock_svc.create_schedule.assert_not_called()
            mock_svc_cls.delete_schedule.assert_not_called()

    @pytest.mark.asyncio
    async def test_creates_missing_schedules(self) -> None:
        """Missing schedules (expected - actual) should be created."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}, {"id": "t2"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=MagicMock())
            mock_svc.list_all_schedules = AsyncMock(return_value=set())
            mock_svc.create_schedule = AsyncMock(return_value="id")
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            assert mock_svc.create_schedule.call_count == 2

    @pytest.mark.asyncio
    async def test_deletes_orphan_schedules(self) -> None:
        """Orphan schedules (actual - expected) should be deleted."""
        session_factory = _make_session_factory([])
        orphan_id = "orchestrator-sched-dead-workflow-trigger_1"

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={orphan_id})
            mock_svc_cls.delete_schedule = AsyncMock(return_value=True)

            await reconcile_scheduled_triggers(session_factory)

            mock_svc_cls.delete_schedule.assert_called_once_with(mock_client, orphan_id)

    @pytest.mark.asyncio
    async def test_mixed_creates_and_deletes(self) -> None:
        """Should create missing and delete orphans in the same cycle."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        expected_id = f"orchestrator-sched-{wf_id}-t1"
        stale_id = f"orchestrator-sched-{wf_id}-old_trigger"
        orphan_id = "orchestrator-sched-dead-wf-orphan"

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={stale_id, orphan_id})
            mock_svc.create_schedule = AsyncMock(return_value=expected_id)
            mock_svc_cls.delete_schedule = AsyncMock(return_value=True)

            await reconcile_scheduled_triggers(session_factory)

            mock_svc.create_schedule.assert_called_once()
            call_args = mock_svc.create_schedule.call_args
            assert call_args[0][0] == wf_id
            assert call_args[0][1] == "t1"

            delete_calls = mock_svc_cls.delete_schedule.call_args_list
            deleted_ids = {call[0][1] for call in delete_calls}
            assert stale_id in deleted_ids
            assert orphan_id in deleted_ids

    @pytest.mark.asyncio
    async def test_temporal_unavailable_skips_gracefully(self) -> None:
        """When Temporal is unavailable, should log and return without error."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=None)

            await reconcile_scheduled_triggers(session_factory)

            mock_svc.get_client.assert_called_once()

    @pytest.mark.asyncio
    async def test_client_timeout_skips_without_waiting_on_hang(self) -> None:
        """A hung Temporal client must not stall the reconciliation cycle."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        async def _hang() -> MagicMock:
            await asyncio.Event().wait()
            return MagicMock()

        with (
            patch(_PATCH_SVC) as mock_svc_cls,
            patch(
                "syntara.workflow_runtime.workers.schedule_reconciliation._RECONCILE_TEMPORAL_TIMEOUT_SECONDS",
                0.05,
            ),
        ):
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = _hang
            mock_svc.list_all_schedules = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            mock_svc.list_all_schedules.assert_not_called()

    @pytest.mark.asyncio
    async def test_list_timeout_skips_without_waiting_on_hang(self) -> None:
        """A hung schedule list must not stall the reconciliation cycle."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        async def _hang_list(_client: MagicMock) -> set[str]:
            await asyncio.Event().wait()
            return set()

        with (
            patch(_PATCH_SVC) as mock_svc_cls,
            patch(
                "syntara.workflow_runtime.workers.schedule_reconciliation._RECONCILE_TEMPORAL_TIMEOUT_SECONDS",
                0.05,
            ),
        ):
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=MagicMock())
            mock_svc.list_all_schedules = _hang_list
            mock_svc.create_schedule = AsyncMock()
            mock_svc_cls.delete_schedule = AsyncMock()

            await asyncio.wait_for(reconcile_scheduled_triggers(session_factory), timeout=1.0)

            mock_svc.create_schedule.assert_not_called()
            mock_svc_cls.delete_schedule.assert_not_called()

    @pytest.mark.asyncio
    async def test_mutate_timeout_skips_without_waiting_on_hang(self) -> None:
        """A hung create/delete gather must not stall the reconciliation cycle."""
        session_factory = _make_session_factory([])
        orphan_id = "orchestrator-sched-dead-workflow-trigger_1"

        async def _hang_delete(_client: MagicMock, _schedule_id: str) -> bool:
            await asyncio.Event().wait()
            return True

        with (
            patch(_PATCH_SVC) as mock_svc_cls,
            patch(
                "syntara.workflow_runtime.workers.schedule_reconciliation._RECONCILE_TEMPORAL_TIMEOUT_SECONDS",
                0.05,
            ),
        ):
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={orphan_id})
            mock_svc_cls.delete_schedule = _hang_delete

            await asyncio.wait_for(reconcile_scheduled_triggers(session_factory), timeout=1.0)

    @pytest.mark.asyncio
    async def test_does_not_delete_schedule_republished_during_list(self) -> None:
        """Expected IDs are loaded after list so a republish during connect/list is kept."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}])
        expected_id = f"orchestrator-sched-{wf_id}-t1"
        order: list[str] = []

        async def _list(_client: MagicMock) -> set[str]:
            order.append("list")
            return {expected_id}

        def _factory() -> MagicMock:
            order.append("db")
            return _session_ctx([(wf_id, triggers)])

        session_factory = MagicMock(side_effect=_factory)

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = _list
            mock_svc.create_schedule = AsyncMock()
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            assert order == ["list", "db"]
            mock_svc_cls.delete_schedule.assert_not_called()
            mock_svc.create_schedule.assert_not_called()

    @pytest.mark.asyncio
    async def test_no_published_workflows_checks_orphans_only(self) -> None:
        """With no published workflows, should still clean up orphans."""
        session_factory = _make_session_factory([])
        orphan_id = "orchestrator-sched-old-wf-old-trigger"

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={orphan_id})
            mock_svc_cls.delete_schedule = AsyncMock(return_value=True)

            await reconcile_scheduled_triggers(session_factory)

            mock_svc_cls.delete_schedule.assert_called_once_with(mock_client, orphan_id)

    @pytest.mark.asyncio
    async def test_create_error_does_not_block_others(self) -> None:
        """A failure creating one schedule should not prevent others from being created."""
        wf_id = str(uuid4())
        triggers = _make_triggers(scheduled_triggers=[{"id": "t1"}, {"id": "t2"}])
        session_factory = _make_session_factory([(wf_id, triggers)])

        call_count = 0

        async def _create_side_effect(*args: str, **kwargs: str) -> str:
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                msg = "Temporal error"
                raise RuntimeError(msg)
            return "created"

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=MagicMock())
            mock_svc.list_all_schedules = AsyncMock(return_value=set())
            mock_svc.create_schedule = AsyncMock(side_effect=_create_side_effect)
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            assert mock_svc.create_schedule.call_count == 2

    @pytest.mark.asyncio
    async def test_delete_error_does_not_block_others(self) -> None:
        """A failure deleting one schedule should not prevent others from being deleted."""
        session_factory = _make_session_factory([])
        orphan_a = "orchestrator-sched-dead-wf-a"
        orphan_b = "orchestrator-sched-dead-wf-b"

        call_count = 0

        async def _delete_side_effect(_client: MagicMock, _schedule_id: str) -> bool:
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                msg = "Temporal error"
                raise RuntimeError(msg)
            return True

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_client = MagicMock()
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={orphan_a, orphan_b})
            mock_svc_cls.delete_schedule = AsyncMock(side_effect=_delete_side_effect)

            await reconcile_scheduled_triggers(session_factory)

            assert mock_svc_cls.delete_schedule.call_count == 2

    @pytest.mark.asyncio
    async def test_none_session_factory_returns_early(self) -> None:
        """Should return immediately if session_factory is None."""
        await reconcile_scheduled_triggers(None)


class TestGetScheduleReconciliationWorker:
    """Tests for the get_schedule_reconciliation_worker factory."""

    def test_creates_worker_with_correct_config(self) -> None:
        """Should create a PeriodicWorker with the expected name, interval, and coordinate flag."""
        from syntara.workflow_runtime.workers.schedule_reconciliation import (
            get_schedule_reconciliation_worker,
        )

        # Clear the lru_cache to ensure a fresh call
        get_schedule_reconciliation_worker.cache_clear()

        worker = get_schedule_reconciliation_worker()

        assert worker._name == "schedule-reconciliation"
        assert worker._interval_seconds == 60.0
        assert worker._coordinate is True
        assert worker._callback is reconcile_scheduled_triggers

        # Clean up cache for other tests
        get_schedule_reconciliation_worker.cache_clear()


class _FakeSelectResult:
    """Stand-in for SQLAlchemy's ``Result``, returning pre-built rows from ``.all()``."""

    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self._rows = rows

    def all(self) -> list[tuple[Any, ...]]:
        return self._rows


class _FakeExpectedSchedulesSession:
    """Answers the reconciliation loader's SELECT by the number of columns it actually asks for.

    Holds full ``(workflow_id, triggers, is_builtin)`` rows but returns only as
    many values per row as ``statement.selected_columns`` contains, so the same
    fixture row works whether the loader selects two columns (today) or three
    (after a fix adds ``Workflow.is_builtin`` to the query).
    """

    def __init__(self, full_rows: list[tuple[str, list[dict[str, Any]], bool]]) -> None:
        self._full_rows = full_rows

    async def exec(self, statement: Select[Any]) -> _FakeSelectResult:
        n_cols = len(statement.selected_columns)
        return _FakeSelectResult([row[:n_cols] for row in self._full_rows])

    async def __aenter__(self) -> "_FakeExpectedSchedulesSession":
        return self

    async def __aexit__(self, *exc_info: object) -> bool:
        return False


def _make_expected_schedules_session_factory(
    full_rows: list[tuple[str, list[dict[str, Any]], bool]],
) -> MagicMock:
    """Build a session factory whose session answers the SELECT via column count."""

    def _factory() -> _FakeExpectedSchedulesSession:
        return _FakeExpectedSchedulesSession(full_rows)

    return MagicMock(side_effect=_factory)


async def _empty_async_iter() -> AsyncIterator[Any]:
    """An async iterator that yields nothing, standing in for ``client.list_schedules()``."""
    for _ in ():
        yield _


class TestBuiltinScheduleRoutedToBackgroundQueue:
    """Reproduces builtin schedules being recreated on the regular task queue.

    The reconciliation loader must route a missing builtin workflow's schedule
    to the background task queue, the same way the publish path
    (``sync_scheduled_triggers``) already does. A non-builtin workflow's
    missing schedule is a control case and must stay on the regular queue.
    """

    @pytest.mark.asyncio
    async def test_reconciliation_routes_builtin_schedule_to_background_queue(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A missing builtin schedule is created on the background queue; a regular one is not."""
        settings = get_settings()
        builtin_wf_id = str(uuid4())
        regular_wf_id = str(uuid4())
        config = {"schedule_type": "cron", "cron": "0 9 * * *"}

        builtin_triggers = _make_triggers(scheduled_triggers=[{"id": "t_builtin", "parameters": config}])
        regular_triggers = _make_triggers(scheduled_triggers=[{"id": "t_regular", "parameters": config}])

        session_factory = _make_expected_schedules_session_factory(
            [
                (builtin_wf_id, builtin_triggers, True),
                (regular_wf_id, regular_triggers, False),
            ]
        )

        mock_client = MagicMock()
        mock_client.list_schedules = AsyncMock(return_value=_empty_async_iter())
        mock_client.create_schedule = AsyncMock()

        # Skip the search-attribute registration dance; only the Temporal
        # client is mocked, ScheduledTriggerService itself is not patched.
        monkeypatch.setattr(scheduled_trigger_service_mod, "_search_attr_available", False)

        with patch.object(
            scheduled_trigger_service_mod,
            "_get_shared_client",
            AsyncMock(return_value=mock_client),
        ):
            await reconcile_scheduled_triggers(session_factory)

        builtin_schedule_id = build_schedule_id(builtin_wf_id, "t_builtin")
        regular_schedule_id = build_schedule_id(regular_wf_id, "t_regular")

        calls_by_id = {call.args[0]: call.args[1] for call in mock_client.create_schedule.call_args_list}
        assert builtin_schedule_id in calls_by_id
        assert regular_schedule_id in calls_by_id

        assert calls_by_id[builtin_schedule_id].action.task_queue == settings.background_task_queue
        assert calls_by_id[regular_schedule_id].action.task_queue == settings.task_queue


def _described_on(task_queue: str, *, paused: bool = False, note: str | None = None) -> SimpleNamespace:
    """Stand-in for a schedule description whose action targets *task_queue*."""
    action = ScheduleActionStartWorkflow(
        "scheduled_workflow_launcher",
        args=[],
        id="scheduled-run",
        task_queue=task_queue,
    )
    state = ScheduleState(paused=paused, note=note)
    return SimpleNamespace(schedule=SimpleNamespace(action=action, state=state))


def _client_with_schedules(
    descriptions: dict[str, SimpleNamespace | BaseException],
) -> tuple[MagicMock, dict[str, MagicMock]]:
    """Build a Temporal client mock with one schedule handle per schedule ID.

    ``describe()`` returns the given description, or raises it when it is an
    exception. Returns the client and its handles keyed by schedule ID.
    """
    handles: dict[str, MagicMock] = {}
    for schedule_id, described in descriptions.items():
        handle = MagicMock()
        if isinstance(described, BaseException):
            handle.describe = AsyncMock(side_effect=described)
        else:
            handle.describe = AsyncMock(return_value=described)
        handle.update = AsyncMock()
        handles[schedule_id] = handle

    client = MagicMock()
    client.get_schedule_handle = MagicMock(side_effect=handles.__getitem__)
    return client, handles


async def _async_iter_schedules(schedule_ids: list[str]) -> AsyncIterator[SimpleNamespace]:
    """Stand-in for ``client.list_schedules()`` yielding one entry per schedule ID."""
    for schedule_id in schedule_ids:
        yield SimpleNamespace(id=schedule_id)


class TestExistingBuiltinScheduleRerouted:
    """An existing builtin schedule on the wrong task queue is moved to the background queue.

    A schedule that already exists is not "missing", so the create path never
    sees it. Reconciliation must describe existing builtin schedules and
    update the ones whose action targets another queue.
    """

    _CONFIG: ClassVar[dict[str, Any]] = {"schedule_type": "cron", "cron": "0 9 * * *"}

    def _row(self, workflow_id: str, node_id: str, *, is_builtin: bool) -> tuple[str, list[dict[str, Any]], bool]:
        triggers = _make_triggers(scheduled_triggers=[{"id": node_id, "parameters": self._CONFIG}])
        return (workflow_id, triggers, is_builtin)

    @pytest.mark.parametrize(
        ("paused", "note"),
        [
            pytest.param(False, None, id="running"),
            pytest.param(True, "paused to reduce load", id="paused-by-operator"),
        ],
    )
    @pytest.mark.asyncio
    async def test_builtin_schedule_on_regular_queue_is_updated_to_background_queue(
        self, monkeypatch: pytest.MonkeyPatch, *, paused: bool, note: str | None
    ) -> None:
        """The existing builtin schedule moves queue and keeps its state; the regular one is not touched."""
        settings = get_settings()
        assert settings.background_task_queue != settings.task_queue
        builtin_wf_id = str(uuid4())
        regular_wf_id = str(uuid4())
        session_factory = _make_expected_schedules_session_factory(
            [
                self._row(builtin_wf_id, "t_builtin", is_builtin=True),
                self._row(regular_wf_id, "t_regular", is_builtin=False),
            ]
        )
        builtin_schedule_id = build_schedule_id(builtin_wf_id, "t_builtin")
        regular_schedule_id = build_schedule_id(regular_wf_id, "t_regular")

        mock_client, handles = _client_with_schedules(
            {
                builtin_schedule_id: _described_on(settings.task_queue, paused=paused, note=note),
                regular_schedule_id: _described_on(settings.task_queue),
            }
        )
        mock_client.list_schedules = AsyncMock(
            return_value=_async_iter_schedules([builtin_schedule_id, regular_schedule_id])
        )
        # The schedule exists, so the service falls back from create to update.
        mock_client.create_schedule = AsyncMock(side_effect=ScheduleAlreadyRunningError())

        # Only the Temporal client is mocked; ScheduledTriggerService is not patched.
        monkeypatch.setattr(scheduled_trigger_service_mod, "_search_attr_available", False)

        with patch.object(
            scheduled_trigger_service_mod,
            "_get_shared_client",
            AsyncMock(return_value=mock_client),
        ):
            await reconcile_scheduled_triggers(session_factory)

        handles[regular_schedule_id].describe.assert_not_called()
        handles[regular_schedule_id].update.assert_not_called()

        handles[builtin_schedule_id].update.assert_awaited_once()
        updater = handles[builtin_schedule_id].update.call_args.args[0]
        updated = updater(MagicMock()).schedule
        assert updated.action.task_queue == settings.background_task_queue
        assert updated.state.paused is paused
        assert updated.state.note == note

    @pytest.mark.asyncio
    async def test_builtin_schedule_on_background_queue_is_left_alone(self) -> None:
        """A builtin schedule already on the background queue causes no write."""
        settings = get_settings()
        wf_id = str(uuid4())
        session_factory = _make_expected_schedules_session_factory([self._row(wf_id, "t1", is_builtin=True)])
        schedule_id = build_schedule_id(wf_id, "t1")
        mock_client, handles = _client_with_schedules({schedule_id: _described_on(settings.background_task_queue)})

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={schedule_id})
            mock_svc.create_schedule = AsyncMock()
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            handles[schedule_id].describe.assert_awaited_once()
            mock_svc.create_schedule.assert_not_called()
            mock_svc_cls.delete_schedule.assert_not_called()

    @pytest.mark.asyncio
    async def test_describe_error_does_not_block_other_schedules(self) -> None:
        """A builtin schedule that cannot be described is skipped; the other one is still re-routed."""
        settings = get_settings()
        broken_wf_id = str(uuid4())
        misrouted_wf_id = str(uuid4())
        session_factory = _make_expected_schedules_session_factory(
            [
                self._row(broken_wf_id, "t1", is_builtin=True),
                self._row(misrouted_wf_id, "t1", is_builtin=True),
            ]
        )
        broken_id = build_schedule_id(broken_wf_id, "t1")
        misrouted_id = build_schedule_id(misrouted_wf_id, "t1")
        misrouted_description = _described_on(settings.task_queue)
        mock_client, _handles = _client_with_schedules(
            {
                broken_id: RuntimeError("Temporal error"),
                misrouted_id: misrouted_description,
            }
        )

        with patch(_PATCH_SVC) as mock_svc_cls:
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={broken_id, misrouted_id})
            mock_svc.create_schedule = AsyncMock(return_value=misrouted_id)
            mock_svc_cls.delete_schedule = AsyncMock()

            await reconcile_scheduled_triggers(session_factory)

            mock_svc.create_schedule.assert_awaited_once_with(
                misrouted_wf_id,
                "t1",
                self._CONFIG,
                is_builtin=True,
                state=misrouted_description.schedule.state,
            )

    @pytest.mark.asyncio
    async def test_describe_timeout_skips_without_waiting_on_hang(self) -> None:
        """A hung describe must not stall the reconciliation cycle."""
        wf_id = str(uuid4())
        session_factory = _make_expected_schedules_session_factory([self._row(wf_id, "t1", is_builtin=True)])
        schedule_id = build_schedule_id(wf_id, "t1")

        async def _hang_describe() -> SimpleNamespace:
            await asyncio.Event().wait()
            return SimpleNamespace()

        mock_client = MagicMock()
        mock_client.get_schedule_handle.return_value.describe = _hang_describe

        with (
            patch(_PATCH_SVC) as mock_svc_cls,
            patch(
                "syntara.workflow_runtime.workers.schedule_reconciliation._RECONCILE_TEMPORAL_TIMEOUT_SECONDS",
                0.05,
            ),
        ):
            mock_svc = mock_svc_cls.return_value
            mock_svc.get_client = AsyncMock(return_value=mock_client)
            mock_svc.list_all_schedules = AsyncMock(return_value={schedule_id})
            mock_svc.create_schedule = AsyncMock()

            await asyncio.wait_for(reconcile_scheduled_triggers(session_factory), timeout=1.0)

            mock_svc.create_schedule.assert_not_called()
