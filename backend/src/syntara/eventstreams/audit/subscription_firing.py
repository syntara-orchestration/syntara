"""Audit Kafka Subscribe handoff after confirmed Temporal acceptance."""

from dataclasses import dataclass
from uuid import UUID, uuid5

from syntara.audit.handler import AuditEventHandler
from syntara.audit.models.audit_event import AuditEvent, EventCategory, EventStatus
from syntara.audit.models.structured_data import AuditContextData
from syntara.core.models.principal import PrincipalType


@dataclass(frozen=True)
class EventSubscriptionFiredEvent:
    """Identifiers for the originally accepted subscription and workflow run."""

    workflow_id: UUID
    subscription_id: UUID
    execution_id: UUID
    temporal_run_id: str
    execution_principal_id: UUID
    workflow_version_id: UUID
    configuration_revision: int


class EventSubscriptionFiredHandler(AuditEventHandler[EventSubscriptionFiredEvent]):
    """Report a confirmed firing without exposing the delivered record."""

    def handle(self, event: EventSubscriptionFiredEvent) -> AuditEvent:
        """Map the accepted delivery's identifiers to a platform audit event."""
        return AuditEvent(
            event_id=uuid5(event.execution_id, f"event_subscription_fired:{event.temporal_run_id}"),
            event_category=EventCategory.WORKFLOW_EVENT,
            event_status=EventStatus.SUCCESS,
            event_action="event_subscription_fired",
            event_message="Event subscription scheduled a workflow execution",
            source_component="syntara.eventstreams.subscription",
            resource_urn=f"urn:syntara:event-subscription:{event.subscription_id}",
            actor_id=event.execution_principal_id,
            actor_type=PrincipalType.SERVICE,
            workflow_id=event.workflow_id,
            execution_id=event.execution_id,
            structured_data=AuditContextData(
                data_type="event-subscription-firing",
                subscription_id=str(event.subscription_id),
                workflow_version_id=str(event.workflow_version_id),
                configuration_revision=event.configuration_revision,
            ),
        )
