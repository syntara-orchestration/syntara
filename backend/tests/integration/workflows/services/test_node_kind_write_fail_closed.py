"""Every step-type checked write is refused when policies cannot be evaluated.

Two ways the policy engine can be unavailable, as in the rename test in
``test_node_kind_write_permission.py``: no evaluator at all, or an evaluator
that raises. Each write path must refuse before it persists anything; the
stored state is re-read from the database through a separate session.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from unittest.mock import MagicMock, patch
from uuid import UUID

import pytest
from sqlmodel import col, select

from syntara.authz.audit.authorization_denied import AuthorizationDeniedEvent
from syntara.authz.evaluator import AuthzEvaluator
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models import Project
from syntara.projects.service import ProjectService
from syntara.workflows.models import Workflow, WorkflowVersion
from syntara.workflows.models.workflow_publish_event import PublishAction, WorkflowPublishEvent
from syntara.workflows.services.workflow_service import WorkflowService
from tests.helpers.workflow import create_minimal_workflow_definition

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

# ``import`` reaches the same check as ``create`` today; it stays as its own case,
# as in the deny suite, so an import-only path added before the check is caught.
WRITE_PATHS = [
    "create",
    "import",
    "save",
    "rename",
    "version_metadata",
    "restore",
    "publish",
    "inline_publish",
    "unpublish",
    "direct_version",
    "delete",
    "project_delete",
]
NEW_WORKFLOW_NAME = "must-not-exist"


def _script_definition(code: str) -> dict[str, Any]:
    definition = create_minimal_workflow_definition(activity_type="script_bash")
    definition["nodes"][0]["parameters"]["code"] = code
    return definition


def _unavailable_evaluator(mode: str) -> AuthzEvaluator | None:
    if mode == "no_evaluator":
        return None
    evaluator = MagicMock(spec=AuthzEvaluator)
    evaluator.evaluate.side_effect = RuntimeError("evaluation failed")
    return evaluator


async def _published_workflow(db: AsyncSession, user: User, project_id: UUID) -> Workflow:
    """A workflow with two script versions: v1 published and enabled, v2 the latest draft."""
    workflow = Workflow(name="governed", project_id=project_id, created_by=user.id, current_version=2)
    db.add(workflow)
    await db.flush()
    v1 = WorkflowVersion(
        workflow_id=workflow.id,
        version=1,
        workflow_definition=_script_definition("v1"),
        schema_version="2.0.0",
        created_by=user.id,
    )
    v2 = WorkflowVersion(
        workflow_id=workflow.id,
        version=2,
        workflow_definition=_script_definition("v2"),
        schema_version="2.0.0",
        created_by=user.id,
    )
    db.add_all([v1, v2])
    await db.flush()
    workflow.published_version_id = v1.id
    workflow.is_enabled = True
    db.add(
        WorkflowPublishEvent(
            workflow_id=workflow.id, version_id=v1.id, action=PublishAction.PUBLISHED, actor_id=user.id
        )
    )
    await db.commit()
    return workflow


async def _stored_state(session_factory: async_sessionmaker[AsyncSession], project_id: UUID) -> dict[str, Any]:
    """Everything a write path could change, read from the database in a fresh session."""
    async with session_factory() as fresh:
        project = await fresh.get(Project, project_id)
        workflows = (
            await fresh.exec(select(Workflow).where(Workflow.project_id == project_id).order_by(col(Workflow.name)))
        ).all()
        workflow_ids = [workflow.id for workflow in workflows]
        versions = (
            await fresh.exec(
                select(WorkflowVersion)
                .where(col(WorkflowVersion.workflow_id).in_(workflow_ids))
                .order_by(col(WorkflowVersion.workflow_id), col(WorkflowVersion.version))
            )
        ).all()
        events = (
            await fresh.exec(
                select(WorkflowPublishEvent).where(col(WorkflowPublishEvent.workflow_id).in_(workflow_ids))
            )
        ).all()
        return {
            "project": None if project is None else (project.id, project.name),
            "workflows": [
                (
                    w.id,
                    w.name,
                    w.description,
                    w.current_version,
                    w.published_version_id,
                    w.is_enabled,
                    w.updated_at,
                )
                for w in workflows
            ],
            "versions": [
                (v.id, v.workflow_id, v.version, v.name, v.change_description, v.workflow_definition) for v in versions
            ],
            "publish_events": sorted((e.id, e.action) for e in events),
        }


def _write(
    db: AsyncSession, user: User, evaluator: AuthzEvaluator | None, operation: str, workflow: Workflow
) -> Awaitable[Any]:
    """Return the coroutine for one write path, called the way the routers call the services."""
    service = WorkflowService(db, user, evaluator)
    v3 = _script_definition("v3")
    calls: dict[str, Callable[[], Awaitable[Any]]] = {
        "create": lambda: service.create_workflow(
            name=NEW_WORKFLOW_NAME,
            description=None,
            labels={},
            workflow_definition=_script_definition("new"),
            project_id=workflow.project_id,
        ),
        "import": lambda: service.create_workflow(
            name=NEW_WORKFLOW_NAME,
            description=None,
            labels={},
            workflow_definition=_script_definition("new"),
            project_id=workflow.project_id,
            is_import=True,
        ),
        "save": lambda: service.update_workflow(workflow.id, name="renamed", workflow_definition=v3),
        "rename": lambda: service.update_workflow(workflow.id, name="renamed"),
        "version_metadata": lambda: service.update_version_metadata(workflow.id, 1, name="release"),
        "restore": lambda: service.restore_workflow_version(workflow.id, 1),
        "publish": lambda: service.publish_workflow_version(workflow.id, 2),
        "inline_publish": lambda: service.publish_workflow_version(workflow.id, 2, workflow_definition=v3),
        "unpublish": lambda: service.unpublish_workflow(workflow.id),
        "direct_version": lambda: service.create_workflow_version(workflow, v3, "change"),
        "delete": lambda: service.delete_workflow(workflow.id),
        "project_delete": lambda: ProjectService(db, user, evaluator).delete_project(workflow.project_id),
    }
    return calls[operation]()


@pytest.mark.parametrize("operation", WRITE_PATHS)
@pytest.mark.parametrize("mode", ["no_evaluator", "evaluator_raises"])
async def test_write_is_refused_and_nothing_is_stored_when_policies_cannot_be_evaluated(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: str,
    operation: str,
    mode: str,
) -> None:
    db = test_db_session
    project_id = UUID(str(test_project_id))
    workflow = await _published_workflow(db, test_user, project_id)
    before = await _stored_state(test_db_session_factory, project_id)

    with (
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch") as dispatch,
        pytest.raises(AuthorizationDeniedError, match="unavailable; cannot verify step-type write permission"),
    ):
        await _write(db, test_user, _unavailable_evaluator(mode), operation, workflow)
    await db.rollback()

    # The refusal came from the step-type check, which records why it refused.
    events = [call.args[0] for call in dispatch.call_args_list if isinstance(call.args[0], AuthorizationDeniedEvent)]
    assert {event.context["reason"] for event in events} == {"evaluation_unavailable"}
    # Without an evaluator every kind is recorded; a raising evaluator stops at the
    # first kind in sorted order.
    kinds = [event.context["kind"] for event in events]
    if mode == "no_evaluator":
        assert sorted(kinds) == ["manual_trigger", "script_bash"]
    else:
        assert kinds == ["manual_trigger"]

    assert await _stored_state(test_db_session_factory, project_id) == before
    async with test_db_session_factory() as fresh:
        assert (await fresh.exec(select(Workflow).where(Workflow.name == NEW_WORKFLOW_NAME))).first() is None
