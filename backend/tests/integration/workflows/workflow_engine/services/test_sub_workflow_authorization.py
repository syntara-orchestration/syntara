"""Execute-permission enforcement for sub-workflow invocation (DB-backed).

Exercises ``SubWorkflowSetupActivity.run`` with an injected authorization evaluator
against the real alembic-built schema and verifies the actual database state: an
allowed actor creates and persists the child Execution; a denied actor is rejected
with a non-retryable error and NO child Execution row is created.

Scope: execute-permission (RBAC) only. These require the integration DB harness and
do not run in the plain unit venv. The evaluator decision is stubbed so the test
does not depend on seeded role assignments; project isolation is covered separately
in test_sub_workflow_project_scope.py.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4, uuid5

import pytest
from structlog.testing import capture_logs
from temporalio.exceptions import ApplicationError

from syntara.authz.engine import clear_authz_cache
from syntara.workflow_runtime.engines.temporal.activities.sub_workflow_setup_activity import (
    _SUB_WORKFLOW_NAMESPACE,
    SubWorkflowSetupActivity,
)
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from tests.integration.helpers.subworkflow import seed_parent_execution

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

_TASK_QUEUE = "sub-wf-authz"
_NODE_ID = "sub_wf_node"
_AUTHZ_ERROR = "SubWorkflowAuthorizationError"


class _StubEvaluator:
    """Minimal AuthzEvaluator stand-in that forces a fixed allow/deny decision."""

    def __init__(self, *, allow: bool) -> None:
        self._allow = allow

    def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def health(self) -> bool:
        return True

    def evaluate(self, authz_input: dict[str, Any]) -> dict[str, Any]:
        if self._allow:
            return {"allow": True, "deny": False, "matched_policy": "test-allow"}
        return {"allow": False, "deny": True, "denied_by": "test-deny", "denial_reason": "policy_deny"}


def _child_def() -> dict[str, Any]:
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [{"id": "child_script", "type": "script", "parameters": {"language": "bash", "code": "echo ok"}}],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


async def _create_published_child(session: AsyncSession, *, created_by: UUID, project_id: UUID) -> UUID:
    workflow_id = uuid4()
    session.add(
        Workflow(id=workflow_id, name=f"child-{workflow_id.hex[:8]}", created_by=created_by, project_id=project_id)
    )
    await session.flush()
    version_id = uuid4()
    session.add(
        WorkflowVersion(
            id=version_id,
            workflow_id=workflow_id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=_child_def(),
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


def _params(workflow_id: UUID, *, trigger_node_id: str = "child_trigger") -> dict[str, Any]:
    return {"workflow_id": str(workflow_id), "trigger_node_id": trigger_node_id, "input_mapping": {}}


def _child_id(parent_execution_id: str, invocation_id: str = _NODE_ID) -> UUID:
    return uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:{invocation_id}")


@pytest.mark.integration
@pytest.mark.asyncio
async def test_authorized_actor_creates_child(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A child and its audit outbox record commit together, once across a retry."""
    from sqlmodel import select

    from syntara.audit.dispatcher import AuditEventDispatcher
    from syntara.audit.outbox.models import AuditOutboxRecord
    from syntara.workflows.audit.subworkflow_invocation import (
        SubWorkflowInvocationEvent,
        SubWorkflowInvocationHandler,
    )

    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    parent = await test_db_session.get(Execution, UUID(parent_exec))
    assert parent is not None
    monkeypatch.setattr(
        AuditEventDispatcher,
        "_registry",
        {SubWorkflowInvocationEvent: [SubWorkflowInvocationHandler()]},
    )
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=True)
    )

    result = await setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    retry_result = await setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    async with test_db_session_factory() as session:
        child = await session.get(Execution, UUID(result["execution_id"]))
    assert child is not None
    assert child.status == ExecutionStatus.PENDING
    audit_records = (await test_db_session.exec(select(AuditOutboxRecord))).all()
    invocation_records = [
        record.event_payload
        for record in audit_records
        if record.event_payload.get("event_action") == "subworkflow_invocation"
        and record.event_payload.get("execution_id") == parent_exec
    ]
    assert len(invocation_records) == 1
    audit_payload = invocation_records[0]
    assert audit_payload["actor_id"] == str(test_user.id)
    assert audit_payload["workflow_id"] == str(parent.workflow_id)
    assert audit_payload["execution_id"] == parent_exec
    structured_data = audit_payload["structured_data"]
    assert structured_data["parent_workflow_id"] == str(parent.workflow_id)
    assert structured_data["parent_workflow_name"]
    assert structured_data["parent_execution_id"] == parent_exec
    assert structured_data["parent_node_id"] == _NODE_ID
    assert structured_data["child_workflow_id"] == str(child_wf_id)
    assert structured_data["child_workflow_name"]
    assert structured_data["child_execution_id"] == str(child.id)
    assert structured_data["mode"] == "reference"
    assert structured_data["status"] == "success"
    assert "input_data" not in structured_data
    assert "output_data" not in structured_data
    assert retry_result["execution_id"] == result["execution_id"]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_removed_trigger_emits_restriction_audit_without_child_execution(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale parent trigger reference is audited and fails before child creation."""
    from sqlmodel import select

    from syntara.audit.dispatcher import AuditEventDispatcher
    from syntara.audit.outbox.models import AuditOutboxRecord
    from syntara.workflows.audit.subworkflow_invocation import (
        SubWorkflowRestrictionDeniedEvent,
        SubWorkflowRestrictionDeniedHandler,
    )

    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    monkeypatch.setattr(
        AuditEventDispatcher,
        "_registry",
        {SubWorkflowRestrictionDeniedEvent: [SubWorkflowRestrictionDeniedHandler()]},
    )
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=True)
    )

    with pytest.raises(ApplicationError) as exc:
        await setup.run(
            _params(child_wf_id, trigger_node_id="removed_trigger"), parent_exec, _NODE_ID, str(test_user.id), 0
        )

    assert exc.value.type == "TriggerNotFoundError"
    audit_records = (await test_db_session.exec(select(AuditOutboxRecord))).all()
    restriction_records = [
        record.event_payload
        for record in audit_records
        if record.event_payload.get("event_action") == "subworkflow_restriction_denied"
        and record.event_payload.get("execution_id") == parent_exec
    ]
    assert len(restriction_records) == 1
    audit_payload = restriction_records[0]
    assert audit_payload["actor_id"] == str(test_user.id)
    structured_data = audit_payload["structured_data"]
    assert structured_data["parent_execution_id"] == parent_exec
    assert structured_data["child_workflow_id"] == str(child_wf_id)
    assert structured_data["child_workflow_name"]
    assert structured_data["trigger_node_id"] == "removed_trigger"
    assert structured_data["restriction_type"] == "trigger_not_found"
    assert structured_data["status"] == "denied"
    assert "input_data" not in structured_data
    assert "output_data" not in structured_data
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(parent_exec)) is None


@pytest.mark.integration
@pytest.mark.asyncio
@pytest.mark.parametrize("denial_reason", ["policy_deny", "principal_missing", "principal_disabled"])
async def test_authorization_denials_are_audited_before_child_creation(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    monkeypatch: pytest.MonkeyPatch,
    denial_reason: str,
) -> None:
    """Policy, missing-principal, and disabled-principal denials are audited without child creation."""
    from sqlmodel import select

    from syntara.audit.dispatcher import AuditEventDispatcher
    from syntara.audit.outbox.models import AuditOutboxRecord
    from syntara.workflows.audit.subworkflow_invocation import (
        SubWorkflowAuthorizationDeniedEvent,
        SubWorkflowAuthorizationDeniedHandler,
    )

    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    parent = await test_db_session.get(Execution, UUID(parent_exec))
    assert parent is not None
    if denial_reason == "principal_disabled":
        test_user.is_enabled = False
        await test_db_session.commit()
        actor_id = test_user.id
    elif denial_reason == "principal_missing":
        actor_id = uuid4()
    else:
        actor_id = test_user.id
    monkeypatch.setattr(
        AuditEventDispatcher,
        "_registry",
        {SubWorkflowAuthorizationDeniedEvent: [SubWorkflowAuthorizationDeniedHandler()]},
    )
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory,
        task_queue=_TASK_QUEUE,
        evaluator=_StubEvaluator(allow=denial_reason != "policy_deny"),
    )

    with pytest.raises(ApplicationError) as exc:
        await setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(actor_id), 0)

    assert exc.value.type == _AUTHZ_ERROR
    assert exc.value.non_retryable is True
    audit_records = (await test_db_session.exec(select(AuditOutboxRecord))).all()
    denial_records = [
        record.event_payload
        for record in audit_records
        if record.event_payload.get("event_action") == "subworkflow_authorization_denied"
        and record.event_payload.get("execution_id") == parent_exec
    ]
    assert len(denial_records) == 1
    audit_payload = denial_records[0]
    assert audit_payload["actor_id"] == str(actor_id)
    structured_data = audit_payload["structured_data"]
    assert structured_data["parent_workflow_id"] == str(parent.workflow_id)
    assert structured_data["parent_workflow_name"]
    assert structured_data["parent_execution_id"] == parent_exec
    assert structured_data["parent_node_id"] == _NODE_ID
    assert structured_data["child_workflow_id"] == str(child_wf_id)
    assert structured_data["child_workflow_name"]
    assert structured_data["denial_reason"] == denial_reason
    assert structured_data["status"] == "denied"
    assert "input_data" not in structured_data
    assert "output_data" not in structured_data
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(parent_exec)) is None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_authorized_actor_links_child_to_parent(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """An authorized child execution carries parent lineage metadata."""
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=True)
    )

    result = await setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    async with test_db_session_factory() as session:
        child = await session.get(Execution, UUID(result["execution_id"]))
    assert child is not None
    # Lineage points back at the authoritative parent execution + canvas node id.
    metadata = child.execution_metadata
    assert metadata is not None
    assert metadata["parent_execution_id"] == parent_exec
    assert metadata["parent_node_id"] == _NODE_ID
    # DB ownership is the propagated top-level initiator (the authorized actor).
    assert str(child.created_by) == str(test_user.id)


@pytest.mark.integration
@pytest.mark.asyncio
async def test_unauthorized_actor_denied_before_trigger_validation_detail(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Security-ordering regression: an unauthorized caller gets a generic authz denial, not trigger detail.

    The child is published and enabled, but the invocation targets a trigger that does not exist. If
    trigger validation ran first, the caller would get ``TriggerNotFoundError`` naming it. Authz runs
    before trigger/input validation, so the caller gets the sanitized ``SubWorkflowAuthorizationError``
    and learns nothing child-specific.

    A published-but-disabled child cannot exist (an enabled workflow must have a published version, and
    the setup activity resolves the child via that published version), so the reachable child-detail
    disclosures after authz are trigger and input validation.
    """
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=False)
    )
    # Target a trigger that does not exist: trigger validation would raise TriggerNotFoundError naming it.
    missing_trigger = "nonexistent_trigger"
    bad_params: dict[str, Any] = {
        "workflow_id": str(child_wf_id),
        "trigger_node_id": missing_trigger,
        "input_mapping": {},
    }

    with pytest.raises(ApplicationError) as exc:
        await setup.run(bad_params, parent_exec, _NODE_ID, str(test_user.id), 0)

    # Authorization denial wins over the trigger-not-found detail: the caller cannot learn whether the
    # trigger exists, nor the child workflow id.
    assert exc.value.type == _AUTHZ_ERROR
    assert exc.value.type != "TriggerNotFoundError"
    assert exc.value.non_retryable is True
    message = str(exc.value)
    assert missing_trigger not in message
    assert str(child_wf_id) not in message
    # Nothing is persisted for an unauthorized caller.
    async with test_db_session_factory() as session:
        assert await session.get(Execution, _child_id(parent_exec)) is None


@pytest.mark.integration
@pytest.mark.asyncio
async def test_denied_message_is_sanitized_and_logs_diagnostics(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Policy deny (real DB): sanitized message, with child details only in the protected log.

    The raised and persisted message discloses no child metadata, in the message or on the error
    details. The structured diagnostics (child id/name, project_id, denial_reason) go to the
    authorization-denial log.
    """
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))
    async with test_db_session_factory() as session:
        child = await session.get(Workflow, child_wf_id)
    assert child is not None
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=False)
    )

    with capture_logs() as logs, pytest.raises(ApplicationError) as exc:
        await setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    # Sanitized message: no child metadata, since it is persisted and may be read by callers
    # who are not allowed to see the child.
    assert exc.value.type == _AUTHZ_ERROR
    assert exc.value.message == "Not authorized to run child workflow."
    message = exc.value.message or ""
    assert child.name not in message
    assert str(child_wf_id) not in message
    assert str(child.project_id) not in message
    # Sensitive child metadata must not ride on the Temporal error details either.
    details_text = str(exc.value.details)
    assert child.name not in details_text
    assert str(child.project_id) not in details_text

    # Protected structured diagnostics are emitted (internal sink only).
    entry = next(log for log in logs if log["event"] == "Sub-workflow invocation authorization denied")
    assert entry["child_workflow_id"] == str(child_wf_id)
    assert entry["child_workflow_name"] == child.name
    assert entry["project_id"] == str(child.project_id)
    assert entry["denial_reason"] == "policy_deny"


@pytest.mark.integration
@pytest.mark.asyncio
async def test_resume_revalidates_authorization_and_terminalizes_on_revoked_permission(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A setup retry (resume of a not-yet-started PENDING child) re-checks authorization.

    If permission was revoked after the first attempt authorized and created the child,
    the resume refuses non-retryably and terminalizes the PENDING child so no orphan
    remains. The child cannot have started: the parent starts it only after setup returns.
    """
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))

    allow_setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=True)
    )
    result = await allow_setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)
    child_execution_id = UUID(result["execution_id"])

    # Permission revoked before the Temporal activity retry: the resume must refuse.
    deny_setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=False)
    )
    # The authz engine caches decisions (300s TTL, enabled in the integration env), so the first
    # attempt's allow would otherwise be re-used on a cache hit. Clear it so the resume
    # re-authorizes against the now-denying evaluator -- this exercises the re-auth path itself,
    # not the separate (global) authz cache-staleness behavior.
    clear_authz_cache()
    with pytest.raises(ApplicationError) as exc:
        await deny_setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    assert exc.value.type == _AUTHZ_ERROR
    assert exc.value.non_retryable is True

    async with test_db_session_factory() as session:
        child = await session.get(Execution, child_execution_id)
    assert child is not None
    assert child.status == ExecutionStatus.CANCELLED


@pytest.mark.integration
@pytest.mark.asyncio
async def test_resume_refuses_and_terminalizes_when_child_disabled_between_attempts(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A child disabled after the first attempt makes the resume refuse.

    It raises a non-retryable WorkflowDisabledError and terminalizes the PENDING child.
    """
    child_wf_id = await _create_published_child(test_db_session, created_by=test_user.id, project_id=test_project_id)
    parent_exec = str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id))

    allow_setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory, task_queue=_TASK_QUEUE, evaluator=_StubEvaluator(allow=True)
    )
    result = await allow_setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)
    child_execution_id = UUID(result["execution_id"])

    # Disable the child workflow between attempts. The schema constraint
    # (published_version_id IS NULL) = (NOT is_enabled) means a published workflow is always
    # enabled, so a disabled child must also be unpublished. The resume still finds its PINNED
    # version from the child execution (existing.workflow_version_id), independent of the live
    # published_version_id, so it reaches the is_enabled gate and refuses.
    child_wf = await test_db_session.get(Workflow, child_wf_id)
    assert child_wf is not None
    child_wf.is_enabled = False
    child_wf.published_version_id = None
    test_db_session.add(child_wf)
    await test_db_session.commit()

    with pytest.raises(ApplicationError) as exc:
        await allow_setup.run(_params(child_wf_id), parent_exec, _NODE_ID, str(test_user.id), 0)

    assert exc.value.type == "WorkflowDisabledError"
    assert exc.value.non_retryable is True

    async with test_db_session_factory() as session:
        child = await session.get(Execution, child_execution_id)
    assert child is not None
    assert child.status == ExecutionStatus.CANCELLED
