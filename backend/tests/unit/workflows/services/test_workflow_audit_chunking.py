"""Tests for bounded workflow deletion audit payloads."""

import json
from uuid import uuid4

import pytest

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.audit.truncation import DEFAULT_MAX_PAYLOAD_BYTES, enforce_payload_limit
from syntara.workflows.audit.workflow_lifecycle import WorkflowAction, WorkflowLifecycleEvent, WorkflowLifecycleHandler
from syntara.workflows.audit.workflow_version import WorkflowVersionPublishedEvent, WorkflowVersionPublishedHandler
from syntara.workflows.services.workflow_service import WorkflowService


def test_delete_parent_references_are_split_without_losing_ids_or_names(monkeypatch: pytest.MonkeyPatch) -> None:
    actor_id = uuid4()
    parent_ids = [uuid4() for _ in range(25)]
    parent_names = [f"Parent workflow {index} " + ("漢" * 240) for index in range(len(parent_ids))]
    emitted: list[object] = []
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", lambda event: emitted.append(event))

    service = WorkflowService.__new__(WorkflowService)
    service._audit_actor_id = actor_id
    service._emit_lifecycle_event(
        workflow_id=uuid4(),
        workflow_name="Child workflow",
        action=WorkflowAction.DELETED,
        referencing_parent_ids=parent_ids,
        referencing_parent_names=parent_names,
    )

    events = [event for event in emitted if isinstance(event, WorkflowLifecycleEvent)]
    assert len(events) > 1
    assert [event.referencing_parent_chunk_index for event in events] == list(range(1, len(events) + 1))
    assert all(event.referencing_parent_chunk_count == len(events) for event in events)
    assert all(event.referencing_parent_total_count == len(parent_ids) for event in events)
    assert all(event.referencing_parent_batch_id == events[0].referencing_parent_batch_id for event in events)
    assert all(event.referencing_parent_ids for event in events)
    assert [parent_id for event in events for parent_id in event.referencing_parent_ids or []] == parent_ids
    assert [name for event in events for name in event.referencing_parent_names or []] == parent_names
    lifecycle_actions = [WorkflowLifecycleHandler().handle(event).event_action for event in events]
    assert lifecycle_actions[0] == "workflow_deleted"
    assert set(lifecycle_actions[1:]) == {"workflow_deleted_parent_reference_chunk"}

    for event in events:
        structured = WorkflowLifecycleHandler().handle(event).structured_data
        structured.cluster_id = "cluster-eu-1"
        bounded = enforce_payload_limit(structured, DEFAULT_MAX_PAYLOAD_BYTES)
        payload = bounded.model_dump(exclude_none=True)
        assert payload["referencing_parent_ids"] == [str(parent_id) for parent_id in event.referencing_parent_ids or []]
        assert payload["referencing_parent_names"] == event.referencing_parent_names
        assert len(json.dumps(payload).encode()) <= DEFAULT_MAX_PAYLOAD_BYTES


def test_trigger_removal_publish_references_are_split_without_losing_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    parent_ids = [uuid4() for _ in range(500)]
    emitted: list[object] = []
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", lambda event: emitted.append(event))

    service = WorkflowService.__new__(WorkflowService)
    service._emit_version_published_audit(
        workflow_id=uuid4(),
        version=2,
        workflow_name="Child workflow",
        project_id=uuid4(),
        published_version_id=uuid4(),
        user_id=uuid4(),
        referencing_parent_ids=parent_ids,
    )

    events = [event for event in emitted if isinstance(event, WorkflowVersionPublishedEvent)]
    assert len(events) > 1
    assert [event.referencing_parent_chunk_index for event in events] == list(range(1, len(events) + 1))
    assert all(event.referencing_parent_chunk_count == len(events) for event in events)
    assert all(event.referencing_parent_total_count == len(parent_ids) for event in events)
    assert [parent_id for event in events for parent_id in event.referencing_parent_ids or []] == parent_ids
    publish_actions = [WorkflowVersionPublishedHandler().handle(event).event_action for event in events]
    assert publish_actions[0] == "workflow_version_published"
    assert set(publish_actions[1:]) == {"workflow_version_published_parent_reference_chunk"}

    for event in events:
        structured = WorkflowVersionPublishedHandler().handle(event).structured_data
        structured.cluster_id = "cluster-eu-1"
        bounded = enforce_payload_limit(structured, DEFAULT_MAX_PAYLOAD_BYTES)
        payload = bounded.model_dump(exclude_none=True)
        assert payload["referencing_parent_ids"] == [str(parent_id) for parent_id in event.referencing_parent_ids or []]
        assert len(json.dumps(payload).encode()) <= DEFAULT_MAX_PAYLOAD_BYTES
