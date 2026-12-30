"""The API validator accepts Publish without weakening other node schemas."""

import base64
from typing import Any

import pytest

from syntara.core.exceptions import SafeValueError
from syntara.workflows.models.workflow_definition import KafkaPublishNode, WorkflowDefinition
from syntara.workflows.validators.workflow_definition import WorkflowValidator


def _definition(parameters: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "name": "publish-outcome",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "publish",
                "type": "kafka_publish",
                "parameters": parameters,
                "settings": {"retry_policy": {"max_retries": 0}},
            }
        ],
        "edges": [{"from": "manual", "to": "publish"}],
    }


def test_api_and_runtime_schemas_accept_json_null_and_header_templates() -> None:
    definition = _definition(
        {
            "integration_id": "11111111-1111-4111-8111-111111111111",
            "credential_id": "22222222-2222-4222-8222-222222222222",
            "topic": "outcomes",
            "payload": None,
            "headers": "${trigger.headers}",
        }
    )
    WorkflowValidator().validate_workflow_definition(definition)
    model = WorkflowDefinition.model_validate(definition)
    assert model.nodes[0].type == "kafka_publish"


def test_api_schema_resolves_encoded_key_and_header_definitions() -> None:
    definition = _definition(
        {
            "integration_id": "11111111-1111-4111-8111-111111111111",
            "credential_id": "22222222-2222-4222-8222-222222222222",
            "topic": "outcomes",
            "payload": [True, None],
            "key": {"encoding": "base64", "value": "AAEC"},
            "headers": [{"name": "x", "value": {"encoding": "utf-8", "value": "value"}}],
        }
    )
    WorkflowValidator().validate_workflow_definition(definition)
    WorkflowDefinition.model_validate(definition)


@pytest.mark.parametrize(
    "patch",
    [
        {"topic": "${trigger.topic}"},
        {"integration_id": "${trigger.integration}"},
        {"credential_id": "${trigger.credential}"},
        {"headers": "${trigger.a}${trigger.b}"},
        {"headers": "${}"},
        {"acks": 1},
        {"partition": 0},
    ],
)
def test_api_schema_rejects_dynamic_destinations_and_producer_overrides(patch: dict[str, Any]) -> None:
    definition = _definition(
        {
            "integration_id": "11111111-1111-4111-8111-111111111111",
            "credential_id": "22222222-2222-4222-8222-222222222222",
            "topic": "outcomes",
            "payload": None,
            **patch,
        }
    )
    with pytest.raises(SafeValueError):
        WorkflowValidator().validate_workflow_definition(definition)


@pytest.mark.parametrize("omit", [True, False])
def test_api_schema_requires_non_null_runtime_credential(*, omit: bool) -> None:
    parameters = {"integration_id": "11111111-1111-4111-8111-111111111111", "topic": "outcomes", "payload": None}
    if not omit:
        parameters["credential_id"] = None
    with pytest.raises(SafeValueError):
        WorkflowValidator().validate_workflow_definition(_definition(parameters))


@pytest.mark.parametrize("parameters", [{}, {"integration_id": "", "credential_id": None, "topic": ""}])
def test_incomplete_publish_is_reported_as_safe_workflow_findings(parameters: dict[str, Any]) -> None:
    definition = _definition(parameters)
    definition["nodes"][0]["metadata"] = {"__kafkaPublishPayloadDraft": '{"sensitive":'}
    result = WorkflowValidator().collect_findings(definition)
    assert not result.is_valid
    fields = {finding.field_path for finding in result.findings if finding.node_id == "publish"}
    assert {"parameters.integration_id", "parameters.credential_id", "parameters.topic", "parameters.payload"} <= fields
    assert "sensitive" not in result.model_dump_json()
    with pytest.raises(SafeValueError):
        WorkflowValidator().validate_workflow_definition(definition)


@pytest.mark.parametrize(
    ("field", "value"),
    [("key", {"encoding": "base64", "value": "invalid"}), ("headers", [{"name": "x", "value": None}] * 129)],
)
def test_invalid_message_bytes_and_header_limits_gate_execution(field: str, value: object) -> None:
    definition = _definition(
        {
            "integration_id": "11111111-1111-4111-8111-111111111111",
            "credential_id": "22222222-2222-4222-8222-222222222222",
            "topic": "outcomes",
            "payload": None,
            field: value,
        }
    )
    result = WorkflowValidator().collect_findings(definition)
    assert not result.is_valid
    assert any(
        f.node_id == "publish" and (f.field_path or "").startswith(f"parameters.{field}") for f in result.findings
    )


def _cloud_events_definition(patch: dict[str, Any]) -> dict[str, Any]:
    return _definition(
        {
            "integration_id": "11111111-1111-4111-8111-111111111111",
            "credential_id": "22222222-2222-4222-8222-222222222222",
            "topic": "outcomes",
            "payload": None,
            "cloudevents_mode": True,
            "ce_type": "com.example.completed",
            "ce_source": "/workflows/orders",
            **patch,
        }
    )


@pytest.mark.parametrize("template", [False, True])
def test_cloud_events_api_and_runtime_contracts_accept_complete_configuration(*, template: bool) -> None:
    definition = _cloud_events_definition(
        {
            "ce_type": "${trigger.event_type}" if template else "com.example.completed",
            "ce_source": "${trigger.source}" if template else "/workflows/orders",
        }
    )

    WorkflowValidator().validate_workflow_definition(definition)
    model = WorkflowDefinition.model_validate(definition)

    assert isinstance(model.nodes[0], KafkaPublishNode)
    assert model.nodes[0].parameters.cloudevents_mode


@pytest.mark.parametrize(
    ("patch", "field", "message"),
    [
        ({"ce_type": None}, "ce_type", "Enter a non-empty CloudEvents event type without control characters"),
        ({"ce_source": None}, "ce_source", "Enter a CloudEvents event source URI-reference or template"),
        ({"ce_type": ""}, "ce_type", "Enter a non-empty CloudEvents event type or template"),
        (
            {"ce_type": "sensitive-event\n"},
            "ce_type",
            "Enter a non-empty CloudEvents event type without control characters",
        ),
        (
            {"ce_source": "not a URI sensitive-source"},
            "ce_source",
            "Enter a CloudEvents event source URI-reference or template",
        ),
        (
            {
                "headers": [
                    {"name": "correlation-id", "value": None},
                    {"name": "CE_ID", "value": {"encoding": "utf-8", "value": "sensitive-override"}},
                ]
            },
            "headers.1.name",
            "This header is managed automatically in CloudEvents mode",
        ),
        (
            {"headers": [{"name": "x", "value": None}] * 123},
            "headers",
            "Use ordered headers or a full-value template; the 128-entry limit includes generated CloudEvents headers",
        ),
        (
            {"cloudevents_mode": False},
            "cloudevents_mode",
            "Enable CloudEvents mode to configure event type and source",
        ),
    ],
)
def test_cloud_events_invalid_configuration_blocks_run_and_publish_with_field_findings(
    patch: dict[str, Any], field: str, message: str
) -> None:
    result = WorkflowValidator().collect_findings(_cloud_events_definition(patch))

    assert not result.is_valid
    assert any(
        finding.node_id == "publish" and finding.field_path == f"parameters.{field}" and finding.message == message
        for finding in result.findings
    )
    assert not any(finding.node_id == "publish" and finding.field_path == "parameters" for finding in result.findings)
    assert "sensitive-" not in result.model_dump_json()


@pytest.mark.parametrize("encoding", ["utf-8", "base64"])
@pytest.mark.parametrize(
    ("name", "text", "message"),
    [
        ("ce_dataschema", "/schemas/order", "Enter an absolute URI for the CloudEvents data schema"),
        ("ce_dataschema", "", "Enter an absolute URI for the CloudEvents data schema"),
        ("ce_subject", "", "Enter a non-empty CloudEvents subject"),
        (
            "ce_subject",
            "sensitive-value\n",
            "CloudEvents attributes require valid UTF-8 text without control characters",
        ),
    ],
)
def test_standard_cloud_event_attributes_report_safe_header_value_findings(
    encoding: str, name: str, text: str, message: str
) -> None:
    value = base64.b64encode(text.encode()).decode() if encoding == "base64" else text
    definition = _cloud_events_definition(
        {
            "headers": [
                {"name": "correlation-id", "value": None},
                {"name": name, "value": {"encoding": encoding, "value": value}},
            ]
        }
    )

    result = WorkflowValidator().collect_findings(definition)

    assert not result.is_valid
    assert any(
        finding.node_id == "publish"
        and finding.field_path == "parameters.headers.1.value"
        and finding.message == message
        for finding in result.findings
    )
    assert "sensitive-" not in result.model_dump_json()


@pytest.mark.parametrize("encoding", ["utf-8", "base64"])
@pytest.mark.parametrize("name", ["ce_subject", "ce_dataschema"])
def test_standard_cloud_event_header_expressions_defer_validation(encoding: str, name: str) -> None:
    definition = _cloud_events_definition(
        {"headers": [{"name": name, "value": {"encoding": encoding, "value": "${trigger.attribute}"}}]}
    )

    WorkflowValidator().validate_workflow_definition(definition)


def test_cloud_event_findings_identify_each_invalid_standard_attribute() -> None:
    definition = _cloud_events_definition(
        {
            "ce_source": "not a URI sensitive-source",
            "headers": [
                {"name": "ce_subject", "value": {"encoding": "utf-8", "value": ""}},
                {"name": "ce_dataschema", "value": {"encoding": "utf-8", "value": "/schemas/sensitive-schema"}},
            ],
        }
    )

    result = WorkflowValidator().collect_findings(definition)

    assert {(finding.field_path, finding.message) for finding in result.findings if finding.node_id == "publish"} == {
        ("parameters.ce_source", "Enter a CloudEvents event source URI-reference or template"),
        ("parameters.headers.0.value", "Enter a non-empty CloudEvents subject"),
        ("parameters.headers.1.value", "Enter an absolute URI for the CloudEvents data schema"),
    }
    assert "sensitive-" not in result.model_dump_json()
