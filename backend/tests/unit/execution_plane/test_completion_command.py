"""Exercise AO's EP callback using real shared command envelopes."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import httpx
import pytest
from execution_plane_client.commands.control import Completion, CompletionStatus
from execution_plane_client.protocol import MessageEnvelope
from fastapi import FastAPI, Request, Response
from temporalio.exceptions import ApplicationError

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.authz.audit.authorization_denied import AuthorizationDeniedEvent
from syntara.authz.exceptions import AuthorizationDeniedError, authorization_denied_handler
from syntara.core.config.base import get_settings
from syntara.core.database.session import get_db
from syntara.core.models.principal import PrincipalType
from syntara.execution_plane import bridge
from syntara.execution_plane.commands import completion as command_completion
from syntara.execution_plane.commands.activity_resolution import CompletionResolution
from syntara.execution_plane.commands.completion import CompletionCommandHandler
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandResourceStateError, CommandResourceStateReason
from syntara.execution_plane.commands.loop_correlation import correlate_loop_activity
from syntara.execution_plane.commands.partial_result import PartialResult
from syntara.execution_plane.output_validation import output_validation_error
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.activities.ep import aap_job_result as aap_job_result_module
from syntara.workflow_runtime.engines.temporal.activities.ep import aap_workflow_result as aap_result_module
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.executions_router import get_temporal_execution_service
from syntara.workflows.models.activity_execution import ActivityStatus
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_definition import WorkflowDefinition
from syntara.workflows.models.workflow_version import WorkflowVersion

EXECUTION_UUID = uuid4()
ACTOR_UUID = uuid4()

if TYPE_CHECKING:
    from syntara.execution_plane.registry.models import ExecutionPlanePlugin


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
async def test_agent_completion_is_left_for_invocation_executor_to_signal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    work_id = uuid4()
    resolution = SimpleNamespace(
        execution=SimpleNamespace(temporal_workflow_id="workflow-1"),
        temporal_activity_id="activity-1",
        node=SimpleNamespace(type=NodeType.AGENTIC.value),
    )
    handler = CompletionCommandHandler()
    handler._resolution_strategy = SimpleNamespace(resolve=AsyncMock(return_value=resolution))
    temporal_service = AsyncMock()
    context = AOCommandContext(session=AsyncMock(), temporal_service=temporal_service)
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace()),
    )

    delivered = await handler._complete_activity(
        context=context,
        work_id=work_id,
        status=CompletionStatus.COMPLETED,
        result={"output": {"content": "done"}},
        runtime_context={"execution_id": str(uuid4())},
    )

    assert delivered
    temporal_service.complete_async_activity.assert_not_awaited()
    temporal_service.fail_async_activity.assert_not_awaited()


def aap_completion(
    status: str = "completed",
    temporal_activity_id: str = "aap_node",
    canvas_node_id: str | None = None,
    **workload_fields: object,
) -> MessageEnvelope:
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
        work_item_id=execution_plane_work_item_id(EXECUTION_UUID, temporal_activity_id),
        runtime_context={
            "execution_id": str(EXECUTION_UUID),
            "temporal_activity_id": temporal_activity_id,
            "canvas_node_id": canvas_node_id
            if canvas_node_id is not None
            else strip_loop_iteration_suffixes(temporal_activity_id),
            "aapEndpoint": "https://aap.example.com",
            "aapJobTemplateId": 7,
            "aapJobTemplateName": "deploy",
        },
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


def _aap_execution(node_id: str = "aap_node") -> Execution:
    """An execution whose canvas has one AAP workflow job template node."""
    execution = Execution(
        id=EXECUTION_UUID,
        workflow_id=uuid4(),
        workflow_version_id=uuid4(),
        project_id=uuid4(),
        temporal_workflow_id="workflow-id",
        created_by=ACTOR_UUID,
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
                    "id": node_id,
                    "type": "aap_workflow_job_template",
                    "parameters": {"workflow_job_template_id": 21, "organization_name": "org"},
                }
            ],
            "edges": [],
        },
    )
    return execution


def _aap_ingress(monkeypatch: pytest.MonkeyPatch, session: AsyncMock, temporal: AsyncMock) -> FastAPI:
    """Wire a command ingress to the given session and Temporal service."""
    app = FastAPI()
    app.include_router(bridge.router)
    app.add_exception_handler(AuthorizationDeniedError, authorization_denied_handler)  # type: ignore[arg-type]
    app.state.authz_evaluator = MagicMock()
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)
    app.dependency_overrides[get_db] = lambda: session
    app.dependency_overrides[get_temporal_execution_service] = lambda: temporal

    @app.middleware("http")
    async def certificate(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request.state.is_cert_authenticated = False
        request.state.is_allowlisted_client_cert = True
        request.state.cert_cn = get_settings().ep_callback_service_cn
        return await call_next(request)

    return app


@pytest.fixture
def aap_callback(monkeypatch: pytest.MonkeyPatch) -> tuple[FastAPI, AsyncMock, Execution]:
    """A command ingress wired to an AAP workflow execution.

    The plugin lookup is per-test so each test controls the manifest; the
    session resolves the execution (strategy) and the persisted activity
    start (AAP audit duration).
    """
    session = AsyncMock()
    execution = _aap_execution()
    execution_rows = MagicMock()
    execution_rows.one_or_none.return_value = execution
    # No persisted iteration rows: the audit duration falls back to zero.
    started_at_rows = MagicMock()
    started_at_rows.all.return_value = []
    session.exec.side_effect = [execution_rows, started_at_rows]
    temporal = AsyncMock()
    return _aap_ingress(monkeypatch, session, temporal), temporal, execution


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
    authorize.return_value.denied_by = "policy:execution-plane-callback"
    monkeypatch.setattr(bridge, "authorize", authorize)
    logger = MagicMock()
    monkeypatch.setattr(bridge, "logger", logger, raising=False)
    message = _completion_for_execution(execution)

    with patch.object(AuditEventDispatcher, "dispatch") as dispatch:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 403
    authorize.assert_awaited_once()
    temporal.complete_async_activity.assert_not_awaited()
    dispatch.assert_called_once()
    event = dispatch.call_args.args[0]
    assert isinstance(event, AuthorizationDeniedEvent)
    assert event.user_id == bridge.service_principal_id(get_settings().ep_callback_service_cn)
    assert event.username == get_settings().ep_callback_service_cn
    assert event.resource_id == str(message.message_id)
    assert event.resource_type == "execution-plane-callback"
    assert event.resource_name == "work.execute.completed"
    assert event.action == "complete"
    assert event.denied_by == "policy:execution-plane-callback"
    assert event.principal_type == PrincipalType.SERVICE
    logger.warning.assert_called_once_with(
        "Execution Plane callback denied",
        user_id=bridge.service_principal_id(get_settings().ep_callback_service_cn),
        username=get_settings().ep_callback_service_cn,
        resource_id=str(message.message_id),
        resource_type="execution-plane-callback",
        resource_name="work.execute.completed",
        action="complete",
        command_type="work.execute.completed",
        denied_by="policy:execution-plane-callback",
        principal_type=PrincipalType.SERVICE,
    )


@pytest.mark.asyncio
async def test_partial_result_records_temporal_heartbeat_and_authorizes_partial_result(callback, monkeypatch):
    app, temporal, activity_rows, _ = callback
    activity_rows.first.return_value = (
        "workflow-id",
        "activity-id",
        ActivityStatus.RUNNING,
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
async def test_completion_fails_activity_when_valid_definition_has_no_canvas_node(callback):
    app, temporal, _, execution = callback
    message = completion(
        execution_plane_work_item_id(execution.id, "missing"),
        {
            "execution_id": str(execution.id),
            "temporal_activity_id": "missing",
            "canvas_node_id": "missing",
        },
    )
    body = message.model_dump(mode="json")

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_awaited_once()
    error = temporal.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "ConfigError"
    assert error.non_retryable is True
    assert "Workflow node 'missing' was not found" in error.message


@pytest.mark.asyncio
async def test_completion_fails_activity_for_invalid_pre_patch_definition(callback):
    app, temporal, _, execution = callback
    execution.workflow_version.workflow_definition["nodes"][0]["parameters"]["credential_id"] = (
        "00000000-0000-0000-0000-000000000000"
    )
    message = _completion_for_execution(execution)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_awaited_once()
    error = temporal.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "ConfigError"
    assert error.non_retryable is True
    assert "Workflow definition could not be validated" in error.message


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


@pytest.mark.asyncio
async def test_validation_rejection_logs_locations_without_submitted_values(callback, monkeypatch):
    """A rejected command's log must not copy submitted values into service logs."""
    app, _temporal, _, _ = callback
    message = completion(uuid4(), {"execution_id": str(uuid4()), "workflow_id": str(uuid4())})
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
async def test_aap_completion_routes_result_through_projection(aap_callback, monkeypatch):
    """The callback path applies the same projection as the dispatch activity."""
    app, temporal, _execution = aap_callback
    monkeypatch.setattr(
        command_completion,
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
    assert completed["activity_id"] == "aap_node"
    assert completed["result"]["output"]["workflow_job_id"] == 42
    assert emit_launched.call_count == 1
    assert emit_launched.call_args.args[0] == EXECUTION_UUID
    assert emit_launched.call_args.args[1] == 7
    assert emit_launched.call_args.kwargs["base_url"] == "https://aap.example.com"
    assert emit_launched.call_args.kwargs["actor_id"] == ACTOR_UUID
    assert emit_completed.call_count == 1
    assert emit_completed.call_args.kwargs["final_status"] == "completed"


@pytest.mark.asyncio
async def test_aap_failed_completion_fails_activity_with_translated_error(aap_callback, monkeypatch):
    """A failed AAP status must not complete the activity as a success."""
    app, temporal, _execution = aap_callback
    monkeypatch.setattr(
        command_completion,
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
async def test_aap_ep_failed_completion_emits_audit_event_and_fails_activity(aap_callback, monkeypatch):
    """An EP-level FAILED work item still emits the AAP job-failed audit event."""
    app, temporal, _execution = aap_callback
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["status"] = CompletionStatus.FAILED
    # A work item that failed after launching carries the job metadata in its
    # output; a pre-launch failure carries only the error text.
    body["command"]["payload"]["result"] = {
        "output": {
            "status": "failed",
            "error": "workflow job failed",
            "workflow_job_id": 42,
            "workflow_job_status": "failed",
        }
    }

    with patch.object(aap_result_module, "emit_failed") as emit_failed:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_awaited_once()
    error = temporal.fail_async_activity.await_args.kwargs["error"]
    assert error.non_retryable is True
    assert emit_failed.call_count == 1
    assert emit_failed.call_args.args[0] == EXECUTION_UUID
    assert emit_failed.call_args.args[1] == 7
    assert emit_failed.call_args.kwargs["job_id"] == 42
    assert emit_failed.call_args.kwargs["job_status"] == "failed"
    assert emit_failed.call_args.kwargs["error_message"] == "workflow job failed"
    assert emit_failed.call_args.kwargs["actor_id"] == ACTOR_UUID


@pytest.mark.asyncio
async def test_aap_ep_cancelled_completion_emits_audit_event_and_cancels_activity(aap_callback, monkeypatch):
    """An EP-level CANCELLED work item still emits the AAP job-failed audit event."""
    app, temporal, _execution = aap_callback
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion()
    body = message.model_dump(mode="json")
    body["command"]["payload"]["status"] = CompletionStatus.CANCELLED
    # Cancellation before execution produces no workload output at all.
    body["command"]["payload"]["result"] = {"error": "cancelled"}

    with patch.object(aap_result_module, "emit_failed") as emit_failed:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
            response = await client.post("/api/execution_plane/v1/commands", json=body)

    assert response.status_code == 200, response.text
    temporal.complete_async_activity.assert_not_awaited()
    temporal.fail_async_activity.assert_not_awaited()
    temporal.report_cancellation_async_activity.assert_awaited_once()
    assert emit_failed.call_count == 1
    assert emit_failed.call_args.args[1] == 7
    assert emit_failed.call_args.kwargs["job_status"] == "cancelled"
    assert emit_failed.call_args.kwargs["job_id"] is None
    assert emit_failed.call_args.kwargs["error_message"] == "Execution Plane work was cancelled before execution"


@pytest.mark.asyncio
async def test_aap_completion_without_echoed_context_skips_audit_events(aap_callback, monkeypatch):
    """A Completion that lost the echoed context degrades to unmapped output."""
    app, temporal, _execution = aap_callback
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    message = aap_completion()
    body = message.model_dump(mode="json")
    # Keep the correlation keys (the strategy needs them) but drop the
    # stashed AAP projection inputs the echo lost.
    body["command"]["payload"]["runtime_context"] = {
        "execution_id": str(EXECUTION_UUID),
        "temporal_activity_id": "aap_node",
        "canvas_node_id": "aap_node",
    }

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

    correlated = await correlate_loop_activity(
        session,
        work_id,
        {"execution_id": str(EXECUTION_UUID), "temporal_activity_id": temporal_activity_id},
    )

    assert correlated is current
    # The start time comes from the current composite row, not the base row.
    assert correlated.started_at == current_started


@pytest.mark.asyncio
async def test_loop_correlation_rejects_mismatched_work_item():
    session = _row_session([])
    temporal_activity_id = "approval_iter_2"
    work_id = execution_plane_work_item_id(uuid4(), temporal_activity_id)

    correlated = await correlate_loop_activity(
        session,
        work_id,
        {"execution_id": str(EXECUTION_UUID), "temporal_activity_id": temporal_activity_id},
    )

    assert correlated is None
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
async def test_aap_loop_completion_measures_duration_from_the_current_iteration(monkeypatch):
    """A later loop iteration's callback audit uses its own start time."""
    execution = _aap_execution(node_id="approval")
    current_started = datetime.now(UTC) - timedelta(seconds=30)
    base = _iteration_row("approval", ActivityStatus.COMPLETED, 0, datetime.now(UTC) - timedelta(hours=2))
    current = _iteration_row("approval#iter-2", ActivityStatus.RUNNING, 2, current_started)
    session = AsyncMock()
    execution_rows = MagicMock()
    execution_rows.one_or_none.return_value = execution
    correlation_rows = MagicMock()
    correlation_rows.all.return_value = [base, current]
    session.exec.side_effect = [execution_rows, correlation_rows]
    temporal = AsyncMock()
    app = _aap_ingress(monkeypatch, session, temporal)
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow", manifest=_aap_plugin_manifest())),
    )
    temporal_activity_id = "approval_iter_2"
    message = aap_completion(temporal_activity_id=temporal_activity_id)
    body = message.model_dump(mode="json")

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


@pytest.mark.asyncio
async def test_aap_job_callback_projects_result_and_emits_audit_events(monkeypatch: pytest.MonkeyPatch) -> None:
    from syntara.execution_plane.registry.seeder import _load_manifest

    execution = _aap_execution()
    resolution = SimpleNamespace(
        execution=execution,
        temporal_activity_id="aap_job",
        node=SimpleNamespace(type=NodeType.AAP_JOB_TEMPLATE, parameters={"job_template_id": 21}, outputs=None),
    )
    plugin = SimpleNamespace(name="aap-job", manifest=_load_manifest("aap-job.yaml", "aap-job"))
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=plugin),
    )
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    handler._resolution_strategy = SimpleNamespace(resolve=AsyncMock(return_value=resolution))

    with (
        patch.object(
            handler,
            "_aap_activity_started_at",
            new=AsyncMock(return_value=datetime.now(UTC) - timedelta(seconds=2)),
        ),
        patch.object(aap_job_result_module, "emit_launched") as emit_launched,
        patch.object(aap_job_result_module, "emit_completed") as emit_completed,
    ):
        delivered = await handler._complete_activity(
            context=AOCommandContext(AsyncMock(), temporal_service),
            work_id=uuid4(),
            status=CompletionStatus.COMPLETED,
            result={
                "output": {
                    "job_id": 19,
                    "job_url": "https://aap.example.com/jobs/19",
                    "job_status": "successful",
                    "artifacts": {"result": "ready"},
                }
            },
            runtime_context={
                "aapEndpoint": "https://aap.example.com",
                "aapJobTemplateId": 21,
                "aapJobTemplateName": "Deploy",
                "aapOutputConfig": None,
            },
        )

    assert delivered
    emit_launched.assert_called_once()
    emit_completed.assert_called_once()
    temporal_service.complete_async_activity.assert_awaited_once()
    assert temporal_service.complete_async_activity.await_args.kwargs["result"]["output"]["job_id"] == 19


@pytest.mark.asyncio
async def test_aap_job_callback_failed_status_emits_audit_and_fails_activity(monkeypatch: pytest.MonkeyPatch) -> None:
    from syntara.execution_plane.registry.seeder import _load_manifest

    execution = _aap_execution()
    resolution = SimpleNamespace(
        execution=execution,
        temporal_activity_id="aap_job",
        node=SimpleNamespace(type=NodeType.AAP_JOB_TEMPLATE, parameters={"job_template_id": 21}, outputs=None),
    )
    plugin = SimpleNamespace(name="aap-job", manifest=_load_manifest("aap-job.yaml", "aap-job"))
    monkeypatch.setattr(
        command_completion,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=plugin),
    )
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    handler._resolution_strategy = SimpleNamespace(resolve=AsyncMock(return_value=resolution))

    with (
        patch.object(handler, "_aap_activity_started_at", new=AsyncMock(return_value=None)),
        patch.object(aap_job_result_module, "emit_failed") as emit_failed,
    ):
        await handler._complete_activity(
            context=AOCommandContext(AsyncMock(), temporal_service),
            work_id=uuid4(),
            status=CompletionStatus.COMPLETED,
            result={"output": {"job_id": 19, "job_url": "https://aap.example.com/jobs/19", "job_status": "failed"}},
            runtime_context={"aapEndpoint": "https://aap.example.com", "aapJobTemplateId": 21},
        )

    emit_failed.assert_called_once()
    temporal_service.fail_async_activity.assert_awaited_once()
    assert temporal_service.fail_async_activity.await_args.kwargs["error"].type == "AAPJobExecutionError"


@pytest.mark.asyncio
async def test_aap_job_callback_rejects_output_schema_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    resolution = SimpleNamespace(execution=SimpleNamespace(id=uuid4(), created_by=None))
    output_error = ApplicationError("invalid output", type="ExecutionPlaneProtocolError", non_retryable=True)
    monkeypatch.setattr(handler, "_aap_activity_started_at", AsyncMock(return_value=None))
    monkeypatch.setattr(
        "syntara.execution_plane.commands.completion.output_validation_error", MagicMock(return_value=output_error)
    )

    await handler._deliver_aap_job_outcome(
        context=AOCommandContext(AsyncMock(), temporal_service),
        resolution=cast("Any", resolution),
        plugin=cast("ExecutionPlanePlugin", SimpleNamespace()),
        temporal_service=cast("Any", temporal_service),
        temporal_workflow_id="workflow-1",
        activity_id="aap-job",
        status=CompletionStatus.COMPLETED,
        result={"output": {}},
        runtime_context=None,
    )

    temporal_service.fail_async_activity.assert_awaited_once_with(
        temporal_workflow_id="workflow-1", activity_id="aap-job", error=output_error
    )


@pytest.mark.asyncio
async def test_aap_job_callback_rejects_missing_output_object(monkeypatch: pytest.MonkeyPatch) -> None:
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    resolution = SimpleNamespace(execution=SimpleNamespace(id=uuid4(), created_by=None))
    monkeypatch.setattr(handler, "_aap_activity_started_at", AsyncMock(return_value=None))
    monkeypatch.setattr(
        "syntara.execution_plane.commands.completion.output_validation_error", MagicMock(return_value=None)
    )

    await handler._deliver_aap_job_outcome(
        context=AOCommandContext(AsyncMock(), temporal_service),
        resolution=cast("Any", resolution),
        plugin=cast("ExecutionPlanePlugin", SimpleNamespace()),
        temporal_service=cast("Any", temporal_service),
        temporal_workflow_id="workflow-1",
        activity_id="aap-job",
        status=CompletionStatus.COMPLETED,
        result={},
        runtime_context=None,
    )

    error = temporal_service.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "ExecutionPlaneProtocolError"
    assert "does not contain an output object" in error.message


@pytest.mark.asyncio
async def test_aap_job_callback_fails_when_projected_result_has_no_job_id(monkeypatch: pytest.MonkeyPatch) -> None:
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    resolution = SimpleNamespace(execution=SimpleNamespace(id=uuid4(), created_by=None))
    monkeypatch.setattr(handler, "_aap_activity_started_at", AsyncMock(return_value=None))
    monkeypatch.setattr(
        "syntara.execution_plane.commands.completion.output_validation_error", MagicMock(return_value=None)
    )

    await handler._deliver_aap_job_outcome(
        context=AOCommandContext(AsyncMock(), temporal_service),
        resolution=cast("Any", resolution),
        plugin=cast("ExecutionPlanePlugin", SimpleNamespace()),
        temporal_service=cast("Any", temporal_service),
        temporal_workflow_id="workflow-1",
        activity_id="aap-job",
        status=CompletionStatus.COMPLETED,
        result={"output": {"job_status": "successful"}},
        runtime_context=None,
    )

    error = temporal_service.fail_async_activity.await_args.kwargs["error"]
    assert error.type == "ExecutionPlaneProtocolError"
    assert "without a job ID" in error.message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "expected_audit_status"),
    [(CompletionStatus.FAILED, "error"), (CompletionStatus.CANCELLED, "canceled")],
)
async def test_aap_job_terminal_callback_emits_failure_and_signals_temporal(
    monkeypatch: pytest.MonkeyPatch,
    status: CompletionStatus,
    expected_audit_status: str,
) -> None:
    temporal_service = AsyncMock()
    handler = CompletionCommandHandler()
    resolution = SimpleNamespace(execution=SimpleNamespace(id=uuid4(), created_by=None))
    monkeypatch.setattr(handler, "_aap_activity_started_at", AsyncMock(return_value=None))

    with patch.object(aap_job_result_module, "emit_failed") as emit_failed:
        await handler._deliver_aap_job_outcome(
            context=AOCommandContext(AsyncMock(), temporal_service),
            resolution=cast("Any", resolution),
            plugin=cast("ExecutionPlanePlugin", SimpleNamespace()),
            temporal_service=cast("Any", temporal_service),
            temporal_workflow_id="workflow-1",
            activity_id="aap-job",
            status=status,
            result={"error": "work item ended", "output": {"job_id": 17}},
            runtime_context=None,
        )

    assert emit_failed.call_args.kwargs["job_status"] == expected_audit_status
    if status is CompletionStatus.CANCELLED:
        temporal_service.report_cancellation_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-1", activity_id="aap-job"
        )
    else:
        error = temporal_service.fail_async_activity.await_args.kwargs["error"]
        assert error.message == "work item ended"
        assert temporal_service.fail_async_activity.await_args.kwargs["temporal_workflow_id"] == "workflow-1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "invalid_value",
    [
        "string-secret-value",
        {"secret": "object-secret-value"},
        ["array-secret-value"],
    ],
)
async def test_completion_schema_validation_error_omits_payload_values(invalid_value: object) -> None:
    plugin = cast("ExecutionPlanePlugin", SimpleNamespace(name="script-bash", manifest=_plugin_manifest()))
    result = {"output": {"return_code": invalid_value, "stdout": "", "stderr": ""}}

    with patch("syntara.execution_plane.output_validation.logger") as logger:
        error = output_validation_error(plugin, result)

    assert error is not None
    assert error.type == "ExecutionPlaneProtocolError"
    assert error.non_retryable is True
    assert "secret-value" not in error.message
    assert "$.return_code" in error.message
    assert "type" in error.message
    logger.debug.assert_called_once()
    assert "secret-value" not in str(logger.debug.call_args)


@pytest.mark.parametrize("outcome", [CompletionStatus.COMPLETED, CompletionStatus.FAILED, CompletionStatus.CANCELLED])
@pytest.mark.parametrize(
    ("outputs", "expected"), [(None, None), ({}, {}), ({"code": "${result.status_code}"}, {"code": 200})]
)
async def test_http_completion_uses_packaged_contract_and_temporal_identity(
    callback, monkeypatch, outcome, outputs, expected
):
    from syntara.execution_plane.commands import completion as completion_module
    from syntara.execution_plane.registry.seeder import _load_manifest
    from syntara.workflow_core.models import NodeType

    app, temporal, _, execution = callback
    execution.workflow_version.workflow_definition["nodes"] = [
        {"id": "script", "type": "http_request", "parameters": {"method": "GET", "url": "https://example.com"}}
    ]
    execution.workflow_version.workflow_definition["nodes"][0]["outputs"] = outputs
    plugin = SimpleNamespace(name="http-request", manifest=_load_manifest("http-request.yaml", "http-request"))
    lookup = AsyncMock(return_value=plugin)
    monkeypatch.setattr(completion_module, "get_execution_plane_plugin_by_node_type", lookup)
    result = {"output": {"status_code": 200, "body": {"ok": True}, "headers": {}, "elapsed": 0.1}}
    body = _completion_for_execution(execution).model_dump(mode="json")
    body["command"]["payload"].update(status=outcome, result=result)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 200, response.text
    if outcome is CompletionStatus.COMPLETED:
        assert lookup.await_args.args[1] is NodeType.HTTP_REQUEST
        temporal.complete_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-id",
            activity_id="script",
            result=result if expected is None else {"output": expected},
        )
    elif outcome is CompletionStatus.CANCELLED:
        temporal.report_cancellation_async_activity.assert_awaited_once_with(
            temporal_workflow_id="workflow-id", activity_id="script"
        )
    else:
        temporal.fail_async_activity.assert_awaited_once()
        error = temporal.fail_async_activity.await_args.kwargs["error"]
        assert error.details[0]["output"] == (result["output"] if expected is None else expected)
