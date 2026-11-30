"""Exercise AO's EP callback using real shared command envelopes."""

from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import httpx
import pytest
from execution_plane_client.commands.control import Completion, CompletionStatus
from execution_plane_client.protocol import MessageEnvelope
from fastapi import FastAPI, Request, Response

from syntara.authz.exceptions import AuthorizationDeniedError, authorization_denied_handler
from syntara.core.config.base import get_settings
from syntara.core.database.session import get_db
from syntara.execution_plane import bridge
from syntara.execution_plane.commands import completion as command_completion
from syntara.execution_plane.commands.activity_resolution import CompletionResolution
from syntara.execution_plane.commands.completion import CompletionCommandHandler
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandResourceStateError, CommandResourceStateReason
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflows.executions_router import get_temporal_execution_service
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_definition import WorkflowDefinition
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.execution_plane.commands.partial_result import PartialResult
from syntara.workflow_core.models import NodeType
from syntara.workflows.models.activity_execution import ActivityStatus


@pytest.fixture
def callback(monkeypatch: pytest.MonkeyPatch) -> tuple[FastAPI, AsyncMock, MagicMock, Execution]:
    app = FastAPI()
    app.include_router(bridge.router)
    app.add_exception_handler(AuthorizationDeniedError, authorization_denied_handler)  # type: ignore[arg-type]
    app.state.authz_evaluator = MagicMock()
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)
    session = AsyncMock()
    execution = _execution()
    execution_rows = MagicMock()
    execution_rows.one_or_none.return_value = execution
    plugin_rows = MagicMock()
    plugin_rows.first.return_value = SimpleNamespace(name="script-bash", manifest=_plugin_manifest())
    session.exec.side_effect = [execution_rows, plugin_rows]
    temporal = AsyncMock()
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_temporal_execution_service] = lambda: temporal

    @app.middleware("http")
    async def certificate(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request.state.is_cert_authenticated = False
        request.state.is_allowlisted_client_cert = True
        request.state.cert_cn = get_settings().ep_callback_service_cn
        return await call_next(request)

    return app, temporal, execution_rows, execution


def completion(work_item_id: UUID, runtime_context: dict[str, object]):
    return Completion(
        status=CompletionStatus.COMPLETED,
        result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
        work_item_id=work_item_id,
        runtime_context=runtime_context,
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )


@pytest.mark.asyncio
async def test_completion_command_returns_resource_state_detail(
    callback: tuple[FastAPI, AsyncMock, MagicMock, Execution],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, _, _, _ = callback
    work_item_id = uuid4()
    message = completion(work_item_id, {"execution_id": str(uuid4()), "workflow_id": str(uuid4())})

    async def reject_command(
        _self: CompletionCommandHandler,
        _message: MessageEnvelope,
        _payload: object,
        _context: AOCommandContext,
    ) -> object:
        raise CommandResourceStateError(CommandResourceStateReason.COMMAND_INELIGIBLE)

    monkeypatch.setattr(CompletionCommandHandler, "handle", reject_command)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 409
    assert response.json() == {"detail": str(CommandResourceStateReason.COMMAND_INELIGIBLE)}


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


def _execution() -> Execution:
    execution = Execution(
        id=uuid4(),
        workflow_id=uuid4(),
        workflow_version_id=uuid4(),
        project_id=uuid4(),
        temporal_workflow_id="workflow-id",
    )
    execution.workflow_version = WorkflowVersion(
        id=execution.workflow_version_id,
        workflow_id=execution.workflow_id,
        version=1,
        schema_version="2.1.0",
        workflow_definition={
            "schema_version": "2.1.0",
            "name": "workflow",
            "triggers": [{"id": "trigger", "type": "manual"}],
            "nodes": [
                {
                    "id": "script",
                    "type": "script_bash",
                    "parameters": {"code": "true"},
                }
            ],
            "edges": [],
        },
    )
    return execution


def _completion_for_execution(execution: Execution) -> MessageEnvelope:
    temporal_activity_id = "script"
    return cast(
        "MessageEnvelope",
        completion(
            execution_plane_work_item_id(execution.id, temporal_activity_id),
            {
                "execution_id": str(execution.id),
                "temporal_activity_id": temporal_activity_id,
                "canvas_node_id": "script",
            },
        ),
    )


def test_router_only_exposes_the_command_ingress():
    assert {route.path for route in bridge.router.routes} == {"/api/execution_plane/v1/commands"}


def test_command_ingress_is_not_published_in_openapi():
    assert all(not route.include_in_schema for route in bridge.router.routes)


@pytest.mark.asyncio
async def test_callback_identity_accepts_scoped_certificate_without_service_authentication():
    request = MagicMock()
    request.state.is_cert_authenticated = False
    request.state.is_allowlisted_client_cert = True
    request.state.cert_cn = get_settings().ep_callback_service_cn
    message = SimpleNamespace(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        scope=SimpleNamespace(client_id="syntara-orchestration"),
    )

    await bridge.ExecutionPlaneCallbackIdentity()(request, message)


@pytest.mark.asyncio
async def test_completion_authorizes_ep_service_principal(callback, monkeypatch):
    app, temporal, _, execution = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post(
            "/api/execution_plane/v1/commands", json=_completion_for_execution(execution).model_dump(mode="json")
        )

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
    app, temporal, _, execution = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = False
    monkeypatch.setattr(bridge, "authorize", authorize)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post(
            "/api/execution_plane/v1/commands", json=_completion_for_execution(execution).model_dump(mode="json")
        )

    assert response.status_code == 403
    authorize.assert_awaited_once()
    temporal.complete_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_partial_result_records_temporal_heartbeat_and_authorizes_partial_result(callback, monkeypatch):
    app, temporal, activity_rows, _ = callback
    activity_rows.first.return_value = (
        "workflow-id",
        "activity-id",
        ActivityStatus.RUNNING,
        NodeType.SCRIPT_BASH,
    )
    temporal.get_async_activity_heartbeat_details.return_value = {}
    temporal.heartbeat_async_activity.return_value = True
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)

    message = PartialResult(
        work_item_id=uuid4(),
        attempt_generation=4,
        invocation_id="invoke-4",
        sequence=2,
        is_last=True,
        data={"complete_percentage": 75},
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert response.json()["message_id"] == str(message.message_id)
    assert response.json()["received"] is True
    assert authorize.await_args.args[2].action == "partial-result"
    temporal.heartbeat_async_activity.assert_awaited_once_with(
        temporal_workflow_id="workflow-id",
        activity_id="activity-id",
        details={
            "stop_monitor": True,
            "partial_output": {"complete_percentage": 75},
            "partial_result_attempt_generation": 4,
            "partial_result_invocation_id": "invoke-4",
            "partial_result_sequence": 2,
        },
    )


@pytest.mark.asyncio
async def test_partial_result_acknowledges_duplicate_sequence_without_heartbeating(callback):
    app, temporal, activity_rows, _ = callback
    activity_rows.first.return_value = (
        "workflow-id",
        "activity-id",
        ActivityStatus.RUNNING,
        NodeType.SCRIPT_BASH,
    )
    temporal.get_async_activity_heartbeat_details.return_value = {
        "partial_result_attempt_generation": 4,
        "partial_result_invocation_id": "invoke-4",
        "partial_result_sequence": 2,
        "stop_monitor": False,
    }
    message = PartialResult(
        work_item_id=uuid4(),
        attempt_generation=4,
        invocation_id="invoke-4",
        sequence=2,
        is_last=False,
        data={"complete_percentage": 50},
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert response.json()["message_id"] == str(message.message_id)
    temporal.heartbeat_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_partial_result_rejects_invalid_payload_before_dispatch(callback):
    app, temporal, _, _ = callback
    body = (
        PartialResult(
            work_item_id=uuid4(),
            attempt_generation=4,
            invocation_id="invoke-4",
            sequence=2,
            is_last=False,
            data={"complete_percentage": 50},
        )
        .to_message(
            source_id="execution-plane",
            destination_id="syntara-orchestration",
            client_id="syntara-orchestration",
        )
        .model_dump(mode="json")
    )
    body["command"]["payload"]["sequence"] = 0

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 422
    temporal.heartbeat_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_partial_result_rejects_non_object_data(callback):
    app, temporal, _, _ = callback
    body = (
        PartialResult(
            work_item_id=uuid4(),
            attempt_generation=4,
            invocation_id="invoke-4",
            sequence=2,
            is_last=False,
            data={"complete_percentage": 50},
        )
        .to_message(
            source_id="execution-plane",
            destination_id="syntara-orchestration",
            client_id="syntara-orchestration",
        )
        .model_dump(mode="json")
    )
    body["command"]["payload"]["data"] = []

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 422
    temporal.heartbeat_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_rejects_wrong_certificate_identity(callback, monkeypatch):
    app, temporal, _, execution = callback
    monkeypatch.setattr(
        bridge,
        "get_settings",
        lambda: SimpleNamespace(ep_callback_service_cn="other-allowlisted-service"),
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post(
            "/api/execution_plane/v1/commands", json=_completion_for_execution(execution).model_dump(mode="json")
        )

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
    app, temporal, _, execution = callback
    message = _completion_for_execution(execution)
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
            activity_id="script",
            result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
        )
    elif outcome is CompletionStatus.CANCELLED:
        temporal.report_cancellation_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-id", activity_id="script"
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
    app, temporal, _, execution = callback
    body = _completion_for_execution(execution).model_dump(mode="json")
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
    app, temporal, _, execution = callback
    body = _completion_for_execution(execution).model_dump(mode="json")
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
async def test_completion_without_runtime_context_remains_retryable(callback):
    app, _, _, execution = callback
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post(
            "/api/execution_plane/v1/commands",
            json=completion(execution_plane_work_item_id(execution.id, "script"), {}).model_dump(mode="json"),
        )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_completion_resolves_loop_work_from_runtime_context(monkeypatch: pytest.MonkeyPatch) -> None:
    """Deliver a completion before the activity synchronizer has persisted the row."""
    execution = _execution()
    temporal_activity_id = "script_iter_1"
    work_id = execution_plane_work_item_id(execution.id, temporal_activity_id)
    temporal_service = AsyncMock()
    execution_result = MagicMock()
    execution_result.one_or_none.return_value = execution
    plugin_rows = MagicMock()
    plugin_rows.first.return_value = SimpleNamespace(name="script-bash", manifest=_plugin_manifest())
    session = AsyncMock()
    session.exec.side_effect = [
        execution_result,
        plugin_rows,
    ]

    delivered = await CompletionCommandHandler()._complete_activity(
        context=AOCommandContext(session, temporal_service),
        work_id=work_id,
        status=CompletionStatus.COMPLETED,
        result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
        runtime_context={
            "execution_id": str(execution.id),
            "temporal_activity_id": temporal_activity_id,
            "canvas_node_id": "script",
        },
    )

    assert delivered is True
    temporal_service.complete_async_activity.assert_awaited_once_with(
        temporal_workflow_id="workflow-id",
        activity_id=temporal_activity_id,
        result={"output": {"return_code": 0, "stdout": "ok", "stderr": ""}},
    )


@pytest.mark.asyncio
async def test_completion_uses_injected_resolution_strategy() -> None:
    execution = _execution()
    definition = execution.workflow_version.workflow_definition
    node = WorkflowDefinition.model_validate(definition).nodes[0]
    expected = CompletionResolution(
        execution=execution,
        node=node,
        temporal_activity_id="activity-id",
    )
    calls: list[tuple[object, object, object]] = []

    class RecordingStrategy:
        async def resolve(
            self,
            context: object,
            work_item_id: object,
            runtime_context: object,
        ) -> CompletionResolution | None:
            calls.append((context, work_item_id, runtime_context))
            return expected

    temporal = AsyncMock()
    context = AOCommandContext(AsyncMock(), temporal)
    handler = command_completion.CompletionCommandHandler()
    handler._resolution_strategy = RecordingStrategy()

    delivered = await handler._complete_activity(
        context=context,
        work_id=uuid4(),
        status=CompletionStatus.FAILED,
        result={"error": "failed"},
        runtime_context={"execution_id": str(execution.id)},
    )

    assert delivered is True
    assert len(calls) == 1
    assert calls[0][0] is context
    assert calls[0][2] == {"execution_id": str(execution.id)}
    temporal.fail_async_activity.assert_awaited_once_with(
        temporal_workflow_id="workflow-id",
        activity_id="activity-id",
        error=temporal.fail_async_activity.await_args.kwargs["error"],
    )


@pytest.mark.asyncio
async def test_completion_rejects_unsupported_node_type(monkeypatch: pytest.MonkeyPatch) -> None:
    execution = _execution()
    execution.workflow_version.workflow_definition["nodes"][0]["type"] = "wait"
    execution.workflow_version.workflow_definition["nodes"][0]["parameters"] = {"duration": 900}
    definition = execution.workflow_version.workflow_definition
    node = WorkflowDefinition.model_validate(definition).nodes[0]
    resolution = CompletionResolution(
        execution=execution,
        node=node,
        temporal_activity_id="activity-id",
    )

    class UnsupportedNodeStrategy:
        async def resolve(self, context: object, work_item_id: object, runtime_context: object) -> CompletionResolution:
            return resolution

    async def no_plugin(session: object, node_type: object) -> None:
        return None

    monkeypatch.setattr(command_completion, "get_execution_plane_plugin_by_node_type", no_plugin)
    temporal = AsyncMock()
    handler = command_completion.CompletionCommandHandler()
    handler._resolution_strategy = UnsupportedNodeStrategy()

    delivered = await handler._complete_activity(
        context=AOCommandContext(AsyncMock(), temporal),
        work_id=uuid4(),
        status=CompletionStatus.CANCELLED,
        result={},
        runtime_context={"execution_id": str(execution.id)},
    )

    assert delivered is False
    temporal.report_cancellation_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_runtime_context_cannot_redirect_activity_or_result(callback):
    app, temporal, _, execution = callback
    message = _completion_for_execution(execution)
    body = message.model_dump(mode="json")
    body["command"]["payload"]["runtime_context"] = {"activity_execution_id": str(uuid4()), "project_id": str(uuid4())}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 404, response.text
    temporal.complete_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_completion_rejects_completed_result_that_violates_output_schema(callback):
    app, temporal, _, execution = callback
    message = _completion_for_execution(execution)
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
