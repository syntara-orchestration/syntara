"""The built-in step-authoring allow is protected through the HTTP API.

Authoring depends on the seeded allow: the ``step_type:write:any`` policy in the
``step-author`` role, assigned globally to the ``authenticated`` group. None of
those pieces can be deleted, edited or revoked through the API. When the
assignment is missing anyway (constructed directly in the database), workflow
writes fail closed with ``no_matching_allow`` until the seeder restores it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from sqlalchemy import delete
from sqlmodel import col, select

from syntara.authz.engine import clear_authz_cache
from syntara.authz.models import Project, RoleAssignment
from syntara.authz.resolver import AUTHENTICATED_GROUP_NAME
from syntara.authz.role_conventions import builtin_policy_uuid, builtin_role_uuid
from syntara.authz.seed import seed_authz_data
from syntara.core.models.group import Group
from syntara.workflows.models import Workflow
from tests.helpers.workflow import create_minimal_workflow_definition
from tests.integration.api.conftest import make_project_admin

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

DEFAULT_ALLOW_POLICY = "step_type:write:any"
DEFAULT_ALLOW_ROLE = "step-author"
POLICY_URL = f"/api/v1/policies/{builtin_policy_uuid(DEFAULT_ALLOW_POLICY)}"
ROLE_URL = f"/api/v1/roles/{builtin_role_uuid(DEFAULT_ALLOW_ROLE)}"


async def _builtin_assignment(db: AsyncSession) -> RoleAssignment:
    group = (await db.exec(select(Group).where(Group.name == AUTHENTICATED_GROUP_NAME))).one()
    return (
        await db.exec(
            select(RoleAssignment).where(
                RoleAssignment.role_name == DEFAULT_ALLOW_ROLE,
                RoleAssignment.group_id == group.id,
                col(RoleAssignment.project_id).is_(None),
            )
        )
    ).one()


async def _assert_default_allow_intact(client: AsyncClient, db: AsyncSession) -> None:
    policy = await client.get(POLICY_URL)
    assert policy.status_code == 200, policy.text
    assert policy.json()["name"] == DEFAULT_ALLOW_POLICY
    assert policy.json()["is_builtin"] is True
    assert policy.json()["statements"] == [{"effect": "allow", "actions": ["step_type:write"], "scope": "any"}]
    role = await client.get(ROLE_URL)
    assert role.status_code == 200, role.text
    assert role.json()["policies"] == [DEFAULT_ALLOW_POLICY]
    db.expire_all()
    assignment = await _builtin_assignment(db)
    assert assignment.is_builtin


def _assert_builtin_protected(response: Any, detail: str) -> None:  # noqa: ANN401
    assert response.status_code == 403, response.text
    body = response.json()
    assert body["code"] == "BUILTIN_PROTECTED"
    assert body["title"] == "Builtin Resource Protected"
    assert detail in body["detail"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "target", "payload", "detail"),
    [
        ("DELETE", "policy", None, "Cannot delete builtin policy"),
        ("PATCH", "policy", {"description": "changed"}, "Cannot modify builtin policy"),
        (
            "PUT",
            "policy",
            {"statements": [{"effect": "allow", "actions": ["step_type:write"], "scope": "project"}]},
            "Cannot modify builtin policy",
        ),
        ("DELETE", "role", None, "Cannot delete builtin role"),
        ("PATCH", "role", {"policies": []}, "Cannot modify builtin role"),
        ("PUT", "role", {"policies": ["step_type:write:any:deny:script_bash"]}, "Cannot modify builtin role"),
        ("PATCH", "role", {"name": "renamed-step-author"}, "Cannot modify builtin role"),
    ],
    ids=[
        "delete-policy",
        "patch-policy",
        "put-policy",
        "delete-role",
        "patch-role-policies",
        "put-role-policies",
        "rename-role",
    ],
)
async def test_admin_cannot_delete_or_edit_builtin_allow_policy_or_role(
    admin_client: AsyncClient,
    test_db_session: AsyncSession,
    method: str,
    target: str,
    payload: dict[str, Any] | None,
    detail: str,
) -> None:
    url = POLICY_URL if target == "policy" else ROLE_URL
    response = await admin_client.request(method, url, json=payload)

    _assert_builtin_protected(response, detail)
    await _assert_default_allow_intact(admin_client, test_db_session)


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["role_assignments", "group_role_assignments"])
async def test_admin_cannot_revoke_builtin_authenticated_assignment(
    admin_client: AsyncClient,
    test_db_session: AsyncSession,
    endpoint: str,
) -> None:
    assignment = await _builtin_assignment(test_db_session)
    if endpoint == "role_assignments":
        url = f"/api/v1/role_assignments/{assignment.id}"
    else:
        url = f"/api/v1/groups/{assignment.group_id}/role_assignments/{assignment.id}"

    response = await admin_client.delete(url)

    _assert_builtin_protected(response, "Cannot revoke built-in role assignment")
    await _assert_default_allow_intact(admin_client, test_db_session)


@pytest.mark.asyncio
async def test_missing_default_allow_fails_closed_until_the_seeder_restores_it(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    db = test_db_session
    project = Project(name="payments", labels={})
    db.add(project)
    await db.commit()
    author = await user_factory(username="plain-author", email="plain-author@example.com")
    await make_project_admin(db, author, project)
    auth_as(author)
    payload = {
        "name": "needs-allow",
        "project_id": str(project.id),
        "workflow_definition": create_minimal_workflow_definition(),
    }
    # Construct the missing-allow state directly; the API refuses to produce it.
    await db.exec(delete(RoleAssignment).where(col(RoleAssignment.role_name) == DEFAULT_ALLOW_ROLE))
    await db.commit()
    clear_authz_cache()

    denied = await base_client.post("/api/v1/workflows", json=payload)

    assert denied.status_code == 403, denied.text
    body = denied.json()
    assert body["code"] == "NODE_KIND_WRITE_DENIED"
    blocked = {entry["kind"]: entry for entry in body["blocked_step_types"]}
    # The definition from create_minimal_workflow_definition() defaults to a
    # script_python node, so that is the kind reported as blocked.
    assert set(blocked) == {"manual_trigger", "script_python"}
    assert {entry["reason"] for entry in blocked.values()} == {"no_matching_allow"}
    assert blocked["script_python"]["label"] == "Python Script"
    assert "no matching write grant" in body["detail"]
    assert DEFAULT_ALLOW_POLICY not in denied.text
    assert DEFAULT_ALLOW_ROLE not in denied.text
    assert (await db.exec(select(Workflow).where(Workflow.name == "needs-allow"))).first() is None

    await seed_authz_data(db)
    clear_authz_cache()

    allowed = await base_client.post("/api/v1/workflows", json=payload)

    assert allowed.status_code == 201, allowed.text
    assert (await _builtin_assignment(db)).is_builtin
