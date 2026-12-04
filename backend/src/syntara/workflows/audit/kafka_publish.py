"""Audit terminal Kafka Publish outcomes through the platform outbox."""

from dataclasses import dataclass
from typing import Literal
from uuid import UUID, uuid5

from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.audit.handler import AuditEventHandler
from syntara.audit.models.audit_event import AuditEvent, EventCategory, EventSeverity, EventStatus
from syntara.audit.models.structured_data import AuditContextData
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.workflow_engine.activities.kafka_publish_errors import known_publish_error_code
from syntara.workflows.workflow_engine.models.workflow_definition import NodeType

_AUDITED_STATUSES = frozenset(
    {ActivityStatus.COMPLETED, ActivityStatus.FAILED, ActivityStatus.CANCELLED, ActivityStatus.SKIPPED}
)


@dataclass(frozen=True)
class KafkaPublishOutcomeEvent:
    """A final Publish outcome and its separately established delivery certainty."""

    workflow_id: UUID
    execution_id: UUID
    activity_execution_id: UUID
    activity_id: str
    execution_principal_id: UUID
    status: ActivityStatus
    delivery_status: Literal["acknowledged", "not_sent", "unconfirmed"]
    error_code: str | None


class KafkaPublishOutcomeHandler(AuditEventHandler[KafkaPublishOutcomeEvent]):
    """Audit the outcome with workflow and activity identifiers."""

    def handle(self, event: KafkaPublishOutcomeEvent) -> AuditEvent:
        """Describe the action without copying its inputs or result data."""
        acknowledged = event.status == ActivityStatus.COMPLETED
        action_suffix = "acknowledged" if acknowledged else event.status.value
        event_action = f"kafka_publish_{action_suffix}"
        return AuditEvent(
            event_id=uuid5(event.activity_execution_id, event_action),
            event_category=EventCategory.WORKFLOW_EVENT,
            event_severity=EventSeverity.INFO if acknowledged else EventSeverity.WARNING,
            event_status=EventStatus.SUCCESS if acknowledged else EventStatus.ERROR,
            event_action=event_action,
            event_message=f"Kafka Publish action {action_suffix}",
            source_component="syntara.workflows.kafka_publish",
            resource_urn=f"urn:syntara:activity-execution:{event.activity_execution_id}",
            workflow_id=event.workflow_id,
            execution_id=event.execution_id,
            activity_id=event.activity_id,
            actor_id=event.execution_principal_id,
            structured_data=AuditContextData(
                data_type=f"kafka-publish-{action_suffix}",
                activity_execution_id=str(event.activity_execution_id),
                delivery_status=event.delivery_status,
                error_code=event.error_code,
            ),
        )


def is_terminal_kafka_publish(activity: ActivityExecution) -> bool:
    """Test whether a Publish activity has an auditable outcome."""
    return activity.node_type == NodeType.KAFKA_PUBLISH and activity.status in _AUDITED_STATUSES


def stage_kafka_publish_outcome(
    session: AsyncSession,
    activity: ActivityExecution,
    *,
    workflow_id: UUID,
    execution_principal_id: UUID,
    output: dict[str, object] | None,
) -> None:
    """Stage a new terminal transition with its activity update's transaction."""
    if activity.status not in _AUDITED_STATUSES:
        return

    error_code = None
    delivery_status: Literal["acknowledged", "not_sent", "unconfirmed"] = "unconfirmed"
    if activity.status == ActivityStatus.COMPLETED:
        delivery_status = "acknowledged"
    elif activity.status != ActivityStatus.SKIPPED and output and output.get("status") == activity.status.value:
        error_code = known_publish_error_code(output.get("error_code"))
        # An earlier heartbeat can say not_sent even if a subsequent send enqueued.
        if error_code is not None and output.get("delivery_status") == "not_sent":
            delivery_status = "not_sent"

    AuditEventDispatcher.dispatch(
        KafkaPublishOutcomeEvent(
            workflow_id=workflow_id,
            execution_id=activity.execution_id,
            activity_execution_id=activity.id,
            activity_id=activity.activity_name,
            execution_principal_id=execution_principal_id,
            status=activity.status,
            delivery_status=delivery_status,
            error_code=error_code,
        ),
        session=session.sync_session,
    )
