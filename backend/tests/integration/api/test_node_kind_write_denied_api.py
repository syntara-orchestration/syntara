"""Step-type write denials through the real workflow and project routers.

Every workflow write path is driven over HTTP with real policy resolution and
real Rego evaluation. A user authors by default through the seeded built-in
allow; a role composed from a built-in step-type deny policy, assigned globally
or in the workflow's project, must turn each write into a 403 that names the
blocked step type, never the denying policy or role, and saves nothing.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID

import pytest
from sqlmodel import select

from syntara.authz.engine import clear_authz_cache
from syntara.authz.models import Policy, Project, RoleAssignment
from syntara.authz.models.role import Role
from syntara.workflows.models import Workflow
from tests.helpers.workflow import bash_step_deny_statement, create_minimal_workflow_definition
from tests.integration.api.conftest import make_project_admin

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient, Response
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

pytestmark = pytest.mark.usefixtures("ep_deletion_acknowledged")

WORKFLOWS_URL = "/api/v1/workflows"
PROJECTS_URL = "/api/v1/projects"

GLOBAL_DENY_POLICY = "test-deny-bash-any"
PROJECT_DENY_POLICY = "test-deny-bash-project"
GLOBAL_DENY_ROLE = "no-bash-anywhere"
PROJECT_DENY_ROLE = "no-bash-in-project"

OPERATIONS = [
    "save",
    "import",
    "restore",
    "publish",
    "unpublish",
    "rename",
    "version_metadata",
    "delete",
    "project_delete",
]
ALLOWED_STATUS = {
    "save": 200,
    "import": 201,
    "restore": 200,
    "publish": 200,
    "unpublish": 200,
    "rename": 200,
    "version_metadata": 200,
    "delete": 204,
    "project_delete": 204,
}
DENIED_OPERATION = {
    "create": "create workflow",
    "save": "save workflow",
    "import": "import workflow",
    "restore": "restore workflow",
    "publish": "publish workflow",
    "unpublish": "unpublish workflow",
    "rename": "update workflow",
    "version_metadata": "edit version metadata",
    "delete": "delete workflow",
    "project_delete": "delete project",
}


def _bash_definition(code: str = "echo hello") -> dict[str, Any]:
    definition = create_minimal_workflow_definition(activity_type="script_bash")
    definition["nodes"][0]["parameters"] = {"code": code}
    return definition


def _wait_definition(duration: int = 1) -> dict[str, Any]:
    definition = create_minimal_workflow_definition(activity_type="wait")
    definition["nodes"][0]["parameters"] = {"duration": duration}
    return definition


async def _project(db: AsyncSession, name: str) -> Project:
    project = Project(name=name, labels={})
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return project


async def _add_deny(db: AsyncSession, user: User, *, scope: str, project: Project | None = None) -> None:
    """Compose a test-only deny policy into a custom role and assign it to the user."""
    if scope == "global":
        role_name, policy_name, policy_scope, project_id = GLOBAL_DENY_ROLE, GLOBAL_DENY_POLICY, "any", None
    else:
        assert project is not None
        role_name, policy_name, policy_scope, project_id = PROJECT_DENY_ROLE, PROJECT_DENY_POLICY, "project", project.id
    db.add(
        Policy(
            name=policy_name,
            scope=policy_scope,
            project_id=project_id,
            statements=[bash_step_deny_statement(policy_scope)],
        )
    )
    role = Role(name=role_name, policy_names=[policy_name], project_id=project_id, labels={})
    db.add(role)
    await db.flush()
    db.add(RoleAssignment(principal_id=user.id, role_name=role.name, project_id=project_id))
    await db.commit()
    clear_authz_cache()


def _assert_denied(response: Response, project: Project, operation: str = "create") -> None:
    assert response.status_code == 403, response.text
    body = response.json()
    assert body["code"] == "NODE_KIND_WRITE_DENIED"
    assert body["detail"] == f"You can't {DENIED_OPERATION[operation]}: Bash Script (write denied)."
    assert body["status"] == 403
    assert body["retryable"] is False
    if operation != "import":
        assert "is_project_scoped" not in body
    blocked = body["blocked_step_types"]
    assert {
        "kind": "script_bash",
        "label": "Bash Script",
        "reason": "explicit_deny",
        "project": project.name,
    } in blocked
    assert {entry["kind"] for entry in blocked} == {"script_bash"}
    for leaked in (
        GLOBAL_DENY_POLICY,
        PROJECT_DENY_POLICY,
        GLOBAL_DENY_ROLE,
        PROJECT_DENY_ROLE,
        "step_type:write",
        "deny:script_bash",
    ):
        assert leaked not in response.text
    for entry in blocked:
        assert set(entry) == {"kind", "label", "reason", "project"}


async def _snapshot(client: AsyncClient, workflow_id: str) -> dict[str, Any]:
    workflow = await client.get(f"{WORKFLOWS_URL}/{workflow_id}")
    assert workflow.status_code == 200, workflow.text
    versions = await client.get(f"{WORKFLOWS_URL}/{workflow_id}/versions", params={"limit": 100})
    assert versions.status_code == 200, versions.text
    return {"workflow": workflow.json(), "versions": versions.json()["resources"]}


async def _setup_workflow(client: AsyncClient, project: Project, *, published: bool) -> str:
    """Create v1 and v2 with a Bash Script step, optionally publishing v2."""
    created = await client.post(
        WORKFLOWS_URL,
        json={"name": "governed", "project_id": str(project.id), "workflow_definition": _bash_definition()},
    )
    assert created.status_code == 201, created.text
    workflow_id: str = created.json()["id"]
    saved = await client.patch(
        f"{WORKFLOWS_URL}/{workflow_id}",
        json={"workflow_definition": _bash_definition("echo v2")},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["current_version"] == 2
    if published:
        publish = await client.post(f"{WORKFLOWS_URL}/{workflow_id}/versions/2/publish", json={})
        assert publish.status_code == 200, publish.text
    return workflow_id


async def _setup_published_bash_with_wait_draft(client: AsyncClient, project: Project) -> str:
    """Publish v1 with a Bash Script step, then save v2 as a draft that only waits."""
    created = await client.post(
        WORKFLOWS_URL,
        json={"name": "governed", "project_id": str(project.id), "workflow_definition": _bash_definition()},
    )
    assert created.status_code == 201, created.text
    workflow_id: str = created.json()["id"]
    publish = await client.post(f"{WORKFLOWS_URL}/{workflow_id}/versions/1/publish", json={})
    assert publish.status_code == 200, publish.text
    saved = await client.patch(f"{WORKFLOWS_URL}/{workflow_id}", json={"workflow_definition": _wait_definition()})
    assert saved.status_code == 200, saved.text
    assert saved.json()["current_version"] == 2
    workflow = (await _snapshot(client, workflow_id))["workflow"]
    assert workflow["published_version_id"] is not None
    return workflow_id


async def _write(client: AsyncClient, operation: str, workflow_id: str, project: Project) -> Response:  # noqa: PLR0911
    path = f"{WORKFLOWS_URL}/{workflow_id}"
    if operation == "save":
        return await client.patch(path, json={"workflow_definition": _bash_definition("echo v3")})
    if operation == "import":
        return await client.post(
            WORKFLOWS_URL,
            json={
                "name": "imported",
                "project_id": str(project.id),
                "workflow_definition": _bash_definition(),
                "is_import": True,
            },
        )
    if operation == "restore":
        return await client.post(f"{path}/versions/1/restore")
    if operation == "publish":
        return await client.post(f"{path}/versions/2/publish", json={})
    if operation == "unpublish":
        return await client.post(f"{path}/unpublish")
    if operation == "rename":
        return await client.patch(path, json={"name": "renamed", "description": "changed"})
    if operation == "version_metadata":
        return await client.patch(f"{path}/versions/1", json={"name": "release", "change_description": "changed"})
    if operation == "delete":
        return await client.delete(path)
    return await client.delete(f"{PROJECTS_URL}/{project.id}")


@pytest.fixture
async def author(user_factory: Callable[..., Awaitable[User]], test_db_session: AsyncSession) -> User:
    """A non-admin user whose only step-type grant is the default allow (project roles added per test)."""
    return await user_factory(username="step-type-author", email="step-type-author@example.com")


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", OPERATIONS)
@pytest.mark.parametrize("mode", ["global", "project"])
async def test_write_path_is_refused_with_blocked_step_types_and_saves_nothing(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    author: User,
    auth_as: Callable[[User], None],
    operation: str,
    mode: str,
) -> None:
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)
    workflow_id = await _setup_workflow(base_client, project, published=operation == "unpublish")
    before = await _snapshot(base_client, workflow_id)

    await _add_deny(db, author, scope=mode, project=project)
    response = await _write(base_client, operation, workflow_id, project)

    _assert_denied(response, project, operation)
    if operation == "import":
        assert response.json()["is_project_scoped"] is (mode == "project")
    assert await _snapshot(base_client, workflow_id) == before
    project_read = await base_client.get(f"{PROJECTS_URL}/{project.id}")
    assert project_read.status_code == 200, project_read.text
    assert (await db.exec(select(Workflow).where(Workflow.name == "imported"))).first() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", OPERATIONS)
@pytest.mark.parametrize("mode", ["no_deny", "deny_in_other_project"])
async def test_write_path_succeeds_without_an_applicable_deny(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    author: User,
    auth_as: Callable[[User], None],
    operation: str,
    mode: str,
) -> None:
    """Controls: the default allow lets the same user write, and a project deny stays in its project."""
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)
    workflow_id = await _setup_workflow(base_client, project, published=operation == "unpublish")
    if mode == "deny_in_other_project":
        other = await _project(db, "restricted")
        await make_project_admin(db, author, other)
        await _add_deny(db, author, scope="project", project=other)
        # The deny is live in its own project.
        blocked = await base_client.post(
            WORKFLOWS_URL,
            json={"name": "elsewhere", "project_id": str(other.id), "workflow_definition": _bash_definition()},
        )
        _assert_denied(blocked, other)

    response = await _write(base_client, operation, workflow_id, project)

    assert response.status_code == ALLOWED_STATUS[operation], response.text
    if operation == "project_delete":
        assert await db.get(Project, project.id) is None
    elif operation == "delete":
        assert await db.get(Workflow, UUID(workflow_id)) is None
    elif operation == "import":
        assert response.json()["name"] == "imported"
    else:
        after = await _snapshot(base_client, workflow_id)
        workflow = after["workflow"]
        if operation in {"save", "restore"}:
            assert workflow["current_version"] == 3
            assert len(after["versions"]) == 3
        elif operation == "publish":
            assert workflow["published_version_id"] is not None
        elif operation == "unpublish":
            assert workflow["published_version_id"] is None
        elif operation == "rename":
            assert workflow["name"] == "renamed"
        else:
            assert next(v for v in after["versions"] if v["version"] == 1)["name"] == "release"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["unpublish", "delete", "project_delete"])
@pytest.mark.parametrize("mode", ["global", "project"])
async def test_published_only_bash_still_blocks_unpublish_and_delete(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    author: User,
    auth_as: Callable[[User], None],
    operation: str,
    mode: str,
) -> None:
    """The draft only waits, so the script_bash step that blocks the write is in the published version."""
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)
    workflow_id = await _setup_published_bash_with_wait_draft(base_client, project)
    before = await _snapshot(base_client, workflow_id)

    await _add_deny(db, author, scope=mode, project=project)
    response = await _write(base_client, operation, workflow_id, project)

    _assert_denied(response, project, operation)
    assert await _snapshot(base_client, workflow_id) == before
    assert await db.get(Project, project.id) is not None
    # Control: the deny does not trip on the draft, so a wait-only save still goes through.
    saved = await base_client.patch(f"{WORKFLOWS_URL}/{workflow_id}", json={"workflow_definition": _wait_definition(2)})
    assert saved.status_code == 200, saved.text
    workflow = (await _snapshot(base_client, workflow_id))["workflow"]
    assert workflow["published_version_id"] == before["workflow"]["published_version_id"]


@pytest.mark.asyncio
async def test_create_is_refused_and_creates_nothing(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    author: User,
    auth_as: Callable[[User], None],
) -> None:
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)
    await _add_deny(db, author, scope="global")

    response = await base_client.post(
        WORKFLOWS_URL,
        json={"name": "new", "project_id": str(project.id), "workflow_definition": _bash_definition()},
    )

    _assert_denied(response, project)
    assert (await db.exec(select(Workflow).where(Workflow.name == "new"))).first() is None


@pytest.mark.asyncio
async def test_unblocked_kinds_still_save_under_a_deny(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    author: User,
    auth_as: Callable[[User], None],
) -> None:
    """A deny is per kind: a workflow without the denied kind is saved normally."""
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)
    await _add_deny(db, author, scope="global")
    wait = _wait_definition()

    response = await base_client.post(
        WORKFLOWS_URL, json={"name": "waits", "project_id": str(project.id), "workflow_definition": wait}
    )

    assert response.status_code == 201, response.text


# ---------------------------------------------------------------------------
# Admins are not exempt
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "save", "delete", "project_delete"])
async def test_admin_with_step_type_deny_is_refused_on_writes(
    admin_client: AsyncClient,
    admin_user: User,
    test_db_session: AsyncSession,
    operation: str,
) -> None:
    """The admin role grants every workflow action, yet a step-type deny still wins."""
    db = test_db_session
    project = await _project(db, "payments")
    # Before the deny, the admin can author a script_bash workflow.
    workflow_id = await _setup_workflow(admin_client, project, published=False)
    before = await _snapshot(admin_client, workflow_id)

    await _add_deny(db, admin_user, scope="global")
    if operation == "create":
        response = await admin_client.post(
            WORKFLOWS_URL,
            json={"name": "admin-new", "project_id": str(project.id), "workflow_definition": _bash_definition()},
        )
    else:
        response = await _write(admin_client, operation, workflow_id, project)

    _assert_denied(response, project, operation)
    assert await _snapshot(admin_client, workflow_id) == before
    assert await db.get(Project, project.id) is not None
    assert (await db.exec(select(Workflow).where(Workflow.name == "admin-new"))).first() is None


@pytest.mark.asyncio
async def test_admin_and_project_admin_roles_do_not_lift_a_project_deny(
    admin_client: AsyncClient,
    admin_user: User,
    test_db_session: AsyncSession,
) -> None:
    db = test_db_session
    project = await _project(db, "payments")
    await make_project_admin(db, admin_user, project)
    await _add_deny(db, admin_user, scope="project", project=project)

    response = await admin_client.post(
        WORKFLOWS_URL,
        json={"name": "admin-new", "project_id": str(project.id), "workflow_definition": _bash_definition()},
    )

    _assert_denied(response, project)
    other = await _project(db, "unrestricted")
    allowed = await admin_client.post(
        WORKFLOWS_URL,
        json={"name": "admin-new", "project_id": str(other.id), "workflow_definition": _bash_definition()},
    )
    assert allowed.status_code == 201, allowed.text
    assert UUID(allowed.json()["project_id"]) == other.id
