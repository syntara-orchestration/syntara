"""CEL skips complete before execution reads, writes or Temporal work."""

import json
from typing import Literal
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

from syntara.eventstreams.core.envelope import RawEvent, RawEventHeader
from syntara.eventstreams.core.handler import ResolvedDelivery
from syntara.eventstreams.core.preparation import PreparedExecution
from syntara.eventstreams.core.processing import HeldRecord, SkippedRecord
from syntara.eventstreams.core.results import EventFailureCode
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services import record_processing_service as module
from syntara.filtering import evaluator as filter_evaluator
from tests.unit.eventstreams.test_execution_preparation_service import PreparationContext
from tests.unit.eventstreams.test_record_processing_service import processing_context, terminal


def filtered_context(
    monkeypatch: pytest.MonkeyPatch, configuration: dict[str, object]
) -> tuple[PreparationContext, module.EventRecordProcessingService, MagicMock, RawEvent, Mock]:
    """Keep native filtering/decoding real while isolating admission reads and writes."""
    context, service, admission, event = processing_context(monkeypatch)
    context.subscription.filter = configuration
    context.snapshot = SubscriptionSnapshot.model_validate(
        {**context.snapshot.model_dump(mode="json"), "filter": configuration}
    )
    monkeypatch.setattr(service, "admission_eligible", AsyncMock(return_value=True))
    logs = Mock()
    monkeypatch.setattr(module, "logger", logs)
    return context, service, admission, event, logs


@pytest.mark.parametrize(
    ("expression", "value", "outcome", "code"),
    [
        ("false", b"{}", "no_match", None),
        ("input.payload.value.missing", b"{}", "no_match", None),
        ("input.payload.value.value", b'{"value":1}', "evaluation_error", "filter_non_boolean"),
        ("input.payload.value.value + 1 == 2", b'{"value":"secret"}', "evaluation_error", "filter_wrong_type"),
        (
            "input.payload.value.text.matches(input.payload.value.pattern)",
            b'{"text":"secret","pattern":"["}',
            "evaluation_error",
            "filter_evaluation_failed",
        ),
    ],
)
async def test_local_outcomes_do_not_write_or_schedule(monkeypatch, expression, value, outcome, code) -> None:
    context, service, admission, event, logs = filtered_context(monkeypatch, {"expression": expression})
    context.events.clear()
    result = await service.process(context.snapshot, context.identity, event.model_copy(update={"value": value}))
    assert isinstance(result, SkippedRecord)
    assert result.identity == context.identity
    assert result.configuration_revision == context.snapshot.configuration_revision
    assert result.outcome == outcome
    assert result.error_code == code
    assert context.events == []
    admission.lookup_execution.assert_not_awaited()
    admission.recover_accepted.assert_not_awaited()
    eligible = service.admission_eligible
    assert isinstance(eligible, AsyncMock)
    eligible.assert_not_awaited()
    assert context.session.mock_calls == []
    admission.schedule.assert_not_awaited()
    (logs.error if code else logs.info).assert_called_once()
    assert "secret" not in str(logs.mock_calls)


async def test_preliminary_false_skips_invalid_payload_without_decoding(monkeypatch) -> None:
    context, service, admission, event, logs = filtered_context(
        monkeypatch, {"expression": 'input.key.text == "wanted" && input.payload.value.ok'}
    )
    decoder = Mock()
    decoder.decode.side_effect = AssertionError("Proven false needs no decoder")
    service._decoder = decoder
    result = await service.process(
        context.snapshot, context.identity, event.model_copy(update={"key": b"other", "value": b"invalid"})
    )
    assert isinstance(result, SkippedRecord)
    assert result.outcome == "no_match"
    decoder.decode.assert_not_called()
    logs.warning.assert_not_called()
    admission.lookup_execution.assert_not_awaited()
    admission.recover_accepted.assert_not_awaited()
    admission.schedule.assert_not_awaited()


@pytest.mark.parametrize("apply_filter", [False, True])
@pytest.mark.parametrize("expression", ["false", "input.payload.value.count"])
async def test_inspection_filter_outcomes_need_no_database_or_temporal(
    monkeypatch, expression, *, apply_filter
) -> None:
    context, service, admission, event, _logs = filtered_context(monkeypatch, {"expression": expression})
    result = await service.inspect_only(context.snapshot, context.identity, event, apply_filter=apply_filter)
    assert not isinstance(result, HeldRecord)
    admission.lookup_execution.assert_not_awaited()
    admission.recover_accepted.assert_not_awaited()
    admission.schedule.assert_not_awaited()
    eligible = service.admission_eligible
    assert isinstance(eligible, AsyncMock)
    eligible.assert_not_awaited()
    assert context.session.mock_calls == []


@pytest.mark.parametrize("expression", ["false", "true"])
async def test_log_failure_does_not_change_filter_outcome(monkeypatch, expression) -> None:
    context, service, _admission, event, logs = filtered_context(monkeypatch, {"expression": expression})
    logs.info.side_effect = OSError("Log destination unavailable")
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, ResolvedDelivery if expression == "true" else SkippedRecord)


async def test_changed_false_filter_skips_previously_accepted_record_without_repair(monkeypatch) -> None:
    context, service, admission, event, logs = filtered_context(monkeypatch, {"expression": "false"})
    accepted = terminal(context.identity)
    admission.recover_accepted.return_value = accepted
    admission.lookup_execution.return_value = accepted
    monkeypatch.setattr(
        service, "admission_eligible", AsyncMock(side_effect=AssertionError("Accepted work bypasses new admission"))
    )
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, SkippedRecord)
    admission.lookup_execution.assert_not_awaited()
    admission.recover_accepted.assert_not_awaited()
    admission.schedule.assert_not_awaited()
    logs.info.assert_called_once()
    logs.error.assert_not_called()


async def test_redelivery_can_match_a_new_filter_after_an_earlier_local_skip(monkeypatch) -> None:
    context, service, admission, event, _logs = filtered_context(monkeypatch, {"expression": "false"})
    first = await service.process(context.snapshot, context.identity, event)
    assert isinstance(first, SkippedRecord)
    context.session.add.assert_not_called()
    revised = SubscriptionSnapshot.model_validate(
        {
            **context.snapshot.model_dump(mode="json"),
            "configuration_revision": context.snapshot.configuration_revision + 1,
            "filter": {"expression": "true"},
        }
    )
    prepare = AsyncMock(return_value=terminal(context.identity))
    monkeypatch.setattr(service, "_prepare_and_schedule", prepare)
    result = await service.process(revised, context.identity, event)
    assert isinstance(result, ResolvedDelivery)
    prepare.assert_awaited_once()
    admission.lookup_execution.assert_awaited_once_with(context.identity)
    admission.recover_accepted.assert_not_awaited()


async def test_closed_admission_cannot_authorize_a_local_skip(monkeypatch) -> None:
    context, service, _admission, event, logs = filtered_context(monkeypatch, {"expression": "false"})
    result = await service.process(context.snapshot, context.identity, event, admission_guard=lambda: False)
    assert isinstance(result, HeldRecord)
    logs.info.assert_not_called()


async def test_foreign_event_cannot_authorize_a_local_skip(monkeypatch) -> None:
    context, service, _admission, event, logs = filtered_context(monkeypatch, {"expression": "false"})
    event = event.model_copy(
        update={"source_metadata": event.source_metadata.model_copy(update={"source_generation": 99})}
    )
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, HeldRecord)
    assert result.reason == "delivery_evidence_mismatch"
    logs.info.assert_not_called()


async def test_preparation_does_not_recompile_loaded_filters(monkeypatch) -> None:
    context, _service, _admission, _event, _logs = filtered_context(monkeypatch, {"expression": "true"})
    monkeypatch.setattr(filter_evaluator, "compile_expression", Mock(side_effect=AssertionError("recompiled")))
    assert isinstance(await context.prepare(), PreparedExecution)


@pytest.mark.parametrize("structured", [False, True])
@pytest.mark.parametrize("payload_mode", ["data", "message"])
@pytest.mark.parametrize("event_type", ["order.created", "order.cancelled"])
async def test_runtime_filters_cloudevents_before_scheduling(
    monkeypatch, structured, payload_mode: Literal["data", "message"], event_type
) -> None:
    payload_field = "input.payload.value.data" if structured and payload_mode == "message" else "input.payload.value"
    expression = (
        'input.key.text == "order-123" && input.headers.routing.exists(h, h.text == "orders") && '
        'input.cloudevents.type == "order.created" && input.cloudevents.extensions.priority == "3" && '
        f"{payload_field}.count == 2 && input.cloudevents.data.count == 2"
    )
    context, service, admission, event, logs = filtered_context(monkeypatch, {"expression": expression})
    context.snapshot = context.snapshot.model_copy(
        update={"configuration": context.snapshot.configuration.model_copy(update={"payload_mode": payload_mode})}
    )
    attributes = {"specversion": "1.0", "id": "event-123", "source": "/orders", "type": event_type, "priority": "3"}
    headers = [RawEventHeader(name="routing", value=b"orders")]
    if structured:
        value = json.dumps({**attributes, "data": {"count": 2}}).encode()
        headers.append(RawEventHeader(name="content-type", value=b"application/cloudevents+json"))
    else:
        value = b'{"count":2}'
        headers.extend(RawEventHeader(name="ce_" + name, value=text.encode()) for name, text in attributes.items())
    event = event.model_copy(update={"value": value, "key": b"order-123", "headers": tuple(headers)})
    before = event.model_copy(deep=True)
    result = await service.process(context.snapshot, context.identity, event)
    admission.recover_accepted.assert_not_awaited()
    if event_type == "order.created":
        admission.lookup_execution.assert_awaited_once_with(context.identity)
        assert isinstance(result, ResolvedDelivery)
        prepared = admission.schedule.call_args.args[0]
        assert isinstance(prepared, PreparedExecution)
        expected_payload = (
            {**attributes, "data": {"count": 2}} if structured and payload_mode == "message" else {"count": 2}
        )
        assert prepared.input_data["payload"] == expected_payload
        assert prepared.input_data["cloudevents"]["type"] == "order.created"
        assert prepared.input_data["cloudevents"]["extensions"] == {"priority": "3"}
        logs.info.assert_called_once_with(
            "event_subscription_filter_match",
            subscription_id=str(context.identity.subscription_id),
            workflow_id=str(context.identity.workflow_id),
            source_id=str(context.identity.source_id),
            source_generation=context.identity.source_generation,
            configuration_revision=context.snapshot.configuration_revision,
            **context.identity.record.model_dump(mode="json"),
        )
        assert "order-123" not in str(logs.mock_calls)
    else:
        admission.lookup_execution.assert_not_awaited()
        assert isinstance(result, SkippedRecord)
        assert result.outcome == "no_match"
        admission.schedule.assert_not_awaited()
    assert event == before


@pytest.mark.parametrize("logging_fails", [False, True])
@pytest.mark.parametrize("payload_mode", ["data", "message"])
async def test_invalid_cloud_event_is_logged_and_classified(
    monkeypatch, payload_mode: Literal["data", "message"], *, logging_fails
) -> None:
    context, service, admission, event, logs = filtered_context(
        monkeypatch, {"expression": "input.cloudevents == null"}
    )
    context.snapshot = context.snapshot.model_copy(
        update={"configuration": context.snapshot.configuration.model_copy(update={"payload_mode": payload_mode})}
    )
    if logging_fails:
        logs.warning.side_effect = OSError("Log destination unavailable")
    event = event.model_copy(update={"headers": (RawEventHeader(name="ce_id", value=b"incomplete"),)})
    result = await service.process(context.snapshot, context.identity, event)
    assert isinstance(result, SkippedRecord)
    assert result.outcome == "invalid_content"
    assert result.error_code == EventFailureCode.malformed_cloudevents
    admission.schedule.assert_not_awaited()
    logs.warning.assert_called_once_with(
        "event_subscription_decode_failure",
        error_code=EventFailureCode.malformed_cloudevents.value,
        subscription_id=str(context.identity.subscription_id),
        workflow_id=str(context.identity.workflow_id),
        source_id=str(context.identity.source_id),
        source_generation=context.identity.source_generation,
        configuration_revision=context.snapshot.configuration_revision,
        **context.identity.record.model_dump(mode="json"),
    )
    logs.info.assert_not_called()
    logs.error.assert_not_called()
