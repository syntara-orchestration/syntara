"""Process composition, signals, and shared-client teardown."""

import asyncio
import signal
import subprocess
import sys
from contextlib import nullcontext
from textwrap import dedent
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from syntara.audit.outbox.worker import AuditOutboxWorker
from syntara.core.config.base import get_settings
from syntara.core.constants import EventWorkerDefaults
from syntara.core.lib.encryption import SecretEncryptor
from syntara.eventstreams import consumer_entrypoint as entrypoint
from syntara.eventstreams import consumer_lifecycle as lifecycle
from syntara.eventstreams.consumer_health import EventWorkerHealth, probe
from syntara.eventstreams.consumer_service import EventWorkerManager
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services.subscription_reader import EventSubscriptionReader
from syntara.eventstreams.services.worker_resources import EventWorkerResources
from syntara.workflow_runtime.engines.temporal.services import temporal_execution_service as temporal_module
from tests.helpers.eventstream_runtime import IsolatedSubscriptionRunner
from tests.helpers.eventstream_worker import IsolatedPlacementPool, IsolatedPlacementService
from tests.unit.eventstreams import test_consumer_service as consumer_tests
from tests.unit.eventstreams.test_connection_provider import connection_context
from tests.unit.eventstreams.test_consumer_service import eventually

manager_context = consumer_tests.manager_context


def test_process_exits_when_audit_export_would_block() -> None:
    code = dedent("""
        import asyncio
        import time
        from types import SimpleNamespace
        from unittest.mock import AsyncMock, MagicMock
        from syntara.audit import lifecycle
        from syntara.audit.outbox.worker import AuditOutboxWorker
        from syntara.eventstreams import consumer_entrypoint as entrypoint

        def blocked_export(*args):
            time.sleep(60)

        worker = AuditOutboxWorker(name="producer-only", interval_seconds=1, coordinate=False)
        exporter = MagicMock()
        exporter.export.side_effect = blocked_export
        worker._exporter = exporter
        worker._get_pending_outbox_count = AsyncMock(return_value=1)
        entrypoint.get_outbox_worker = lambda: worker
        lifecycle.get_outbox_worker = lambda: worker
        health = entrypoint.EventWorkerHealth(port=0)
        entrypoint.EventWorkerHealth = lambda: health
        entrypoint.start_loggers = lambda: None
        entrypoint.stop_loggers = lambda: None
        entrypoint.get_settings = lambda: SimpleNamespace(eventstream_enabled=True, event_drain_timeout_seconds=20)
        entrypoint.validate_encryption_key_at_startup = lambda: None
        entrypoint.get_encryption_key = lambda: SimpleNamespace(get_secret_value=lambda: "a" * 64)
        entrypoint.discover_and_register_all_handlers = lambda: None
        entrypoint._connect_temporal = AsyncMock(return_value=None)
        entrypoint.engine = SimpleNamespace(dispose=AsyncMock())
        asyncio.run(entrypoint.main())
        exporter.export.assert_not_called()
        worker._get_pending_outbox_count.assert_not_awaited()
        assert worker._task is None
    """)
    result = subprocess.run(  # noqa: S603 - fixed Python test code, no shell or user input
        [sys.executable, "-c", code], capture_output=True, text=True, timeout=15, check=False
    )
    assert result.returncode == 0, result.stderr


@pytest.fixture(autouse=True)
def audit_lifecycle(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """Isolate process-owned audit startup and draining from external services."""
    writer = MagicMock(spec=AuditOutboxWorker)
    audit = SimpleNamespace(register=MagicMock(), start=writer.start, stop=writer.drain_writes)
    monkeypatch.setattr(entrypoint, "discover_and_register_all_handlers", audit.register)
    monkeypatch.setattr(entrypoint, "get_outbox_worker", lambda: writer)
    return audit


@pytest.fixture(autouse=True)
def use_ephemeral_health_port(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(entrypoint, "EventWorkerHealth", lambda: EventWorkerHealth(port=0))


@pytest.fixture(autouse=True)
def isolate_kafka_observation_writer(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the entrypoint tests independent of Redis-backed metrics."""
    monkeypatch.setattr(entrypoint, "kafka_observation_writer", nullcontext)


@pytest.mark.parametrize(
    ("grace", "drain", "valid"),
    [
        (None, 20, True),
        (60, 20, True),
        (27, 20, True),
        (26, 20, False),
        (20, 20, False),
        (0, 20, False),
        (-1, 20, False),
        (42, 35, True),
        (41, 35, False),
    ],
)
def test_termination_grace_includes_actual_drain_and_cleanup(grace, drain, valid):
    if valid:
        entrypoint._validate_termination_grace(grace, drain)
    else:
        with pytest.raises(ValueError, match="Termination grace") as error:
            entrypoint._validate_termination_grace(grace, drain)
        assert f"grace ({grace}s)" in str(error.value)
        assert f"drain deadline ({drain:g}s)" in str(error.value)
        assert f"cleanup allowance ({EventWorkerDefaults.SHUTDOWN_CLEANUP_ALLOWANCE_SECONDS}s)" in str(error.value)


@pytest.mark.parametrize("grace", [None, 60, 90])
def test_launcher_accepts_deployment_grace_argument(monkeypatch, grace):
    arguments = ["consumer_entrypoint"]
    if grace is not None:
        arguments += ["--termination-grace-period-seconds", str(grace)]
    monkeypatch.setattr(sys, "argv", arguments)
    assert entrypoint._arguments().termination_grace_period_seconds == grace


async def test_unsafe_termination_grace_fails_before_external_startup(monkeypatch, audit_lifecycle):
    settings = get_settings().model_copy(update={"eventstream_enabled": True, "event_drain_timeout_seconds": 35})
    connect, dispose = AsyncMock(), AsyncMock()
    monkeypatch.setattr(entrypoint, "get_settings", lambda: settings)
    monkeypatch.setattr(entrypoint, "create_temporal_execution_service", connect)
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=dispose))
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "stop_loggers", MagicMock())
    with pytest.raises(ValueError, match="Termination grace"):
        await entrypoint.main(termination_grace_seconds=41)
    connect.assert_not_awaited()
    dispose.assert_awaited_once()
    audit_lifecycle.register.assert_not_called()


async def test_composition_shares_one_client_factory_and_resource_limits(monkeypatch):
    sessions, client = MagicMock(), MagicMock()
    service = temporal_module.TemporalExecutionService(client, "user", background_task_queue="builtin")
    resources = EventWorkerResources()
    shutdown = asyncio.Event()
    captured = []
    snapshot = connection_context().snapshot
    placement = IsolatedPlacementService(IsolatedPlacementPool(snapshot.deployment_id))
    create_placement = AsyncMock(return_value=placement)
    redis = MagicMock()
    redis.disconnect = AsyncMock()
    health = EventWorkerHealth(port=0)

    async def run(manager, shared, hints, **kwargs: object) -> None:
        captured.append(True)
        assert shared is resources
        assert kwargs["shutdown_event"] is shutdown
        assert kwargs["on_shutdown"] == health.close_readiness
        assert manager._reader._session_factory is sessions
        assert manager._factory._session_factory is sessions
        assert manager._factory._resources is shared
        assert manager._factory._admission._launcher._client is client
        assert manager._factory._preparation._resources is shared
        assert manager._connection_revision == manager._factory.connection_revision
        assert hints._request == manager.request_reconcile
        assert hints._client is redis
        assert manager._placement is placement
        assert manager._factory._owner == str(placement.worker.worker_id)
        assert manager._gate is shared.gate
        assert not health._closing
        assert health._ready() == manager.ready

    monkeypatch.setattr(entrypoint, "AsyncSessionLocal", sessions)
    monkeypatch.setattr(entrypoint, "run_event_worker", run)
    monkeypatch.setattr(entrypoint.SubscriptionPlacementService, "create", create_placement)
    monkeypatch.setattr(entrypoint, "EventWorkerRedisClient", lambda: redis)
    await entrypoint._run_connected(service, SecretEncryptor(b"a" * 32), resources, shutdown, health)
    assert captured == [True]
    sessions.assert_not_called()
    create_placement.assert_awaited_once_with(sessions)
    redis.disconnect.assert_awaited_once()
    assert health._closing


async def test_disabled_process_opens_no_temporal_client(monkeypatch):
    connect = AsyncMock()
    dispose = AsyncMock()
    monkeypatch.setattr(entrypoint, "get_settings", lambda: SimpleNamespace(eventstream_enabled=False))
    monkeypatch.setattr(entrypoint, "create_temporal_execution_service", connect)
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=dispose))
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "stop_loggers", MagicMock())
    await entrypoint.main()
    connect.assert_not_awaited()
    dispose.assert_awaited_once()


async def test_shutdown_cancels_pending_shared_client_connection(monkeypatch):
    entered, cancelled = asyncio.Event(), asyncio.Event()

    async def connect(**_kwargs: object) -> None:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    monkeypatch.setattr(entrypoint, "create_temporal_execution_service", connect)
    shutdown = asyncio.Event()
    task = asyncio.create_task(entrypoint._connect_temporal(shutdown))
    await entered.wait()
    shutdown.set()
    assert await task is None
    assert cancelled.is_set()


async def test_main_uses_existing_signed_tls_client_and_disposes_database_after_drain(monkeypatch, audit_lifecycle):
    settings = get_settings().model_copy(update={"eventstream_enabled": True})
    monkeypatch.setattr(entrypoint, "get_settings", lambda: settings)
    monkeypatch.setattr(entrypoint, "validate_encryption_key_at_startup", MagicMock())
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    stop_logs = MagicMock()
    monkeypatch.setattr(entrypoint, "stop_loggers", stop_logs)
    client = MagicMock()
    connect = AsyncMock(return_value=client)
    tls = object()
    monkeypatch.setattr(temporal_module.Client, "connect", connect)
    monkeypatch.setattr(temporal_module, "build_temporal_tls_config", lambda: tls)
    trace = []

    async def run(service, _encryptor, _resources, _shutdown, health) -> None:
        assert service.temporal_client is client
        assert health._server is not None
        trace.append("drained")

    async def dispose() -> None:
        trace.append("database_closed")

    async def stop_audit(*, timeout_seconds: float) -> None:
        assert timeout_seconds == EventWorkerDefaults.HINT_TIMEOUT_SECONDS
        trace.append("audit_closed")

    audit_lifecycle.stop.side_effect = stop_audit
    monkeypatch.setattr(entrypoint, "_run_connected", run)
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=AsyncMock(side_effect=dispose)))
    await entrypoint.main()
    connect.assert_awaited_once()
    assert connect.call_args.kwargs["tls"] is tls
    assert connect.call_args.kwargs["retry_config"].max_retries == 1
    assert len(connect.call_args.kwargs["interceptors"]) == 1
    assert type(connect.call_args.kwargs["interceptors"][0]).__name__ == "WorkflowAuthClientInterceptor"
    assert trace == ["drained", "audit_closed", "database_closed"]
    audit_lifecycle.register.assert_called_once()
    audit_lifecycle.start.assert_not_called()
    audit_lifecycle.stop.assert_awaited_once_with(timeout_seconds=EventWorkerDefaults.HINT_TIMEOUT_SECONDS)
    stop_logs.assert_called_once()


async def test_audit_start_failure_does_not_prevent_consumption(monkeypatch, audit_lifecycle):
    settings = get_settings().model_copy(update={"eventstream_enabled": True})
    monkeypatch.setattr(entrypoint, "get_settings", lambda: settings)
    monkeypatch.setattr(entrypoint, "validate_encryption_key_at_startup", MagicMock())
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "stop_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "_connect_temporal", AsyncMock(return_value=MagicMock()))
    run = AsyncMock()
    monkeypatch.setattr(entrypoint, "_run_connected", run)
    dispose = AsyncMock()
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=dispose))
    audit_lifecycle.register.side_effect = RuntimeError("audit unavailable")

    await entrypoint.main()

    run.assert_awaited_once()
    audit_lifecycle.stop.assert_awaited_once()
    dispose.assert_awaited_once()


@pytest.mark.parametrize("audit_failure", ["stalled_drain", "shutdown_error"])
async def test_audit_shutdown_cannot_prevent_database_and_logger_cleanup(monkeypatch, audit_failure):
    settings = get_settings().model_copy(update={"eventstream_enabled": True})
    monkeypatch.setattr(entrypoint, "get_settings", lambda: settings)
    monkeypatch.setattr(entrypoint, "validate_encryption_key_at_startup", MagicMock())
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    stop_logs = MagicMock()
    monkeypatch.setattr(entrypoint, "stop_loggers", stop_logs)
    monkeypatch.setattr(entrypoint, "_connect_temporal", AsyncMock(return_value=MagicMock()))
    monkeypatch.setattr(entrypoint, "_run_connected", AsyncMock())
    dispose = AsyncMock()
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=dispose))
    monkeypatch.setattr(EventWorkerDefaults, "HINT_TIMEOUT_SECONDS", 0.02)
    cancelled = asyncio.Event()

    async def stalled_drain() -> None:
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    worker = AuditOutboxWorker(name="consumer-audit-shutdown", interval_seconds=1, coordinate=False)
    insert = asyncio.create_task(stalled_drain())
    worker._pending.add(insert)
    await asyncio.sleep(0)
    monkeypatch.setattr(entrypoint, "get_outbox_worker", lambda: worker)
    if audit_failure == "shutdown_error":
        monkeypatch.setattr(worker, "drain_writes", AsyncMock(side_effect=OSError("audit unavailable")))

    async with asyncio.timeout(1):
        await entrypoint.main()

    dispose.assert_awaited_once()
    stop_logs.assert_called_once()
    if audit_failure == "stalled_drain":
        assert cancelled.is_set()
    else:
        insert.cancel()
        await asyncio.gather(insert, return_exceptions=True)


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
async def test_signal_stops_new_placements_and_drains_consumers(monkeypatch, sig):
    snapshot = connection_context().snapshot
    reader = AsyncMock(spec=EventSubscriptionReader)
    reader.read.return_value = [snapshot]
    release = asyncio.Event()
    runner = IsolatedSubscriptionRunner(snapshot, [])
    runner.start_release = release
    resources = EventWorkerResources()
    placement = IsolatedPlacementService(IsolatedPlacementPool(snapshot.deployment_id, [snapshot.subscription_id]))
    manager = EventWorkerManager(reader, AsyncMock(return_value=runner), placement, resources)
    hints = SimpleNamespace(start=MagicMock(), stop=AsyncMock())
    handlers = {}
    loop = asyncio.get_running_loop()
    monkeypatch.setattr(
        loop, "add_signal_handler", lambda signal_number, callback: handlers.update({signal_number: callback})
    )
    remove = MagicMock()
    monkeypatch.setattr(loop, "remove_signal_handler", remove)
    task = asyncio.create_task(lifecycle.run_event_worker(manager, resources, hints))
    try:
        await runner.start_entered.wait()
        assert manager.ready
        assert not runner.started
        handlers[sig]()
        assert not resources.accepting
        assert not manager.ready
        manager.request_reconcile()
        async with asyncio.timeout(2):
            await task
        assert runner.stopped
        hints.stop.assert_awaited_once()
        assert remove.call_count == 2
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_membership_failure_is_monitored_and_closes_process_admission(manager_context, monkeypatch):
    context = manager_context
    context.manager._membership._settings = context.manager._membership._settings.model_copy(
        update={"event_worker_liveness_seconds": 0.02, "event_worker_heartbeat_interval_seconds": 10}
    )
    hints = SimpleNamespace(start=MagicMock(), stop=AsyncMock())
    async with asyncio.timeout(2):
        with pytest.raises(RuntimeError, match="membership deadline"):
            await lifecycle.run_event_worker(context.manager, context.resources, hints)
    assert not context.resources.accepting
    assert not context.manager.ready
    assert context.manager.membership_task.done()
    hints.stop.assert_awaited_once()


@pytest.fixture
async def entrypoint_context(monkeypatch):
    handlers = {}
    registrations = []

    def register(signal_number, callback) -> None:
        registrations.append(signal_number)
        handlers[signal_number] = callback

    loop = asyncio.get_running_loop()
    monkeypatch.setattr(loop, "add_signal_handler", register)
    monkeypatch.setattr(loop, "remove_signal_handler", MagicMock())

    reader = AsyncMock(spec=EventSubscriptionReader)
    snapshot = connection_context().snapshot
    placement = IsolatedPlacementService(IsolatedPlacementPool(snapshot.deployment_id))
    resources = EventWorkerResources()
    hints = SimpleNamespace(start=MagicMock(), stop=AsyncMock())
    redis = SimpleNamespace(disconnect=AsyncMock())
    health = EventWorkerHealth(port=0)
    service = temporal_module.TemporalExecutionService(MagicMock(), "user", background_task_queue="builtin")
    settings = get_settings().model_copy(update={"eventstream_enabled": True})
    dispose = AsyncMock()
    monkeypatch.setattr(entrypoint, "get_settings", lambda: settings)
    monkeypatch.setattr(entrypoint, "validate_encryption_key_at_startup", MagicMock())
    monkeypatch.setattr(entrypoint, "start_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "stop_loggers", MagicMock())
    monkeypatch.setattr(entrypoint, "EventWorkerHealth", lambda: health)
    monkeypatch.setattr(entrypoint, "EventWorkerResources", lambda: resources)
    monkeypatch.setattr(entrypoint, "create_temporal_execution_service", AsyncMock(return_value=service))
    monkeypatch.setattr(entrypoint.SubscriptionPlacementService, "create", AsyncMock(return_value=placement))
    monkeypatch.setattr(entrypoint, "EventSubscriptionReader", MagicMock(return_value=reader))
    monkeypatch.setattr(entrypoint, "EventWorkerRedisClient", lambda: redis)
    monkeypatch.setattr(entrypoint, "SubscriptionHintListener", MagicMock(return_value=hints))
    monkeypatch.setattr(entrypoint, "engine", SimpleNamespace(dispose=dispose))
    return SimpleNamespace(
        health=health,
        reader=reader,
        resources=resources,
        hints=hints,
        redis=redis,
        dispose=dispose,
        handlers=handlers,
        registrations=registrations,
    )


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
async def test_entrypoint_closes_probe_readiness_before_signal_drain(entrypoint_context, monkeypatch, sig):
    context = entrypoint_context
    health = context.health
    entered, release = asyncio.Event(), asyncio.Event()
    draining, finish_drain = asyncio.Event(), asyncio.Event()

    async def read() -> list[SubscriptionSnapshot]:
        entered.set()
        await release.wait()
        return []

    context.reader.read.side_effect = read
    stop = EventWorkerManager.stop

    async def stop_during_drain(manager, *, deadline=None) -> None:
        draining.set()
        try:
            assert health._closing
            assert not manager.ready
            assert not context.resources.accepting
            await finish_drain.wait()
        finally:
            await stop(manager, deadline=deadline)

    monkeypatch.setattr(EventWorkerManager, "stop", stop_during_drain)
    task = asyncio.create_task(entrypoint.main())
    try:
        async with asyncio.timeout(2):
            await entered.wait()
            assert context.registrations.count(sig) == 2
            assert await asyncio.to_thread(probe, "live", port=health.port)
            assert not await asyncio.to_thread(probe, "ready", port=health.port)
            release.set()
            await eventually(health._ready)
            assert await asyncio.to_thread(probe, "ready", port=health.port)
            context.handlers[sig]()
            assert health._closing
            await draining.wait()
            assert not await asyncio.to_thread(probe, "ready", port=health.port)
            assert await asyncio.to_thread(probe, "live", port=health.port)
            health.set_readiness(lambda: True)
            assert not await asyncio.to_thread(probe, "ready", port=health.port)
            context.redis.disconnect.assert_not_awaited()
            context.dispose.assert_not_awaited()
    finally:
        release.set()
        finish_drain.set()
        if not task.done() and sig in context.handlers:
            context.handlers[sig]()
        async with asyncio.timeout(2):
            await task
    context.hints.stop.assert_awaited_once()
    context.redis.disconnect.assert_awaited_once()
    context.dispose.assert_awaited_once()


async def test_lifecycle_deadline_settles_drain_children_before_hints_close(manager_context, monkeypatch):
    context = manager_context
    await context.manager.start()
    await eventually(lambda: bool(context.runners) and context.runners[0].started)
    key = context.snapshot.subscription_id
    supervisor = context.manager._supervisors[key]
    stop = supervisor.stop
    entered, cancelled = asyncio.Event(), asyncio.Event()
    trace = []

    async def blocked_stop() -> None:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            assert not context.manager.membership_task.done()
            trace.append("drain_cancelled")
            cancelled.set()

    async def close_hints() -> None:
        assert not context.manager._drain_tasks
        assert context.manager.membership_task.done()
        assert ("release", key) not in context.pool.trace
        trace.append("hints_closed")

    monkeypatch.setattr(supervisor, "stop", blocked_stop)
    settings = get_settings().model_copy(update={"event_drain_timeout_seconds": 0.02})
    monkeypatch.setattr(lifecycle, "get_settings", lambda: settings)
    monkeypatch.setattr(EventWorkerDefaults, "HINT_TIMEOUT_SECONDS", 0.02)
    hints = SimpleNamespace(start=MagicMock(), stop=AsyncMock(side_effect=close_hints))
    shutdown = asyncio.Event()
    process = asyncio.create_task(
        lifecycle.run_event_worker(context.manager, context.resources, hints, shutdown_event=shutdown)
    )
    try:
        await eventually(lambda: hints.start.called)
        shutdown.set()
        await entered.wait()
        await cancelled.wait()
        await process
        assert trace == ["drain_cancelled", "hints_closed"]
        assert context.pool.leases[key].owner == context.placement.worker
        assert not context.resources.accepting
    finally:
        shutdown.set()
        await process
        await stop()
