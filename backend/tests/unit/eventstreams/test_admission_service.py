"""Temporal-first scheduling with isolated normal Execution transactions."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from sqlalchemy.exc import OperationalError

from syntara.eventstreams.adapters.kafka_metadata import KafkaTimestampType
from syntara.eventstreams.core.deduplication import TemporalAcceptance, TerminalDelivery
from syntara.eventstreams.core.envelope import RawEvent
from syntara.eventstreams.core.handler import BlockedDelivery, EventLaunchError, ResolvedDelivery, SchedulingFailureCode
from syntara.eventstreams.core.preparation import AcceptedWorkflow, PreparedExecution
from syntara.eventstreams.core.processing import HeldRecord
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services import admission_service as module
from syntara.eventstreams.services.admission_service import EventAdmissionService
from syntara.eventstreams.services.record_processing_service import EventRecordProcessingService
from syntara.metrics import kafka_trigger as kafka_metrics
from syntara.metrics.recorder import MetricsRecorder
from syntara.metrics.types import MetricType
from tests.helpers.eventstream_sessions import session_factory
from tests.unit.eventstreams.test_execution_preparation_service import preparation_context
from tests.unit.eventstreams.test_record_processing_service import terminal


@pytest_asyncio.fixture
async def scheduling(monkeypatch):
    preparation = preparation_context(monkeypatch)
    prepared = await preparation.prepare()
    assert isinstance(prepared, PreparedExecution)
    accepted = AcceptedWorkflow.model_validate(
        {
            "identity": prepared.identity,
            "temporal_run_id": "accepted-run",
            "arguments": tuple(prepared.workflow_arguments()),
        },
        strict=True,
    )
    factory, sessions = session_factory()
    store = SimpleNamespace(
        lookup=AsyncMock(return_value=None), persist=AsyncMock(return_value=terminal(prepared.identity).terminal)
    )
    monkeypatch.setattr(module, "EventExecutionStore", lambda _session: store)
    launcher = SimpleNamespace(
        start=AsyncMock(return_value=accepted.acceptance),
        lookup=AsyncMock(side_effect=EventLaunchError(SchedulingFailureCode.TEMPORAL_NOT_FOUND)),
    )
    service = EventAdmissionService(factory, launcher)
    monkeypatch.setattr(service, "_reserve", AsyncMock(return_value=prepared.execution_id))
    return SimpleNamespace(
        prepared=prepared,
        accepted=accepted,
        sessions=sessions,
        store=store,
        launcher=launcher,
        service=service,
        preparation=preparation,
    )


async def test_start_precedes_execution_write_and_resolution_follows_commit(scheduling) -> None:
    context = scheduling

    async def start(_prepared: PreparedExecution) -> TemporalAcceptance:
        assert context.sessions == []
        context.store.persist.assert_not_awaited()
        assert isinstance(context.accepted.acceptance, TemporalAcceptance)
        return context.accepted.acceptance

    context.launcher.start.side_effect = start
    result = await context.service.schedule(context.prepared)
    assert isinstance(result, ResolvedDelivery)
    context.launcher.lookup.assert_not_awaited()
    assert len(context.sessions) == 1
    context.sessions[0].begin.return_value.__aexit__.assert_awaited_once_with(None, None, None)


async def test_record_worker_correlates_acceptance_before_persistence(scheduling, monkeypatch) -> None:
    """Run the processing/admission services together through the real metric hooks."""
    recorder = MetricsRecorder()
    recorder.set_kafka_observer(recorder.store.add, is_active=lambda: True)
    monkeypatch.setattr(kafka_metrics, "get_metrics_recorder", lambda: recorder)
    context = scheduling
    worker = EventRecordProcessingService(context.service._sessions, context.preparation.service, context.service)
    monkeypatch.setattr(worker, "admission_eligible", AsyncMock(return_value=True))
    received = datetime.now(UTC) - timedelta(milliseconds=10)
    metadata = context.preparation.envelope.source_metadata.model_copy(
        update={
            "received_at": received,
            "timestamp_ms": int(received.timestamp() * 1000) - 10,
            "timestamp_type": KafkaTimestampType.log_append_time,
        }
    )
    terminal_evidence = context.store.persist.return_value
    assert isinstance(terminal_evidence, TerminalDelivery)

    async def persist(*_args: object) -> TerminalDelivery:
        assert list(
            recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "record_to_acceptance"})
        )
        return terminal_evidence

    context.store.persist.side_effect = persist
    event = RawEvent(value=b'{"count":2}', source_metadata=metadata)
    event.record_metrics_receipt(received)
    result = await worker.process(
        context.preparation.snapshot,
        context.prepared.identity,
        event,
    )
    assert isinstance(result, ResolvedDelivery)
    records = list(
        recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "record_to_acceptance"})
    )
    assert len(records) == 1
    assert records[0].labels["execution_id"] == str(context.prepared.execution_id)
    phases = {
        record.labels["phase"] for record in recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_STAGE_DURATION})
    }
    assert {
        "decode",
        "execution_lookup",
        "preparation",
        "admission",
        "temporal_start",
        "execution_persistence",
    } <= phases
    assert "temporal_lookup" not in phases


def test_metrics_receipt_does_not_change_detached_start_arguments(scheduling) -> None:
    prepared = scheduling.prepared
    before = prepared.model_dump(mode="json")
    size = prepared.encoded_arguments_size()
    received = datetime.now(UTC)
    prepared.record_metrics_receipt(received)
    assert prepared.model_dump(mode="json") == before
    assert prepared.encoded_arguments_size() == size
    assert prepared.model_copy(deep=True).metrics_received_at == received
    assert "metrics_received_at" not in prepared.model_dump_json()


async def test_failed_start_does_not_write_execution(scheduling) -> None:
    context = scheduling
    context.launcher.start.side_effect = EventLaunchError(SchedulingFailureCode.TEMPORAL_UNAVAILABLE)
    result = await context.service.schedule(context.prepared)
    assert not isinstance(result, ResolvedDelivery)
    context.store.persist.assert_not_awaited()
    assert context.sessions == []


@pytest.mark.parametrize("accepted", [False, True])
async def test_capacity_denial_checks_for_an_accepted_run(scheduling, monkeypatch, *, accepted: bool) -> None:
    context = scheduling
    preparation = context.preparation
    preparation.capacity.side_effect = None
    preparation.capacity.return_value = 2
    processing = EventRecordProcessingService(lambda: preparation.session, preparation.service, context.service)
    monkeypatch.setattr(processing, "admission_eligible", AsyncMock(return_value=True))
    if accepted:
        context.launcher.lookup.side_effect = None
        context.launcher.lookup.return_value = context.accepted
    result = await processing.process(
        preparation.snapshot,
        context.prepared.identity,
        RawEvent(value=b'{"count":2}', source_metadata=preparation.envelope.source_metadata),
    )
    if accepted:
        assert isinstance(result, ResolvedDelivery)
        context.store.persist.assert_awaited_once()
    else:
        assert isinstance(result, HeldRecord)
        assert result.reason == "execution_capacity"
        context.store.persist.assert_not_awaited()
    context.launcher.lookup.assert_awaited_once_with(context.prepared.identity)
    context.launcher.start.assert_not_awaited()


async def test_lost_start_response_recovers_original_arguments(scheduling) -> None:
    context = scheduling
    context.launcher.start.side_effect = EventLaunchError(SchedulingFailureCode.TEMPORAL_UNAVAILABLE)
    context.launcher.lookup.side_effect = None
    context.launcher.lookup.return_value = context.accepted
    assert isinstance(await context.service.schedule(context.prepared), ResolvedDelivery)
    saved = context.store.persist.call_args.args[0]
    assert saved.workflow_arguments() == context.prepared.workflow_arguments()
    context.launcher.start.assert_awaited_once()


async def test_existing_execution_needs_no_temporal_call(scheduling) -> None:
    context = scheduling
    context.store.lookup.return_value = terminal(context.prepared.identity).terminal
    assert isinstance(await context.service.lookup_execution(context.prepared.identity), ResolvedDelivery)
    context.launcher.lookup.assert_not_awaited()
    context.launcher.start.assert_not_awaited()


@pytest.mark.parametrize("existing_execution", [False, True])
async def test_republished_schema_resolves_original_execution_or_repairs_accepted_run(
    scheduling, *, existing_execution
) -> None:
    context = scheduling
    revised = SubscriptionSnapshot.model_validate(
        {
            **context.preparation.snapshot.model_dump(mode="json"),
            "configuration_revision": context.preparation.snapshot.configuration_revision + 1,
            "input_schema": {"$schema": "http://json-schema.org/draft-07/schema#", "required": ["new_field"]},
        }
    )
    if existing_execution:
        context.store.lookup.return_value = terminal(context.prepared.identity).terminal
    else:
        context.launcher.lookup.side_effect = None
        context.launcher.lookup.return_value = context.accepted
    service = EventRecordProcessingService(context.service._sessions, context.preparation.service, context.service)
    record = RawEvent(value=b'{"count":2}', source_metadata=context.preparation.envelope.source_metadata)
    result = await service.process(revised, context.prepared.identity, record)
    assert isinstance(result, ResolvedDelivery)
    context.store.lookup.assert_awaited_once_with(context.prepared.identity)
    context.launcher.start.assert_not_awaited()
    if existing_execution:
        context.launcher.lookup.assert_not_awaited()
        context.store.persist.assert_not_awaited()
    else:
        context.launcher.lookup.assert_awaited_once_with(context.prepared.identity)
        saved = context.store.persist.call_args.args[0]
        assert saved.workflow_arguments() == context.prepared.workflow_arguments()
        context.sessions[-1].begin.return_value.__aexit__.assert_awaited_once_with(None, None, None)


async def test_missing_execution_allows_direct_start_without_temporal_lookup(scheduling) -> None:
    assert await scheduling.service.lookup_execution(scheduling.prepared.identity) is None
    scheduling.launcher.lookup.assert_not_awaited()
    scheduling.launcher.start.assert_not_awaited()
    assert isinstance(await scheduling.service.schedule(scheduling.prepared), ResolvedDelivery)
    scheduling.launcher.lookup.assert_not_awaited()
    scheduling.launcher.start.assert_awaited_once_with(scheduling.prepared)


async def test_database_failure_retries_same_execution_without_restarting(scheduling) -> None:
    context = scheduling
    statement = "lost commit response"
    context.store.persist.side_effect = [
        OperationalError(statement, {}, RuntimeError("PRIVATE")),
        context.store.persist.return_value,
    ]
    assert isinstance(await context.service.schedule(context.prepared), ResolvedDelivery)
    assert len(context.sessions) == 2
    assert context.store.persist.call_args_list[0].args == context.store.persist.call_args_list[1].args
    context.launcher.start.assert_awaited_once()


async def test_repeated_database_failure_keeps_acceptance_unresolved(scheduling) -> None:
    context = scheduling
    statement = "database unavailable"
    context.store.persist.side_effect = OperationalError(statement, {}, RuntimeError("PRIVATE"))
    result = await context.service.schedule(context.prepared)
    assert isinstance(result, BlockedDelivery)
    assert result.error_code == SchedulingFailureCode.STORAGE_UNAVAILABLE
    context.launcher.start.assert_awaited_once()


@pytest.mark.parametrize("entrypoint", ["lookup", "persist", "persist_retry"])
async def test_invalid_evidence_type_blocks_recovery_or_confirmation(scheduling, entrypoint) -> None:
    context = scheduling
    message = "Invalid retained scheduling evidence"
    failure = TypeError(message)
    if entrypoint == "lookup":
        context.store.lookup.side_effect = failure
        result = await context.service.recover_accepted(context.prepared.identity)
        context.launcher.lookup.assert_not_awaited()
        context.launcher.start.assert_not_awaited()
    else:
        context.store.persist.side_effect = (
            [OperationalError(message, {}, RuntimeError(message)), failure]
            if entrypoint == "persist_retry"
            else failure
        )
        result = await context.service.schedule(context.prepared)
        context.launcher.start.assert_awaited_once()
    assert isinstance(result, BlockedDelivery)
    assert result.error_code == SchedulingFailureCode.EVIDENCE_MISMATCH
