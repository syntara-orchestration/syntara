"""Component integration of Subscribe validation, envelopes, and activity mapping."""

import copy
import json
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

import pytest

from syntara.core.exceptions import SafeValueError
from syntara.eventstreams.adapters.kafka_metadata import KafkaSourceMetadata
from syntara.eventstreams.adapters.kafka_parameters import KafkaSubscribeParameters
from syntara.eventstreams.adapters.subscribe_parameters import validate_event_subscribe_parameters
from syntara.eventstreams.core.envelope import RawEvent, RawEventHeader
from syntara.eventstreams.core.filter_input import EventFilterInput
from syntara.eventstreams.core.filtering import PreparedSubscriptionFilter
from syntara.eventstreams.core.serialization import EventDecodeSuccess, JsonEventDecoder, encode_envelope
from syntara.filtering.models.result import FilterOutcome
from syntara.workflow_runtime.engines.temporal.activities.event_subscribe_trigger import event_subscribe_trigger
from syntara.workflows.validators.workflow_definition import WorkflowValidator


@pytest.fixture(autouse=True)
def _seed_authenticated_group() -> None:
    """Override the parent DB seed for a component path without persistence."""


@pytest.fixture
def definition() -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "name": "Subscribe",
        "nodes": [],
        "edges": [],
        "triggers": [
            {
                "id": "incoming",
                "type": "event_subscribe_trigger",
                "parameters": {
                    "topic": "alerts",
                    "integration_id": str(uuid4()),
                    "credential_id": str(uuid4()),
                    "input_schema": {"type": "object", "required": ["count"]},
                },
            }
        ],
    }


@pytest.mark.parametrize(
    "filter_configuration",
    [
        None,
        {
            "expression": "input.payload.value.count == 2",
        },
    ],
)
async def test_definition_to_envelope_output_mapping(
    definition: dict[str, Any], filter_configuration: dict[str, Any] | None
) -> None:
    if filter_configuration is not None:
        definition["triggers"][0]["parameters"]["filter"] = filter_configuration
    WorkflowValidator().validate_workflow_definition(definition)
    assert WorkflowValidator().collect_findings(definition).error_count == 0
    config = validate_event_subscribe_parameters(definition["triggers"][0]["parameters"])
    source = RawEvent(
        value=b' {"count": 2} \n',
        key=b"\xff",
        headers=[RawEventHeader(name="trace", value=b"\xff"), RawEventHeader(name="trace", value=None)],
        source_metadata=KafkaSourceMetadata(
            integration_id=config.integration_id,
            subscription_id=uuid4(),
            source_generation=1,
            received_at=datetime.now(UTC),
            topic="alerts",
            partition=1,
            offset="9007199254740993",
        ),
    )
    before = source.model_copy(deep=True)
    prepared = PreparedSubscriptionFilter(config.filter) if config.filter is not None else None
    if prepared is not None:
        assert prepared.precheck(EventFilterInput.from_event(source)).outcome == FilterOutcome.MATCH
    decoded = JsonEventDecoder().decode(source, schema=config.input_schema)
    assert isinstance(decoded, EventDecodeSuccess)
    decoded_before = decoded.envelope.model_copy(deep=True)
    if prepared is not None:
        assert prepared.evaluate(EventFilterInput.from_event(source, decoded)).outcome == FilterOutcome.MATCH
    assert decoded.envelope == decoded_before
    envelope = json.loads(encode_envelope(decoded.envelope))
    frozen = copy.deepcopy(envelope)
    assert await event_subscribe_trigger(envelope, None) == {"output": frozen}
    assert await event_subscribe_trigger(envelope, {"count": "${result.payload.count}"}) == {"output": {"count": 2}}
    assert await event_subscribe_trigger(envelope, {}) == {"output": {}}
    assert envelope == frozen
    assert source == before
    assert envelope["metadata"]["offset"] == "9007199254740993"
    assert envelope["original"]["headers"] == [
        {"name": "trace", "value_base64": "/w=="},
        {"name": "trace", "value_base64": None},
    ]


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("group_id", ""),
        ("group_id", "a" * 513),
        ("group_id", 123),
        ("start", None),
        ("start", {"position": "invalid"}),
        ("start", {"added_partition_position": "fail"}),
        ("start", {"offset_gap_policy": "ignore"}),
        ("start", {"enable_auto_commit": True}),
        ("enable_auto_commit", True),
        ("source", {"topic": "nested"}),
        ("execution_account_id", "selected"),
        ("service_account_id", "selected"),
        ("execution_service_account_id", "selected"),
        ("selected_account_id", "selected"),
        ("unknown", True),
        # `transport` is no longer a trigger parameter — it must be rejected as an extra field.
        ("transport", "sns"),
        ("integration_id", "${trigger.integration}"),
        ("credential_id", "${trigger.credential}"),
        ("input_schema", {"$ref": "https://example.com/schema"}),
        ("input_schema", {"type": "invalid"}),
        ("input_schema", {"type": "string", "pattern": "(a+)+"}),
        ("filter", {"format_version": 2}),
        ("filter", {"key": {"pattern": r"invalid\q"}}),
        ("filter", {"key": {"pattern": "trailing\\"}}),
        ("filter", {"headers": {"operator": "and", "children": []}}),
        ("filter", {"expression": "input =="}),
        ("filter", {"expression": "unknown(input)"}),
        ("filter", {"expression": "message.payload"}),
    ],
)
def test_definition_boundaries_reject_invalid_parameters(
    definition: dict[str, Any],
    field: str,
    value: Any,  # noqa: ANN401
) -> None:
    definition["triggers"][0]["parameters"][field] = value
    validator = WorkflowValidator()
    assert validator.collect_findings(definition).error_count > 0
    with pytest.raises(SafeValueError):
        validator.validate_workflow_definition(definition)


@pytest.mark.parametrize("group_id", [None, "caller-group"])
@pytest.mark.parametrize("position", ["latest", "earliest"])
@pytest.mark.parametrize("added_partition_position", ["latest", "earliest"])
@pytest.mark.parametrize("offset_gap_policy", ["fail", "earliest", "latest"])
def test_definition_accepts_approved_consumption_controls(
    definition: dict[str, Any],
    group_id: str | None,
    position: str,
    added_partition_position: str,
    offset_gap_policy: str,
) -> None:
    settings = {
        "position": position,
        "added_partition_position": added_partition_position,
        "offset_gap_policy": offset_gap_policy,
    }
    parameters = definition["triggers"][0]["parameters"]
    parameters.update(start=settings, group_id=group_id)

    validator = WorkflowValidator()
    validator.validate_workflow_definition(definition)

    assert validator.collect_findings(definition).error_count == 0
    config = validate_event_subscribe_parameters(parameters)
    assert isinstance(config, KafkaSubscribeParameters)
    assert config.start.model_dump(mode="json") == settings
    assert config.group_id == group_id


@pytest.mark.parametrize("field", ["integration_id", "credential_id", "topic"])
def test_definition_requires_explicit_bindings(definition: dict[str, Any], field: str) -> None:
    definition["triggers"][0]["parameters"].pop(field)
    with pytest.raises(SafeValueError):
        WorkflowValidator().validate_workflow_definition(definition)


@pytest.mark.parametrize("input_schema", [None, {}, {"type": "object"}])
def test_optional_schema_supported(definition: dict[str, Any], input_schema: dict[str, Any] | None) -> None:
    definition["triggers"][0]["parameters"]["input_schema"] = input_schema
    WorkflowValidator().validate_workflow_definition(definition)


async def test_cloudevents_definition_to_envelope_output_mapping(definition: dict[str, Any]) -> None:
    definition["triggers"][0]["parameters"]["input_schema"] = {
        "type": "object",
        "required": ["orderId"],
        "properties": {"orderId": {"type": "integer"}},
        "additionalProperties": False,
    }
    validator = WorkflowValidator()
    validator.validate_workflow_definition(definition)
    assert validator.collect_findings(definition).error_count == 0
    config = validate_event_subscribe_parameters(definition["triggers"][0]["parameters"])
    source = RawEvent(
        value=b'{"orderId":123}',
        key=b"order-123",
        headers=[
            RawEventHeader(name="content-type", value=b"application/json"),
            RawEventHeader(name="ce_specversion", value=b"1.0"),
            RawEventHeader(name="ce_id", value=b"event-123"),
            RawEventHeader(name="ce_source", value=b"/orders"),
            RawEventHeader(name="ce_type", value=b"order.created"),
            RawEventHeader(name="routing", value=b"orders"),
            RawEventHeader(name="routing", value=None),
        ],
        source_metadata=KafkaSourceMetadata(
            integration_id=config.integration_id,
            subscription_id=uuid4(),
            source_generation=1,
            received_at=datetime.now(UTC),
            topic=config.topic,
            partition=0,
            offset="42",
        ),
    )
    before = source.model_copy(deep=True)
    decoded = JsonEventDecoder().decode(source, schema=config.input_schema)
    assert isinstance(decoded, EventDecodeSuccess)
    envelope = json.loads(encode_envelope(decoded.envelope))
    frozen = copy.deepcopy(envelope)
    assert await event_subscribe_trigger(envelope, None) == {"output": frozen}
    assert await event_subscribe_trigger(
        envelope,
        {"orderId": "${result.payload.orderId}", "eventType": "${result.cloudevents.type}"},
    ) == {"output": {"orderId": 123, "eventType": "order.created"}}
    assert envelope["payload"] == {"orderId": 123}
    assert envelope["cloudevents"]["id"] == "event-123"
    assert envelope["original"]["key_base64"] == "b3JkZXItMTIz"
    assert envelope["original"]["headers"][-2:] == [
        {"name": "routing", "value_base64": "b3JkZXJz"},
        {"name": "routing", "value_base64": None},
    ]
    assert envelope == frozen
    assert source == before


@pytest.mark.parametrize("structured", [False, True])
async def test_cloudevents_definition_decode_and_output_mapping(
    definition: dict[str, Any], *, structured: bool
) -> None:
    WorkflowValidator().validate_workflow_definition(definition)
    config = validate_event_subscribe_parameters(definition["triggers"][0]["parameters"])
    attributes = {"specversion": "1.0", "id": "event-1", "source": "/alerts", "type": "alert.created"}
    headers = [RawEventHeader(name="routing", value=b"route-1")]
    if structured:
        value = json.dumps({**attributes, "data": {"count": 2}}).encode()
        headers.append(RawEventHeader(name="content-type", value=b"application/cloudevents+json"))
    else:
        value = b'{"count":2}'
        headers.extend(RawEventHeader(name="ce_" + name, value=item.encode()) for name, item in attributes.items())
    source = RawEvent(
        value=value,
        key=b"key-1",
        headers=tuple(headers),
        source_metadata=KafkaSourceMetadata(
            integration_id=config.integration_id,
            subscription_id=uuid4(),
            source_generation=1,
            received_at=datetime.now(UTC),
            topic=config.topic,
            partition=0,
            offset="1",
        ),
    )
    decoded = JsonEventDecoder().decode(source, schema=config.input_schema)
    assert isinstance(decoded, EventDecodeSuccess)
    envelope = json.loads(encode_envelope(decoded.envelope))
    output = await event_subscribe_trigger(
        envelope, {"count": "${result.payload.count}", "eventType": "${result.cloudevents.type}"}
    )
    assert output == {"output": {"count": 2, "eventType": "alert.created"}}
    assert envelope["original"]["key_base64"] == "a2V5LTE="
    assert envelope["original"]["headers"][0] == {"name": "routing", "value_base64": "cm91dGUtMQ=="}


def test_expression_is_not_subject_to_the_old_filter_length_limit(definition: dict[str, Any]) -> None:
    expression = " " * 9000 + "true"
    definition["triggers"][0]["parameters"]["filter"] = {"expression": expression}
    WorkflowValidator().validate_workflow_definition(definition)
    config = validate_event_subscribe_parameters(definition["triggers"][0]["parameters"])
    assert config.filter is not None
    assert config.filter.expression == expression


@pytest.mark.parametrize("binding", ["structured", "base64", "binary"])
@pytest.mark.parametrize("mode", ["data", "message"])
async def test_cloudevents_filter_and_downstream_mapping_share_normalized_data(binding, mode) -> None:
    import base64

    from syntara.eventstreams.models.filter_configuration import FilterConfiguration
    from syntara.filtering.evaluator import PreparedFilter
    from tests.unit.eventstreams.test_structured_cloudevents import _attributes, _event

    data = {"status": "FAILED"}
    structured = {**_attributes(), "datacontenttype": "application/json", "data": data}
    if binding == "base64":
        del structured["data"]
        structured["data_base64"] = base64.b64encode(json.dumps(data).encode()).decode()
    event = (
        _event(json.dumps(structured).encode())
        if binding != "binary"
        else _event(
            json.dumps(data).encode(),
            [
                ("content-type", b"application/json"),
                ("ce_specversion", b"1.0"),
                ("ce_id", b"order-123"),
                ("ce_source", b"/orders"),
                ("ce_type", b"order.created"),
            ],
        )
    )
    expected_payload = structured if binding != "binary" and mode == "message" else data
    schema = (
        {"type": "object", "required": ["specversion"]}
        if binding != "binary" and mode == "message"
        else {"required": ["status"]}
    )
    decoded = JsonEventDecoder().decode(event, payload_mode=mode, schema=schema)
    assert isinstance(decoded, EventDecodeSuccess)
    expression = 'input.cloudevents.type == "order.created" && input.cloudevents.data.status == "FAILED"'
    runtime = PreparedSubscriptionFilter(FilterConfiguration(expression=expression))
    assert runtime.evaluate(EventFilterInput.from_event(event, decoded)).outcome == FilterOutcome.MATCH
    sample = {"cloudevents": {"type": "order.created", "data": data}}
    assert PreparedFilter(expression).evaluate(sample).outcome == FilterOutcome.MATCH
    assert decoded.envelope.payload == expected_payload
    envelope = decoded.envelope.model_dump(mode="json")
    assert "data" not in envelope["cloudevents"]
    assert await event_subscribe_trigger(envelope, {"message": "${result.payload}"}) == {
        "output": {"message": expected_payload}
    }
    if binding != "base64" or mode == "data":
        path = (
            "result.payload.data.status" if binding == "structured" and mode == "message" else "result.payload.status"
        )
        assert await event_subscribe_trigger(envelope, {"status": "${" + path + "}"}) == {
            "output": {"status": "FAILED"}
        }
