"""Tests for execution-target audit event handlers."""

from uuid import uuid4

from syntara.execution_plane.audit.execution_target import (
    ExecutionTargetCreatedEvent,
    ExecutionTargetCreatedHandler,
    ExecutionTargetDefaultDemotedEvent,
    ExecutionTargetDefaultDemotedHandler,
    ExecutionTargetDefaultPromotedEvent,
    ExecutionTargetDefaultPromotedHandler,
    ExecutionTargetDeletedEvent,
    ExecutionTargetDeletedHandler,
    ExecutionTargetUpdatedEvent,
    ExecutionTargetUpdatedHandler,
)


def test_created_handler_normalizes_target_event() -> None:
    target_id = uuid4()
    event = ExecutionTargetCreatedEvent(
        target_id=target_id,
        target_name="batch",
        placement={"type": "kubernetes", "namespace": "workloads"},
        labels={"team": "platform"},
        is_default=True,
    )

    audit_event = ExecutionTargetCreatedHandler().handle(event)
    structured_data = audit_event.structured_data.model_dump(mode="json")

    assert audit_event.event_action == "execution_target_created"
    assert audit_event.event_status is not None
    assert audit_event.event_status.value == "success"
    assert audit_event.resource_urn == f"urn:syntara:execution_target:{target_id}"
    assert audit_event.resource_name == "batch"
    assert structured_data["placement"]["namespace"] == "workloads"
    assert structured_data["labels"] == {"team": "platform"}
    assert structured_data["is_default"] is True


def test_updated_handler_includes_changed_fields() -> None:
    target_id = uuid4()
    event = ExecutionTargetUpdatedEvent(
        target_id=target_id,
        target_name="batch",
        updated_fields=["placement", "is_default"],
        changes={
            "placement": {
                "before": {"type": "kubernetes", "namespace": "default"},
                "after": {"type": "kubernetes", "namespace": "workloads"},
            },
            "is_default": {"before": False, "after": True},
        },
    )

    audit_event = ExecutionTargetUpdatedHandler().handle(event)
    structured_data = audit_event.structured_data.model_dump(mode="json")

    assert audit_event.event_action == "execution_target_updated"
    assert structured_data["updated_fields"] == ["placement", "is_default"]
    assert structured_data["changes"]["is_default"] == {"before": False, "after": True}


def test_deleted_and_promotion_handlers_normalize_target_events() -> None:
    target_id = uuid4()
    deleted = ExecutionTargetDeletedHandler().handle(
        ExecutionTargetDeletedEvent(target_id=target_id, target_name="batch")
    )
    promoted = ExecutionTargetDefaultPromotedHandler().handle(
        ExecutionTargetDefaultPromotedEvent(target_id=target_id, target_name="batch")
    )

    assert deleted.event_action == "execution_target_deleted"
    assert deleted.event_message == "Execution target deletion accepted: batch"
    assert promoted.event_action == "execution_target_default_promoted"
    assert promoted.event_message == "Execution target promoted to default: batch"
    assert deleted.resource_urn == promoted.resource_urn


def test_demotion_handler_normalizes_target_event() -> None:
    target_id = uuid4()
    demoted = ExecutionTargetDefaultDemotedHandler().handle(
        ExecutionTargetDefaultDemotedEvent(target_id=target_id, target_name="old-batch")
    )
    structured_data = demoted.structured_data.model_dump(mode="json")

    assert demoted.event_action == "execution_target_default_demoted"
    assert demoted.event_message == "Execution target demoted from default: old-batch"
    assert demoted.resource_urn == f"urn:syntara:execution_target:{target_id}"
    assert "target_id" not in structured_data
    assert "target_name" not in structured_data
