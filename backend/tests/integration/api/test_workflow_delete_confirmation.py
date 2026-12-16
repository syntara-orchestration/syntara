"""API tests for delete confirmation when a workflow is referenced by published parents.

DELETE /workflows/{id} re-checks published references server-side: a referenced workflow
returns 409 (confirmation required, exposing only the count -- never the parents' identities)
unless ``confirm=true`` is passed, while an unreferenced workflow deletes as before. The warning is
intentionally count-only; authorized parent names and links remain in the separate Used-By view.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import pytest
from sqlmodel import select

from syntara.workflows.error_handlers import WorkflowReferencedConfirmationProblem
from syntara.workflows.models import Workflow, WorkflowVersion
from syntara.workflows.models.execution import Execution, ExecutionStatus

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User


pytestmark = pytest.mark.usefixtures("ep_deletion_acknowledged")


def _referencing_def(child_id: UUID) -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "sub",
                "type": "sub_workflow",
                "parameters": {"workflow_id": str(child_id), "trigger_node_id": "child_trigger", "input_mapping": {}},
            }
        ],
        "edges": [],
    }


def _plain_def() -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "s", "type": "script", "parameters": {"language": "bash", "code": "echo hi"}}],
        "edges": [],
    }


async def _publish(
    session: AsyncSession, *, created_by: UUID, project_id: UUID, definition: dict[str, Any], name: str
) -> UUID:
    workflow_id = uuid4()
    session.add(Workflow(id=workflow_id, name=name, created_by=created_by, project_id=project_id))
    await session.flush()
    version_id = uuid4()
    session.add(
        WorkflowVersion(
            id=version_id,
            workflow_id=workflow_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=definition,
            created_by=created_by,
        )
    )
    await session.flush()
    workflow = await session.get(Workflow, workflow_id)
    assert workflow is not None
    workflow.is_enabled = True
    workflow.published_version_id = version_id
    await session.commit()
    return workflow_id


@pytest.mark.asyncio
async def test_delete_referenced_requires_confirmation(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_project_id, test_user
) -> None:
    """A referenced workflow returns 409 with the count and no parent details unless confirmed."""
    project_id = UUID(str(test_project_id))
    child = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_plain_def(),
        name=f"child-{uuid4().hex[:8]}",
    )
    parent_name = f"parent-{uuid4().hex[:8]}"
    parent = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_referencing_def(child),
        name=parent_name,
    )

    resp = await auth_client.delete(f"/api/v1/workflows/{child}")
    assert resp.status_code == 409
    body = resp.json()
    assert body["code"] == "WORKFLOW_REFERENCED_CONFIRMATION_REQUIRED"
    assert body["referencing_count"] == 1
    assert resp.headers["content-type"].startswith("application/problem+json")
    # Parses as the confirmation model (count present as a positive int).
    WorkflowReferencedConfirmationProblem.model_validate(body)
    # The referencing parent's identity must not leak in the confirmation response.
    assert str(parent) not in resp.text
    assert parent_name not in resp.text

    # Re-read the child with populate_existing instead of expire_all(): expiring the whole
    # session also expires the shared test_user, and the next authenticated request would then
    # lazy-load current_user.id on the async session outside a greenlet (MissingGreenlet).
    assert (
        await test_db_session.scalar(
            select(Workflow).where(Workflow.id == child).execution_options(populate_existing=True)
        )
    ) is not None

    confirmed = await auth_client.delete(f"/api/v1/workflows/{child}?confirm=true")
    assert confirmed.status_code == 204
    # Re-read the child with populate_existing instead of expire_all(): expiring the whole
    # session also expires the shared test_user, and the next authenticated request would then
    # lazy-load current_user.id on the async session outside a greenlet (MissingGreenlet).
    assert (
        await test_db_session.scalar(
            select(Workflow).where(Workflow.id == child).execution_options(populate_existing=True)
        )
    ) is None


@pytest.mark.asyncio
async def test_delete_warning_counts_hidden_parent_without_disclosing_its_identity(
    auth_client: AsyncClient,
    auth_as: Callable[[User], None],
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    """Count-only delete warnings include hidden parents but reveal no parent identifiers or names."""
    from syntara.authz.models import RoleAssignment
    from syntara.authz.models.project import Project

    visible_project_id = UUID(test_project_id)
    hidden_project = Project(name=f"hidden-{uuid4().hex[:8]}", created_by=test_user.id)
    test_db_session.add(hidden_project)
    await test_db_session.commit()
    child = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=visible_project_id,
        definition=_plain_def(),
        name=f"child-{uuid4().hex[:8]}",
    )
    hidden_parent_name = f"hidden-parent-{uuid4().hex[:8]}"
    hidden_parent = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=hidden_project.id,
        definition=_referencing_def(child),
        name=hidden_parent_name,
    )
    scoped = await user_factory(username=f"scoped-{uuid4().hex[:6]}", email=f"scoped-{uuid4().hex[:6]}@example.com")
    test_db_session.add(
        RoleAssignment(principal_id=scoped.id, project_id=visible_project_id, role_name="project-admin")
    )
    await test_db_session.commit()
    auth_as(scoped)

    response = await auth_client.delete(f"/api/v1/workflows/{child}")

    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "WORKFLOW_REFERENCED_CONFIRMATION_REQUIRED"
    assert body["referencing_count"] == 1
    assert str(hidden_parent) not in response.text
    assert hidden_parent_name not in response.text


@pytest.mark.asyncio
async def test_delete_unreferenced_needs_no_confirmation(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_project_id, test_user
) -> None:
    """An unreferenced workflow deletes without confirmation, preserving prior behavior."""
    project_id = UUID(str(test_project_id))
    lone = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_plain_def(),
        name=f"lone-{uuid4().hex[:8]}",
    )

    resp = await auth_client.delete(f"/api/v1/workflows/{lone}")
    assert resp.status_code == 204
    test_db_session.expire_all()
    assert await test_db_session.get(Workflow, lone) is None


@pytest.mark.asyncio
async def test_delete_blocked_by_active_executions_is_generic_409(
    auth_client: AsyncClient, test_db_session: AsyncSession, test_project_id, test_user
) -> None:
    """Explicit dependency confirmation cannot bypass the existing active-execution block.

    The delete 409 is a single model (WorkflowReferencedConfirmationProblem) whose count is
    optional, so a generic conflict validates against it while simply omitting referencing_count.
    """
    project_id = UUID(str(test_project_id))
    wf = await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_plain_def(),
        name=f"busy-{uuid4().hex[:8]}",
    )
    parent_name = f"parent-{uuid4().hex[:8]}"
    await _publish(
        test_db_session,
        created_by=test_user.id,
        project_id=project_id,
        definition=_referencing_def(wf),
        name=parent_name,
    )
    workflow = await test_db_session.get(Workflow, wf)
    assert workflow is not None
    test_db_session.add(
        Execution(
            workflow_id=wf,
            workflow_version_id=workflow.published_version_id,
            project_id=project_id,
            temporal_workflow_id=f"tmp-{uuid4().hex}",
            status=ExecutionStatus.RUNNING,
            created_by=test_user.id,
        )
    )
    await test_db_session.commit()

    for confirm in (False, True):
        query = "?confirm=true" if confirm else ""
        resp = await auth_client.delete(f"/api/v1/workflows/{wf}{query}")
        assert resp.status_code == 409
        assert resp.headers["content-type"].startswith("application/problem+json")
        body = resp.json()
        assert body["code"] == "ACTIVE_EXECUTIONS_BLOCK_DELETION"
        assert "referencing_count" not in body  # generic conflict: the optional count is omitted
        assert parent_name not in resp.text

    test_db_session.expire_all()
    assert await test_db_session.get(Workflow, wf) is not None
