"""Execution-target lifecycle audit events and handlers."""

from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from syntara.audit.handler import AuditEventHandler
from syntara.audit.models.audit_event import (
    AuditEvent,
    EventCategory,
    EventSeverity,
    EventStatus,
)
from syntara.audit.models.structured_data import AuditContextData


@dataclass
class ExecutionTargetCreatedEvent:
    """Domain event representing a successful execution-target creation."""

    target_id: UUID
    target_name: str
    placement: dict[str, Any]
    labels: dict[str, str]
    is_default: bool


@dataclass
class ExecutionTargetUpdatedEvent:
    """Domain event representing a successful execution-target update."""

    target_id: UUID
    target_name: str
    updated_fields: list[str] = field(default_factory=list)
    changes: dict[str, Any] = field(default_factory=dict)


@dataclass
class ExecutionTargetDeletedEvent:
    """Domain event representing acceptance of an execution-target deletion."""

    target_id: UUID
    target_name: str


@dataclass
class ExecutionTargetDefaultPromotedEvent:
    """Domain event representing promotion of an execution target to default."""

    target_id: UUID
    target_name: str


@dataclass
class ExecutionTargetDefaultDemotedEvent:
    """Domain event representing demotion of the default execution target."""

    target_id: UUID
    target_name: str


def _audit_event(
    *,
    event_action: str,
    event_message: str,
    data_type: str,
    target_id: UUID,
    target_name: str,
    context: dict[str, object],
) -> AuditEvent:
    data = AuditContextData.model_validate({"data_type": data_type, **context})
    return AuditEvent(
        event_category=EventCategory.USER_ACTION,
        event_severity=EventSeverity.INFO,
        event_status=EventStatus.SUCCESS,
        event_action=event_action,
        event_message=event_message,
        source_component="syntara.execution_plane.facade",
        structured_data=data,
        resource_urn=f"urn:syntara:execution_target:{target_id}",
        resource_name=target_name,
    )


class ExecutionTargetCreatedHandler(AuditEventHandler[ExecutionTargetCreatedEvent]):
    """Maps an execution-target creation event to a normalized audit event."""

    def handle(self, event: ExecutionTargetCreatedEvent) -> AuditEvent:
        """Normalize a creation event."""
        return _audit_event(
            event_action="execution_target_created",
            event_message=f"Execution target created: {event.target_name}",
            data_type="execution-target-create-context",
            target_id=event.target_id,
            target_name=event.target_name,
            context={
                "placement": event.placement,
                "labels": event.labels,
                "is_default": event.is_default,
            },
        )


class ExecutionTargetUpdatedHandler(AuditEventHandler[ExecutionTargetUpdatedEvent]):
    """Maps an execution-target update event to a normalized audit event."""

    def handle(self, event: ExecutionTargetUpdatedEvent) -> AuditEvent:
        """Normalize an update event."""
        return _audit_event(
            event_action="execution_target_updated",
            event_message=f"Execution target updated: {event.target_name}",
            data_type="execution-target-update-context",
            target_id=event.target_id,
            target_name=event.target_name,
            context={
                "updated_fields": event.updated_fields,
                "changes": event.changes,
            },
        )


class ExecutionTargetDeletedHandler(AuditEventHandler[ExecutionTargetDeletedEvent]):
    """Maps an execution-target deletion event to a normalized audit event."""

    def handle(self, event: ExecutionTargetDeletedEvent) -> AuditEvent:
        """Normalize a deletion-acceptance event."""
        return _audit_event(
            event_action="execution_target_deleted",
            event_message=f"Execution target deletion accepted: {event.target_name}",
            data_type="execution-target-delete-context",
            target_id=event.target_id,
            target_name=event.target_name,
            context={},
        )


class ExecutionTargetDefaultPromotedHandler(AuditEventHandler[ExecutionTargetDefaultPromotedEvent]):
    """Maps a default-target promotion event to a normalized audit event."""

    def handle(self, event: ExecutionTargetDefaultPromotedEvent) -> AuditEvent:
        """Normalize a default-promotion event."""
        return _audit_event(
            event_action="execution_target_default_promoted",
            event_message=f"Execution target promoted to default: {event.target_name}",
            data_type="execution-target-default-promotion-context",
            target_id=event.target_id,
            target_name=event.target_name,
            context={},
        )


class ExecutionTargetDefaultDemotedHandler(AuditEventHandler[ExecutionTargetDefaultDemotedEvent]):
    """Maps a default-target demotion event to a normalized audit event."""

    def handle(self, event: ExecutionTargetDefaultDemotedEvent) -> AuditEvent:
        """Normalize a default-demotion event."""
        return _audit_event(
            event_action="execution_target_default_demoted",
            event_message=f"Execution target demoted from default: {event.target_name}",
            data_type="execution-target-default-demotion-context",
            target_id=event.target_id,
            target_name=event.target_name,
            context={},
        )
