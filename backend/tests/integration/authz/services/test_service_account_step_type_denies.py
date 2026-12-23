"""Integration tests for the creator's step-type deny roles at service-account creation.

A service account's permissions come from the roles assigned to it, so at
creation the creating user's step-type write deny roles are assigned to the
new account explicitly — deny-only roles are copied verbatim, and a deny
that shares a role with other permissions refuses the creation.
"""

from uuid import UUID, uuid4

import pytest
from sqlalchemy import insert
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.evaluator import evaluate_policy_input
from syntara.authz.models.assignments import RoleAssignment
from syntara.authz.models.project import Project
from syntara.authz.models.role import Role
from syntara.authz.resolver import resolve_effective_policies
from syntara.authz.seed import seed_authz_data
from syntara.core.models import User
from syntara.core.models.group import Group, user_groups
from syntara.service_accounts.exceptions import ServiceAccountCreationRestrictedError
from syntara.service_accounts.models.service_account import ServiceAccount
from syntara.service_accounts.services.service_account_service import ServiceAccountService


@pytest.fixture
async def seeded_db(test_db_session: AsyncSession) -> AsyncSession:
    """Seed authz data and return the session."""
    await seed_authz_data(test_db_session)
    return test_db_session


def _deny_role(name: str, *, scope: str = "any", project_id: UUID | None = None) -> Role:
    """Build a custom role whose only policy is a step-type write deny."""
    return Role(
        name=name,
        is_builtin=False,
        policy_names=[f"step_type:write:{scope}:deny:script_bash"],
        scope="project" if scope == "project" else "system",
        project_id=project_id,
        labels={},
    )


async def _assignments_of(db: AsyncSession, principal_id: UUID) -> list[RoleAssignment]:
    """Return the direct role assignments of a principal."""
    result = await db.exec(select(RoleAssignment).where(RoleAssignment.principal_id == principal_id))
    return list(result.all())


async def _step_type_write_policies(db: AsyncSession, principal_id: UUID) -> list[dict[str, object]]:
    """Resolve a principal's step-type write policies."""
    return await resolve_effective_policies(db, principal_id, action_filter="step_type:write")


def _verdict(principal_id: UUID, policies: list[dict[str, object]], kind: str, project: str) -> dict[str, object]:
    """Evaluate a step-type write verdict for a principal."""
    return evaluate_policy_input(
        {
            "user": {"id": str(principal_id), "labels": {}},
            "groups": [],
            "action": "write",
            "resource": {"type": "step_type", "project": project, "labels": {"kind": kind}},
            "effective_policies": policies,
        }
    )


# ============================================================================
# creation copies the creator's deny-only roles
# ============================================================================


@pytest.mark.asyncio
async def test_create_assigns_the_creators_global_deny_role(seeded_db: AsyncSession, test_user: User) -> None:
    """A deny-only role held by the creator is assigned to the new account."""
    role = _deny_role(f"no-script-{uuid4().hex[:8]}")
    seeded_db.add(role)
    await seeded_db.flush()
    seeded_db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name))
    await seeded_db.commit()

    service = ServiceAccountService(seeded_db, test_user)
    sa = await service.create_service_account(name=f"sa-{uuid4().hex[:8]}")

    assignments = await _assignments_of(seeded_db, sa.id)
    assert [(a.role_name, a.project_id) for a in assignments] == [(role.name, None)]

    policies = await _step_type_write_policies(seeded_db, sa.id)
    names = {p["name"] for p in policies}
    assert "step_type:write:any:deny:script_bash" in names
    # The built-in step-author allow still applies; the deny must win.
    assert "step_type:write:any" in names
    verdict = _verdict(sa.id, policies, "script_bash", "any-project")
    assert verdict["deny"]
    assert not verdict["allow"]


@pytest.mark.asyncio
async def test_create_keeps_the_denys_project_scope(seeded_db: AsyncSession, test_user: User) -> None:
    """A project-scoped deny is copied with its project, not widened."""
    project = Project(name=f"deny-proj-{uuid4().hex[:8]}", labels={})
    seeded_db.add(project)
    await seeded_db.flush()
    role = _deny_role(f"no-script-{uuid4().hex[:8]}", scope="project", project_id=project.id)
    seeded_db.add(role)
    await seeded_db.flush()
    seeded_db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name, project_id=project.id))
    await seeded_db.commit()

    service = ServiceAccountService(seeded_db, test_user)
    sa = await service.create_service_account(name=f"sa-{uuid4().hex[:8]}", project_id=project.id)

    assignments = await _assignments_of(seeded_db, sa.id)
    assert [(a.role_name, a.project_id) for a in assignments] == [(role.name, project.id)]

    policies = await _step_type_write_policies(seeded_db, sa.id)
    assert _verdict(sa.id, policies, "script_bash", project.name)["deny"]
    assert _verdict(sa.id, policies, "script_bash", "another-project")["allow"]


@pytest.mark.asyncio
async def test_create_copies_a_deny_role_the_creator_holds_via_a_group(
    seeded_db: AsyncSession, test_user: User
) -> None:
    """A deny assigned to the creator's group lands on the account directly."""
    group = Group(id=uuid4(), name=f"denied-group-{uuid4().hex[:8]}", labels={})
    seeded_db.add(group)
    await seeded_db.flush()
    await seeded_db.execute(insert(user_groups).values(user_id=test_user.id, group_id=group.id))
    role = _deny_role(f"no-script-{uuid4().hex[:8]}")
    seeded_db.add(role)
    await seeded_db.flush()
    seeded_db.add(RoleAssignment(group_id=group.id, role_name=role.name))
    await seeded_db.commit()

    service = ServiceAccountService(seeded_db, test_user)
    sa = await service.create_service_account(name=f"sa-{uuid4().hex[:8]}")

    assignments = await _assignments_of(seeded_db, sa.id)
    assert [(a.role_name, a.project_id) for a in assignments] == [(role.name, None)]


@pytest.mark.asyncio
async def test_create_without_denies_assigns_no_roles(seeded_db: AsyncSession, test_user: User) -> None:
    """An unrestricted creator adds no role assignments to the new account."""
    service = ServiceAccountService(seeded_db, test_user)
    sa = await service.create_service_account(name=f"sa-{uuid4().hex[:8]}")

    assert await _assignments_of(seeded_db, sa.id) == []


# ============================================================================
# a deny that cannot be copied safely refuses the creation
# ============================================================================


@pytest.mark.asyncio
async def test_create_refuses_a_deny_role_shared_with_other_permissions(
    seeded_db: AsyncSession, test_user: User
) -> None:
    """A role mixing a deny with other permissions is never copied; creation fails closed."""
    role = Role(
        name=f"mixed-{uuid4().hex[:8]}",
        is_builtin=False,
        policy_names=["step_type:write:any:deny:script_bash", "workflow:read:any"],
        labels={},
    )
    seeded_db.add(role)
    await seeded_db.flush()
    seeded_db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name))
    await seeded_db.commit()

    service = ServiceAccountService(seeded_db, test_user)
    sa_name = f"sa-{uuid4().hex[:8]}"
    with pytest.raises(ServiceAccountCreationRestrictedError) as exc_info:
        await service.create_service_account(name=sa_name)

    assert exc_info.value.role_names == [role.name]

    result = await seeded_db.exec(select(ServiceAccount).where(ServiceAccount.name == sa_name))
    assert result.first() is None


# ============================================================================
# the resolver itself stays role-based
# ============================================================================


@pytest.mark.asyncio
async def test_resolver_does_not_inherit_the_owners_denies(seeded_db: AsyncSession, test_user: User) -> None:
    """Only explicit role assignments deny a service account — ownership alone grants nothing."""
    role = _deny_role(f"no-script-{uuid4().hex[:8]}")
    seeded_db.add(role)
    await seeded_db.flush()
    seeded_db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name))
    await seeded_db.commit()

    sa = ServiceAccount(
        id=uuid4(),
        name=f"sa-{uuid4().hex[:8]}",
        created_by=test_user.id,
        updated_by=test_user.id,
    )
    seeded_db.add(sa)
    await seeded_db.commit()

    policies = await _step_type_write_policies(seeded_db, sa.id)
    names = {p["name"] for p in policies}
    assert "step_type:write:any:deny:script_bash" not in names
    assert _verdict(sa.id, policies, "script_bash", "any-project")["allow"]
