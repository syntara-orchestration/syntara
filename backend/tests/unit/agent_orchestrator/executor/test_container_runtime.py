"""Unit coverage for AO's containerized agent runtime boundary."""

from __future__ import annotations

import asyncio
import json
from importlib.resources import files
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from execution_plane_client.models.work_item import WorkItemStatus
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.agent_orchestrator.executor import container_runtime as runtime
from syntara.agent_orchestrator.models.agent_state import AgentStateFactory
from syntara.agent_orchestrator.models.context_data import InvocationContextData, InvocationMetadata
from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.core.config.base import DEFAULT_AGENT_RUNTIME_IMAGE
from syntara.execution_plane.exceptions import ExecutionPlaneRejectedError, ExecutionPlaneUnavailableError
from syntara.execution_plane.utils import execution_plane_work_item_id

if TYPE_CHECKING:
    from syntara.agent_orchestrator.models.invocation import Invocation
    from syntara.agent_orchestrator.services.orchestration_service import OrchestrationService


def _context(*, timeout: int = 5) -> InvocationContextData:
    return InvocationContextData(
        execution_id=str(uuid4()),
        activity_id="agent-node",
        activity_name="Agent",
        timeout_seconds=timeout,
        metadata=InvocationMetadata(request_id=str(uuid4())),
    )


def _invocation() -> Invocation:
    return cast("Invocation", SimpleNamespace(id=uuid4(), session_id="session-1", prompt="Find the answer"))


def _resolved_execution() -> dict[str, Any]:
    resource = files("syntara.execution_plane.registry.manifests").joinpath("ao-task-agent-resolved-execution.json")
    return cast("dict[str, Any]", json.loads(resource.read_text(encoding="utf-8")))


def _plugin(**overrides: object) -> SimpleNamespace:
    values: dict[str, Any] = {
        "step_identity": runtime._STEP_IDENTITY,
        "image_reference": "registry.example/ao-task-agent@sha256:" + "a" * 64,
        "resolved_execution": _resolved_execution(),
        "manifest": {"input": {"type": "object"}},
    }
    values.update(overrides)
    return SimpleNamespace(**values)


class _AsyncContext:
    def __init__(self, value: object, enter_error: BaseException | None = None) -> None:
        self.value = value
        self.enter_error = enter_error

    async def __aenter__(self) -> object:
        if self.enter_error:
            raise self.enter_error
        return self.value

    async def __aexit__(self, *_args: object) -> bool:
        return False


def _mock_submit_dependencies(monkeypatch: pytest.MonkeyPatch, client: object) -> UUID:
    ctx = _context()
    plugin = _plugin()
    session = SimpleNamespace()
    monkeypatch.setattr(runtime, "AsyncSessionLocal", lambda: _AsyncContext(session))
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    monkeypatch.setattr(runtime, "execution_plane_plugin_supports_revision", lambda *_: True)
    monkeypatch.setattr(runtime, "execution_plane_plugin_input_schema", lambda _plugin: {"type": "object"})
    monkeypatch.setattr(runtime, "get_settings", lambda: SimpleNamespace(ep_request_timeout_seconds=20))
    monkeypatch.setattr(runtime, "_runtime_context", AsyncMock(return_value={"execution_id": ctx.execution_id}))
    monkeypatch.setattr(runtime, "ExecutionPlaneHttpClient", lambda **_kwargs: client)
    monkeypatch.setattr(activity, "heartbeat", MagicMock())
    return execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")


def test_container_runtime_requires_workflow_activity_context() -> None:
    assert runtime.container_runtime_enabled(_context())
    assert not runtime.container_runtime_enabled(InvocationContextData(execution_id=str(uuid4())))


def test_agent_image_must_be_pinned_to_a_sha256_digest_or_use_packaged_default() -> None:
    digest = "registry.example/agent@sha256:" + "a" * 64
    assert runtime._validated_agent_image(digest) == digest
    assert runtime._validated_agent_image(DEFAULT_AGENT_RUNTIME_IMAGE) == DEFAULT_AGENT_RUNTIME_IMAGE
    for image in ("registry.example/agent:latest", "registry.example/agent@sha256:bad", None):
        with pytest.raises(ApplicationError) as error:
            runtime._validated_agent_image(image)
        assert error.value.type == "AgentRuntimeConfigError"


@pytest.mark.parametrize(
    ("status", "result", "expected_type"),
    [
        (WorkItemStatus.COMPLETED.value, {}, None),
        (WorkItemStatus.FAILED.value, {"error": "bad", "error_type": "Custom"}, "Custom"),
        (WorkItemStatus.CANCELLED.value, "invalid", "AgentRuntimeWorkFailed"),
        (WorkItemStatus.RECONCILIATION_REQUIRED.value, {"error": "unknown"}, "AgentRuntimeOutcomeUnknown"),
    ],
)
def test_work_item_error_maps_terminal_states(status: str, result: object, expected_type: str | None) -> None:
    error = runtime._work_item_error(status, result)
    if expected_type is None:
        assert error is None
    else:
        assert isinstance(error, ApplicationError)
        assert error.type == expected_type
        assert error.non_retryable


@pytest.mark.asyncio
async def test_submit_and_wait_submits_stable_work_and_returns_result(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(
            return_value=SimpleNamespace(resource=SimpleNamespace(kind="work_item", resource_id=work_id))
        ),
        get_work_item=AsyncMock(
            return_value={"status": WorkItemStatus.COMPLETED.value, "result": {"output": {"content": "ok"}}}
        ),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))

    result = await runtime._submit_and_wait(invocation, ctx, {"contract_version": 1})

    assert result == {"output": {"content": "ok"}}
    client.submit_command.assert_awaited_once()
    sent = client.submit_command.await_args.args[0]
    assert sent.command.payload["invocation"]["host_operations"] == ["agent.model.turn", "agent.mcp.call"]
    client.cancel_work_items.assert_not_awaited()


@pytest.mark.asyncio
async def test_submit_and_wait_recovers_conflict_and_normalizes_non_mapping_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(side_effect=ExecutionPlaneRejectedError(status_code=409)),
        get_work_item=AsyncMock(return_value={"status": WorkItemStatus.COMPLETED.value, "result": "bad result"}),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))

    result = await runtime._submit_and_wait(invocation, ctx, {})

    assert result == {}
    client.get_work_item.assert_awaited_once_with(work_item_id=work_id)


@pytest.mark.asyncio
async def test_submit_and_wait_rejects_invalid_receipt_and_terminal_failed_work(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation()
    client = SimpleNamespace(
        submit_command=AsyncMock(return_value=SimpleNamespace(resource=None)),
        get_work_item=AsyncMock(),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeProtocolError"

    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client.submit_command.return_value = SimpleNamespace(
        resource=SimpleNamespace(kind="work_item", resource_id=work_id)
    )
    client.get_work_item.return_value = {
        "status": WorkItemStatus.FAILED.value,
        "result": {"error": "agent failed", "error_type": "AgentFailed"},
    }
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentFailed"


@pytest.mark.asyncio
async def test_submit_and_wait_retries_temporary_poll_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(
            return_value=SimpleNamespace(resource=SimpleNamespace(kind="work_item", resource_id=work_id))
        ),
        get_work_item=AsyncMock(
            side_effect=[
                ExecutionPlaneUnavailableError(status_code=503),
                {"status": WorkItemStatus.COMPLETED.value, "result": {"output": {"content": "ok"}}},
            ]
        ),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    monkeypatch.setattr(runtime, "_POLL_INITIAL_BACKOFF_SECONDS", 0.001)

    result = await runtime._submit_and_wait(
        invocation,
        ctx,
        {},
        deadline=asyncio.get_running_loop().time() + 1,
    )

    assert result == {"output": {"content": "ok"}}
    assert client.get_work_item.await_count == 2
    client.cancel_work_items.assert_not_awaited()


@pytest.mark.asyncio
async def test_submit_and_wait_cancels_work_when_poll_retries_reach_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(
            return_value=SimpleNamespace(resource=SimpleNamespace(kind="work_item", resource_id=work_id))
        ),
        get_work_item=AsyncMock(side_effect=ExecutionPlaneUnavailableError(status_code=502)),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    monkeypatch.setattr(runtime, "_POLL_INITIAL_BACKOFF_SECONDS", 0.001)
    monkeypatch.setattr(runtime, "_POLL_MAX_BACKOFF_SECONDS", 0.002)

    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(
            invocation,
            ctx,
            {},
            deadline=asyncio.get_running_loop().time() + 0.01,
        )

    assert error.value.type == "AgentRuntimeTimeout"
    assert client.get_work_item.await_count > 0
    client.cancel_work_items.assert_awaited_once()


@pytest.mark.asyncio
async def test_submit_and_wait_validates_registered_plugin_and_input_schema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation()
    client = SimpleNamespace()
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=None))
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeConfigError"

    monkeypatch.setattr(
        runtime, "get_execution_plane_plugin", AsyncMock(return_value=_plugin(resolved_execution={"bad": True}))
    )
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeConfigError"

    plugin = _plugin()
    plugin.resolved_execution = {"bindings": []}
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeConfigError"

    plugin = _plugin()
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    monkeypatch.setattr(
        runtime, "execution_plane_plugin_input_schema", lambda _plugin: {"type": "object", "required": ["x"]}
    )
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeConfigError"

    plugin = _plugin(image_reference="registry.example/ao-task-agent:mutable")
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    client = SimpleNamespace(submit_command=AsyncMock(), get_work_item=AsyncMock(), cancel_work_items=AsyncMock())
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    monkeypatch.setattr(runtime, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeConfigError"
    client.submit_command.assert_not_awaited()


@pytest.mark.asyncio
async def test_submit_and_wait_translates_unavailable_and_non_conflict_rejection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation()
    _mock_submit_dependencies(monkeypatch, _AsyncContext(None, ExecutionPlaneUnavailableError()))
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "ExecutionPlaneUnavailable"

    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(side_effect=ExecutionPlaneRejectedError(status_code=400)),
        get_work_item=AsyncMock(),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    with pytest.raises(ExecutionPlaneRejectedError):
        await runtime._submit_and_wait(invocation, ctx, {})
    assert client.get_work_item.await_count == 0
    assert work_id


@pytest.mark.asyncio
async def test_submit_and_wait_times_out_and_cancels_work(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context(timeout=1)
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(
            return_value=SimpleNamespace(resource=SimpleNamespace(kind="work_item", resource_id=work_id))
        ),
        get_work_item=AsyncMock(return_value={"status": "running"}),
        cancel_work_items=AsyncMock(),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    real_sleep = asyncio.sleep

    async def expire(_duration: float) -> None:
        await real_sleep(1.05)

    monkeypatch.setattr(asyncio, "sleep", expire)
    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(invocation, ctx, {})
    assert error.value.type == "AgentRuntimeTimeout"
    client.cancel_work_items.assert_awaited_once()


@pytest.mark.asyncio
async def test_timeout_cleanup_failure_is_logged_without_replacing_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context(timeout=1)
    invocation = _invocation()
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    client = SimpleNamespace(
        submit_command=AsyncMock(
            return_value=SimpleNamespace(resource=SimpleNamespace(kind="work_item", resource_id=work_id))
        ),
        get_work_item=AsyncMock(return_value={"status": "running"}),
        cancel_work_items=AsyncMock(side_effect=RuntimeError("cancel unavailable")),
    )
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))
    real_sleep = asyncio.sleep

    async def expire(_duration: float) -> None:
        await real_sleep(1.05)

    monkeypatch.setattr(asyncio, "sleep", expire)
    with patch.object(runtime.logger, "warning") as warning:
        with pytest.raises(ApplicationError) as error:
            await runtime._submit_and_wait(invocation, ctx, {})

    assert error.value.type == "AgentRuntimeTimeout"
    warning.assert_called_once()
    assert warning.call_args.kwargs["work_item_id"] == str(work_id)


@pytest.mark.asyncio
async def test_submit_and_wait_uses_deadline_that_includes_agent_preparation(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context(timeout=5)
    invocation = _invocation()
    client = SimpleNamespace(submit_command=AsyncMock(), get_work_item=AsyncMock(), cancel_work_items=AsyncMock())
    _mock_submit_dependencies(monkeypatch, _AsyncContext(client))

    with pytest.raises(ApplicationError) as error:
        await runtime._submit_and_wait(
            invocation,
            ctx,
            {},
            deadline=asyncio.get_running_loop().time() - 1,
        )

    assert error.value.type == "AgentRuntimeTimeout"
    client.submit_command.assert_not_awaited()


@pytest.mark.asyncio
async def test_submit_and_wait_cancels_work_on_task_cancellation(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation()
    first = SimpleNamespace(submit_command=AsyncMock(side_effect=asyncio.CancelledError()))
    cleanup = SimpleNamespace(cancel_work_items=AsyncMock())
    clients = iter([_AsyncContext(first), _AsyncContext(cleanup)])
    _mock_submit_dependencies(monkeypatch, None)
    monkeypatch.setattr(runtime, "ExecutionPlaneHttpClient", lambda **_kwargs: next(clients))

    with pytest.raises(asyncio.CancelledError):
        await runtime._submit_and_wait(invocation, ctx, {})
    cleanup.cancel_work_items.assert_awaited_once()


@pytest.mark.asyncio
async def test_submit_and_wait_preserves_cancellation_when_cleanup_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation()
    first = SimpleNamespace(submit_command=AsyncMock(side_effect=asyncio.CancelledError()))
    cleanup = SimpleNamespace(cancel_work_items=AsyncMock(side_effect=RuntimeError("cleanup unavailable")))
    clients = iter([_AsyncContext(first), _AsyncContext(cleanup)])
    _mock_submit_dependencies(monkeypatch, None)
    monkeypatch.setattr(runtime, "ExecutionPlaneHttpClient", lambda **_kwargs: next(clients))

    with patch.object(runtime.logger, "warning") as warning:
        with pytest.raises(asyncio.CancelledError):
            await runtime._submit_and_wait(invocation, ctx, {})

    cleanup.cancel_work_items.assert_awaited_once()
    warning.assert_called_once()


@pytest.mark.asyncio
async def test_runtime_context_attaches_execution_project_and_workflow(monkeypatch: pytest.MonkeyPatch) -> None:
    execution_id, invocation_id, project_id, workflow_id = uuid4(), uuid4(), uuid4(), uuid4()
    result = SimpleNamespace(first=MagicMock(return_value=(project_id, workflow_id)))
    session = SimpleNamespace(exec=AsyncMock(return_value=result))
    monkeypatch.setattr(runtime, "AsyncSessionLocal", lambda: _AsyncContext(session))

    value = await runtime._runtime_context(execution_id, invocation_id)

    assert value == {
        "execution_id": str(execution_id),
        "project_id": str(project_id),
        "workflow_id": str(workflow_id),
        "agent_invocation_id": str(invocation_id),
    }

    session.exec.return_value.first.return_value = None
    with pytest.raises(ApplicationError) as error:
        await runtime._runtime_context(execution_id, invocation_id)
    assert error.value.type == "AgentRuntimeContextError"


@pytest.mark.asyncio
async def test_execute_container_agent_builds_result_and_signals_completion(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation()
    prepared_state = {
        "prompt": "expanded prompt",
        "context_package": {"package_id": "context-1", "citations": ["doc-1"], "grounding_score": 0.9},
    }
    monkeypatch.setattr(AgentStateFactory, "create_initial_state", MagicMock(return_value={"initial": True}))
    orchestrator_agent = SimpleNamespace(execute=AsyncMock(return_value=prepared_state))
    monkeypatch.setattr(runtime, "OrchestratorAgent", lambda _manager: orchestrator_agent)
    schema_model = SimpleNamespace(model_json_schema=MagicMock(return_value={"type": "string"}))
    tools = [
        SimpleNamespace(metadata={"tool_id": "tool-1"}, name="lookup", description="find", args_schema=schema_model),
        SimpleNamespace(
            metadata={"tool_id": "tool-2"}, name="browse", description=None, args_schema={"type": "object"}
        ),
        SimpleNamespace(metadata={"tool_id": "tool-3"}, name="other", description="", args_schema=None),
    ]
    orchestration = SimpleNamespace(
        context_manager=object(),
        _get_tools=AsyncMock(return_value=tools),
        _get_model_name=MagicMock(return_value="model-1"),
        _publish_completion_event=AsyncMock(),
        _handle_completion_callback=AsyncMock(),
    )
    monkeypatch.setattr(
        runtime, "get_runtime_settings", lambda: SimpleNamespace(get_str=AsyncMock(return_value="system prompt"))
    )
    submitted = AsyncMock(
        return_value={
            "output": {
                "content": "answer",
                "tool_trace": [
                    {"type": "tool_result", "tool_name": "lookup", "status": "success"},
                    {"bad": "ignored"},
                ],
                "llm_token_usage_log": [{"prompt_tokens": 2, "completion_tokens": 3}],
                "tools_used": ["lookup", "lookup"],
                "response_metadata": {"provider": "test"},
                "structured_output_metadata": {"fallback_strategy_used": "native"},
                "total_duration_ms": "42",
            }
        }
    )
    monkeypatch.setattr(runtime, "_submit_and_wait", submitted)
    monkeypatch.setattr(runtime, "get_metrics_recorder", MagicMock(return_value=SimpleNamespace(record=MagicMock())))
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    monkeypatch.setattr(runtime, "aggregate_token_usage", lambda _entries: (2, 3, 5, {}))
    monkeypatch.setattr(runtime, "get_invocation_stream_id", lambda _id: "stream-1")

    class StreamContext:
        async def __aenter__(self) -> object:
            return object()

        async def __aexit__(self, *_args: object) -> bool:
            return False

    monkeypatch.setattr(runtime, "StreamClient", StreamContext)

    result = await runtime.execute_container_agent(
        invocation,
        cast("OrchestrationService", orchestration),
        ctx,
        cast("Any", None),
        {"type": "object"},
    )

    assert result["content"] == "answer"
    assert result["tokens_used"] == 5
    assert result["used_tools"] == [{"name": "lookup", "count": 2}]
    assert result["tool_calls"] == [{"tool_name": "lookup", "status": "success"}]
    assert result["context_enhancement"]["turn_id"] == "context-1"
    assert result["response_metadata"]["stream_id"] == "stream-1"
    assert prepared_state["messages"] == []
    orchestration._handle_completion_callback.assert_awaited_once()
    submit_args = submitted.await_args
    assert submit_args is not None
    assert submit_args.args[2]["tools"] == [
        {"handle": "tool-1", "name": "lookup", "description": "find", "input_schema": {"type": "string"}},
        {"handle": "tool-2", "name": "browse", "description": "", "input_schema": {"type": "object"}},
        {"handle": "tool-3", "name": "other", "description": "", "input_schema": {"type": "object", "properties": {}}},
    ]


@pytest.mark.asyncio
async def test_execute_container_agent_rejects_invalid_context_tools_and_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    invocation = _invocation()
    handler = runtime.execute_container_agent
    with pytest.raises(ApplicationError):
        await handler(invocation, cast("Any", None), InvocationContextData(), cast("Any", None), None)

    ctx = _context()
    monkeypatch.setattr(AgentStateFactory, "create_initial_state", MagicMock(return_value={"prompt": "p"}))
    monkeypatch.setattr(
        runtime, "OrchestratorAgent", lambda _manager: SimpleNamespace(execute=AsyncMock(return_value={"prompt": "p"}))
    )
    orchestration = SimpleNamespace(
        context_manager=object(), _get_tools=AsyncMock(return_value=[SimpleNamespace(metadata={}, name="bad")])
    )
    with pytest.raises(ApplicationError) as error:
        await handler(invocation, cast("OrchestrationService", orchestration), ctx, cast("Any", None), None)
    assert error.value.type == "AgentToolConfigError"

    orchestration._get_tools.return_value = []
    monkeypatch.setattr(
        runtime, "get_runtime_settings", lambda: SimpleNamespace(get_str=AsyncMock(return_value="prompt"))
    )
    monkeypatch.setattr(runtime, "_submit_and_wait", AsyncMock(return_value={"output": {"content": 123}}))
    monkeypatch.setattr(runtime, "get_metrics_recorder", MagicMock(return_value=SimpleNamespace(record=MagicMock())))
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    with pytest.raises(ApplicationError) as error:
        await handler(invocation, cast("OrchestrationService", orchestration), ctx, cast("Any", None), None)
    assert error.value.type == "AgentRuntimeProtocolError"

    monkeypatch.setattr(
        runtime,
        "_submit_and_wait",
        AsyncMock(return_value={"output": {"content": "answer", "tools_used": [["not", "a", "name"]]}}),
    )
    with pytest.raises(ApplicationError) as error:
        await handler(invocation, cast("OrchestrationService", orchestration), ctx, cast("Any", None), None)
    assert error.value.type == "AgentRuntimeProtocolError"
