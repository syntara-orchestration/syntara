"""API tests for the publish confirmation gate on Subworkflow Trigger removal.

Publishing a version that removes a Subworkflow Trigger still invoked by published parents returns
409 (confirmation required, exposing only the affected count) unless ``confirm=true`` is passed.
The confirmation remains count-only by design; authorized parent names and links are available in
the separate Used-By view.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import pytest

from syntara.authz.models import RoleAssignment
from syntara.authz.models.project import Project
from syntara.workflows.error_handlers import WorkflowPublishTriggerRemovalConfirmationProblem
from syntara.workflows.models import Workflow, WorkflowVersion

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User


def _def_with_triggers(trigger_ids: list[str]) -> dict[str, Any]:
    triggers: list[dict[str, Any]] = [{"id": "manual1", "type": "manual_trigger", "parameters": {}}]
    triggers += [{"id": tid, "type": "subworkflow_trigger", "parameters": {}} for tid in trigger_ids]
    return {
        "schema_version": "2.0.0",
        "name": "trigger-removal-test",
        "triggers": triggers,
        "nodes": [{"id": "s", "type": "script", "parameters": {"language": "bash", "code": "echo hi"}}],
        "edges": [{"from": "manual1", "to": "s"}],
    }


def _referencing_def(child_id: UUID, trigger_node_id: str) -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "manual1", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "sub",
                "type": "sub_workflow",
                "parameters": {"workflow_id": str(child_id), "trigger_node_id": trigger_node_id, "input_mapping": {}},
            }
        ],
        "edges": [],
    }


def _referencing_def_for_triggers(child_id: UUID, trigger_node_ids: list[str]) -> dict[str, Any]:
    """Build a parent definition with one reference node for each selected trigger."""
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "manual1", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": f"sub_{index}",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(child_id),
                    "trigger_node_id": trigger_node_id,
                    "input_mapping": {},
                },
            }
            for index, trigger_node_id in enumerate(trigger_node_ids)
        ],
        "edges": [],
    }


async def _publish(
    session: AsyncSession, *, created_by: UUID, project_id: UUID, definition: dict[str, Any], name: str
) -> UUID:
    workflow_id = uuid4()
    session.add(Workflow(id=workflow_id, name=name, created_by=created_by, project_id=project_id))
    await session.flush()
    version_id = uuid4()
    session.add(
        WorkflowVersion(
            id=version_id,
            workflow_id=workflow_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=definition,
            created_by=created_by,
        )
    )
    await session.flush()
    workflow = await session.get(Workflow, workflow_id)
    assert workflow is not None
    workflow.is_enabled = True
    workflow.published_version_id = version_id
    await session.commit()
    return workflow_id


@pytest.mark.asyncio
async def test_publish_removing_referenced_trigger_requires_confirmation(
    admin_client: AsyncClient, test_db_session: AsyncSession, test_user, test_project_id
) -> None:
    """Publishing a version that drops a referenced trigger returns 409 with only the count."""
    project_id = UUID(str(test_project_id))

    # Child: v1 (published) has subworkflow trigger T1; v2 (draft) drops it.
    child_id = uuid4()
    test_db_session.add(
        Workflow(id=child_id, name=f"child-{uuid4().hex[:8]}", created_by=test_user.id, project_id=project_id)
    )
    await test_db_session.flush()
    v1_id = uuid4()
    test_db_session.add(
        WorkflowVersion(
            id=v1_id,
            workflow_id=child_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=_def_with_triggers(["T1"]),
            created_by=test_user.id,
        )
    )
    v2_id = uuid4()
    test_db_session.add(
        WorkflowVersion(
            id=v2_id,
            workflow_id=child_id,
            version=2,
            schema_version="2.0.0",
            workflow_definition=_def_with_triggers([]),
            created_by=test_user.id,
        )
    )
    await test_db_session.flush()
    child = await test_db_session.get(Workflow, child_id)
    assert child is not None
    child.is_enabled = True
    child.published_version_id = v1_id
    await test_db_session.commit()

    parent_name = f"parent-{uuid4().hex[:8]}"
    parent = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_referencing_def(child_id, "T1"),
        name=parent_name,
    )

    resp = await admin_client.post(f"/api/v1/workflows/{child_id}/versions/2/publish", json={})
    assert resp.status_code == 409
    body = resp.json()
    assert body["code"] == "WORKFLOW_PUBLISH_TRIGGER_REMOVAL_CONFIRMATION_REQUIRED"
    assert body["affected_count"] == 1
    assert resp.headers["content-type"].startswith("application/problem+json")
    # Parses as the confirmation model (count present as a positive int).
    WorkflowPublishTriggerRemovalConfirmationProblem.model_validate(body)
    assert str(parent) not in resp.text
    assert parent_name not in resp.text
    # An unconfirmed request leaves the currently published trigger set unchanged.
    await test_db_session.refresh(child)
    assert child.published_version_id == v1_id

    confirmed = await admin_client.post(f"/api/v1/workflows/{child_id}/versions/2/publish?confirm=true", json={})
    assert confirmed.status_code == 200
    await test_db_session.refresh(child)
    assert child.published_version_id == v2_id


@pytest.mark.asyncio
async def test_removing_one_of_multiple_triggers_counts_only_affected_distinct_parents(
    admin_client: AsyncClient,
    auth_as: Callable[[User], None],
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Removing T1 warns for T1 callers once each, while T2-only callers remain unaffected."""
    project_id = UUID(str(test_project_id))
    other_project = Project(name=f"other-{uuid4().hex[:8]}", created_by=test_user.id)
    test_db_session.add(other_project)
    await test_db_session.commit()
    child_id = uuid4()
    test_db_session.add(
        Workflow(id=child_id, name=f"child-{uuid4().hex[:8]}", created_by=test_user.id, project_id=project_id)
    )
    await test_db_session.flush()
    v1_id = uuid4()
    v2_id = uuid4()
    test_db_session.add_all(
        [
            WorkflowVersion(
                id=v1_id,
                workflow_id=child_id,
                version=1,
                schema_version="2.0.0",
                workflow_definition=_def_with_triggers(["T1", "T2"]),
                created_by=test_user.id,
            ),
            WorkflowVersion(
                id=v2_id,
                workflow_id=child_id,
                version=2,
                schema_version="2.0.0",
                workflow_definition=_def_with_triggers(["T2"]),
                created_by=test_user.id,
            ),
        ]
    )
    await test_db_session.flush()
    child = await test_db_session.get(Workflow, child_id)
    assert child is not None
    child.is_enabled = True
    child.published_version_id = v1_id
    await test_db_session.commit()

    parent_t1 = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_referencing_def(child_id, "T1"),
        name=f"parent-t1-{uuid4().hex[:8]}",
    )
    parent_t2 = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=other_project.id,
        definition=_referencing_def(child_id, "T2"),
        name=f"hidden-parent-t2-{uuid4().hex[:8]}",
    )
    parent_both_name = f"parent-both-{uuid4().hex[:8]}"
    parent_both = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=other_project.id,
        definition=_referencing_def_for_triggers(child_id, ["T1", "T2"]),
        name=parent_both_name,
    )

    scoped = await user_factory(username=f"scoped-{uuid4().hex[:6]}", email=f"scoped-{uuid4().hex[:6]}@example.com")
    test_db_session.add(RoleAssignment(principal_id=scoped.id, project_id=project_id, role_name="project-admin"))
    await test_db_session.commit()
    auth_as(scoped)

    warning = await admin_client.post(f"/api/v1/workflows/{child_id}/versions/2/publish", json={})
    assert warning.status_code == 409
    body = warning.json()
    assert body["code"] == "WORKFLOW_PUBLISH_TRIGGER_REMOVAL_CONFIRMATION_REQUIRED"
    assert body["affected_count"] == 2  # parent_t1 and parent_both, counted once each
    assert str(parent_t1) not in warning.text
    assert str(parent_t2) not in warning.text
    assert str(parent_both) not in warning.text
    assert parent_both_name not in warning.text
    await test_db_session.refresh(child)
    assert child.published_version_id == v1_id

    confirmed = await admin_client.post(f"/api/v1/workflows/{child_id}/versions/2/publish?confirm=true", json={})
    assert confirmed.status_code == 200
    await test_db_session.refresh(child)
    assert child.published_version_id == v2_id


@pytest.mark.asyncio
async def test_publish_without_trigger_removal_needs_no_confirmation(
    admin_client: AsyncClient, test_db_session: AsyncSession, test_user, test_project_id
) -> None:
    """Removing an unreferenced trigger does not warn callers of a retained trigger."""
    project_id = UUID(str(test_project_id))
    child_id = uuid4()
    test_db_session.add(
        Workflow(id=child_id, name=f"child-{uuid4().hex[:8]}", created_by=test_user.id, project_id=project_id)
    )
    await test_db_session.flush()
    v1_id = uuid4()
    test_db_session.add(
        WorkflowVersion(
            id=v1_id,
            workflow_id=child_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=_def_with_triggers(["T1", "T2"]),
            created_by=test_user.id,
        )
    )
    v2_id = uuid4()
    test_db_session.add(
        WorkflowVersion(
            id=v2_id,
            workflow_id=child_id,
            version=2,
            schema_version="2.0.0",
            workflow_definition=_def_with_triggers(["T1"]),
            created_by=test_user.id,
        )
    )
    await test_db_session.flush()
    child = await test_db_session.get(Workflow, child_id)
    assert child is not None
    child.is_enabled = True
    child.published_version_id = v1_id
    await test_db_session.commit()

    await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_referencing_def(child_id, "T1"),
        name=f"parent-{uuid4().hex[:8]}",
    )

    resp = await admin_client.post(f"/api/v1/workflows/{child_id}/versions/2/publish", json={})
    assert resp.status_code == 200
    await test_db_session.refresh(child)
    assert child.published_version_id == v2_id
