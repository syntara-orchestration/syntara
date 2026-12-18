"""Matching-only Execution lookup and retained handoff retries."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.eventstreams.audit.record_rejection import EventRecordRejectedEvent
from syntara.eventstreams.core import serialization
from syntara.eventstreams.core.deduplication import DeliveryIdentity, DeliveryState, TerminalDelivery
from syntara.eventstreams.core.envelope import RawEvent
from syntara.eventstreams.core.handler import ResolvedDelivery, RetryDelivery, SchedulingFailureCode
from syntara.eventstreams.core.preparation import PreparedExecution
from syntara.eventstreams.core.processing import HeldRecord, InspectedRecord, RecordProcessingGate, SkippedRecord
from syntara.eventstreams.core.results import EventDecodeFailure, EventFailureCode
from syntara.eventstreams.core.serialization import EventDecodeSuccess
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services import record_processing_service
from syntara.eventstreams.services.admission_service import EventAdmissionService
from syntara.eventstreams.services.record_processing_service import EventRecordProcessingService
from syntara.workflow_core.validation import validate_event_payload_schema
from tests.unit.eventstreams.test_execution_preparation_service import PreparationContext, preparation_context


@pytest.fixture(autouse=True)
def audit_dispatch(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    """Keep platform audit delivery outside isolated processing tests."""
    dispatch = MagicMock()
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", dispatch)
    return dispatch


def terminal(identity: DeliveryIdentity) -> ResolvedDelivery:
    """Build normal Execution confirmation without a delivery row."""
    now = datetime.now(UTC)
    return ResolvedDelivery(
        terminal=TerminalDelivery(
            identity=identity,
            state=DeliveryState.SCHEDULED,
            resolved_at=now,
            execution_id=identity.execution_id,
            temporal_run_id="accepted-run",
            execution_confirmed_at=now,
        )
    )


def processing_context(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[PreparationContext, EventRecordProcessingService, MagicMock, RawEvent]:
    """Build typed processing services with isolated preparation and admission ports."""
    context = preparation_context(monkeypatch)
    admission = MagicMock(spec=EventAdmissionService)
    admission.lookup_execution.return_value = None
    admission.recover_accepted.return_value = None
    admission.schedule.return_value = terminal(context.identity)
    service = EventRecordProcessingService(lambda: context.session, context.service, admission)
    monkeypatch.setattr(
        record_processing_service,
        "lock_source_lifecycle",
        AsyncMock(return_value=(context.subscription, context.source)),
    )
    event = RawEvent(value=b'{"count":2}', source_metadata=context.envelope.source_metadata)
    return context, service, admission, event


@pytest.mark.parametrize("entrypoint", ["process", "inspection", "content_failure"])
@pytest.mark.parametrize("value", [b'{"count":2}', b"invalid", None], ids=["valid", "invalid", "tombstone"])
async def test_existing_execution_bypasses_new_admission(monkeypatch, entrypoint, value) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    event = event.model_copy(update={"value": value})
    admission.recover_accepted.return_value = terminal(context.identity)
    admission.lookup_execution.return_value = terminal(context.identity)
    forbidden = AsyncMock(side_effect=AssertionError("Accepted work must not use current admission"))
    monkeypatch.setattr(service, "admission_eligible", forbidden)
    result: ResolvedDelivery | HeldRecord | InspectedRecord | SkippedRecord
    if entrypoint == "process":
        result = await service.process(context.snapshot, context.identity, event)
    elif entrypoint == "inspection":
        result = await service.inspect_only(context.snapshot, context.identity, event)
    else:
        result = await service.hold_content_failure(
            context.snapshot, context.identity, EventDecodeFailure(code=EventFailureCode.value_too_large)
        )
    assert isinstance(result, ResolvedDelivery)
    if entrypoint == "process" and value == b'{"count":2}':
        admission.lookup_execution.assert_awaited_once_with(context.identity)
        admission.recover_accepted.assert_not_awaited()
    else:
        admission.recover_accepted.assert_awaited_once_with(context.identity)
        admission.lookup_execution.assert_not_awaited()
    forbidden.assert_not_awaited()
    admission.schedule.assert_not_awaited()
    context.session.add.assert_not_called()


async def test_valid_message_prepares_in_memory_then_schedules(monkeypatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, ResolvedDelivery)
    prepared = admission.schedule.call_args.args[0]
    assert isinstance(prepared, PreparedExecution)
    assert prepared.input_data["payload"] == {"count": 2}
    admission.lookup_execution.assert_awaited_once_with(context.identity)
    admission.recover_accepted.assert_not_awaited()
    context.session.add.assert_not_called()


async def test_published_payload_schema_is_checked_once_across_records(monkeypatch: pytest.MonkeyPatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    check_schema = Mock(wraps=validate_event_payload_schema)
    monkeypatch.setattr(serialization, "validate_event_payload_schema", check_schema)
    context.subscription.input_schema = {"type": "object", "required": ["count"]}
    snapshot = SubscriptionSnapshot.from_models(context.subscription, context.source, prepare_processing=False)
    snapshot = snapshot.for_processing()

    assert isinstance(await service.process(snapshot, context.identity, event), ResolvedDelivery)
    result = await service.process(snapshot, context.identity, event.model_copy(update={"value": b"{}"}))

    assert isinstance(result, SkippedRecord)
    assert result.error_code == EventFailureCode.schema_mismatch
    admission.schedule.assert_awaited_once()
    check_schema.assert_called_once()


async def test_invalid_message_is_audited_and_skipped_without_execution(monkeypatch, audit_dispatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    result = await service.process(context.snapshot, context.identity, event.model_copy(update={"value": b"invalid"}))
    assert isinstance(result, SkippedRecord)
    assert result.outcome == "invalid_content"
    assert result.error_code == EventFailureCode.invalid_json
    audit_dispatch.assert_called_once()
    rejected = audit_dispatch.call_args.args[0]
    assert isinstance(rejected, EventRecordRejectedEvent)
    assert rejected.identity == context.identity
    assert rejected.configuration_revision == context.snapshot.configuration_revision
    assert rejected.error_code == EventFailureCode.invalid_json
    admission.recover_accepted.assert_awaited_once_with(context.identity)
    admission.lookup_execution.assert_not_awaited()
    admission.schedule.assert_not_awaited()
    context.session.add.assert_not_called()


async def test_filter_match_precedes_execution_lookup_and_new_admission(monkeypatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    order = []
    evaluate = service.evaluate_filter

    def filtering(
        snapshot: SubscriptionSnapshot, identity: DeliveryIdentity, event: RawEvent
    ) -> EventDecodeSuccess | EventDecodeFailure | SkippedRecord:
        order.append("filter")
        return evaluate(snapshot, identity, event)

    async def lookup(_identity: DeliveryIdentity) -> None:
        order.append("execution")

    async def eligible(_snapshot: SubscriptionSnapshot) -> bool:
        order.append("admission")
        return True

    async def schedule(_prepared: PreparedExecution) -> ResolvedDelivery:
        order.append("start")
        return terminal(context.identity)

    monkeypatch.setattr(service, "evaluate_filter", filtering)
    monkeypatch.setattr(service, "admission_eligible", eligible)
    admission.lookup_execution.side_effect = lookup
    admission.schedule.side_effect = schedule
    assert isinstance(await service.process(context.snapshot, context.identity, event), ResolvedDelivery)
    assert order == ["filter", "execution", "admission", "start"]
    admission.recover_accepted.assert_not_awaited()


@pytest.mark.parametrize("recover_accepted", [False, True])
async def test_attempted_handoff_retains_original_arguments_on_retry(monkeypatch, *, recover_accepted) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    admission.schedule.side_effect = [
        RetryDelivery(
            error_code=SchedulingFailureCode.TEMPORAL_UNAVAILABLE,
            next_attempt_at=datetime.now(UTC),
            circuit_open=False,
        ),
        terminal(context.identity),
    ]
    first = await service.process(context.snapshot, context.identity, event)
    assert isinstance(first, HeldRecord)
    assert first.handoff is not None
    arguments = first.handoff.workflow_arguments()
    monkeypatch.setattr(
        service._preparation,
        "prepare_delivery",
        AsyncMock(side_effect=AssertionError("Must reuse attempted arguments")),
    )
    if recover_accepted:
        admission.recover_accepted.return_value = terminal(context.identity)
    revised = SubscriptionSnapshot.model_validate(
        {
            **context.snapshot.model_dump(mode="json"),
            "configuration_revision": context.snapshot.configuration_revision + 1,
            "filter": {"expression": "false"},
        }
    )
    result = await service.process(
        revised,
        context.identity,
        event,
        handoff=first.handoff,
        admission_guard=lambda: not recover_accepted,
    )
    assert isinstance(result, ResolvedDelivery)
    admission.recover_accepted.assert_awaited_once_with(context.identity)
    assert admission.schedule.await_count == (1 if recover_accepted else 2)
    assert all(call.args[0].workflow_arguments() == arguments for call in admission.schedule.await_args_list)


async def test_audit_delivery_failure_does_not_hold_invalid_content(monkeypatch, audit_dispatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    audit_dispatch.side_effect = RuntimeError("audit unavailable")

    result = await service.process(context.snapshot, context.identity, event.model_copy(update={"value": b"invalid"}))

    assert isinstance(result, SkippedRecord)
    assert result.outcome == "invalid_content"
    admission.schedule.assert_not_awaited()
    context.session.add.assert_not_called()


async def test_closed_admission_prevents_invalid_content_skip(monkeypatch, audit_dispatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)

    result = await service.process(
        context.snapshot,
        context.identity,
        event.model_copy(update={"value": b"invalid"}),
        admission_guard=lambda: False,
    )

    assert isinstance(result, HeldRecord)
    audit_dispatch.assert_not_called()
    admission.schedule.assert_not_awaited()


async def test_invalid_content_inspection_behind_a_fence_does_not_authorize_commit(monkeypatch, audit_dispatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    gate = MagicMock(spec=RecordProcessingGate)
    gate.admission_open.return_value = gate.resolution_open.return_value = False
    service._gate = gate

    result = await service.inspect_only(
        context.snapshot, context.identity, event.model_copy(update={"value": b"invalid"})
    )

    assert isinstance(result, InspectedRecord)
    audit_dispatch.assert_called_once()
    admission.recover_accepted.assert_awaited_once_with(context.identity)
    admission.schedule.assert_not_awaited()


async def test_closed_placement_guard_blocks_new_work(monkeypatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    result = await service.process(context.snapshot, context.identity, event, admission_guard=lambda: False)
    assert isinstance(result, HeldRecord)
    admission.schedule.assert_not_awaited()


async def test_recovery_inspection_can_validate_delivered_content_behind_its_fence(monkeypatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    gate = MagicMock(spec=RecordProcessingGate)
    gate.admission_open.return_value = False
    gate.resolution_open.return_value = False
    service._gate = gate
    result = await service.inspect_only(context.snapshot, context.identity, event)
    assert isinstance(result, InspectedRecord)
    admission.schedule.assert_not_awaited()
    context.session.add.assert_not_called()


async def test_storage_failure_closes_shared_resolution_gate(monkeypatch) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    gate = MagicMock(spec=RecordProcessingGate)
    gate.admission_open.return_value = gate.resolution_open.return_value = True
    service._gate = gate
    admission.lookup_execution.return_value = RetryDelivery(
        error_code=SchedulingFailureCode.STORAGE_UNAVAILABLE,
        next_attempt_at=datetime.now(UTC),
        circuit_open=False,
    )
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, HeldRecord)
    gate.dependency_failed.assert_called_once_with(context.snapshot)


@pytest.mark.parametrize("failure", ["decode", "schema"])
@pytest.mark.parametrize("entrypoint", ["process", "inspection", "filtered_inspection"])
@pytest.mark.parametrize("accepted", [True, False])
async def test_content_failure_recovers_original_acceptance_before_classifying_invalid_content(
    monkeypatch, failure, entrypoint, *, accepted
) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    revised = SubscriptionSnapshot.model_validate(
        {
            **context.snapshot.model_dump(mode="json"),
            "configuration_revision": context.snapshot.configuration_revision + 1,
            "published_version_id": str(context.snapshot.source_id),
            "filter": {"expression": "true"},
            "input_schema": {"$schema": "http://json-schema.org/draft-07/schema#", "required": ["new_field"]},
        }
    )
    if failure == "decode":
        event = event.model_copy(update={"value": b"invalid"})
    admission.recover_accepted.return_value = terminal(context.identity) if accepted else None
    result: ResolvedDelivery | HeldRecord | SkippedRecord | InspectedRecord
    if entrypoint == "process":
        result = await service.process(revised, context.identity, event)
    else:
        result = await service.inspect_only(
            revised, context.identity, event, apply_filter=entrypoint == "filtered_inspection"
        )
    admission.recover_accepted.assert_awaited_once_with(context.identity)
    if accepted:
        assert isinstance(result, ResolvedDelivery)
        assert result.terminal.execution_id == context.identity.execution_id
    elif entrypoint == "inspection":
        assert isinstance(result, InspectedRecord)
    else:
        assert isinstance(result, SkippedRecord)
        assert result.outcome == "invalid_content"
    admission.schedule.assert_not_awaited()


@pytest.mark.parametrize(
    "failure", [SchedulingFailureCode.STORAGE_UNAVAILABLE, SchedulingFailureCode.TEMPORAL_UNAVAILABLE]
)
async def test_unavailable_acceptance_on_content_failure_keeps_a_retryable_hold(monkeypatch, failure) -> None:
    context, service, admission, event = processing_context(monkeypatch)
    admission.recover_accepted.return_value = RetryDelivery(
        error_code=failure, next_attempt_at=datetime.now(UTC), circuit_open=False
    )
    result = await service.process(context.snapshot, context.identity, event.model_copy(update={"value": b"invalid"}))
    assert isinstance(result, HeldRecord)
    assert not result.permanent_content_error
    assert result.retry_at is not None
    assert result.reason == failure.value


@pytest.mark.parametrize("change", ["revision", "version", "generation", "retired", "missing"])
async def test_local_skip_commit_guard_rejects_authoritative_source_changes(monkeypatch, change) -> None:
    context, service, admission, _event = processing_context(monkeypatch)
    lifecycle = AsyncMock(return_value=(context.subscription, context.source))
    monkeypatch.setattr(record_processing_service, "lock_source_lifecycle", lifecycle)
    subscription, source = context.subscription, context.source
    if change == "revision":
        subscription.configuration_revision += 1
    elif change == "version":
        subscription.published_version_id = context.snapshot.source_id
    elif change == "generation":
        subscription.active_source_generation += 1
    elif change == "retired":
        source.retired_at = datetime.now(UTC)
    else:
        lifecycle.return_value = None
    async with service.local_skip_commit_guard(context.snapshot) as current:
        assert current is False
    admission.lookup_execution.assert_not_awaited()
    admission.recover_accepted.assert_not_awaited()
