"""Unit tests for scoping of role deletion and rename propagation.

A role name is only unique within its scope, so deleting or renaming a role
must touch only the assignments that live in the role's own scope. The
session is mocked so these tests run without a database; the scope matching
itself is asserted against the compiled select statement.
"""

# mypy: disable-error-code="attr-defined"

from typing import Any, cast
from unittest.mock import AsyncMock, Mock, patch
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models.assignments import RoleAssignment
from syntara.authz.models.role import Role
from syntara.authz.services.role_service import RoleService
from syntara.core.models import User


def _make_user() -> User:
    """Build an in-memory user (no database needed for these tests)."""
    return User(
        username="scope-test-user",
        email="scope-test@example.com",
        first_name="Scope",
        last_name="Test",
        labels={},
    )


def _make_role(project_id: UUID | None) -> Role:
    """Build a custom role for the given scope."""
    return Role(
        id=uuid4(),
        name="shared-role",
        is_builtin=False,
        scope="project" if project_id is not None else "system",
        policy_names=[],
        labels={},
        project_id=project_id,
    )


def _make_session(rows: list[Any]) -> AsyncMock:
    """Build a mocked session whose ``exec`` returns *rows*."""
    session = AsyncMock(spec=AsyncSession)
    session.commit = AsyncMock()
    session.delete = AsyncMock()
    session.refresh = AsyncMock()
    exec_result = Mock()
    exec_result.all.return_value = rows
    session.exec = AsyncMock(return_value=exec_result)
    return session


def _assert_scope(stmt: object, project_id: UUID | None) -> None:
    """Assert the select is restricted to the role's own scope."""
    clause = str(cast("Any", stmt).whereclause)
    assert "role_name" in clause
    if project_id is None:
        assert "IS NULL" in clause
    else:
        assert "IS NULL" not in clause
        assert project_id in cast("Any", stmt).compile().params.values()


@pytest.mark.asyncio
@patch("syntara.audit.emitter._do_emit_audit_event")
async def test_rename_project_role_targets_own_scope(mock_do_emit: AsyncMock) -> None:
    """Renaming a project role selects only that project's assignments."""
    project_id = uuid4()
    role = _make_role(project_id)
    same_scope = RoleAssignment(principal_id=uuid4(), role_name="shared-role", project_id=project_id)

    session = _make_session([same_scope])
    service = RoleService(session=session, user=_make_user())

    with (
        patch.object(service, "get_role_read", return_value=None),
        patch.object(service, "get_role", new_callable=AsyncMock, return_value=role),
        patch.object(service, "_check_name_conflict", new_callable=AsyncMock),
    ):
        await service.update_role(role.id, name="renamed-role")

    assert same_scope.role_name == "renamed-role"
    _assert_scope(session.exec.call_args.args[0], project_id)


@pytest.mark.asyncio
@patch("syntara.audit.emitter._do_emit_audit_event")
async def test_rename_global_role_targets_global_scope(mock_do_emit: AsyncMock) -> None:
    """Renaming a global role selects only global assignments."""
    role = _make_role(None)
    same_scope = RoleAssignment(principal_id=uuid4(), role_name="shared-role", project_id=None)

    session = _make_session([same_scope])
    service = RoleService(session=session, user=_make_user())

    with (
        patch.object(service, "get_role_read", return_value=None),
        patch.object(service, "get_role", new_callable=AsyncMock, return_value=role),
        patch.object(service, "_check_name_conflict", new_callable=AsyncMock),
    ):
        await service.update_role(role.id, name="renamed-role")

    assert same_scope.role_name == "renamed-role"
    _assert_scope(session.exec.call_args.args[0], None)


@pytest.mark.asyncio
@patch("syntara.audit.emitter._do_emit_audit_event")
async def test_delete_project_role_targets_own_scope(mock_do_emit: AsyncMock) -> None:
    """Deleting a project role selects only that project's assignments."""
    project_id = uuid4()
    role = _make_role(project_id)
    same_scope = RoleAssignment(principal_id=uuid4(), role_name="shared-role", project_id=project_id)

    session = _make_session([same_scope])
    service = RoleService(session=session, user=_make_user())

    with (
        patch.object(service, "get_role_read", return_value=None),
        patch.object(service, "get_role", new_callable=AsyncMock, return_value=role),
    ):
        await service.delete_role(role.id)

    assert session.delete.await_count == 2
    session.delete.assert_any_await(same_scope)
    _assert_scope(session.exec.call_args.args[0], project_id)


@pytest.mark.asyncio
@patch("syntara.audit.emitter._do_emit_audit_event")
async def test_delete_global_role_targets_global_scope(mock_do_emit: AsyncMock) -> None:
    """Deleting a global role selects only global assignments."""
    role = _make_role(None)
    same_scope = RoleAssignment(principal_id=uuid4(), role_name="shared-role", project_id=None)

    session = _make_session([same_scope])
    service = RoleService(session=session, user=_make_user())

    with (
        patch.object(service, "get_role_read", return_value=None),
        patch.object(service, "get_role", new_callable=AsyncMock, return_value=role),
    ):
        await service.delete_role(role.id)

    assert session.delete.await_count == 2
    session.delete.assert_any_await(same_scope)
    _assert_scope(session.exec.call_args.args[0], None)
