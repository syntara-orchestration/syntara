"""Unit tests for scope-aware role validation on assignment.

A role name is only unique within its scope, so validating an assignment
must pick the role matching the assignment's own scope deterministically,
even when a same-named role exists in another scope. The session is mocked
so these tests run without a database.
"""

# mypy: disable-error-code="attr-defined"

from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models.role import Role
from syntara.authz.services.role_assignment_service import RoleAssignmentService
from syntara.core.exceptions import SafeValueError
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
        name="shared-role",
        is_builtin=False,
        scope="project" if project_id is not None else "system",
        policy_names=[],
        labels={},
        project_id=project_id,
    )


def _make_service(rows: list[Any]) -> RoleAssignmentService:
    """Build the service on a mocked session whose ``exec`` returns *rows*."""
    session = AsyncMock(spec=AsyncSession)
    exec_result = Mock()
    exec_result.all.return_value = rows
    session.exec = AsyncMock(return_value=exec_result)
    return RoleAssignmentService(session, _make_user())


@pytest.mark.asyncio
async def test_project_assignment_prefers_project_role() -> None:
    """A project assignment validates against the project's own role."""
    project_id = uuid4()
    service = _make_service(
        # Worst-case row order: the same-named global role comes first.
        [_make_role(None), _make_role(project_id)],
    )
    await service._validate_role("shared-role", project_id)


@pytest.mark.asyncio
async def test_global_assignment_prefers_global_role() -> None:
    """A global assignment validates against the global role."""
    service = _make_service(
        # Worst-case row order: a same-named project role comes first.
        [_make_role(uuid4()), _make_role(None)],
    )
    await service._validate_role("shared-role", None)


@pytest.mark.asyncio
async def test_project_assignment_rejects_global_only_role() -> None:
    """Only a global role of that name: the assignment is rejected."""
    service = _make_service([_make_role(None)])
    with pytest.raises(SafeValueError, match="system role"):
        await service._validate_role("shared-role", uuid4())


@pytest.mark.asyncio
async def test_global_assignment_rejects_project_only_role() -> None:
    """Only a project role of that name: the assignment is rejected."""
    service = _make_service([_make_role(uuid4())])
    with pytest.raises(SafeValueError, match="requires a project_id"):
        await service._validate_role("shared-role", None)


@pytest.mark.asyncio
async def test_unknown_role_rejected() -> None:
    """No role of that name in any visible scope: not found."""
    service = _make_service([])
    with pytest.raises(SafeValueError, match="not found"):
        await service._validate_role("shared-role", uuid4())
