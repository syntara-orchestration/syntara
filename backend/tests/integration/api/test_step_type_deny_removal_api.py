"""An admin lifts a step-type deny through the API and can save again.

The deny is set up and removed only through the HTTP API (role, then role
assignment), with real policy resolution and real Rego evaluation. The
authorization result cache stays enabled and is never cleared by hand: the
removal call alone must make the change effective for the next save.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID

import pytest
from sqlmodel import col, func, select

from syntara.authz import engine
from syntara.authz.models import Project, RoleAssignment
from syntara.core.models.group import Group
from syntara.workflows.models import Workflow, WorkflowVersion
from tests.helpers.workflow import bash_step_deny_statement, create_minimal_workflow_definition

if TYPE_CHECKING:
    from httpx import AsyncClient, Response
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

WORKFLOWS_URL = "/api/v1/workflows"
ROLES_URL = "/api/v1/roles"
ROLE_ASSIGNMENTS_URL = "/api/v1/role_assignments"
PROJECTS_URL = "/api/v1/projects"

# (scope of the assignment, who receives it, which endpoint creates and removes it)
SCENARIOS = [
    pytest.param("global", "authenticated", "role_assignments", id="global-deny-on-authenticated-group"),
    pytest.param("project", "admin", "project_role_assignments", id="project-deny-on-admin-via-project-endpoint"),
    pytest.param("project", "authenticated", "role_assignments", id="project-deny-on-authenticated-group"),
]


def _bash_definition(code: str) -> dict[str, Any]:
    definition = create_minimal_workflow_definition(activity_type="script_bash")
    definition["nodes"][0]["parameters"] = {"code": code}
    return definition


def _bash_code(definition: dict[str, Any]) -> str:
    bash_step = next(node for node in definition["nodes"] if node["type"] == "script_bash")
    return str(bash_step["parameters"]["code"])


async def _project(db: AsyncSession, name: str) -> Project:
    project = Project(name=name, labels={})
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return project


async def _stored(
    session_factory: async_sessionmaker[AsyncSession], workflow_id: UUID
) -> tuple[Workflow, int, WorkflowVersion]:
    """Re-read the workflow, its version count and its current version from the database."""
    async with session_factory() as fresh:
        workflow = await fresh.get(Workflow, workflow_id)
        assert workflow is not None
        count = (
            await fresh.exec(
                select(func.count()).select_from(WorkflowVersion).where(WorkflowVersion.workflow_id == workflow_id)
            )
        ).one()
        current = (
            await fresh.exec(
                select(WorkflowVersion).where(
                    WorkflowVersion.workflow_id == workflow_id,
                    WorkflowVersion.version == workflow.current_version,
                )
            )
        ).one()
        return workflow, count, current


async def _assignment_exists(session_factory: async_sessionmaker[AsyncSession], assignment_id: UUID) -> bool:
    async with session_factory() as fresh:
        return (
            await fresh.exec(select(RoleAssignment.id).where(col(RoleAssignment.id) == assignment_id))
        ).first() is not None


async def _assign_deny(
    client: AsyncClient,
    db: AsyncSession,
    admin: User,
    project: Project,
    *,
    scope: str,
    target: str,
    endpoint: str,
) -> tuple[str, UUID]:
    """Create a deny role and assign it through the API; return the removal URL and assignment id."""
    policy_name = f"test-deny-bash-{scope}"
    policy_scope = "project" if scope == "project" else "any"
    policy = await client.post(
        "/api/v1/policies",
        json={
            "name": policy_name,
            "project_id": str(project.id) if scope == "project" else None,
            "statements": [bash_step_deny_statement(policy_scope)],
        },
    )
    assert policy.status_code == 201, policy.text
    role_body: dict[str, Any] = {"name": f"no-bash-{scope}-{target}", "policies": [policy_name]}
    if scope == "project":
        # Project-only policies can only go into a role that belongs to the project.
        role_body["project_id"] = str(project.id)
    role = await client.post(ROLES_URL, json=role_body)
    assert role.status_code == 201, role.text

    body: dict[str, Any] = {"role_name": role.json()["name"]}
    if target == "authenticated":
        group = (await db.exec(select(Group).where(Group.name == "authenticated"))).one()
        body["group_id"] = str(group.id)
    else:
        body["principal_id"] = str(admin.id)

    if endpoint == "project_role_assignments":
        base = f"{PROJECTS_URL}/{project.id}/role_assignments"
    else:
        base = ROLE_ASSIGNMENTS_URL
        if scope == "project":
            body["project_id"] = str(project.id)
    created = await client.post(base, json=body)
    assert created.status_code == 201, created.text
    assignment_id = UUID(created.json()["id"])
    return f"{base}/{assignment_id}", assignment_id


async def _save(client: AsyncClient, workflow_id: UUID, code: str) -> Response:
    return await client.patch(f"{WORKFLOWS_URL}/{workflow_id}", json={"workflow_definition": _bash_definition(code)})


@pytest.mark.asyncio
@pytest.mark.parametrize(("scope", "target", "endpoint"), SCENARIOS)
async def test_removing_the_deny_assignment_through_the_api_lets_the_admin_save_again(
    admin_client: AsyncClient,
    admin_user: User,
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    scope: str,
    target: str,
    endpoint: str,
) -> None:
    # The result cache is live for the whole scenario, so a stale cached deny would show.
    assert engine._authz_cache is not None

    db = test_db_session
    project = await _project(db, "payments")
    created = await admin_client.post(
        WORKFLOWS_URL,
        json={"name": "governed", "project_id": str(project.id), "workflow_definition": _bash_definition("v1")},
    )
    assert created.status_code == 201, created.text
    workflow_id = UUID(created.json()["id"])
    # An allowed save first, so the cache holds an allow result for this admin and step type.
    assert (await _save(admin_client, workflow_id, "v2")).status_code == 200

    removal_url, assignment_id = await _assign_deny(
        admin_client, db, admin_user, project, scope=scope, target=target, endpoint=endpoint
    )

    refused = await _save(admin_client, workflow_id, "v3")
    assert refused.status_code == 403, refused.text
    assert refused.json()["code"] == "NODE_KIND_WRITE_DENIED"
    assert {entry["kind"] for entry in refused.json()["blocked_step_types"]} == {"script_bash"}
    workflow, versions, current = await _stored(test_db_session_factory, workflow_id)
    assert (workflow.current_version, versions, _bash_code(current.workflow_definition)) == (2, 2, "v2")

    removed = await admin_client.delete(removal_url)
    assert removed.status_code == 204, removed.text
    assert not await _assignment_exists(test_db_session_factory, assignment_id)

    # Same save, no cache clear in between.
    retried = await _save(admin_client, workflow_id, "v3")
    assert retried.status_code == 200, retried.text
    assert retried.json()["current_version"] == 3
    workflow, versions, current = await _stored(test_db_session_factory, workflow_id)
    assert (workflow.current_version, versions, _bash_code(current.workflow_definition)) == (3, 3, "v3")
