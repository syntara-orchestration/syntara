"""Tests for Segment telemetry emitted when a responder is denied."""

from unittest.mock import Mock, patch
from uuid import uuid4

from syntara.forms.audit.form_prompt import FormPromptAccessDeniedEvent as FormPromptDomainEvent
from syntara.telemetry.events.form_prompt import FormPromptAccessDeniedEvent as FormPromptTelemetryEvent
from syntara.telemetry.handlers.form_prompt_access_denied import FormPromptAccessDeniedTelemetryHandler


def _event() -> FormPromptDomainEvent:
    return FormPromptDomainEvent(
        prompt_id=uuid4(),
        execution_id=uuid4(),
        prompt_node_id="collect_input",
        user_id=uuid4(),
        username="alice",
    )


def test_access_denied_event_emits_metadata_only_segment_event() -> None:
    registry = Mock()
    registry.is_initialized.return_value = True
    registry.entitlement_id = "entitlement-1"
    event = _event()

    with patch(
        "syntara.telemetry.handlers.form_prompt_access_denied.get_telemetry_registry",
        return_value=registry,
    ):
        result = FormPromptAccessDeniedTelemetryHandler().handle(event)

    assert result is None
    registry.send_event.assert_called_once()
    telemetry_event = registry.send_event.call_args.args[0]
    assert isinstance(telemetry_event, FormPromptTelemetryEvent)
    segment_event = telemetry_event.to_segment_event()
    properties = segment_event["properties"]
    assert segment_event["event"] == "form_prompt_access_denied"
    assert telemetry_event.workflow_execution_id == str(event.execution_id)
    assert telemetry_event.prompt_node_id == event.prompt_node_id
    assert telemetry_event.action == "submit"
    assert telemetry_event.entitlement_id == "entitlement-1"
    assert isinstance(properties, dict)
    assert not {"user_id", "username", "group_id", "project_name"}.intersection(properties)


def test_access_denied_event_skips_segment_when_registry_is_not_initialized() -> None:
    registry = Mock()
    registry.is_initialized.return_value = False

    with patch(
        "syntara.telemetry.handlers.form_prompt_access_denied.get_telemetry_registry",
        return_value=registry,
    ):
        result = FormPromptAccessDeniedTelemetryHandler().handle(_event())

    assert result is None
    registry.send_event.assert_not_called()
