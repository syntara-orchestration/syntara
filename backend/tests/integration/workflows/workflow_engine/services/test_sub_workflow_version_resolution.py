"""Always-latest published-version resolution for sub-workflows.

The Sub-workflow setup activity resolves the target workflow's currently
published version at invocation time (not at save time). These tests exercise
that resolution against the real, alembic-built PostgreSQL schema by calling
``SubWorkflowSetupActivity.run`` directly (it uses no Temporal activity context),
covering:

* a published v1 is resolved and used,
* republishing v2 makes the next run resolve v2 without changing the caller,
* an unpublished target raises a non-retryable error naming the target,
* the resolved version is pinned on the persisted child execution,
* a setup retry (same child execution id) resumes the pinned version even if the
  target is republished or unpublished between attempts,
* a distinct new invocation after a republish pins the newly published version.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4, uuid5

import pytest
from sqlmodel import select
from temporalio import activity
from temporalio.api.enums.v1 import EventType
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from syntara.workflow_core.models import ActivityName
from syntara.workflow_runtime.engines.temporal.activities.converge import converge
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import execute_bash_script_activity
from syntara.workflow_runtime.engines.temporal.activities.manual_trigger import manual_trigger
from syntara.workflow_runtime.engines.temporal.activities.runtime_settings_activity import (
    fetch_workflow_runtime_settings,
)
from syntara.workflow_runtime.engines.temporal.activities.sub_workflow_setup_activity import (
    _SUB_WORKFLOW_NAMESPACE,
    SubWorkflowSetupActivity,
)
from syntara.workflow_runtime.engines.temporal.activities.subworkflow_trigger import subworkflow_trigger
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
from syntara.workflow_runtime.utils.workflow_metadata import build_workflow_metadata
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from tests.integration.helpers.subworkflow import seed_parent_execution

if TYPE_CHECKING:
    from collections.abc import Callable

    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User

_TASK_QUEUE = "sub-wf-version-resolution"


def _child_def(code: str) -> dict[str, Any]:
    """A minimal published-child definition whose script code identifies the version."""
    return {
        "schema_version": "2.1.0",
        "name": "child",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [{"id": "child_script", "type": "script_bash", "parameters": {"code": code}}],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


def _params(workflow_id: UUID) -> dict[str, Any]:
    """Resolved sub_workflow node parameters pointing at the child workflow."""
    return {"workflow_id": str(workflow_id), "trigger_node_id": "child_trigger", "input_mapping": {}}


async def _create_child_workflow(
    session: AsyncSession,
    *,
    created_by: UUID,
    project_id: UUID,
    versions: list[tuple[int, str]],
    publish: int | None,
) -> tuple[UUID, dict[int, UUID]]:
    """Create a child Workflow with the given (version_number, code) versions.

    Publishes ``publish`` (a version number) by setting ``published_version_id`` and
    ``is_enabled``; pass ``None`` to leave the workflow unpublished. Returns the
    workflow id and a map of version number -> version id.
    """
    workflow_id = uuid4()
    workflow = Workflow(
        id=workflow_id,
        name=f"child-{workflow_id.hex[:8]}",
        created_by=created_by,
        project_id=project_id,
    )
    session.add(workflow)
    await session.flush()

    version_ids: dict[int, UUID] = {}
    for num, code in versions:
        version = WorkflowVersion(
            id=uuid4(),
            workflow_id=workflow_id,
            version=num,
            schema_version="2.1.0",
            workflow_definition=_child_def(code),
            created_by=created_by,
        )
        session.add(version)
        version_ids[num] = version.id
    # Flush so the versions exist before the workflow FK points at one
    # (published_version_id is a plain FK column, not an ORM relationship, so the
    # unit-of-work cannot order the version INSERTs before the workflow UPDATE).
    await session.flush()

    if publish is not None:
        workflow.is_enabled = True
        workflow.published_version_id = version_ids[publish]
    await session.commit()
    return workflow_id, version_ids


async def _create_child_workflow_with_output_contract(
    session: AsyncSession,
    *,
    created_by: UUID,
    project_id: UUID,
) -> tuple[UUID, dict[int, UUID]]:
    """Create two published versions; v1 declares an output used in the retry assertion."""
    workflow_id, version_ids = await _create_child_workflow(
        session,
        created_by=created_by,
        project_id=project_id,
        versions=[(1, "printf version-v1"), (2, "printf version-v2")],
        publish=1,
    )
    version_one = await session.get(WorkflowVersion, version_ids[1])
    assert version_one is not None
    version_one.workflow_definition = _child_def("printf version-v1")
    version_one.workflow_definition["triggers"][0]["parameters"] = {
        "output_schema": {
            "type": "object",
            "properties": {"version": {"type": "string"}},
            "required": ["version"],
        },
        "output_mapping": {"version": "${child_script.stdout}"},
    }
    await session.commit()
    return workflow_id, version_ids


def _make_retrying_setup_activity(
    setup: SubWorkflowSetupActivity,
    session_factory: async_sessionmaker[AsyncSession],
    child_workflow_id: UUID,
    republished_version_id: UUID,
    preparation_attempts: list[int],
    pinned_versions: list[int],
) -> Callable[..., Any]:
    """Inject one retry after setup commits the deterministic child row."""

    @activity.defn(name=ActivityName.SUB_WORKFLOW)
    async def setup_then_fail_once(
        parameters: dict[str, Any],
        parent_id: str,
        node_id: str,
        created_by_user_id: str,
        current_depth: int,
        invocation_node_id: str | None = None,
    ) -> dict[str, Any]:
        prepared = await setup.run(
            parameters,
            parent_id,
            node_id,
            created_by_user_id,
            current_depth,
            invocation_node_id,
        )
        attempt = activity.info().attempt
        preparation_attempts.append(attempt)
        pinned_versions.append(prepared["child_workflow_version"])
        if attempt == 1:
            async with session_factory() as session:
                child_workflow = await session.get(Workflow, child_workflow_id)
                assert child_workflow is not None
                child_workflow.published_version_id = republished_version_id
                await session.commit()
            error_message = "Simulated transient failure after child execution commit"
            raise ApplicationError(error_message, type="InjectedSetupRetry", non_retryable=False)
        return prepared

    return setup_then_fail_once


def _parent_workflow_for_child(child_workflow_id: UUID) -> dict[str, Any]:
    """Build a minimal parent that consumes the child's declared version output."""
    return {
        "schema_version": "2.0.0",
        "name": "parent",
        "triggers": [{"id": "parent_trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "invoke_child",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(child_workflow_id),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            }
        ],
        "edges": [{"from": "parent_trigger", "to": "invoke_child"}],
    }


async def _run_parent_with_setup_activity_retry(
    temporal_env: object,
    *,
    workflow: Workflow,
    execution: Execution,
    workflow_definition: dict[str, Any],
    setup_activity: Callable[..., Any],
    project_id: UUID,
) -> tuple[dict[str, Any], list[Any]]:
    """Run one parent in Temporal and return its result and persisted history."""
    from temporalio.testing import WorkflowEnvironment

    assert isinstance(temporal_env, WorkflowEnvironment)
    execution_id = str(execution.id)
    metadata = build_workflow_metadata(
        workflow_name=workflow.name,
        workflow_id=workflow.id,
        workflow_version=1,
        workflow_published=True,
        workflow_author=str(execution.created_by),
        project_id=project_id,
        execution_id=execution_id,
        execution_mode="manual",
        created_by=str(execution.created_by),
        created_by_user_id=str(execution.created_by),
        created_at=datetime.now(UTC).isoformat(),
        workflow_version_id=execution.workflow_version_id,
    )
    activities: list[Callable[..., Any]] = [
        manual_trigger,
        subworkflow_trigger,
        execute_bash_script_activity,
        fetch_workflow_runtime_settings,
        converge,
        setup_activity,
    ]
    async with Worker(
        temporal_env.client,
        task_queue=_TASK_QUEUE,
        workflows=[OrchestratorWorkflow],
        activities=activities,
    ):
        start = await TemporalExecutionService(
            temporal_client=temporal_env.client,
            task_queue=_TASK_QUEUE,
        ).start_workflow(
            workflow_def=workflow_definition,
            workflow_name=workflow.name,
            workflow_id=str(workflow.id),
            trigger_node_id="parent_trigger",
            include_node_results=True,
            execution_id=execution_id,
            workflow_metadata=metadata,
        )
        handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
        result: dict[str, Any] = await asyncio.wait_for(handle.result(), timeout=30)
        history = [event async for event in handle.fetch_history_events()]
    return result, history


@pytest.mark.integration
@pytest.mark.asyncio
async def test_resolves_published_version_at_invocation(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A published v1 is resolved and its definition returned."""
    wf_id, _ = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)

    result = await setup.run(
        _params(wf_id),
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )

    assert result["child_workflow_version"] == 1
    assert result["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v1"


@pytest.mark.integration
@pytest.mark.asyncio
async def test_republished_version_used_on_next_run_without_caller_change(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Republishing v2 makes the next run resolve v2 — the caller params are unchanged."""
    wf_id, version_ids = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1"), (2, "echo v2")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)
    params = _params(wf_id)  # identical caller params for both runs

    first = await setup.run(
        params,
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )
    assert first["child_workflow_version"] == 1
    assert first["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v1"

    # Republish v2 — no change to the caller's workflow definition / params.
    workflow = await test_db_session.get(Workflow, wf_id)
    assert workflow is not None
    workflow.published_version_id = version_ids[2]
    await test_db_session.commit()

    second = await setup.run(
        params,
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )
    assert second["child_workflow_version"] == 2
    assert second["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v2"


@pytest.mark.integration
@pytest.mark.asyncio
async def test_unpublished_target_raises_non_retryable_naming_target(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """An unpublished target raises a non-retryable error that names the target."""
    wf_id, _ = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1")],
        publish=None,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)

    with pytest.raises(ApplicationError) as exc_info:
        await setup.run(
            _params(wf_id),
            str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
            "sub_wf_node",
            str(test_user.id),
            0,
        )

    assert exc_info.value.type == "WorkflowNotPublishedError"
    assert exc_info.value.non_retryable is True
    assert str(wf_id) in str(exc_info.value)


@pytest.mark.integration
@pytest.mark.asyncio
async def test_resolved_version_pinned_on_child_execution(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """The child execution is pinned to the version resolved at invocation.

    Republishing a newer version afterwards does not repoint the already-created
    child execution's workflow_version_id.
    """
    wf_id, version_ids = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1"), (2, "echo v2")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)

    result = await setup.run(
        _params(wf_id),
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )
    child_execution_id = UUID(result["execution_id"])

    # Republish v2 after the child execution was created.
    workflow = await test_db_session.get(Workflow, wf_id)
    assert workflow is not None
    workflow.published_version_id = version_ids[2]
    await test_db_session.commit()

    async with test_db_session_factory() as session:
        child_execution = await session.get(Execution, child_execution_id)
    assert child_execution is not None
    assert child_execution.workflow_version_id == version_ids[1]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_retry_after_republish_resumes_pinned_version(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A setup retry (same child execution id) after a republish resumes the pinned version.

    Test A. The first attempt pins v1. v2 is published. A second attempt with the
    same parent execution + node derives the same child execution id, takes the
    resume path, and must return the pinned v1 definition without creating a
    duplicate child execution.
    """
    wf_id, version_ids = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1"), (2, "echo v2")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)
    parent_exec = str(
        await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)
    )  # stable across attempts -> same derived child execution id

    first = await setup.run(_params(wf_id), parent_exec, "sub_wf_node", str(test_user.id), 0)
    assert first["child_workflow_version"] == 1

    # Republish v2 between setup attempts.
    workflow = await test_db_session.get(Workflow, wf_id)
    assert workflow is not None
    workflow.published_version_id = version_ids[2]
    await test_db_session.commit()

    second = await setup.run(_params(wf_id), parent_exec, "sub_wf_node", str(test_user.id), 0)

    # Resume path returns the pinned v1, not the now-published v2.
    assert second["execution_id"] == first["execution_id"]
    assert second["child_workflow_version"] == 1
    assert second["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v1"

    # No duplicate child execution was created.
    async with test_db_session_factory() as session:
        rows = (await session.exec(select(Execution).where(Execution.workflow_id == wf_id))).all()
    assert len(rows) == 1
    assert rows[0].workflow_version_id == version_ids[1]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_retry_after_unpublish_resumes_pinned_version(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A setup retry after the target is unpublished still resumes the pinned version.

    Test B. Unpublishing clears ``published_version_id``, which would make a fresh
    published-version resolution fail non-retryably. The resume path must instead
    read the pinned version by id and succeed, returning the original v1.
    """
    wf_id, version_ids = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)
    parent_exec = str(
        await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)
    )  # stable across attempts -> same derived child execution id

    first = await setup.run(_params(wf_id), parent_exec, "sub_wf_node", str(test_user.id), 0)
    assert first["child_workflow_version"] == 1

    # Unpublish the target between setup attempts.
    workflow = await test_db_session.get(Workflow, wf_id)
    assert workflow is not None
    workflow.published_version_id = None
    workflow.is_enabled = False
    await test_db_session.commit()

    second = await setup.run(_params(wf_id), parent_exec, "sub_wf_node", str(test_user.id), 0)

    assert second["execution_id"] == first["execution_id"]
    assert second["child_workflow_version"] == 1
    assert second["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v1"

    # The child execution is still pinned to v1 and was not duplicated.
    async with test_db_session_factory() as session:
        rows = (await session.exec(select(Execution).where(Execution.workflow_id == wf_id))).all()
    assert len(rows) == 1
    assert rows[0].workflow_version_id == version_ids[1]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_new_invocation_after_republish_pins_new_version(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A distinct new invocation after a republish resolves and pins the new version.

    Test C. A different parent execution derives a different child execution id, so
    the new-invocation path (not the resume path) runs and pins the currently
    published v2 -- confirming the fix does not freeze all callers on v1.
    """
    wf_id, version_ids = await _create_child_workflow(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
        versions=[(1, "echo v1"), (2, "echo v2")],
        publish=1,
    )
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)

    first = await setup.run(
        _params(wf_id),
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )
    assert first["child_workflow_version"] == 1

    # Republish v2 before the next (distinct) invocation.
    workflow = await test_db_session.get(Workflow, wf_id)
    assert workflow is not None
    workflow.published_version_id = version_ids[2]
    await test_db_session.commit()

    second = await setup.run(
        _params(wf_id),
        str(await seed_parent_execution(test_db_session, created_by=test_user.id, project_id=test_project_id)),
        "sub_wf_node",
        str(test_user.id),
        0,
    )

    assert second["execution_id"] != first["execution_id"]
    assert second["child_workflow_version"] == 2
    assert second["workflow_definition"]["nodes"][0]["parameters"]["code"] == "echo v2"

    async with test_db_session_factory() as session:
        child = await session.get(Execution, UUID(second["execution_id"]))
    assert child is not None
    assert child.workflow_version_id == version_ids[2]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_temporal_setup_retry_after_commit_reuses_pinned_child(
    test_db_session: AsyncSession,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    test_user: User,
    test_project_id: UUID,
    temporal_env: object,
) -> None:
    """A setup activity retry after DB commit reuses one child and its resolved version."""
    child_workflow_id, version_ids = await _create_child_workflow_with_output_contract(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
    )
    parent_execution_id = await seed_parent_execution(
        test_db_session,
        created_by=test_user.id,
        project_id=test_project_id,
    )
    parent_execution = await test_db_session.get(Execution, parent_execution_id)
    assert parent_execution is not None
    parent_workflow = await test_db_session.get(Workflow, parent_execution.workflow_id)
    assert parent_workflow is not None
    setup = SubWorkflowSetupActivity(session_factory=test_db_session_factory, task_queue=_TASK_QUEUE)
    preparation_attempts: list[int] = []
    pinned_versions: list[int] = []
    setup_activity = _make_retrying_setup_activity(
        setup,
        test_db_session_factory,
        child_workflow_id,
        version_ids[2],
        preparation_attempts,
        pinned_versions,
    )
    result, parent_history = await _run_parent_with_setup_activity_retry(
        temporal_env,
        workflow=parent_workflow,
        execution=parent_execution,
        workflow_definition=_parent_workflow_for_child(child_workflow_id),
        setup_activity=setup_activity,
        project_id=test_project_id,
    )

    expected_child_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:invoke_child")
    async with test_db_session_factory() as session:
        child_executions = (
            await session.exec(select(Execution).where(Execution.workflow_id == child_workflow_id))
        ).all()
        child_workflow = await session.get(Workflow, child_workflow_id)

    child_start_events = [
        event
        for event in parent_history
        if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
    ]
    child_output = result["activity_outputs"]["invoke_child"]["outputs"]["version"]

    assert result["status"] == "completed", result.get("failed_activities")
    assert preparation_attempts == [1, 2]
    assert pinned_versions == [1, 1]
    assert child_output == "version-v1"
    assert child_workflow is not None
    assert child_workflow.published_version_id == version_ids[2]
    assert len(child_executions) == 1
    assert child_executions[0].id == expected_child_id
    assert child_executions[0].workflow_version_id == version_ids[1]
    assert child_executions[0].execution_metadata is not None
    assert child_executions[0].execution_metadata["parent_execution_id"] == str(parent_execution_id)
    assert child_executions[0].execution_metadata["parent_node_id"] == "invoke_child"
    assert len(child_start_events) == 1
