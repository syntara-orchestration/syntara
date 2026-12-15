"""Telemetry handler for FormPromptExpiredEvent.

Emits a Segment ``form_prompt_timed_out`` event when a prompt's response window expires.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from syntara.audit.handler import AuditEventHandler
from syntara.forms.audit.form_prompt import FormPromptExpiredEvent
from syntara.telemetry.client import get_telemetry_registry
from syntara.telemetry.events.form_prompt import FormPromptTimedOutEvent as FormPromptTimedOutTelemetryEvent

if TYPE_CHECKING:
    from syntara.audit.models.audit_event import AuditEvent

logger = structlog.stdlib.get_logger(__name__)


class FormPromptTimedOutTelemetryHandler(AuditEventHandler[FormPromptExpiredEvent]):
    """Emits metadata-only timeout telemetry as a side effect."""

    def handle(self, event: FormPromptExpiredEvent) -> AuditEvent | None:
        """Emit telemetry without producing an audit event."""
        try:
            registry = get_telemetry_registry()
            if not registry.is_initialized():
                return None

            wait_time_ms = max(0, int((event.expired_at - event.created_at).total_seconds() * 1000))
            registry.send_event(
                FormPromptTimedOutTelemetryEvent(
                    workflow_execution_id=str(event.execution_id),
                    prompt_node_id=event.prompt_node_id,
                    field_count=event.field_count,
                    wait_time_ms=wait_time_ms,
                    entitlement_id=registry.entitlement_id,
                )
            )
            logger.debug(
                "Emitted form_prompt_timed_out telemetry",
                execution_id=str(event.execution_id),
                prompt_node_id=event.prompt_node_id,
                wait_time_ms=wait_time_ms,
            )
        except Exception:  # noqa: BLE001
            logger.warning("Failed to emit form_prompt_timed_out telemetry (non-fatal)", exc_info=True)

        return None
