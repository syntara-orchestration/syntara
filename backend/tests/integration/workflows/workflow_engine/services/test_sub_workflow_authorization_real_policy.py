"""Real-policy execution-permission tests for sub-workflow invocation (AAP-91287).

Companion to ``test_sub_workflow_authorization.py`` (which stubs the decision): these drive
the **production** authorization evaluator — the regopy-backed ``RegoEvaluator``, the same
class the Temporal worker runs — against real DB role assignments, so ``execution:run``
enforcement, and the fact that *read does not grant run*, is decided by the real
``authz.rego`` policy rather than a stub. Using the in-process evaluator (not the ``opa``
CLI) means these execute in the standard integration CI job with no new shared-CI dependency.

Aligned with the ANSTRAT-2347 V1 model: execution permission is **project-scoped** (SDP R5),
so there is no per-workflow execute grant. The parent/child distinction is therefore
exercised through ``read != run`` and runtime revocation — not an unsupported workflow-level
grant.

Requires the integration DB harness; reuses the sibling module's child/parent builders.
"""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

import pytest
import pytest_asyncio
from sqlmodel import select
from temporalio.exceptions import ApplicationError

from syntara.authz import resource_actions as _resource_actions
from syntara.authz.evaluator import RegoEvaluator
from syntara.authz.models import RoleAssignment
from syntara.authz.resource_actions import _set_registry
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.workflow_engine.activities.sub_workflow_setup_activity import (
    SubWorkflowSetupActivity,
)
from tests.integration.helpers.subworkflow import seed_parent_execution
from tests.integration.workflows.workflow_engine.services.test_sub_workflow_authorization import (
    _AUTHZ_ERROR,
    _child_id,
    _create_published_child,
    _params,
)

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Generator

    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

_TASK_QUEUE = "sub-wf-authz-realpolicy"
_NODE_ID = "sub_wf_node"

# Integration tests bypass application startup, so install the resource-actions registry the
# policy resolution needs (notably ``execution:run``). Mirrors tests/integration/authz/conftest.
_TEST_RESOURCE_ACTIONS: dict[str, list[str]] = {
    "execution": ["create", "delete", "read", "run", "write"],
    "project": ["create", "delete", "read", "write"],
    "role-assignment": ["create", "delete", "read"],
    "workflow": ["create", "delete", "read", "run", "write"],
}


@pytest.fixture(autouse=True)
def _install_resource_actions() -> Generator[None, None, None]:
    """Install the test resource-actions registry for one test, then restore it."""
    saved = (
        _resource_actions._registry,
        _resource_actions._all_pairs,
        _resource_actions._project_eligible,
    )
    _set_registry(
        _TEST_RESOURCE_ACTIONS,
        project_eligible=frozenset({"workflow", "execution", "project"}),
    )
    try:
        yield
    finally:
        (
            _resource_actions._registry,
            _resource_actions._all_pairs,
            _resource_actions._project_eligible,
        ) = saved


@pytest_asyncio.fixture
async def rego_evaluator() -> AsyncGenerator[RegoEvaluator, None]:
    """Start the production RegoEvaluator (regopy) with the real policy, then stop it."""
    evaluator = RegoEvaluator()
    evaluator.start()
    assert await evaluator.health()
    try:
        yield evaluator
    finally:
        await evaluator.stop()


async def _grant(session: AsyncSession, *, principal_id: UUID, project_id: UUID, role_name: str) -> None:
    session.add(RoleAssignment(principal_id=principal_id, project_id=project_id, role_name=role_name))
    await session.commit()


async def _revoke(session: AsyncSession, *, principal_id: UUID, project_id: UUID, role_name: str) -> None:
    rows = (
        await session.exec(
            select(RoleAssignment).where(
                RoleAssignment.principal_id == principal_id,
                RoleAssignment.project_id == project_id,
                RoleAssignment.role_name == role_name,
            )
        )
    ).all()
    for row in rows:
        await session.delete(row)
    await session.commit()


def _activity(factory: async_sessionmaker[AsyncSession], evaluator: RegoEvaluator) -> SubWorkflowSetupActivity:
    return SubWorkflowSetupActivity(session_factory=factory, task_queue=_TASK_QUEUE, evaluator=evaluator)


@pytest.mark.integration
@pytest.mark.asyncio
async def test_run_capable_role_invokes_child(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    rego_evaluator: RegoEvaluator,
) -> None:
    """A role that grants project ``execution:run`` is authorized and the child is created (AC1 control)."""
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    await _grant(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")

    result = await _activity(test_db_session_factory, rego_evaluator).run(
        _params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0
    )

    async with test_db_session_factory() as session:
        child = await session.get(Execution, UUID(result["execution_id"]))
    assert child is not None
    assert child.status == ExecutionStatus.PENDING


@pytest.mark.integration
@pytest.mark.asyncio
async def test_read_permission_does_not_grant_execution(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    rego_evaluator: RegoEvaluator,
) -> None:
    """``project-auditor`` grants read (workflow:read + execution:read) but not run, so it is denied (AC2)."""
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    await _grant(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-auditor")

    with pytest.raises(ApplicationError) as exc:
        await _activity(test_db_session_factory, rego_evaluator).run(
            _params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0
        )

    assert exc.value.type == _AUTHZ_ERROR
    assert exc.value.non_retryable is True
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(parent_exec)) is None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_revocation_before_node_then_restoration(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    rego_evaluator: RegoEvaluator,
) -> None:
    """Permission revoked after the parent starts but before the node denies; restoring it then succeeds (AC3/AC4).

    Deterministic — the revoke happens before the activity call — with no sleeps, no mocked decision, and no
    manual cache clearing: ``authorize`` resolves effective policies fresh and the result-cache key derives
    from them, so the revocation is observed and the restore is picked up on the next (distinct) invocation.
    """
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    await _grant(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")
    parent_exec = str(
        await seed_parent_execution(
            test_db_session, created_by=test_user.id, project_id=test_project_id, status=ExecutionStatus.RUNNING
        )
    )
    activity = _activity(test_db_session_factory, rego_evaluator)

    await _revoke(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")
    with pytest.raises(ApplicationError) as exc:
        await activity.run(_params(child_wf_id), parent_exec, "node_before_restore", str(test_user.id), 0)
    assert exc.value.type == _AUTHZ_ERROR
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(parent_exec, "node_before_restore")) is None

    await _grant(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")
    result = await activity.run(_params(child_wf_id), parent_exec, "node_after_restore", str(test_user.id), 0)
    async with test_db_session_factory() as session:
        assert await session.get(Execution, UUID(result["execution_id"])) is not None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_nested_invocation_reauthorizes_independently(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    rego_evaluator: RegoEvaluator,
) -> None:
    """Nested A->B->C re-authorizes at each level: B is created, then after authz is lost C is denied (AC6)."""
    child_b = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    child_c = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    await _grant(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")
    parent_a = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    activity = _activity(test_db_session_factory, rego_evaluator)

    b_result = await activity.run(_params(child_b), parent_a, "node_a_to_b", str(test_user.id), 0)
    async with test_db_session_factory() as session:
        assert await session.get(Execution, UUID(b_result["execution_id"])) is not None

    await _revoke(test_db_session, principal_id=test_user.id, project_id=test_project_id, role_name="project-user")
    b_exec_id = b_result["execution_id"]
    with pytest.raises(ApplicationError) as exc:
        await activity.run(_params(child_c), b_exec_id, "node_b_to_c", str(test_user.id), 1)
    assert exc.value.type == _AUTHZ_ERROR
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(b_exec_id, "node_b_to_c")) is None
