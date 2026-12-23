"""Unit tests for scoping of custom role resolution.

A role name is only unique within its scope: when a project role and a
global role share a name, a project-scoped assignment must resolve against
the project role only, while a name with no project-scoped role keeps
falling back to the global role (the documented legacy behaviour).
"""

# mypy: disable-error-code="attr-defined"

from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models.policy import Policy
from syntara.authz.models.role import Role
from syntara.authz.resolver import _resolve_custom_roles


def _make_policy(name: str, action: str, project_id: UUID | None = None) -> Policy:
    return Policy(
        name=name,
        statements=[{"name": name, "effect": "allow", "actions": [action], "scope": "any"}],
        is_builtin=False,
        labels={},
        project_id=project_id,
    )


def _make_db(roles: list[Role], policies: list[Policy]) -> AsyncMock:
    roles_result = Mock()
    roles_result.all.return_value = roles
    policies_result = Mock()
    policies_result.all.return_value = policies
    db = AsyncMock(spec=AsyncSession)
    db.exec = AsyncMock(side_effect=[roles_result, policies_result])
    return db


def _actions(result: list[dict[str, Any]]) -> set[str]:
    expanded: set[str] = set()
    for stmt in result:
        expanded.update(stmt.get("actions", ()))
    return expanded


@pytest.mark.asyncio
async def test_project_role_wins_over_same_named_global_role() -> None:
    """A project assignment must not pick up a same-named global role's policies."""
    project_id = uuid4()
    project_role = Role(
        name="shared-role", is_builtin=False, policy_names=["proj-policy"], labels={}, project_id=project_id
    )
    global_role = Role(name="shared-role", is_builtin=False, policy_names=["global-policy"], labels={})
    db = _make_db(
        # Worst-case row order: the global role comes first.
        [global_role, project_role],
        [_make_policy("proj-policy", "proj-action", project_id)],
    )

    result: list[dict[str, Any]] = []
    await _resolve_custom_roles(db, ["shared-role"], set(), result, project="proj", project_id=project_id)

    actions = _actions(result)
    assert "proj-action" in actions
    assert "global-action" not in actions


@pytest.mark.asyncio
async def test_project_assignment_falls_back_to_global_role() -> None:
    """A name with no project-scoped role still resolves the global role."""
    global_role = Role(name="shared-role", is_builtin=False, policy_names=["global-policy"], labels={})
    db = _make_db([global_role], [_make_policy("global-policy", "global-action")])

    result: list[dict[str, Any]] = []
    await _resolve_custom_roles(db, ["shared-role"], set(), result, project="proj", project_id=uuid4())

    assert "global-action" in _actions(result)


@pytest.mark.asyncio
async def test_global_resolution_ignores_project_role_of_same_name() -> None:
    """A global assignment resolves only the global role of that name."""
    project_id = uuid4()
    project_role = Role(
        name="shared-role", is_builtin=False, policy_names=["proj-policy"], labels={}, project_id=project_id
    )
    global_role = Role(name="shared-role", is_builtin=False, policy_names=["global-policy"], labels={})
    db = _make_db(
        [project_role, global_role],
        [_make_policy("global-policy", "global-action")],
    )

    result: list[dict[str, Any]] = []
    await _resolve_custom_roles(db, ["shared-role"], set(), result, project="", project_id=None)

    actions = _actions(result)
    assert "global-action" in actions
    assert "proj-action" not in actions
