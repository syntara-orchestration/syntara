"""Cross-endpoint RBAC and dependency-impact consistency tests."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import pytest

from syntara.workflows.models import Workflow, WorkflowVersion

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User


pytestmark = pytest.mark.usefixtures("ep_deletion_acknowledged")


def _child_definition(trigger_ids: list[str], *, remove_t1_output: bool = False) -> dict[str, Any]:
    triggers = []
    for trigger_id in trigger_ids:
        properties = {} if remove_t1_output and trigger_id == "trigger_t1" else {"result": {"type": "string"}}
        triggers.append(
            {
                "id": trigger_id,
                "type": "subworkflow_trigger",
                "parameters": {
                    "output_schema": {"type": "object", "properties": properties},
                    "output_mapping": {"result": "${produce.stdout}"} if properties else {},
                },
            }
        )
    return {
        "schema_version": "2.1.0",
        "name": "dependency-consistency-child",
        "triggers": triggers,
        "nodes": [{"id": "produce", "type": "script_bash", "parameters": {"code": "echo result"}}],
        "edges": [{"from": trigger_id, "to": "produce"} for trigger_id in trigger_ids],
    }


def _parent_definition(child_id: UUID, trigger_id: str) -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "parent_start", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": f"invoke_{trigger_id}",
                "name": f"Invoke {trigger_id}",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(child_id),
                    "trigger_node_id": trigger_id,
                    "input_mapping": {},
                },
            }
        ],
        "edges": [],
    }


async def _publish_parent(
    session: AsyncSession,
    *,
    created_by: UUID,
    project_id: UUID,
    child_id: UUID,
    trigger_id: str,
    name: str,
) -> UUID:
    parent_id = uuid4()
    session.add(Workflow(id=parent_id, name=name, created_by=created_by, project_id=project_id))
    await session.flush()
    version_id = uuid4()
    session.add(
        WorkflowVersion(
            id=version_id,
            workflow_id=parent_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=_parent_definition(child_id, trigger_id),
            created_by=created_by,
        )
    )
    await session.flush()
    parent = await session.get(Workflow, parent_id)
    assert parent is not None
    parent.is_enabled = True
    parent.published_version_id = version_id
    await session.commit()
    return parent_id


async def _create_child_with_versions(session: AsyncSession, *, created_by: UUID, project_id: UUID) -> UUID:
    child_id = uuid4()
    version_ids = {version: uuid4() for version in (1, 2, 3)}
    child = Workflow(
        id=child_id,
        name=f"child-{uuid4().hex[:8]}",
        created_by=created_by,
        project_id=project_id,
        current_version=3,
        is_enabled=False,
    )
    session.add(child)
    await session.flush()
    definitions = {
        1: _child_definition(["trigger_t1", "trigger_t2"]),
        2: _child_definition(["trigger_t1", "trigger_t2"], remove_t1_output=True),
        3: _child_definition(["trigger_t2"]),
    }
    session.add_all(
        [
            WorkflowVersion(
                id=version_ids[version],
                workflow_id=child_id,
                version=version,
                schema_version="2.0.0",
                workflow_definition=definition,
                created_by=created_by,
            )
            for version, definition in definitions.items()
        ]
    )
    await session.flush()
    child.published_version_id = version_ids[1]
    child.is_enabled = True
    await session.commit()
    return child_id


async def _assert_used_by_counts(
    client: AsyncClient, child_id: UUID, visible_parent_ids: set[UUID], hidden_parent_name: str
) -> None:
    used_by = await client.get(f"/api/v1/workflows/{child_id}/used_by")
    assert used_by.status_code == 200
    body = used_by.json()
    assert body["referencing_parent_count"] == 3
    assert {resource["id"] for resource in body["resources"]} == {str(parent_id) for parent_id in visible_parent_ids}
    assert hidden_parent_name not in used_by.text

    batch_counts = await client.get(f"/api/v1/workflows/used_by_counts?workflow_ids={child_id}")
    assert batch_counts.status_code == 200
    assert batch_counts.json()["counts"] == [{"workflow_id": str(child_id), "referencing_parent_count": 3}]


async def _assert_output_review_rbac(
    client: AsyncClient,
    child_id: UUID,
    visible_t1: UUID,
    hidden_t1: UUID,
    hidden_t1_name: str,
    visible_t2: UUID,
) -> None:
    response = await client.post(
        f"/api/v1/workflows/{child_id}/check_subworkflow_output_contract_changes",
        json={"workflow_definition": _child_definition(["trigger_t1", "trigger_t2"], remove_t1_output=True)},
    )
    assert response.status_code == 200
    assert [item["workflow_id"] for item in response.json()["parent_workflows"]] == [str(visible_t1)]
    assert str(hidden_t1) not in response.text
    assert hidden_t1_name not in response.text
    assert str(visible_t2) not in response.text


async def _assert_trigger_removal_count_only(
    client: AsyncClient,
    child_id: UUID,
    visible_t1: UUID,
    visible_t1_name: str,
    hidden_t1: UUID,
    hidden_t1_name: str,
) -> None:
    response = await client.post(f"/api/v1/workflows/{child_id}/versions/3/publish", json={})
    assert response.status_code == 409
    assert response.json()["code"] == "WORKFLOW_PUBLISH_TRIGGER_REMOVAL_CONFIRMATION_REQUIRED", response.text
    assert response.json()["affected_count"] == 2
    assert str(visible_t1) not in response.text
    assert str(hidden_t1) not in response.text
    assert visible_t1_name not in response.text
    assert hidden_t1_name not in response.text


async def _assert_delete_count_only(
    client: AsyncClient, child_id: UUID, hidden_parent_id: UUID, hidden_name: str
) -> None:
    response = await client.delete(f"/api/v1/workflows/{child_id}")
    assert response.status_code == 409
    assert response.json()["code"] == "WORKFLOW_REFERENCED_CONFIRMATION_REQUIRED"
    assert response.json()["referencing_count"] == 3
    assert str(hidden_parent_id) not in response.text
    assert hidden_name not in response.text


@pytest.mark.asyncio
async def test_dependency_totals_and_visible_details_match_across_impact_endpoints(
    admin_client: AsyncClient,
    auth_as: Callable[[User], None],
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """One scoped caller sees consistent totals and only authorized parent details across APIs."""
    from syntara.authz.models import RoleAssignment
    from syntara.authz.models.project import Project

    visible_project_id = UUID(test_project_id)
    hidden_project = Project(name=f"hidden-{uuid4().hex[:8]}", created_by=test_user.id)
    test_db_session.add(hidden_project)
    await test_db_session.flush()
    child_id = await _create_child_with_versions(
        test_db_session, created_by=test_user.id, project_id=visible_project_id
    )

    visible_t1_name = f"visible-t1-{uuid4().hex[:8]}"
    hidden_t1_name = f"hidden-t1-{uuid4().hex[:8]}"
    visible_t2_name = f"visible-t2-{uuid4().hex[:8]}"
    visible_t1 = await _publish_parent(
        test_db_session,
        created_by=test_user.id,
        project_id=visible_project_id,
        child_id=child_id,
        trigger_id="trigger_t1",
        name=visible_t1_name,
    )
    hidden_t1 = await _publish_parent(
        test_db_session,
        created_by=test_user.id,
        project_id=hidden_project.id,
        child_id=child_id,
        trigger_id="trigger_t1",
        name=hidden_t1_name,
    )
    visible_t2 = await _publish_parent(
        test_db_session,
        created_by=test_user.id,
        project_id=visible_project_id,
        child_id=child_id,
        trigger_id="trigger_t2",
        name=visible_t2_name,
    )

    scoped_user = await user_factory(
        username=f"scoped-{uuid4().hex[:6]}",
        email=f"scoped-{uuid4().hex[:6]}@example.com",
    )
    test_db_session.add(
        RoleAssignment(principal_id=scoped_user.id, project_id=visible_project_id, role_name="project-admin")
    )
    await test_db_session.commit()
    auth_as(scoped_user)

    await _assert_used_by_counts(admin_client, child_id, {visible_t1, visible_t2}, hidden_t1_name)
    await _assert_output_review_rbac(admin_client, child_id, visible_t1, hidden_t1, hidden_t1_name, visible_t2)
    await _assert_trigger_removal_count_only(
        admin_client, child_id, visible_t1, visible_t1_name, hidden_t1, hidden_t1_name
    )
    await _assert_delete_count_only(admin_client, child_id, hidden_t1, hidden_t1_name)
