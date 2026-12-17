"""System-reserved step types are refused in caller-authored workflow definitions.

``internal_activity`` powers the seeded system workflows and is not part of
the authoring catalog, so no authoring policy governs it: a definition that
uses it is refused outright on every submission path (create, import, save,
save-and-publish, validate), and the system workflows that use the step type
keep working unchanged.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from sqlmodel import col, select

from syntara.authz.models import Project
from syntara.workflows.models import Workflow, WorkflowVersion
from tests.helpers.workflow import create_minimal_workflow_definition
from tests.integration.api.conftest import make_project_admin

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient, Response
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

pytestmark = pytest.mark.usefixtures("mock_execution_plane_cleanup")

WORKFLOWS_URL = "/api/v1/workflows"
SYSTEM_ONLY_KIND = "internal_activity"

SYSTEM_WORKFLOW_NAMES = {
    "Document Conversion",
    "Agent Execution",
    "Integration Health Check",
    "Integration Resource Discovery",
}


def _system_definition(name: str) -> dict[str, Any]:
    definition = create_minimal_workflow_definition(name=name, activity_id="health", activity_type=SYSTEM_ONLY_KIND)
    definition["nodes"][0]["parameters"] = {"activity": "integration_health_check", "input": {}}
    return definition


def _wait_definition(name: str) -> dict[str, Any]:
    definition = create_minimal_workflow_definition(name=name, activity_id="pause", activity_type="wait")
    definition["nodes"][0]["parameters"] = {"duration": 1}
    return definition


async def _project(db: AsyncSession, name: str) -> Project:
    project = Project(name=name, labels={})
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return project


def _assert_refused(response: Response) -> None:
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "VALIDATION_ERROR"
    assert f"Node type '{SYSTEM_ONLY_KIND}' is reserved for system workflows" in body["detail"]
    assert "user-authored workflow definitions cannot contain it" in body["detail"]


@pytest.mark.asyncio
async def test_create_and_import_refuse_a_system_reserved_step_type(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    db = test_db_session
    author = await user_factory(username="catalog-author", email="catalog-author@example.com")
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)

    created = await base_client.post(
        WORKFLOWS_URL,
        json={
            "name": "health-audit",
            "project_id": str(project.id),
            "workflow_definition": _system_definition("health-audit"),
        },
    )
    _assert_refused(created)

    imported = await base_client.post(
        WORKFLOWS_URL,
        json={
            "name": "health-audit-imported",
            "project_id": str(project.id),
            "is_import": True,
            "workflow_definition": _system_definition("health-audit-imported"),
        },
    )
    _assert_refused(imported)

    saved = (
        await db.exec(select(Workflow).where(col(Workflow.name).in_(["health-audit", "health-audit-imported"])))
    ).all()
    assert saved == []


@pytest.mark.asyncio
async def test_save_and_save_and_publish_refuse_a_system_reserved_step_type(
    base_client: AsyncClient,
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    db = test_db_session
    author = await user_factory(username="catalog-author", email="catalog-author@example.com")
    project = await _project(db, "payments")
    await make_project_admin(db, author, project)
    auth_as(author)

    created = await base_client.post(
        WORKFLOWS_URL,
        json={
            "name": "audit-wait",
            "project_id": str(project.id),
            "workflow_definition": _wait_definition("audit-wait"),
        },
    )
    assert created.status_code == 201, created.text
    workflow_id: str = created.json()["id"]

    saved = await base_client.patch(
        f"{WORKFLOWS_URL}/{workflow_id}",
        json={"workflow_definition": _system_definition("audit-wait")},
    )
    _assert_refused(saved)

    published = await base_client.post(
        f"{WORKFLOWS_URL}/{workflow_id}/versions/1/publish",
        json={"workflow_definition": _system_definition("audit-wait")},
    )
    _assert_refused(published)

    workflow = (await db.exec(select(Workflow).where(col(Workflow.id) == workflow_id))).one()
    assert workflow.current_version == 1


@pytest.mark.asyncio
async def test_validate_reports_a_system_reserved_step_type(
    base_client: AsyncClient,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    author = await user_factory(username="catalog-author", email="catalog-author@example.com")
    auth_as(author)
    response = await base_client.post(
        f"{WORKFLOWS_URL}/validate",
        json={"workflow_definition": _system_definition("health-audit")},
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "WORKFLOW_DEFINITION_INVALID"
    messages = [finding["message"] for finding in body["validation_result"]["findings"]]
    assert any(
        message.startswith(f"Node type '{SYSTEM_ONLY_KIND}' is reserved for system workflows") for message in messages
    )


@pytest.mark.asyncio
async def test_system_workflows_using_the_step_type_remain_seeded(test_db_session: AsyncSession) -> None:
    workflows = (await test_db_session.exec(select(Workflow).where(col(Workflow.is_builtin) == True))).all()  # noqa: E712
    by_name = {workflow.name: workflow for workflow in workflows}
    assert set(by_name) >= SYSTEM_WORKFLOW_NAMES
    for workflow in workflows:
        assert workflow.published_version_id is not None

    health_check = by_name["Integration Health Check"]
    version = (
        await test_db_session.exec(select(WorkflowVersion).where(col(WorkflowVersion.workflow_id) == health_check.id))
    ).first()
    assert version is not None
    assert any(node["type"] == SYSTEM_ONLY_KIND for node in version.workflow_definition["nodes"])
