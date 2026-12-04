"""Policy and role names resolve, rename and delete within their own scope.

Global and project policies (and roles) may share a name.  A role only
references policies of its own scope, and a project role is only assigned
in its own project, so each name is only acted on in its own scope.
"""

from typing import Any
from uuid import UUID

import pytest
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models.assignments import RoleAssignment
from syntara.authz.models.policy import Policy
from syntara.authz.models.project import Project
from syntara.authz.models.role import Role
from syntara.authz.resolver import resolve_effective_policies
from syntara.authz.services.policy_service import PolicyService
from syntara.authz.services.role_service import RoleService
from syntara.core.models import User

GLOBAL_STATEMENT = {"effect": "allow", "actions": ["workflow:read"], "scope": "project"}
PROJECT_STATEMENT = {"effect": "allow", "actions": ["credential:use"], "scope": "project"}


async def _project(db: AsyncSession, name: str) -> Project:
    project = Project(name=name, labels={})
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return project


async def _policy(db: AsyncSession, name: str, stmt: dict[str, Any], project_id: UUID | None = None) -> UUID:
    policy = Policy(name=name, statements=[stmt], project_id=project_id, scope="project", labels={})
    db.add(policy)
    await db.commit()
    return policy.id


async def _role(db: AsyncSession, name: str, policy_names: list[str], project_id: UUID | None = None) -> UUID:
    role = Role(
        name=name,
        policy_names=policy_names,
        project_id=project_id,
        scope="project" if project_id else "system",
        labels={},
    )
    db.add(role)
    await db.commit()
    return role.id


async def _assign(db: AsyncSession, user: User, role_name: str, project_id: UUID | None = None) -> UUID:
    assignment = RoleAssignment(principal_id=user.id, role_name=role_name, project_id=project_id)
    db.add(assignment)
    await db.commit()
    return assignment.id


async def _role_policy_names(db: AsyncSession, role_id: UUID) -> list[str]:
    db.expire_all()
    role = (await db.exec(select(Role).where(Role.id == role_id))).one()
    return list(role.policy_names)


async def _assignment_ids(db: AsyncSession, ids: list[UUID]) -> set[UUID]:
    db.expire_all()
    rows = await db.exec(select(RoleAssignment.id).where(RoleAssignment.id.in_(ids)))  # type: ignore[attr-defined]
    return set(rows.all())


def _actions_of(policies: list[dict[str, Any]], policy_name: str, project: str) -> list[list[str]]:
    """Return the actions of each statement that *policy_name* contributes in *project*."""
    return [p["actions"] for p in policies if p.get("project") == project and p.get("name", "").startswith(policy_name)]


@pytest.mark.asyncio
async def test_global_role_in_a_project_uses_the_global_policy_of_that_name(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project = await _project(test_db_session, "scopes-resolve")
    await _policy(test_db_session, "shared-resolve", GLOBAL_STATEMENT)
    await _role(test_db_session, "shared-resolve-role", ["shared-resolve"])
    await _assign(test_db_session, test_user, "shared-resolve-role", project.id)
    await _policy(test_db_session, "shared-resolve", PROJECT_STATEMENT, project.id)

    policies = await resolve_effective_policies(test_db_session, test_user.id)

    assert _actions_of(policies, "shared-resolve", project.name) == [["workflow:read"]]


@pytest.mark.asyncio
async def test_project_role_uses_its_project_policy_of_that_name(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project = await _project(test_db_session, "scopes-project-role")
    await _policy(test_db_session, "shared-name-policy", GLOBAL_STATEMENT)
    await _policy(test_db_session, "shared-name-policy", PROJECT_STATEMENT, project.id)
    await _role(test_db_session, "shared-name-project-role", ["shared-name-policy"], project.id)
    await _assign(test_db_session, test_user, "shared-name-project-role", project.id)

    policies = await resolve_effective_policies(test_db_session, test_user.id)

    assert _actions_of(policies, "shared-name-policy", project.name) == [["credential:use"]]


@pytest.mark.asyncio
async def test_renaming_a_project_policy_leaves_global_roles_alone(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project = await _project(test_db_session, "scopes-policy-rename")
    await _policy(test_db_session, "shared-rename", GLOBAL_STATEMENT)
    global_role = await _role(test_db_session, "shared-rename-role", ["shared-rename"])
    project_policy = await _policy(test_db_session, "shared-rename", PROJECT_STATEMENT, project.id)
    project_role = await _role(test_db_session, "rename-project-role", ["shared-rename"], project.id)

    await PolicyService(test_db_session, test_user).update_policy(project_policy, name="renamed-in-project")

    assert await _role_policy_names(test_db_session, global_role) == ["shared-rename"]
    assert await _role_policy_names(test_db_session, project_role) == ["renamed-in-project"]


@pytest.mark.asyncio
async def test_deleting_a_project_policy_leaves_global_roles_alone(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project = await _project(test_db_session, "scopes-policy-delete")
    await _policy(test_db_session, "shared-delete", GLOBAL_STATEMENT)
    global_role = await _role(test_db_session, "shared-delete-role", ["shared-delete"])
    project_policy = await _policy(test_db_session, "shared-delete", PROJECT_STATEMENT, project.id)
    project_role = await _role(test_db_session, "delete-project-role", ["shared-delete"], project.id)

    await PolicyService(test_db_session, test_user).delete_policy(project_policy)

    assert await _role_policy_names(test_db_session, global_role) == ["shared-delete"]
    assert await _role_policy_names(test_db_session, project_role) == []


@pytest.mark.asyncio
async def test_deleting_a_project_role_keeps_assignments_of_the_global_role(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project_a = await _project(test_db_session, "scopes-role-delete-a")
    project_b = await _project(test_db_session, "scopes-role-delete-b")
    await _role(test_db_session, "same-name-role-del", [])
    global_ids = [
        await _assign(test_db_session, test_user, "same-name-role-del"),
        await _assign(test_db_session, test_user, "same-name-role-del", project_b.id),
    ]
    project_role = await _role(test_db_session, "same-name-role-del", [], project_a.id)
    project_ids = [await _assign(test_db_session, test_user, "same-name-role-del", project_a.id)]

    await RoleService(test_db_session, test_user).delete_role(project_role)

    assert await _assignment_ids(test_db_session, global_ids + project_ids) == set(global_ids)


@pytest.mark.asyncio
async def test_renaming_a_project_role_keeps_assignments_of_the_global_role(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project_a = await _project(test_db_session, "scopes-role-rename-a")
    project_b = await _project(test_db_session, "scopes-role-rename-b")
    await _role(test_db_session, "same-name-role-ren", [])
    global_ids = [
        await _assign(test_db_session, test_user, "same-name-role-ren"),
        await _assign(test_db_session, test_user, "same-name-role-ren", project_b.id),
    ]
    project_role = await _role(test_db_session, "same-name-role-ren", [], project_a.id)
    project_id = await _assign(test_db_session, test_user, "same-name-role-ren", project_a.id)

    await RoleService(test_db_session, test_user).update_role(project_role, name="renamed-project-role")

    test_db_session.expire_all()
    rows = await test_db_session.exec(
        select(RoleAssignment.id, RoleAssignment.role_name).where(
            RoleAssignment.id.in_([*global_ids, project_id])  # type: ignore[attr-defined]
        )
    )
    names = dict(rows.all())
    assert names == {
        global_ids[0]: "same-name-role-ren",
        global_ids[1]: "same-name-role-ren",
        project_id: "renamed-project-role",
    }


@pytest.mark.asyncio
async def test_deleting_a_global_role_keeps_assignments_of_a_same_named_project_role(
    test_db_session: AsyncSession, test_user: User
) -> None:
    project_a = await _project(test_db_session, "scopes-global-del-a")
    project_b = await _project(test_db_session, "scopes-global-del-b")
    global_role = await _role(test_db_session, "same-name-global-del", [])
    await _role(test_db_session, "same-name-global-del", [], project_a.id)
    global_ids = [
        await _assign(test_db_session, test_user, "same-name-global-del"),
        await _assign(test_db_session, test_user, "same-name-global-del", project_b.id),
    ]
    project_ids = [await _assign(test_db_session, test_user, "same-name-global-del", project_a.id)]

    await RoleService(test_db_session, test_user).delete_role(global_role)

    assert await _assignment_ids(test_db_session, global_ids + project_ids) == set(project_ids)
