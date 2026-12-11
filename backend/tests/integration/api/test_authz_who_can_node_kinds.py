"""Step-type policies through HTTP, real resolution, and real Rego evaluation."""

from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import delete
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.engine import AuthzRequest, authorize
from syntara.authz.evaluator import evaluate_policy_input
from syntara.authz.models import Project, RoleAssignment
from syntara.authz.models.role import Role
from syntara.authz.services.policy_service import PolicyService
from syntara.core.models import User


def _statement(effect: str, *, kind: str | None = None) -> dict[str, Any]:
    statement: dict[str, Any] = {"effect": effect, "actions": ["step_type:write"], "scope": "any"}
    if kind:
        statement["conditions"] = {"resource_labels": {"kind": kind}}
    return statement


async def _assign_policy(
    db: AsyncSession, user: User, name: str, statements: list[dict[str, Any]], project_id: UUID | None = None
) -> Role:
    await PolicyService(db, user).create_policy(name=name, statements=statements)
    role = Role(name=f"{name}-role", policy_names=[name], labels={})
    db.add(role)
    await db.flush()
    db.add(RoleAssignment(principal_id=user.id, role_name=role.name, project_id=project_id))
    await db.commit()
    return role


class _RealEvaluator:
    """Use the production normalization path for direct engine comparisons."""

    def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def health(self) -> bool:
        return True

    def evaluate(self, authz_input: dict[str, Any]) -> dict[str, Any]:
        return evaluate_policy_input(authz_input)


@pytest.fixture
async def without_default_step_allow(test_db_session: AsyncSession) -> None:
    """Simulate a missing baseline grant directly; the built-in assignment is API-protected."""
    await test_db_session.exec(delete(RoleAssignment).where(col(RoleAssignment.role_name) == "step-author"))
    await test_db_session.commit()


@pytest.mark.asyncio
@pytest.mark.parametrize("project_scoped", [False, True])
async def test_can_i_reports_exact_effective_statement(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, *, project_scoped: bool
) -> None:
    db = test_db_session
    project = Project(name="payments", labels={})
    projects = [project]
    db.add(project)
    await db.commit()
    await _assign_policy(db, test_user, "allow-all-step-types", [_statement("allow")])
    role = await _assign_policy(
        db,
        test_user,
        "a-mixed-policy",
        [_statement("allow", kind="http_request"), _statement("deny", kind="script_bash")],
        project.id if project_scoped else None,
    )
    if project_scoped:
        other = Project(name="other", labels={})
        db.add(other)
        await db.flush()
        db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name, project_id=other.id))
        await db.commit()
        projects.append(other)
    await _assign_policy(
        db, test_user, "z-second-deny", [_statement("deny", kind="script_bash")], project.id if project_scoped else None
    )

    for target in projects:
        for context in (target.name, str(target.id)):
            response = await auth_client.post(
                "/api/v1/authz/can_i",
                json={
                    "action": "write",
                    "resource_type": "step_type",
                    "resource_labels": {"kind": "script_bash"},
                    "resource_project": context,
                },
            )
            assert response.status_code == 200, response.text
            assert response.json() == {
                "allowed": False,
                "denied": True,
                "matched_policy": "",
                "denial_reason": "policy_deny",
                "denied_by": "a-mixed-policy",
                "denied_scope": "project" if project_scoped else "any",
                "denied_project": target.name if project_scoped else "",
                "is_project_scoped": project_scoped,
            }
    for kind, context in (("http_request", "payments"), ("script_bash", "unassigned-project")):
        response = await auth_client.post(
            "/api/v1/authz/can_i",
            json={
                "action": "write",
                "resource_type": "step_type",
                "resource_labels": {"kind": kind},
                "resource_project": context,
            },
        )
        assert response.json()["allowed"] is (kind != "script_bash" or project_scoped)

    permissions = await auth_client.post("/api/v1/authz/what_can_i", json={"limit": 100})
    assert permissions.status_code == 200, permissions.text
    mixed = [entry for entry in permissions.json()["resources"] if entry["policy_name"] == "a-mixed-policy"]
    assert {entry["effect"] for entry in mixed} == {"allow", "deny"}
    assert all("/1" not in entry["policy_name"] and "@" not in entry["policy_name"] for entry in mixed)


@pytest.mark.asyncio
async def test_global_and_project_assignment_of_same_policy_are_distinct(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User
) -> None:
    db = test_db_session
    project = Project(name="payments", labels={})
    db.add(project)
    await db.commit()
    role = await _assign_policy(db, test_user, "same-deny", [_statement("deny", kind="script_bash")], project.id)
    db.add(RoleAssignment(principal_id=test_user.id, role_name=role.name))
    await db.commit()
    result = await authorize(
        db,
        _RealEvaluator(),
        AuthzRequest(
            user_id=test_user.id,
            action="write",
            resource_type="step_type",
            resource_id="",
            resource_labels={"kind": "script_bash"},
            resource_project="payments",
        ),
    )
    assert {entry["name"] for entry in result.effective_policies if entry.get("policy_name") == "same-deny"} == {
        "same-deny",
        "same-deny@payments",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("builtin", [False, True], ids=["custom-policy", "builtin-policy"])
async def test_project_scoped_deny_on_global_assignment_fails_closed(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, *, builtin: bool
) -> None:
    """A project-scoped deny assigned globally applies in every project.

    The statement is expanded without a project stamp, so it is evaluated like
    an ``any`` deny: it blocks the step type in every project and is reported
    as the denying policy.
    """
    db = test_db_session
    db.add(Project(name="payments", labels={}))
    await db.commit()
    await _assign_policy(db, test_user, "allow-all-step-types", [_statement("allow")])
    if builtin:
        deny_name = "step_type:write:project:deny:script_bash"
        db.add(Role(name="no-scripts-role", policy_names=[deny_name], labels={}))
        await db.flush()
        db.add(RoleAssignment(principal_id=test_user.id, role_name="no-scripts-role"))
        await db.commit()
    else:
        deny_name = "no-scripts"
        await _assign_policy(db, test_user, deny_name, [{**_statement("deny", kind="script_bash"), "scope": "project"}])

    for resource_project in ("payments", "unassigned-project"):
        response = await auth_client.post(
            "/api/v1/authz/can_i",
            json={
                "action": "write",
                "resource_type": "step_type",
                "resource_labels": {"kind": "script_bash"},
                "resource_project": resource_project,
            },
        )
        assert response.status_code == 200, response.text
        assert response.json() == {
            "allowed": False,
            "denied": True,
            "matched_policy": "",
            "denial_reason": "policy_deny",
            "denied_by": deny_name,
            "denied_scope": "project",
            "denied_project": "",
            "is_project_scoped": False,
        }

    # The deny keeps its kind selector: other step types stay authorable.
    result = await authorize(
        db,
        _RealEvaluator(),
        AuthzRequest(
            user_id=test_user.id,
            action="write",
            resource_type="step_type",
            resource_id="",
            resource_labels={"kind": "http_request"},
            resource_project="payments",
        ),
    )
    assert result.allowed is True
    assert result.denied is False


@pytest.mark.asyncio
async def test_who_can_applies_default_allow_and_explicit_denial_with_pagination(
    admin_client: AsyncClient, test_db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    db = test_db_session
    allowed = await user_factory(username="step-allowed", email="step-allowed@example.com")
    denied = await user_factory(username="step-denied", email="step-denied@example.com")
    default_author = await user_factory(username="step-default-author", email="step-default-author@example.com")
    for user in (allowed, denied):
        await _assign_policy(db, user, f"allow-{user.username}", [_statement("allow")])
    await _assign_policy(db, denied, "deny-script", [_statement("deny", kind="script_bash")])
    enabled_users = await db.exec(select(User).where(User.is_enabled))
    default_authors = {user.username for user in enabled_users.all()}
    for kind in ("script_bash", "http_request"):
        usernames: list[str] = []
        cursor = None
        while True:
            body = {
                "action": "write",
                "resource_type": "step_type",
                "resource_labels": {"kind": kind},
                "limit": 1,
                "include_total": True,
            }
            if cursor:
                body["cursor"] = cursor
            response = await admin_client.post("/api/v1/authz/who_can", json=body)
            assert response.status_code == 200, response.text
            data = response.json()
            usernames.extend(user["username"] for user in data["resources"])
            cursor = data.get("next")
            if not cursor:
                break
        expected = default_authors - ({denied.username} if kind == "script_bash" else set())
        assert data["total"] == len(expected)
        assert set(usernames) == expected
        assert default_author.username in usernames


@pytest.mark.asyncio
@pytest.mark.usefixtures("without_default_step_allow")
async def test_who_can_excludes_explicit_and_implicit_denials_without_default_allow(
    admin_client: AsyncClient, test_db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    db = test_db_session
    allowed = await user_factory(username="step-allowed-no-default", email="step-allowed-no-default@example.com")
    denied = await user_factory(username="step-denied-no-default", email="step-denied-no-default@example.com")
    implicit = await user_factory(username="step-no-allow", email="step-no-allow@example.com")
    for user in (allowed, denied):
        await _assign_policy(db, user, f"allow-{user.username}", [_statement("allow")])
    await _assign_policy(db, denied, "deny-script-no-default", [_statement("deny", kind="script_bash")])
    for kind in ("script_bash", "http_request"):
        usernames: list[str] = []
        cursor = None
        while True:
            body = {
                "action": "write",
                "resource_type": "step_type",
                "resource_labels": {"kind": kind},
                "limit": 1,
                "include_total": True,
            }
            if cursor:
                body["cursor"] = cursor
            response = await admin_client.post("/api/v1/authz/who_can", json=body)
            assert response.status_code == 200, response.text
            data = response.json()
            usernames.extend(user["username"] for user in data["resources"])
            assert data["total"] == (1 if kind == "script_bash" else 2)
            cursor = data.get("next")
            if not cursor:
                break
        assert set(usernames) == ({allowed.username} if kind == "script_bash" else {allowed.username, denied.username})
        assert implicit.username not in usernames


@pytest.mark.asyncio
async def test_who_can_keeps_existing_query_gate(
    auth_client: AsyncClient, user_factory: Callable[..., Awaitable[User]], auth_as: Callable[[User], None]
) -> None:
    limited = await user_factory(username="limited-step-query", email="limited-step-query@example.com")
    auth_as(limited)
    response = await auth_client.post(
        "/api/v1/authz/who_can",
        json={
            "action": "write",
            "resource_type": "step_type",
            "resource_labels": {"kind": "script_bash"},
            "resource_project": "payments",
        },
    )
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_authenticated_default_step_allow_is_reported_by_can_i(
    auth_client: AsyncClient,
) -> None:
    response = await auth_client.post(
        "/api/v1/authz/can_i",
        json={
            "action": "write",
            "resource_type": "step_type",
            "resource_labels": {"kind": "script_bash"},
            "resource_project": "payments",
        },
    )
    assert response.json()["allowed"] is True
    assert response.json()["denied"] is False
    assert response.json()["matched_policy"] == "step_type:write:any"


@pytest.mark.asyncio
@pytest.mark.usefixtures("without_default_step_allow")
async def test_missing_allow_is_reported_by_can_i(auth_client: AsyncClient) -> None:
    response = await auth_client.post(
        "/api/v1/authz/can_i",
        json={
            "action": "write",
            "resource_type": "step_type",
            "resource_labels": {"kind": "script_bash"},
            "resource_project": "payments",
        },
    )
    assert response.json()["allowed"] is False
    assert response.json()["denied"] is False
    assert response.json()["denied_by"] == ""


@pytest.mark.asyncio
async def test_policy_api_and_project_api_accept_denies_and_reject_invalid_updates(
    auth_client: AsyncClient, test_db_session: AsyncSession
) -> None:
    project = Project(name="payments", labels={})
    test_db_session.add(project)
    await test_db_session.commit()
    for path, scope in (("/api/v1/policies", "any"), (f"/api/v1/projects/{project.id}/policies", "project")):
        statement = {**_statement("deny", kind="script_bash"), "scope": scope}
        created = await auth_client.post(path, json={"name": f"deny-{scope}", "statements": [statement]})
        assert created.status_code == 201, created.text
        policy_id = created.json()["id"]
        for method in ("PATCH", "PUT"):
            updated = await auth_client.request(method, f"{path}/{policy_id}", json={"statements": [statement]})
            assert updated.status_code == 200, updated.text
            invalid = await auth_client.request(
                method,
                f"{path}/{policy_id}",
                json={"name": "invalid-rename", "statements": [{**statement, "actions": ["policy:delete"]}]},
            )
            assert invalid.status_code == 422, invalid.text
            assert "policy:delete" in invalid.json()["detail"]
        stored = await auth_client.get(f"{path}/{policy_id}")
        assert stored.json()["name"] == f"deny-{scope}"
        assert stored.json()["statements"] == [statement]
