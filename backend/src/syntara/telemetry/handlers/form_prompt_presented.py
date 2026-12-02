"""Telemetry handler for FormPromptCreatedEvent.

Emits a Segment ``form_prompt_presented`` event when a workflow creates a prompt.
The event is dispatched inside the create transaction, so this best-effort telemetry
call can occur before a later transaction rollback.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from syntara.audit.handler import AuditEventHandler
from syntara.forms.audit.form_prompt import FormPromptCreatedEvent
from syntara.telemetry.client import get_telemetry_registry
from syntara.telemetry.events.form_prompt import FormPromptPresentedEvent as FormPromptPresentedTelemetryEvent

if TYPE_CHECKING:
    from syntara.audit.models.audit_event import AuditEvent

logger = structlog.stdlib.get_logger(__name__)


class FormPromptPresentedTelemetryHandler(AuditEventHandler[FormPromptCreatedEvent]):
    """Emits presentation telemetry as a side effect.

    The source event is dispatched inside the create transaction, so this call can
    precede a later rollback.
    """

    def handle(self, event: FormPromptCreatedEvent) -> AuditEvent | None:
        """Emit telemetry without producing an audit event."""
        try:
            registry = get_telemetry_registry()
            if not registry.is_initialized():
                return None

            registry.send_event(
                FormPromptPresentedTelemetryEvent(
                    workflow_execution_id=str(event.execution_id),
                    prompt_node_id=event.prompt_node_id,
                    field_count=event.field_count,
                    entitlement_id=registry.entitlement_id,
                )
            )
            logger.debug(
                "Emitted form_prompt_presented telemetry",
                execution_id=str(event.execution_id),
                prompt_node_id=event.prompt_node_id,
                field_count=event.field_count,
            )
        except Exception:  # noqa: BLE001
            logger.warning("Failed to emit form_prompt_presented telemetry (non-fatal)", exc_info=True)

        return None
