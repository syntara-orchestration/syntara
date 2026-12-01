"""Execution Plane runtime-context activity resolution behavior."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from syntara.execution_plane.commands.activity_resolution import (
    CompletionRuntimeContextResolutionStrategy,
    CredentialRuntimeContextResolutionStrategy,
)
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_version import WorkflowVersion


def execution() -> Execution:
    result = Execution(
        id=uuid4(),
        workflow_id=uuid4(),
        workflow_version_id=uuid4(),
        project_id=uuid4(),
        temporal_workflow_id="workflow",
    )
    result.workflow_version = WorkflowVersion(
        id=result.workflow_version_id,
        workflow_id=result.workflow_id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": "workflow",
            "triggers": [{"id": "trigger", "type": "manual"}],
            "nodes": [{"id": "script", "type": "script_bash", "parameters": {"code": "true"}}],
            "edges": [],
        },
    )
    return result


def execution_result(value: Execution) -> MagicMock:
    result = MagicMock()
    result.one_or_none.return_value = value
    return result


def _scheduled_event(activity_id: str) -> SimpleNamespace:
    return SimpleNamespace(
        event_id=1,
        activity_task_scheduled_event_attributes=SimpleNamespace(
            activity_id=activity_id,
            activity_type=SimpleNamespace(name="execute_bash_script_activity"),
        ),
        activity_task_started_event_attributes=None,
        activity_task_completed_event_attributes=None,
        activity_task_failed_event_attributes=None,
        activity_task_timed_out_event_attributes=None,
        activity_task_canceled_event_attributes=None,
    )


def _started_event(scheduled_event_id: int) -> SimpleNamespace:
    return SimpleNamespace(
        event_id=2,
        activity_task_scheduled_event_attributes=None,
        activity_task_started_event_attributes=SimpleNamespace(scheduled_event_id=scheduled_event_id),
        activity_task_completed_event_attributes=None,
        activity_task_failed_event_attributes=None,
        activity_task_timed_out_event_attributes=None,
        activity_task_canceled_event_attributes=None,
    )


def _failed_event(scheduled_event_id: int) -> SimpleNamespace:
    return SimpleNamespace(
        event_id=3,
        activity_task_scheduled_event_attributes=None,
        activity_task_started_event_attributes=None,
        activity_task_completed_event_attributes=None,
        activity_task_failed_event_attributes=SimpleNamespace(scheduled_event_id=scheduled_event_id),
        activity_task_timed_out_event_attributes=None,
        activity_task_canceled_event_attributes=None,
    )


def _completed_event(scheduled_event_id: int) -> SimpleNamespace:
    return SimpleNamespace(
        event_id=4,
        activity_task_scheduled_event_attributes=None,
        activity_task_started_event_attributes=None,
        activity_task_completed_event_attributes=SimpleNamespace(scheduled_event_id=scheduled_event_id),
        activity_task_failed_event_attributes=None,
        activity_task_timed_out_event_attributes=None,
        activity_task_canceled_event_attributes=None,
    )


def _temporal_service(*events: SimpleNamespace) -> SimpleNamespace:
    history = SimpleNamespace(events=events)
    workflow_handle = SimpleNamespace(fetch_history=AsyncMock(return_value=history))
    temporal_client = SimpleNamespace(get_workflow_handle=lambda _workflow_id: workflow_handle)
    return SimpleNamespace(temporal_client=temporal_client)


def _runtime_context(value: Execution, temporal_activity_id: str, canvas_node_id: str = "script") -> dict[str, str]:
    return {
        "execution_id": str(value.id),
        "temporal_activity_id": temporal_activity_id,
        "canvas_node_id": canvas_node_id,
    }


@pytest.mark.asyncio
async def test_completion_resolves_loop_delivery_identity() -> None:
    value = execution()
    temporal_activity_id = "script_iter_1"
    session = AsyncMock()
    session.exec.return_value = execution_result(value)

    resolution = await CompletionRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, None),
        execution_plane_work_item_id(value.id, temporal_activity_id),
        _runtime_context(value, temporal_activity_id),
    )

    assert resolution is not None
    assert resolution.execution is value
    assert resolution.node.id == "script"
    assert resolution.temporal_activity_id == temporal_activity_id


@pytest.mark.asyncio
async def test_completion_rejects_mismatched_work_items() -> None:
    value = execution()
    session = AsyncMock()

    resolution = await CompletionRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, None),
        uuid4(),
        _runtime_context(value, "script"),
    )

    assert resolution is None
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_rejects_unknown_canvas_nodes() -> None:
    value = execution()
    session = AsyncMock()
    session.exec.return_value = execution_result(value)

    resolution = await CompletionRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, None),
        execution_plane_work_item_id(value.id, "script"),
        _runtime_context(value, "script", canvas_node_id="missing"),
    )

    assert resolution is None


@pytest.mark.asyncio
async def test_credential_resolution_accepts_an_active_temporal_activity() -> None:
    value = execution()
    temporal_activity_id = "script_iter_1"
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    temporal_service = _temporal_service(_scheduled_event(temporal_activity_id), _started_event(1))

    resolution = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, temporal_service),  # type: ignore[arg-type]
        execution_plane_work_item_id(value.id, temporal_activity_id),
        _runtime_context(value, temporal_activity_id),
    )

    assert resolution is not None
    assert resolution.execution is value
    assert resolution.node.id == "script"
    assert resolution.temporal_activity_is_terminal is False


@pytest.mark.asyncio
async def test_credential_resolution_accepts_a_retried_temporal_activity() -> None:
    value = execution()
    temporal_activity_id = "script"
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    temporal_service = _temporal_service(
        _scheduled_event(temporal_activity_id),
        _started_event(1),
        _failed_event(1),
        _started_event(1),
    )

    resolution = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, temporal_service),  # type: ignore[arg-type]
        execution_plane_work_item_id(value.id, temporal_activity_id),
        _runtime_context(value, temporal_activity_id),
    )

    assert resolution is not None
    assert resolution.temporal_activity_is_terminal is False


@pytest.mark.asyncio
async def test_credential_resolution_reports_a_terminal_temporal_activity() -> None:
    value = execution()
    temporal_activity_id = "script"
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    temporal_service = _temporal_service(
        _scheduled_event(temporal_activity_id),
        _started_event(1),
        _completed_event(1),
    )

    resolution = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, temporal_service),  # type: ignore[arg-type]
        execution_plane_work_item_id(value.id, temporal_activity_id),
        _runtime_context(value, temporal_activity_id),
    )

    assert resolution is not None
    assert resolution.temporal_activity_is_terminal is True


@pytest.mark.asyncio
async def test_credential_resolution_rejects_missing_temporal_activities() -> None:
    value = execution()
    session = AsyncMock()
    session.exec.return_value = execution_result(value)

    resolution = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, _temporal_service()),  # type: ignore[arg-type]
        execution_plane_work_item_id(value.id, "script"),
        _runtime_context(value, "script"),
    )

    assert resolution is None


@pytest.mark.asyncio
async def test_credential_resolution_rejects_mismatched_work_items() -> None:
    value = execution()
    session = AsyncMock()

    resolution = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, _temporal_service()),  # type: ignore[arg-type]
        uuid4(),
        _runtime_context(value, "script"),
    )

    assert resolution is None
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("use_ep", [True, False])
@pytest.mark.parametrize("terminal", [True, False])
async def test_http_credentials_use_real_runtime_resolution(*, use_ep: bool, terminal: bool) -> None:
    value = execution()
    parameters: dict[str, object] = {"url": "https://example.com", "method": "GET"}
    if use_ep:
        parameters["execution_profile"] = {"type": "execution_target", "execution_target_id": str(uuid4())}
    value.workflow_version.workflow_definition["nodes"] = [
        {"id": "http", "type": "http_request", "parameters": parameters}
    ]
    activity_id = "http_iter_1"
    scheduled = _scheduled_event(activity_id)
    scheduled.activity_task_scheduled_event_attributes.activity_type.name = "execute_http_request_activity"
    events = [scheduled, _started_event(1)]
    if terminal:
        events.append(_completed_event(1))
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    result = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, _temporal_service(*events)),  # type: ignore[arg-type]
        execution_plane_work_item_id(value.id, activity_id),
        _runtime_context(value, activity_id, "http"),
    )
    if use_ep:
        assert result is not None
        assert result.node.id == "http"
        assert result.temporal_activity_is_terminal is terminal
    else:
        assert result is None


@pytest.mark.asyncio
@pytest.mark.parametrize("activity_id", ["script", "script_iter_1"])
async def test_legacy_completion_requires_an_exact_node_identity(activity_id: str) -> None:
    value = execution()
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    result = await CompletionRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, None),
        execution_plane_work_item_id(value.id, activity_id),
        {"execution_id": str(value.id), "temporal_activity_id": activity_id},
    )
    assert (result is not None) is (activity_id == "script")


@pytest.mark.asyncio
@pytest.mark.parametrize("matching_execution", [True, False])
async def test_legacy_loop_callback_requires_persisted_runtime_evidence(*, matching_execution: bool) -> None:
    from syntara.workflow_core.models import NodeType

    value = execution()
    session = AsyncMock()
    session.exec.return_value = execution_result(value)
    session.get.return_value = SimpleNamespace(
        execution_id=value.id if matching_execution else uuid4(),
        temporal_activity_id="script_iter_1",
        activity_name="script#iter-1",
        node_type=NodeType.SCRIPT_BASH,
    )
    result = await CompletionRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, None),
        execution_plane_work_item_id(value.id, "script_iter_1"),
        {"execution_id": str(value.id), "temporal_activity_id": "script_iter_1"},
    )
    assert (result is not None) is matching_execution
    if result is not None:
        assert result.node.id == "script"
        assert result.temporal_activity_id == "script_iter_1"
