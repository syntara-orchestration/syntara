"""Unit tests for the step-type deny role lookup in the authz resolver.

Covers ``step_type_deny_roles`` against a scripted session: which role
assignments carry a ``step_type:write`` deny, which of those roles are safe
to copy (deny-only), and how project scope and group assignments behave.
"""

from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz import resolver
from syntara.authz.models.assignments import RoleAssignment
from syntara.authz.models.policy import Policy
from syntara.authz.models.role import Role
from syntara.core.models.group import Group


class _FakeExecResult:
    """Stand-in for a ``Session.exec`` result serving ``all`` and ``first``."""

    def __init__(self, rows: list[Any] | None = None, first: Any = None) -> None:  # noqa: ANN401
        self._rows = rows or []
        self._first = first

    def all(self) -> list[Any]:
        """Return every row of the scripted result."""
        return list(self._rows)

    def first(self) -> Any:  # noqa: ANN401
        """Return the scripted single row."""
        return self._first


def _role(name: str, policy_names: list[str], *, project_id: UUID | None = None) -> Role:
    """Build an in-memory custom role carrying *policy_names*."""
    return Role(name=name, is_builtin=False, project_id=project_id, policy_names=policy_names, labels={})


def _assignment(role_name: str, *, principal_id: UUID | None = None, project_id: UUID | None = None) -> RoleAssignment:
    """Build an in-memory role assignment."""
    return RoleAssignment(principal_id=principal_id, role_name=role_name, project_id=project_id)


def _deny_statement(kind: str = "script_python") -> dict[str, Any]:
    """Build the statement of a built-in step-type write deny policy."""
    return {
        "effect": "deny",
        "actions": ["step_type:write"],
        "scope": "any",
        "conditions": {"resource_labels": {"kind": kind}},
    }


def _session(exec_results: list[_FakeExecResult]) -> AsyncMock:
    """Build an ``AsyncSession`` mock serving the given exec results in order."""
    session = AsyncMock(spec=AsyncSession)
    session.exec = AsyncMock(side_effect=exec_results)
    return session


def _user_session(
    assignments: list[RoleAssignment],
    roles: list[Role],
    *,
    group_ids: list[UUID] | None = None,
    policies: list[Policy] | None = None,
) -> AsyncMock:
    """Script the session for one principal's deny-role lookup.

    Serves, in order: the user's group ids, the ``authenticated`` group row,
    the principal's role assignments, then one role query per distinct
    (role, project) pair and one policy query per pair with custom policies.
    """
    return _session(
        [
            _FakeExecResult(rows=list(group_ids or [])),
            _FakeExecResult(first=None),
            _FakeExecResult(rows=assignments),
            *(_FakeExecResult(rows=[r for r in roles if r.name == assignment.role_name]) for assignment in assignments),
            *([_FakeExecResult(rows=list(policies or []))] if policies else []),
        ]
    )


@pytest.mark.asyncio
async def test_deny_only_custom_role_is_copyable() -> None:
    """A role with nothing but a step-type deny policy is safe to copy."""
    user_id = uuid4()
    role = _role("no-script", ["step_type:write:any:deny:script_python"])
    session = _user_session([_assignment("no-script", principal_id=user_id)], [role])

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == [("no-script", None)]
    assert result.mixed == []


@pytest.mark.asyncio
async def test_mixed_deny_role_is_not_copyable() -> None:
    """A role that denies one step type but grants other permissions is refused."""
    user_id = uuid4()
    role = _role("restricted", ["step_type:write:any:deny:script_python", "workflow:read:any"])
    session = _user_session([_assignment("restricted", principal_id=user_id)], [role])

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == ["restricted"]


@pytest.mark.asyncio
async def test_allow_only_custom_role_is_ignored() -> None:
    """A role without a step-type deny contributes nothing."""
    user_id = uuid4()
    role = _role("reader", ["workflow:read:any"])
    session = _user_session([_assignment("reader", principal_id=user_id)], [role])

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == []


@pytest.mark.asyncio
async def test_builtin_roles_never_carry_a_deny() -> None:
    """Built-in roles resolve from the code registry and hold no deny policies."""
    user_id = uuid4()
    session = _user_session([_assignment("admin", principal_id=user_id)], [])

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == []


@pytest.mark.asyncio
async def test_project_scoped_deny_keeps_its_project() -> None:
    """A project-scoped deny assignment stays scoped to its project."""
    user_id = uuid4()
    project_id = uuid4()
    role = _role("no-script", ["step_type:write:project:deny:script_python"])
    session = _user_session(
        [_assignment("no-script", principal_id=user_id, project_id=project_id)],
        [role],
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == [("no-script", project_id)]
    assert result.mixed == []


@pytest.mark.asyncio
async def test_deny_via_group_is_found() -> None:
    """A deny role assigned to one of the user's groups is collected too."""
    user_id = uuid4()
    group_id = uuid4()
    role = _role("no-script", ["step_type:write:any:deny:script_python"])
    session = _session(
        [
            _FakeExecResult(rows=[group_id]),
            _FakeExecResult(first=None),
            _FakeExecResult(rows=[RoleAssignment(group_id=group_id, role_name="no-script")]),
            _FakeExecResult(rows=[role]),
        ]
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == [("no-script", None)]
    assert result.mixed == []


@pytest.mark.asyncio
async def test_same_role_via_user_and_group_is_analyzed_once() -> None:
    """A role held directly and through a group is resolved a single time."""
    user_id = uuid4()
    group_id = uuid4()
    role = _role("no-script", ["step_type:write:any:deny:script_python"])
    session = _user_session(
        [
            _assignment("no-script", principal_id=user_id),
            _assignment("no-script"),
        ],
        [role],
        group_ids=[group_id],
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == [("no-script", None)]
    # One role query only: the second assignment hit the analysis cache.
    role_queries = [c for c in session.exec.await_args_list if c.args and "roles" in str(c.args[0])]
    assert len(role_queries) == 1


@pytest.mark.asyncio
async def test_global_assignment_of_unknown_role_name_is_ignored() -> None:
    """An assignment whose role resolves to nothing carries no deny."""
    user_id = uuid4()
    session = _user_session([_assignment("ghost-role", principal_id=user_id)], [])

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == []


@pytest.mark.asyncio
async def test_custom_deny_policy_from_the_policies_table_is_copyable() -> None:
    """A deny written as a custom policy is recognized without an over-grant."""
    user_id = uuid4()
    role = _role("custom-denier", ["my-deny:script"])
    policy = Policy(
        name="my-deny:script",
        statements=[_deny_statement()],
        is_builtin=False,
        labels={},
    )
    session = _user_session(
        [_assignment("custom-denier", principal_id=user_id)],
        [role],
        policies=[policy],
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == [("custom-denier", None)]
    assert result.mixed == []


@pytest.mark.asyncio
async def test_deny_for_another_action_is_not_a_step_type_deny() -> None:
    """A deny statement for another resource does not make the role copyable."""
    user_id = uuid4()
    role = _role("custom-denier", ["my-deny:workflow"])
    policy = Policy(
        name="my-deny:workflow",
        statements=[{"effect": "deny", "actions": ["workflow:write"], "scope": "any"}],
        is_builtin=False,
        labels={},
    )
    session = _user_session(
        [_assignment("custom-denier", principal_id=user_id)],
        [role],
        policies=[policy],
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == []


@pytest.mark.asyncio
async def test_authenticated_group_row_is_used_when_present() -> None:
    """The implicit authenticated group is part of the assignment lookup."""
    user_id = uuid4()
    auth_group = Group(id=uuid4(), name="authenticated")
    session = _session(
        [
            _FakeExecResult(rows=[]),
            _FakeExecResult(first=auth_group),
            _FakeExecResult(rows=[]),
        ]
    )

    result = await resolver.step_type_deny_roles(session, user_id)

    assert result.copyable == []
    assert result.mixed == []
