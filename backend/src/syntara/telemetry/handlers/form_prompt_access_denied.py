"""Telemetry handler for FormPromptAccessDeniedEvent.

Emits a Segment ``form_prompt_access_denied`` event for responder-list denials.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from syntara.audit.handler import AuditEventHandler
from syntara.forms.audit.form_prompt import FormPromptAccessDeniedEvent
from syntara.telemetry.client import get_telemetry_registry
from syntara.telemetry.events.form_prompt import FormPromptAccessDeniedEvent as FormPromptAccessDeniedTelemetryEvent

if TYPE_CHECKING:
    from syntara.audit.models.audit_event import AuditEvent

logger = structlog.stdlib.get_logger(__name__)


class FormPromptAccessDeniedTelemetryHandler(AuditEventHandler[FormPromptAccessDeniedEvent]):
    """Emits metadata-only responder denial telemetry as a side effect."""

    def handle(self, event: FormPromptAccessDeniedEvent) -> AuditEvent | None:
        """Emit telemetry without producing an audit event."""
        try:
            registry = get_telemetry_registry()
            if not registry.is_initialized():
                return None

            registry.send_event(
                FormPromptAccessDeniedTelemetryEvent(
                    workflow_execution_id=str(event.execution_id),
                    prompt_node_id=event.prompt_node_id,
                    action=event.action,
                    entitlement_id=registry.entitlement_id,
                )
            )
            logger.debug(
                "Emitted form_prompt_access_denied telemetry",
                execution_id=str(event.execution_id),
                prompt_node_id=event.prompt_node_id,
                action=event.action,
            )
        except Exception:  # noqa: BLE001
            logger.warning("Failed to emit form_prompt_access_denied telemetry (non-fatal)", exc_info=True)

        return None
