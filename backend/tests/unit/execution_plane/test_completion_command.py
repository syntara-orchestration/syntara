"""Exercise AO's EP callback using real shared command envelopes."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from execution_plane_client.commands.control import Completion, CompletionStatus
from execution_plane_client.protocol import MessageEnvelope
from fastapi import FastAPI, Request, Response

from syntara.authz.exceptions import AuthorizationDeniedError, authorization_denied_handler
from syntara.core.config.base import get_settings
from syntara.core.database.session import get_db
from syntara.execution_plane import bridge
from syntara.execution_plane.commands import completion as completion_module
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.activities.ep import aap_workflow_result as aap_result_module
from syntara.workflows.executions_router import get_temporal_execution_service
from syntara.workflows.models.activity_execution import ActivityStatus

EXECUTION_UUID = uuid4()
ACTOR_UUID = uuid4()


@pytest.fixture
def callback(monkeypatch: pytest.MonkeyPatch) -> tuple[FastAPI, AsyncMock, MagicMock]:
    app = FastAPI()
    app.include_router(bridge.router)
    app.add_exception_handler(AuthorizationDeniedError, authorization_denied_handler)  # type: ignore[arg-type]
    app.state.authz_evaluator = MagicMock()
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)
    session = AsyncMock()
    activity_rows = MagicMock()
    activity_rows.first.return_value = (
        "workflow-id",
        "activity-id",
        NodeType.SCRIPT_BASH,
        None,
        EXECUTION_UUID,
        ACTOR_UUID,
    )
    plugin_rows = MagicMock()
    plugin_rows.first.return_value = SimpleNamespace(name="script-bash", manifest=_plugin_manifest())
    session.exec.side_effect = [activity_rows, plugin_rows]
    temporal = AsyncMock()
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_temporal_execution_service] = lambda: temporal

    @app.middleware("http")
    async def certificate(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request.state.is_cert_authenticated = True
        request.state.cert_cn = get_settings().ep_callback_service_cn
        return await call_next(request)

    return app, temporal, activity_rows


def completion():
    work_id = uuid4()
    return Completion(
        status=CompletionStatus.COMPLETED,
        result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
        work_item_id=work_id,
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )


def aap_completion(status: str = "completed", **workload_fields: object) -> MessageEnvelope:
    """Build a Completion for a dispatched AAP workflow work item.

    The runtime context mirrors what the dispatch activity stashed on the
    work item and the Execution Plane echoes back on completion.
    """
    output: dict[str, object] = {
        "status": status,
        "workflow_job_id": 42,
        "workflow_job_status": status,
        "created": "2026-01-01T00:00:00Z",
        "started": "2026-01-01T00:00:01Z",
        "finished": "2026-01-01T00:00:02Z",
    }
    output.update(workload_fields)
    return Completion(
        status=CompletionStatus.COMPLETED,
        result={"output": output},
        work_item_id=uuid4(),
        runtime_context={
            "execution_id": str(EXECUTION_UUID),
            "aapEndpoint": "https://aap.example.com",
            "aapJobTemplateId": 7,
            "aapJobTemplateName": "deploy",
        },
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )


def _plugin_manifest() -> dict[str, object]:
    return {
        "spec": {
            "output": {
                "kind": "inline",
                "value": {
                    "type": "object",
                    "required": ["return_code", "stdout", "stderr"],
                    "additionalProperties": False,
                    "properties": {
                        "return_code": {"type": "integer"},
                        "stdout": {"type": "string"},
                        "stderr": {"type": "string"},
                    },
                },
            }
        }
    }


def test_router_only_exposes_the_command_ingress():
    assert {route.path for route in bridge.router.routes} == {"/api/execution_plane/v1/commands"}


def test_command_ingress_is_not_published_in_openapi():
    assert all(not route.include_in_schema for route in bridge.router.routes)


@pytest.mark.asyncio
async def test_completion_authorizes_ep_service_principal(callback, monkeypatch):
    app, temporal, _ = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=completion().model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert authorize.await_count == 1
    request_arg = authorize.await_args.args[2]
    assert request_arg.user_id == bridge.service_principal_id(get_settings().ep_callback_service_cn)
    assert request_arg.resource_type == "execution-plane-callback"
    assert request_arg.action == "complete"
    assert request_arg.groups == []
    temporal.complete_async_activity.assert_awaited_once()


@pytest.mark.asyncio
async def test_completion_rejects_service_principal_without_callback_role(callback, monkeypatch):
    app, temporal, _ = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = False
    monkeypatch.setattr(bridge, "authorize", authorize)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=completion().model_dump(mode="json"))

    assert response.status_code == 403
    authorize.assert_awaited_once()
    temporal.complete_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_rejects_wrong_certificate_identity(callback, monkeypatch):
    app, temporal, _ = callback
    monkeypatch.setattr(
        bridge,
        "get_settings",
        lambda: SimpleNamespace(ep_callback_service_cn="other-allowlisted-service"),
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=completion().model_dump(mode="json"))

    assert response.status_code == 403
    temporal.complete_async_activity.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outcome",
    [
        CompletionStatus.COMPLETED,
        CompletionStatus.FAILED,
        CompletionStatus.CANCELLED,
        CompletionStatus.RECONCILIATION_REQUIRED,
    ],
)
async def test_completion_command_resolves_temporal_activity_and_acknowledges(callback, outcome, monkeypatch):
    app, temporal, _ = callback
    message = completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["status"] = outcome
    validate = MagicMock(wraps=Completion.model_validate)
    monkeypatch.setattr(Completion, "model_validate", validate)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 200, response.text
    assert response.json()["message_id"] == str(message.message_id)
    assert response.json()["received"] is True
    assert response.json()["resource"]["kind"] == "work_item"
    assert response.json()["resource"]["resource_id"] == message.command.payload["work_item_id"]
    validate.assert_called_once()
    if outcome is CompletionStatus.COMPLETED:
        temporal.complete_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-id",
            activity_id="activity-id",
            result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
        )
    elif outcome is CompletionStatus.CANCELLED:
        temporal.report_cancellation_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-id", activity_id="activity-id"
        )
        temporal.fail_async_activity.assert_not_awaited()
    else:
        assert temporal.fail_async_activity.await_args.kwargs["error"].non_retryable
        if outcome is CompletionStatus.RECONCILIATION_REQUIRED:
            assert (
                temporal.fail_async_activity.await_args.kwargs["error"].type == "ExecutionPlaneReconciliationRequired"
            )


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["source_id", "destination_id", "client_id"])
async def test_completion_rejects_wrong_participant(callback, field):
    app, temporal, _ = callback
    body = completion().model_dump(mode="json")
    target = body["scope"] if field == "client_id" else body
    target[field] = "other-service"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 403
    temporal.complete_async_activity.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "invalid",
    [
        "missing_work",
        "invalid_work",
        "legacy_parent",
        "resource",
        "revision",
        "type",
        "unknown_type",
        "status",
        "result",
    ],
)
async def test_completion_rejects_invalid_correlation_or_command(callback, invalid):
    app, temporal, _ = callback
    body = completion().model_dump(mode="json")
    command = body["command"]
    if invalid == "missing_work":
        del command["payload"]["work_item_id"]
    elif invalid == "invalid_work":
        command["payload"]["work_item_id"] = None
    elif invalid == "legacy_parent":
        command["parent_command_id"] = str(uuid4())
    elif invalid == "resource":
        command["payload"]["resource"] = {"kind": "work_item", "resource_id": str(uuid4())}
    elif invalid == "status":
        command["payload"]["status"] = "running"
    elif invalid == "result":
        command["payload"]["result"] = []
    elif invalid == "unknown_type":
        command["command_type"] = "unknown.command"
    elif invalid == "revision":
        command["command_revision"] = 2
    else:
        command["command_type"] = "work.cancel_bulk"
        command["payload"] = {"selector": {"work_item_ids": [str(uuid4())]}}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 422
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_missing_activity_remains_retryable(callback):
    app, _, rows = callback
    rows.first.return_value = None
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=completion().model_dump(mode="json"))
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_completion_runtime_context_cannot_redirect_activity_or_result(callback):
    app, temporal, _ = callback
    message = completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["runtime_context"] = {"activity_execution_id": str(uuid4()), "project_id": str(uuid4())}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 200, response.text
    assert response.json()["resource"]["kind"] == "work_item"
    assert response.json()["resource"]["resource_id"] == message.command.payload["work_item_id"]
    temporal.complete_async_activity.assert_awaited_once()


@pytest.mark.asyncio
async def test_completion_rejects_completed_result_that_violates_output_schema(callback):
    app, temporal, _ = callback
    message = completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["result"] = {"output": {"return_code": 0}}

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_awaited_once()
    error = temporal.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "ExecutionPlaneProtocolError"
    assert error.non_retryable is True


@pytest.mark.asyncio
async def test_validation_rejection_logs_locations_without_submitted_values(callback, monkeypatch):
    """A rejected command's log must not copy submitted values into service logs."""
    app, _temporal, _ = callback
    message = completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["result"]["output"]["stdout"] = "super-secret-workflow-output"
    body["command"]["payload"]["status"] = "running"
    bridge_logger = MagicMock()
    monkeypatch.setattr(bridge, "logger", bridge_logger)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 422
    bridge_logger.warning.assert_called_once()
    kwargs = bridge_logger.warning.call_args.kwargs
    assert "validation_errors" in kwargs
    assert all({"loc", "type"} <= set(error) for error in kwargs["validation_errors"])
    assert "super-secret-workflow-output" not in str(bridge_logger.warning.call_args)


def _aap_plugin_manifest() -> dict[str, object]:
    """Permissive output contract; the union shape is validated by unit tests."""
    return {"spec": {"output": {"kind": "inline", "value": {"type": "object"}}}}


@pytest.mark.asyncio
async def test_aap_completion_routes_result_through_projection(callback, monkeypatch):
    """The callback path applies the same projection as the dispatch activity."""
    app, temporal, rows = callback
    rows.first.return_value = (
        "workflow-id",
        "activity-id",
        NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
        None,
        EXECUTION_UUID,
        ACTOR_UUID,
    )
    monkeypatch.setattr(
        completion_module,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion()

    with (
        patch.object(aap_result_module, "emit_launched") as emit_launched,
        patch.object(aap_result_module, "emit_completed") as emit_completed,
    ):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_awaited_once()
    completed = temporal.complete_async_activity.await_args.kwargs
    assert completed["activity_id"] == "activity-id"
    assert completed["result"]["output"]["workflow_job_id"] == 42
    assert emit_launched.call_count == 1
    assert emit_launched.call_args.args[0] == EXECUTION_UUID
    assert emit_launched.call_args.args[1] == 7
    assert emit_launched.call_args.kwargs["base_url"] == "https://aap.example.com"
    assert emit_launched.call_args.kwargs["actor_id"] == ACTOR_UUID
    assert emit_completed.call_count == 1
    assert emit_completed.call_args.kwargs["final_status"] == "completed"


@pytest.mark.asyncio
async def test_aap_failed_completion_fails_activity_with_translated_error(callback, monkeypatch):
    """A failed AAP status must not complete the activity as a success."""
    app, temporal, rows = callback
    rows.first.return_value = (
        "workflow-id",
        "activity-id",
        NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
        None,
        EXECUTION_UUID,
        ACTOR_UUID,
    )
    monkeypatch.setattr(
        completion_module,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion(status="failed", error="child job failed")

    with (
        patch.object(aap_result_module, "emit_launched") as emit_launched,
        patch.object(aap_result_module, "emit_failed") as emit_failed,
        patch.object(aap_result_module, "emit_completed") as emit_completed,
    ):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_awaited_once()
    error = temporal.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "AAPWorkflowJobExecutionError"
    assert error.non_retryable is True
    assert error.details[0]["output"]["workflow_job_id"] == 42
    assert error.details[0]["error"] == "child job failed"
    assert emit_launched.call_count == 1
    assert emit_failed.call_count == 1
    assert emit_failed.call_args.kwargs["error_message"] == "child job failed"
    assert emit_completed.call_count == 0


@pytest.mark.asyncio
async def test_aap_completion_without_echoed_context_skips_audit_events(callback, monkeypatch):
    """A Completion that lost the echoed context degrades to unmapped output."""
    app, temporal, rows = callback
    rows.first.return_value = (
        "workflow-id",
        "activity-id",
        NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
        None,
        EXECUTION_UUID,
        ACTOR_UUID,
    )
    monkeypatch.setattr(
        completion_module,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["runtime_context"] = {}

    with (
        patch.object(aap_result_module, "emit_launched") as emit_launched,
        patch.object(aap_result_module, "emit_completed") as emit_completed,
    ):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_awaited_once()
    assert temporal.complete_async_activity.await_args.kwargs["result"]["output"]["workflow_job_id"] == 42
    # Emitters no-op without a template ID, exactly like name-based dispatches.
    assert emit_launched.call_args.args[1] is None
    assert emit_completed.call_args.args[1] is None


def _iteration_row(name: str, status: ActivityStatus, iteration: int, started_at: datetime | None) -> SimpleNamespace:
    """One ActivityExecution-shaped row for the loop-correlation query."""
    return SimpleNamespace(
        activity_name=name,
        status=status,
        iteration=iteration,
        node_type=NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
        started_at=started_at,
        execution=SimpleNamespace(
            temporal_workflow_id="workflow-id",
            id=EXECUTION_UUID,
            created_by=ACTOR_UUID,
        ),
    )


def _row_session(rows: list[SimpleNamespace]) -> AsyncMock:
    session = AsyncMock()
    result = MagicMock()
    result.all.return_value = rows
    session.exec.return_value = result
    return session


@pytest.mark.asyncio
async def test_loop_correlation_returns_the_current_iteration_row():
    """The audit duration must start at the current iteration, not iteration 0."""
    base_started = datetime(2026, 12, 2, 12, 0, 0, tzinfo=UTC)
    current_started = datetime(2026, 12, 2, 12, 5, 0, tzinfo=UTC)
    base = _iteration_row("approval", ActivityStatus.COMPLETED, 0, base_started)
    current = _iteration_row("approval#iter-2", ActivityStatus.RUNNING, 2, current_started)
    session = _row_session([base, current])
    temporal_activity_id = "approval_iter_2"
    work_id = execution_plane_work_item_id(EXECUTION_UUID, temporal_activity_id)

    correlated = await completion_module.CompletionCommandHandler._correlate_activity_from_runtime_context(
        context=SimpleNamespace(session=session),
        work_id=work_id,
        runtime_context={"execution_id": str(EXECUTION_UUID), "temporal_activity_id": temporal_activity_id},
    )

    assert correlated is not None
    temporal_workflow_id, correlated_activity_id, node_type, started_at, execution_id, created_by = correlated
    assert temporal_workflow_id == "workflow-id"
    # The async activity is addressed by the echoed suffixed activity ID.
    assert correlated_activity_id == temporal_activity_id
    assert node_type is NodeType.AAP_WORKFLOW_JOB_TEMPLATE
    # The start time comes from the current composite row, not the base row.
    assert started_at == current_started
    assert execution_id == EXECUTION_UUID
    assert created_by == ACTOR_UUID


@pytest.mark.asyncio
async def test_loop_correlation_rejects_mismatched_work_item():
    session = _row_session([])
    temporal_activity_id = "approval_iter_2"
    work_id = execution_plane_work_item_id(uuid4(), temporal_activity_id)

    correlated = await completion_module.CompletionCommandHandler._correlate_activity_from_runtime_context(
        context=SimpleNamespace(session=session),
        work_id=work_id,
        runtime_context={"execution_id": str(EXECUTION_UUID), "temporal_activity_id": temporal_activity_id},
    )

    assert correlated is None
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
async def test_aap_loop_completion_measures_duration_from_the_current_iteration(callback, monkeypatch):
    """A later loop iteration's callback audit uses its own start time."""
    app, temporal, rows = callback
    rows.first.return_value = None  # primary work-item lookup misses
    current_started = datetime.now(UTC) - timedelta(seconds=30)
    base = _iteration_row("approval", ActivityStatus.COMPLETED, 0, datetime.now(UTC) - timedelta(hours=2))
    current = _iteration_row("approval#iter-2", ActivityStatus.RUNNING, 2, current_started)
    correlation_rows = MagicMock()
    correlation_rows.all.return_value = [base, current]
    plugin_rows = MagicMock()
    plugin_rows.first.return_value = SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())
    session = AsyncMock()
    session.exec.side_effect = [rows, correlation_rows, plugin_rows]
    app.dependency_overrides[get_db] = lambda: session
    monkeypatch.setattr(
        completion_module,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    temporal_activity_id = "approval_iter_2"
    message = aap_completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["work_item_id"] = str(execution_plane_work_item_id(EXECUTION_UUID, temporal_activity_id))
    body["command"]["payload"]["runtime_context"]["temporal_activity_id"] = temporal_activity_id

    with (
        patch.object(aap_result_module, "emit_launched"),
        patch.object(aap_result_module, "emit_completed") as emit_completed,
    ):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    completed = temporal.complete_async_activity.await_args.kwargs
    assert completed["activity_id"] == temporal_activity_id
    assert emit_completed.call_count == 1
    duration_ms = emit_completed.call_args.kwargs["duration_ms"]
    # Measured from the current iteration's start (~30s), not iteration 0 (~2h).
    assert timedelta(milliseconds=duration_ms) < timedelta(minutes=1)
