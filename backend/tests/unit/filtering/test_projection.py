"""Filter projection and fast input building preserve native CEL outcomes."""

import json
from datetime import UTC, datetime
from unittest.mock import Mock
from uuid import UUID

import pytest

from syntara.eventstreams.adapters.kafka_metadata import KafkaSourceMetadata
from syntara.eventstreams.core.envelope import RawEvent, RawEventHeader
from syntara.eventstreams.core.filter_input import EventFilterInput, filter_data
from syntara.eventstreams.core.filtering import PreparedSubscriptionFilter
from syntara.eventstreams.core.serialization import EventDecodeSuccess, JsonEventDecoder
from syntara.eventstreams.models.filter_configuration import FilterConfiguration
from syntara.filtering import evaluator as evaluator_module
from syntara.filtering.ast import CheckedExpression
from syntara.filtering.evaluator import PreparedFilter
from syntara.filtering.models.result import FilterErrorCode, FilterOutcome
from syntara.filtering.projection import FilterProjection, apply_projection, projection_from_root


def raw_event(
    *, key: bytes = b"orders-1", headers: tuple[RawEventHeader, ...] = (), value: bytes | None = b"{}"
) -> RawEvent:
    """Build real Kafka metadata without broker connectivity."""
    return RawEvent(
        key=key,
        headers=headers,
        value=value,
        source_metadata=KafkaSourceMetadata(
            integration_id=UUID(int=1),
            subscription_id=UUID(int=2),
            source_generation=1,
            received_at=datetime(2026, 1, 1, tzinfo=UTC),
            topic="orders",
            partition=0,
            offset="9007199254740993",
        ),
    )


def projection(expression: str) -> FilterProjection:
    serialized = FilterConfiguration(expression=expression).prepared.serialized
    assert serialized is not None
    return projection_from_root(CheckedExpression(serialized).root)


@pytest.mark.parametrize(
    ("expression", "keys"),
    [
        ('input.payload.value.status == "ready"', {"status"}),
        ("input.payload.value.a == 1 && input.payload.value.b.c == 2", {"a", "b"}),
        ('input.payload.state == "decoded"', set()),
        ("has(input.payload.value.status)", {"status"}),
        ("input.payload.value.items.exists(x, x.a == 1)", {"items"}),
        ('input.payload.value.items.all(input, input.key == "x")', {"items"}),
        ('input["payload"]["value"]["a"] == 1', {"a"}),
    ],
)
def test_projection_collects_only_static_payload_keys(expression: str, keys: set[str]) -> None:
    result = projection(expression)
    assert not result.full
    assert result.payload_referenced
    assert not result.payload_full
    assert result.payload_keys == frozenset(keys)


@pytest.mark.parametrize(
    "expression",
    [
        "input.payload",
        "input.payload.value == input.payload.value",
        "size(input.payload.value) > 0",
        '"a" in input.payload.value',
        "input.payload.value[input.key.text] == 1",
        "input == input.payload",
    ],
)
def test_projection_widens_for_whole_or_dynamic_payload_use(expression: str) -> None:
    result = projection(expression)
    assert result.full or result.payload_full


@pytest.mark.parametrize(
    ("expression", "referenced", "full", "data_full", "data_keys"),
    [
        ("input.cloudevents == null", True, True, False, set()),
        ('input.cloudevents.type == "order.created"', True, False, False, set()),
        (
            'input.cloudevents.data.status == "FAILED"',
            True,
            False,
            False,
            {"status"},
        ),
        ("has(input.cloudevents.data)", True, False, True, set()),
        ("input.payload.value.count == 2", False, False, False, set()),
    ],
)
def test_projection_tracks_cloudevents_references(
    expression: str, *, referenced: bool, full: bool, data_full: bool, data_keys: set[str]
) -> None:
    result = projection(expression)
    assert result.cloudevents_referenced is referenced
    assert result.cloudevents_full is full
    assert result.cloudevents_data_full is data_full
    assert result.cloudevents_data_keys == frozenset(data_keys)


def test_projection_prunes_unread_payload_and_keeps_presence_semantics() -> None:
    data = {
        "headers": {},
        "key": {"kind": "text", "text": "orders-1"},
        "metadata": {},
        "payload": {"state": "decoded", "value": {"status": "ready", "unread": [1, 2, 3]}},
        "cloudevents": None,
    }
    pruned = apply_projection(data, projection('input.payload.value.status == "ready"'))
    assert pruned["payload"] == {"state": "decoded", "value": {"status": "ready"}}


def test_projection_keeps_payload_values_for_non_mapping_documents() -> None:
    data = {
        "headers": {},
        "key": {},
        "metadata": {},
        "payload": {"state": "decoded", "value": [1, 2, 3]},
        "cloudevents": None,
    }
    pruned = apply_projection(data, projection('input.payload.value.field == "x"'))
    assert pruned["payload"]["value"] == [1, 2, 3]


@pytest.mark.parametrize(
    "event",
    [
        raw_event(value=b'{"ok":true,"big":[1,2,3]}'),
        raw_event(
            headers=(RawEventHeader(name="content-type", value=b"application/cloudevents+json"),),
            value=b'{"specversion":"1.0","id":"i","source":"/s","type":"order.created","data":{"count":2}}',
        ),
        raw_event(
            headers=(
                RawEventHeader(name="ce_specversion", value=b"1.0"),
                RawEventHeader(name="ce_id", value=b"i"),
                RawEventHeader(name="ce_source", value=b"/s"),
                RawEventHeader(name="ce_type", value=b"order.created"),
            ),
            value=b'{"count":2}',
        ),
        raw_event(value=b"not json"),
        raw_event(value=None),
    ],
)
def test_filter_data_matches_model_dump(event: RawEvent) -> None:
    decoded = JsonEventDecoder().decode(event)
    view = EventFilterInput.from_event(event, decoded if isinstance(decoded, EventDecodeSuccess) else None)
    assert filter_data(view) == view.model_dump(mode="json", exclude_unset=True)


PAYLOADS = {
    "many": {"event_type": "order.created", "status": "ready", "amount": 12, "big": [{"i": i} for i in range(200)]},
    "empty": {},
    "list": [1, 2, 3],
    "scalar": 42,
    "nested": {"a": {"b": {"c": 1}}, "other": [1, 2, 3]},
}
EXPRESSIONS = [
    "true",
    'input.payload.value.event_type == "order.created"',
    'input.payload.value.status == "ready" && input.payload.value.amount > 10',
    "input.payload.value.missing",
    "input.payload.value.amount",
    "has(input.payload.value.status)",
    "has(input.payload.value.missing)",
    "has(input.payload.value)",
    "size(input.payload.value) > 0",
    '"status" in input.payload.value',
    "input.payload.value.big.exists(x, x.i == 199)",
    'input.payload.value.all(k, k == "a")',
    "input.payload.value.a.b.c == 1",
    'input["payload"]["value"]["status"] == "ready"',
    'input.payload.value[input.key.text] == "order.created"',
    'input.payload.state == "decoded" && input.payload.value != null',
    'input.key.text == "orders-1" || input.payload.value.event_type == "x"',
]


@pytest.mark.parametrize("payload", PAYLOADS.values(), ids=PAYLOADS.keys())
@pytest.mark.parametrize("expression", EXPRESSIONS)
def test_projected_evaluation_matches_full_evaluation(expression: str, payload: object) -> None:
    event = raw_event(headers=(RawEventHeader(name="env", value=b"prod"),), value=json.dumps(payload).encode())
    decoded = JsonEventDecoder().decode(event)
    assert isinstance(decoded, EventDecodeSuccess)
    view = EventFilterInput.from_event(event, decoded)
    expected = PreparedFilter(expression).evaluate(view.model_dump(mode="json", exclude_unset=True))
    assert PreparedSubscriptionFilter(FilterConfiguration(expression=expression)).evaluate(view) == expected


def test_evaluation_validates_only_the_projected_subtree(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[object] = []
    real = evaluator_module._validate_input

    def spy(value: object) -> int:
        if not seen:
            seen.append(value)
        return real(value)

    monkeypatch.setattr(evaluator_module, "_validate_input", spy)
    event = raw_event(value=b'{"status":"ready","unread":[1,2,3]}')
    decoded = JsonEventDecoder().decode(event)
    assert isinstance(decoded, EventDecodeSuccess)
    prepared = PreparedSubscriptionFilter(FilterConfiguration(expression='input.payload.value.status == "ready"'))
    assert prepared.evaluate(EventFilterInput.from_event(event, decoded)).outcome == FilterOutcome.MATCH
    assert seen
    validated = seen[0]
    assert isinstance(validated, dict)
    assert validated["payload"]["value"] == {"status": "ready"}


def test_out_of_range_integer_in_referenced_field_still_fails_closed() -> None:
    event = raw_event(value=json.dumps({"status": 2**64}).encode())
    decoded = JsonEventDecoder().decode(event)
    assert isinstance(decoded, EventDecodeSuccess)
    prepared = PreparedSubscriptionFilter(FilterConfiguration(expression="input.payload.value.status == 1"))
    result = prepared.evaluate(EventFilterInput.from_event(event, decoded))
    assert result.outcome == FilterOutcome.EVALUATION_ERROR
    assert result.error_code == FilterErrorCode.INVALID_INPUT


def test_out_of_range_integer_in_unread_field_does_not_affect_the_filter() -> None:
    event = raw_event(value=json.dumps({"status": "ready", "unread": 2**64}).encode())
    decoded = JsonEventDecoder().decode(event)
    assert isinstance(decoded, EventDecodeSuccess)
    prepared = PreparedSubscriptionFilter(FilterConfiguration(expression='input.payload.value.status == "ready"'))
    assert prepared.evaluate(EventFilterInput.from_event(event, decoded)).outcome == FilterOutcome.MATCH


def test_untrusted_evaluation_still_validates_recursively(monkeypatch: pytest.MonkeyPatch) -> None:
    walker = Mock(wraps=evaluator_module._validate_input)
    monkeypatch.setattr(evaluator_module, "_validate_input", walker)
    PreparedFilter("true").evaluate({"value": 1})
    walker.assert_called()
