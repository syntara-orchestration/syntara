"""Tests for Segment telemetry emitted when a form prompt times out."""

from datetime import UTC, datetime, timedelta
from unittest.mock import Mock, patch
from uuid import uuid4

from syntara.forms.audit.form_prompt import FormPromptExpiredEvent as FormPromptDomainEvent
from syntara.telemetry.events.form_prompt import FormPromptTimedOutEvent as FormPromptTelemetryEvent
from syntara.telemetry.handlers.form_prompt_timed_out import FormPromptTimedOutTelemetryHandler


def _event() -> FormPromptDomainEvent:
    expired_at = datetime.now(UTC)
    return FormPromptDomainEvent(
        prompt_id=uuid4(),
        workflow_id=uuid4(),
        execution_id=uuid4(),
        prompt_node_id="collect_input",
        initiated_by=uuid4(),
        expired_at=expired_at,
        created_at=expired_at - timedelta(seconds=2),
        field_count=3,
        timeout_at=expired_at - timedelta(seconds=1),
    )


def test_timed_out_event_emits_segment_event_with_wait_duration() -> None:
    registry = Mock()
    registry.is_initialized.return_value = True
    registry.entitlement_id = "entitlement-1"
    event = _event()

    with patch(
        "syntara.telemetry.handlers.form_prompt_timed_out.get_telemetry_registry",
        return_value=registry,
    ):
        result = FormPromptTimedOutTelemetryHandler().handle(event)

    assert result is None
    registry.send_event.assert_called_once()
    telemetry_event = registry.send_event.call_args.args[0]
    assert isinstance(telemetry_event, FormPromptTelemetryEvent)
    properties = telemetry_event.to_segment_event()
    assert properties["event"] == "form_prompt_timed_out"
    assert telemetry_event.workflow_execution_id == str(event.execution_id)
    assert telemetry_event.prompt_node_id == event.prompt_node_id
    assert telemetry_event.field_count == 3
    assert telemetry_event.wait_time_ms == 2000
    assert telemetry_event.entitlement_id == "entitlement-1"


def test_timed_out_event_skips_segment_when_registry_is_not_initialized() -> None:
    registry = Mock()
    registry.is_initialized.return_value = False

    with patch(
        "syntara.telemetry.handlers.form_prompt_timed_out.get_telemetry_registry",
        return_value=registry,
    ):
        result = FormPromptTimedOutTelemetryHandler().handle(_event())

    assert result is None
    registry.send_event.assert_not_called()
