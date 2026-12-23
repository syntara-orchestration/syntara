"""Tests for any-project authorization dependencies."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
from fastapi import Request
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.dependencies import AnyProjectPermissionChecker
from syntara.authz.engine import AllowedProjectsResult
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.core.models.user import User

if TYPE_CHECKING:
    from syntara.authz.evaluator import AuthzEvaluator


def _request(*, cert_authenticated: bool = False) -> Request:
    request = Request(scope={"type": "http", "app": MagicMock()})
    request.state.is_cert_authenticated = cert_authenticated
    return request


def _user(user_id: UUID) -> User:
    return User(id=user_id, username="workflow-author", email="workflow-author@example.com", labels={})


def _mock_resolve_allowed_projects(monkeypatch: pytest.MonkeyPatch, result: AllowedProjectsResult) -> None:
    async def resolve_allowed_projects(
        db: AsyncSession,
        evaluator: AuthzEvaluator,
        user_id: UUID,
        resource_type: str,
        action: str,
        user_labels: dict[str, str] | None = None,
        user_metadata: dict[str, Any] | None = None,
    ) -> AllowedProjectsResult:
        return result

    monkeypatch.setattr("syntara.authz.dependencies.resolve_allowed_projects", resolve_allowed_projects)


def _mock_resolve_allowed_projects_by_action(
    monkeypatch: pytest.MonkeyPatch, results: dict[str, AllowedProjectsResult]
) -> list[tuple[str, str]]:
    calls: list[tuple[str, str]] = []

    async def resolve_allowed_projects(
        db: AsyncSession,
        evaluator: AuthzEvaluator,
        user_id: UUID,
        resource_type: str,
        action: str,
        user_labels: dict[str, str] | None = None,
        user_metadata: dict[str, Any] | None = None,
    ) -> AllowedProjectsResult:
        calls.append((resource_type, action))
        return results[action]

    monkeypatch.setattr("syntara.authz.dependencies.resolve_allowed_projects", resolve_allowed_projects)
    return calls


@pytest.mark.asyncio
async def test_all_projects_allows_request(monkeypatch: pytest.MonkeyPatch) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create")
    _mock_resolve_allowed_projects(monkeypatch, AllowedProjectsResult(all_projects=True, project_ids=[]))

    await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))


@pytest.mark.asyncio
async def test_one_allowed_project_allows_request(monkeypatch: pytest.MonkeyPatch) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create")
    _mock_resolve_allowed_projects(monkeypatch, AllowedProjectsResult(all_projects=False, project_ids=[uuid4()]))

    await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))


@pytest.mark.asyncio
async def test_no_allowed_project_denies_request(monkeypatch: pytest.MonkeyPatch) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create")
    _mock_resolve_allowed_projects(monkeypatch, AllowedProjectsResult(all_projects=False, project_ids=[]))
    monkeypatch.setattr("syntara.audit.dispatcher.AuditEventDispatcher.dispatch", lambda _event: None)

    with pytest.raises(AuthorizationDeniedError):
        await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))


@pytest.mark.asyncio
async def test_trusted_service_certificate_bypasses_user_authorization() -> None:
    checker = AnyProjectPermissionChecker("workflow", "create")

    await checker(_request(cert_authenticated=True), _user(uuid4()), MagicMock(spec=AsyncSession))


@pytest.mark.asyncio
async def test_first_alternative_allows_request_without_checking_remaining_actions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create", "update")
    calls = _mock_resolve_allowed_projects_by_action(
        monkeypatch,
        {
            "create": AllowedProjectsResult(all_projects=False, project_ids=[uuid4()]),
            "update": AllowedProjectsResult(all_projects=False, project_ids=[]),
        },
    )

    await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))

    assert calls == [("workflow", "create")]


@pytest.mark.asyncio
async def test_second_alternative_allows_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create", "update")
    calls = _mock_resolve_allowed_projects_by_action(
        monkeypatch,
        {
            "create": AllowedProjectsResult(all_projects=False, project_ids=[]),
            "update": AllowedProjectsResult(all_projects=False, project_ids=[uuid4()]),
        },
    )

    await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))

    assert calls == [("workflow", "create"), ("workflow", "update")]


@pytest.mark.asyncio
async def test_all_alternatives_denied_denies_request(monkeypatch: pytest.MonkeyPatch) -> None:
    checker = AnyProjectPermissionChecker("workflow", "create", "update")
    calls = _mock_resolve_allowed_projects_by_action(
        monkeypatch,
        {
            "create": AllowedProjectsResult(all_projects=False, project_ids=[]),
            "update": AllowedProjectsResult(all_projects=False, project_ids=[]),
        },
    )
    monkeypatch.setattr("syntara.audit.dispatcher.AuditEventDispatcher.dispatch", lambda _event: None)

    with pytest.raises(AuthorizationDeniedError, match="Not authorized to perform create, update on workflow"):
        await checker(_request(), _user(uuid4()), MagicMock(spec=AsyncSession))

    assert calls == [("workflow", "create"), ("workflow", "update")]
