"""Unit coverage for AO-resolved model and MCP callbacks."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest
from execution_plane_client.commands.agent import AgentOperation, AgentOperationCommandResult
from execution_plane_client.errors import ProtocolConflict
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from syntara.agent_orchestrator.agents.generic_agent import GenericAgent
from syntara.agent_orchestrator.models.context_data import InvocationContextData, InvocationMetadata
from syntara.agent_orchestrator.models.invocation import InvocationStatus
from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.execution_plane.commands import agent_operations as operations
from syntara.execution_plane.commands.errors import CommandResourceNotFoundError, CommandResourceStateError
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import NodeType

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from langchain_openai import ChatOpenAI

    from syntara.agent_orchestrator.models.invocation import Invocation
    from syntara.agent_orchestrator.services.orchestration_service import OrchestrationService


def _context(
    *, response_schema: dict[str, Any] | None = None, input_data: dict[str, Any] | None = None
) -> InvocationContextData:
    return InvocationContextData(
        execution_id=str(uuid4()),
        activity_id="agent-node",
        activity_name="Agent",
        input_data=input_data,
        metadata=InvocationMetadata.model_validate({"request_id": str(uuid4()), "response_schema": response_schema}),
    )


def _invocation(ctx: InvocationContextData | None = None, **overrides: object) -> Invocation:
    return cast(
        "Invocation",
        SimpleNamespace(
            id=uuid4(),
            session_id="session-1",
            prompt="Find the answer",
            status=InvocationStatus.RUNNING,
            context_data=(ctx or _context()).model_dump(mode="json"),
            **overrides,
        ),
    )


def _operation(
    *,
    work_item_id: UUID,
    invocation_id: UUID,
    attempt_id: str | None = None,
    operation: str = "agent.model.turn",
    payload: dict[str, object] | None = None,
) -> AgentOperation:
    return AgentOperation(
        work_item_id=work_item_id,
        agent_invocation_id=invocation_id,
        attempt_id=attempt_id or f"{work_item_id}-1",
        step_revision_id="sha256:revision-1",
        operation=cast("Any", operation),
        request_id="request-1",
        payload=payload or {},
    )


def _activity_row(*, status: str = "running", iteration: int = 0, node_type: str = NodeType.AGENTIC) -> SimpleNamespace:
    return SimpleNamespace(status=status, iteration=iteration, node_type=node_type)


def _session(invocation: object, rows: list[SimpleNamespace]) -> SimpleNamespace:
    result = MagicMock()
    result.all.return_value = rows
    return SimpleNamespace(get=AsyncMock(return_value=invocation), exec=AsyncMock(return_value=result))


def _tool(*, handle: str = "tool-1", name: str = "lookup", args_schema: object = None) -> SimpleNamespace:
    return SimpleNamespace(
        metadata={"tool_id": handle} if handle else {},
        name=name,
        description=None,
        args_schema=args_schema,
    )


@pytest.mark.asyncio
async def test_handler_dispatches_authorized_operation(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    activity = _activity_row()
    session = _session(invocation, [activity])
    plugin = SimpleNamespace(node_type=NodeType.AGENTIC)
    monkeypatch.setattr(operations, "get_execution_plane_plugin", AsyncMock(return_value=plugin))
    monkeypatch.setattr(operations, "execution_plane_plugin_supports_revision", lambda *_: True)
    resolve = AsyncMock(return_value={"content": "ok"})
    handler = operations.AgentOperationCommandHandler()
    monkeypatch.setattr(handler, "_resolve_operation", resolve)

    result = await handler.handle(
        cast("Any", None),
        _operation(work_item_id=work_id, invocation_id=invocation.id),
        cast("Any", SimpleNamespace(session=session)),
    )

    assert result.resource is not None
    assert result.resource.resource_id == work_id
    assert isinstance(result.result, AgentOperationCommandResult)
    assert result.result.result == {"content": "ok"}
    resolve.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "limit_name", "counter_name"),
    [
        ("model", "max_model_calls", "model_call_count"),
        ("tool", "max_tool_calls", "tool_call_count"),
    ],
)
async def test_reserves_configured_call_budget(operation: str, limit_name: str, counter_name: str) -> None:
    ctx = _context(input_data={limit_name: 200})
    session = SimpleNamespace(
        exec=AsyncMock(return_value=SimpleNamespace(rowcount=1)),
        commit=AsyncMock(),
    )

    await operations.AgentOperationCommandHandler._reserve_operation_budget(
        cast("Any", session), _invocation(ctx), ctx, operation, attempt_number=1, turn_index=1
    )

    statement = session.exec.await_args.args[0]
    assert counter_name in str(statement)
    assert 200 in statement.compile().params.values()
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "limit_name"),
    [("model", "max_model_calls"), ("tool", "max_tool_calls")],
)
async def test_rejects_callback_when_configured_budget_is_exhausted(operation: str, limit_name: str) -> None:
    ctx = _context(input_data={limit_name: 1})
    session = SimpleNamespace(
        exec=AsyncMock(return_value=SimpleNamespace(rowcount=0)),
        commit=AsyncMock(),
    )

    with pytest.raises(CommandResourceStateError):
        await operations.AgentOperationCommandHandler._reserve_operation_budget(
            cast("Any", session), _invocation(ctx), ctx, operation, attempt_number=1, turn_index=1
        )

    session.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "limit_name"),
    [("model", "max_model_calls"), ("tool", "max_tool_calls")],
)
async def test_zero_budget_tracks_progress_without_limiting_calls(operation: str, limit_name: str) -> None:
    ctx = _context(input_data={limit_name: 0})
    session = cast("Any", SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(rowcount=1)), commit=AsyncMock()))

    await operations.AgentOperationCommandHandler._reserve_operation_budget(
        cast("Any", session), _invocation(ctx), ctx, operation, attempt_number=1, turn_index=1
    )

    statement = session.exec.await_args.args[0]
    assert "agent_operation_attempt" in str(statement)
    assert "model_call_count" not in str(statement.whereclause)
    assert "tool_call_count" not in str(statement.whereclause)
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_call_budget_allows_turn_indices_above_previous_server_cap() -> None:
    ctx = _context(input_data={"max_model_calls": 0})
    session = cast("Any", SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(rowcount=1)), commit=AsyncMock()))

    await operations.AgentOperationCommandHandler._reserve_operation_budget(
        cast("Any", session), _invocation(ctx), ctx, "model", attempt_number=1, turn_index=101
    )

    statement = session.exec.await_args.args[0]
    assert 101 in statement.compile().params.values()


@pytest.mark.asyncio
async def test_rejects_duplicate_operation_attempt() -> None:
    ctx = _context(input_data={"max_model_calls": 4})
    session = SimpleNamespace(
        exec=AsyncMock(side_effect=[SimpleNamespace(rowcount=1), SimpleNamespace(rowcount=0)]),
        commit=AsyncMock(),
    )
    invocation = _invocation(ctx)

    await operations.AgentOperationCommandHandler._reserve_operation_budget(
        cast("Any", session), invocation, ctx, "model", attempt_number=1, turn_index=1
    )
    with pytest.raises(CommandResourceStateError):
        await operations.AgentOperationCommandHandler._reserve_operation_budget(
            cast("Any", session), invocation, ctx, "model", attempt_number=1, turn_index=1
        )

    assert session.exec.await_count == 2
    session.commit.assert_awaited_once()
    assert "last_model_turn_index" in str(session.exec.await_args_list[0].args[0])


@pytest.mark.asyncio
async def test_rejects_invalid_call_budget() -> None:
    ctx = _context(input_data={"max_model_calls": -1})
    session = SimpleNamespace(exec=AsyncMock(), commit=AsyncMock())

    with pytest.raises(CommandResourceStateError):
        await operations.AgentOperationCommandHandler._reserve_operation_budget(
            cast("Any", session), _invocation(ctx), ctx, "model", attempt_number=1, turn_index=1
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("payload", "invocation", "activity", "plugin", "revision_ok", "error"),
    [
        (object(), None, None, None, True, ProtocolConflict),
        ("valid", None, None, None, True, CommandResourceNotFoundError),
        ("valid", "running", "completed", None, True, CommandResourceStateError),
        ("valid", "completed", "running", None, True, CommandResourceStateError),
        ("valid", "running", "running", None, True, CommandResourceStateError),
        ("valid", "running", "running", "agentic", False, CommandResourceStateError),
    ],
)
async def test_handler_rejects_ineligible_requests(
    monkeypatch: pytest.MonkeyPatch,
    payload: object,
    invocation: object,
    activity: object,
    plugin: object,
    revision_ok: object,
    error: type[Exception],
) -> None:
    ctx = _context()
    inv = _invocation(ctx) if invocation in {"running", "completed"} else invocation
    if invocation == "completed" and inv != "completed":
        cast("Any", inv).status = InvocationStatus.COMPLETED
    act = _activity_row(status=cast("str", activity)) if activity else None
    if activity == "running" and plugin == "other-node":
        cast("Any", act).node_type = NodeType.SCRIPT_PYTHON
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    command: object = (
        _operation(
            work_item_id=work_id,
            invocation_id=cast("Any", inv).id if inv is not None else uuid4(),
        )
        if payload == "valid"
        else payload
    )
    session = _session(inv, [act] if act is not None else [])
    plugin_value = SimpleNamespace(node_type=NodeType.AGENTIC) if plugin == "agentic" else plugin
    monkeypatch.setattr(operations, "get_execution_plane_plugin", AsyncMock(return_value=plugin_value))
    monkeypatch.setattr(operations, "execution_plane_plugin_supports_revision", lambda *_: bool(revision_ok))

    with pytest.raises(error):
        await operations.AgentOperationCommandHandler().handle(
            cast("Any", None),
            cast("Any", command),
            cast("Any", SimpleNamespace(session=session)),
        )


@pytest.mark.asyncio
async def test_handler_rejects_work_item_that_does_not_match_invocation_context() -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    handler = operations.AgentOperationCommandHandler()

    with pytest.raises(CommandResourceStateError):
        await handler.handle(
            cast("Any", None),
            _operation(work_item_id=uuid4(), invocation_id=invocation.id),
            cast("Any", SimpleNamespace(session=_session(invocation, []))),
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("execution_id", "activity_id"),
    [(None, "agent-node"), ("00000000-0000-0000-0000-000000000010", None)],
)
async def test_handler_rejects_invocation_context_without_execution_or_activity(
    monkeypatch: pytest.MonkeyPatch,
    execution_id: str | None,
    activity_id: str | None,
) -> None:
    ctx = _context()
    ctx.execution_id = execution_id
    ctx.activity_id = activity_id
    invocation = _invocation(ctx)
    handler = operations.AgentOperationCommandHandler()
    monkeypatch.setattr(handler, "_matches_active_invocation", lambda *_: True)

    with pytest.raises(CommandResourceStateError):
        await handler.handle(
            cast("Any", None),
            _operation(work_item_id=uuid4(), invocation_id=invocation.id),
            cast("Any", SimpleNamespace(session=_session(invocation, []))),
        )


@pytest.mark.asyncio
async def test_handler_correlates_agent_operation_to_loop_iteration(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    ctx.activity_id = "agent-node_iter_2"
    invocation = _invocation(ctx)
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id)
    activity = _activity_row(iteration=2)
    session = _session(invocation, [activity])
    monkeypatch.setattr(
        operations,
        "get_execution_plane_plugin",
        AsyncMock(return_value=SimpleNamespace(node_type=NodeType.AGENTIC)),
    )
    monkeypatch.setattr(operations, "execution_plane_plugin_supports_revision", lambda *_: True)
    handler = operations.AgentOperationCommandHandler()
    resolve = AsyncMock(return_value={"content": "ok"})
    monkeypatch.setattr(handler, "_resolve_operation", resolve)

    await handler.handle(
        cast("Any", None),
        _operation(work_item_id=work_id, invocation_id=invocation.id),
        cast("Any", SimpleNamespace(session=session)),
    )

    assert session.exec.await_count == 1
    resolve.assert_awaited_once()


def test_matches_active_invocation_checks_stable_work_identity() -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    work_id = execution_plane_work_item_id(UUID(ctx.execution_id or ""), ctx.activity_id or "")
    handler = operations.AgentOperationCommandHandler()

    assert handler._matches_active_invocation(_operation(work_item_id=work_id, invocation_id=invocation.id), invocation)
    assert not handler._matches_active_invocation(
        _operation(work_item_id=uuid4(), invocation_id=invocation.id), invocation
    )
    assert not handler._matches_active_invocation(
        _operation(work_item_id=work_id, invocation_id=invocation.id),
        cast("Invocation", SimpleNamespace(context_data={"metadata": "invalid"})),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["agent.model.turn", "agent.mcp.call"])
async def test_resolve_operation_dispatches_and_closes_provider_client(
    monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    handler = operations.AgentOperationCommandHandler()
    ctx = _context()
    invocation = _invocation(ctx)
    orchestration = SimpleNamespace(llm=object(), _get_tools=AsyncMock(return_value=[_tool()]))
    http_client = SimpleNamespace(aclose=AsyncMock())
    executor = SimpleNamespace(_init_orchestration=AsyncMock(return_value=(orchestration, http_client)))
    monkeypatch.setattr(operations, "InvocationExecutor", lambda: executor)
    mock = AsyncMock(return_value={"content": "ok"})
    method = "_model_turn" if operation == "agent.model.turn" else "_mcp_call"
    monkeypatch.setattr(handler, method, mock)
    payload = _operation(
        work_item_id=uuid4(),
        invocation_id=invocation.id,
        operation=operation,
        payload={"turn_index": 1},
    )
    session = cast("Any", SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(rowcount=1)), commit=AsyncMock()))

    result = await handler._resolve_operation(session, invocation, ctx, payload, attempt_number=1)

    assert result == {"content": "ok"}
    mock.assert_awaited_once()
    http_client.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_resolve_operation_rejects_uninitialized_and_unknown_operation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = operations.AgentOperationCommandHandler()
    ctx = _context()
    invocation = _invocation(ctx)
    executor = SimpleNamespace(_init_orchestration=AsyncMock(return_value=None))
    monkeypatch.setattr(operations, "InvocationExecutor", lambda: executor)
    with pytest.raises(CommandResourceStateError):
        await handler._resolve_operation(
            cast("Any", SimpleNamespace()),
            invocation,
            ctx,
            _operation(work_item_id=uuid4(), invocation_id=invocation.id),
            attempt_number=1,
        )

    http_client = SimpleNamespace(aclose=AsyncMock())
    orchestration = SimpleNamespace(_get_tools=AsyncMock(return_value=[]))
    executor._init_orchestration.return_value = (orchestration, http_client)
    payload_values = _operation(work_item_id=uuid4(), invocation_id=invocation.id).model_dump()
    payload_values["operation"] = "other"
    payload = AgentOperation.model_construct(**payload_values)
    with pytest.raises(CommandResourceStateError):
        await handler._resolve_operation(
            cast("Any", SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(rowcount=1)), commit=AsyncMock())),
            invocation,
            ctx,
            payload,
            attempt_number=1,
        )
    http_client.aclose.assert_awaited_once()


def test_tool_definitions_normalizes_supported_schemas() -> None:
    schema_model = SimpleNamespace(model_json_schema=MagicMock(return_value={"type": "string"}))
    schema_tool = _tool(args_schema=schema_model)
    mapping_tool = _tool(handle="tool-2", name="search", args_schema={"type": "array"})
    default_tool = _tool(handle="tool-3", name="default", args_schema=None)

    definitions, by_id, by_name = operations.AgentOperationCommandHandler._tool_definitions(
        [schema_tool, mapping_tool, default_tool]
    )

    assert [item["input_schema"] for item in definitions] == [
        {"type": "string"},
        {"type": "array"},
        {"type": "object", "properties": {}},
    ]
    assert by_id == {"tool-1": schema_tool, "tool-2": mapping_tool, "tool-3": default_tool}
    assert by_name["lookup"] == "tool-1"
    schema_model.model_json_schema.assert_called_once_with()


def test_tool_definitions_rejects_tool_without_handle() -> None:
    with pytest.raises(CommandResourceStateError):
        operations.AgentOperationCommandHandler._tool_definitions([_tool(handle="")])


def test_tool_definitions_rejects_duplicate_tool_names() -> None:
    with pytest.raises(CommandResourceStateError):
        operations.AgentOperationCommandHandler._tool_definitions([_tool(), _tool(handle="tool-2")])


@pytest.mark.asyncio
async def test_model_turn_returns_bound_tool_call_and_normalized_usage(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    tool = _tool()
    message = AIMessage(
        content="Searching",
        tool_calls=[{"name": "lookup", "args": {"term": "AO"}, "id": "call-1", "type": "tool_call"}],
        response_metadata={"model_name": "configured-model"},
    )
    bound = SimpleNamespace(ainvoke=AsyncMock(return_value=message))
    llm = MagicMock(model_name="configured-model", bind_tools=MagicMock(return_value=bound))
    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(GenericAgent, "_build_token_usage_entry", MagicMock(return_value={"total_tokens": 9}))
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())

    result = await operations.AgentOperationCommandHandler._model_turn(
        cast("ChatOpenAI", llm),
        [tool],
        ctx,
        invocation,
        {"turn_index": 1, "messages": [{"role": "user", "content": "Find AO"}], "tools": [{"handle": "tool-1"}]},
    )

    assert result["content"] == "Searching"
    assert result["tool_calls"] == [
        {"tool_call_id": "call-1", "handle": "tool-1", "name": "lookup", "arguments": {"term": "AO"}}
    ]
    assert result["usage"] == {"total_tokens": 9}
    bound.ainvoke.assert_awaited_once()
    assert llm.bind_tools.call_args.args[0] == [tool]


@pytest.mark.asyncio
async def test_model_turn_without_selected_tools_does_not_bind_empty_list(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    llm = MagicMock(
        model_name="configured-model",
        bind_tools=MagicMock(),
        ainvoke=AsyncMock(return_value=AIMessage(content="No tools are needed.")),
    )
    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())

    result = await operations.AgentOperationCommandHandler._model_turn(
        cast("ChatOpenAI", llm),
        [_tool()],
        ctx,
        invocation,
        {"turn_index": 1, "messages": [{"role": "user", "content": "Answer without tools"}], "tools": []},
    )

    assert result["content"] == "No tools are needed."
    llm.ainvoke.assert_awaited_once()
    llm.bind_tools.assert_not_called()


@pytest.mark.asyncio
async def test_model_turn_rejects_oversized_assistant_content(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    long_answer = "x" * 10_001
    llm = MagicMock(ainvoke=AsyncMock(return_value=AIMessage(content=long_answer)))
    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())

    with pytest.raises(CommandResourceStateError):
        await operations.AgentOperationCommandHandler._model_turn(
            cast("ChatOpenAI", llm),
            [],
            ctx,
            invocation,
            {"turn_index": 1, "messages": [{"role": "user", "content": "Return a long answer"}]},
        )


@pytest.mark.asyncio
async def test_model_turn_preserves_large_structured_callback_output(monkeypatch: pytest.MonkeyPatch) -> None:
    schema = {"type": "object", "properties": {"answer": {"type": "string"}}}
    ctx = _context(response_schema=schema)
    invocation = _invocation(ctx)
    structured = SimpleNamespace(
        ainvoke=AsyncMock(return_value={"raw": AIMessage(content="{}"), "parsed": {"answer": "x" * 10_001}})
    )
    llm = MagicMock(with_structured_output=MagicMock(return_value=structured))
    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())

    result = await operations.AgentOperationCommandHandler._model_turn(
        cast("ChatOpenAI", llm),
        [],
        ctx,
        invocation,
        {"turn_index": 1, "mode": "structured_direct", "messages": [{"role": "user", "content": "answer"}]},
    )
    assert len(result["parsed_output"]["answer"]) == 10_001


@pytest.mark.asyncio
async def test_model_turn_handles_structured_success_and_parse_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    schema = {"type": "object", "properties": {"answer": {"type": "string"}}}
    ctx = _context(response_schema=schema)
    invocation = _invocation(ctx)
    raw = AIMessage(content='{"answer":"yes"}')
    structured = SimpleNamespace(ainvoke=AsyncMock(return_value={"raw": raw, "parsed": {"answer": "yes"}}))
    llm = MagicMock(model_name="test-model", with_structured_output=MagicMock(return_value=structured))
    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    payload = {"turn_index": 2, "mode": "structured_direct", "messages": [{"role": "user", "content": "answer"}]}

    result = await operations.AgentOperationCommandHandler._model_turn(
        cast("ChatOpenAI", llm), [], ctx, invocation, payload
    )

    assert result["parsed_output"] == {"answer": "yes"}
    assert result["structured_output_metadata"] == {"fallback_strategy_used": "native"}
    first_message = structured.ainvoke.call_args.args[0][0]
    assert isinstance(first_message, SystemMessage)

    async def fail_call(_metrics: object, _call: object, **_kwargs: object) -> object:
        raise RuntimeError

    monkeypatch.setattr(operations, "record_llm_call", fail_call)
    result = await operations.AgentOperationCommandHandler._model_turn(
        cast("ChatOpenAI", llm),
        [],
        ctx,
        invocation,
        {"turn_index": 3, "mode": "structured_extract", "messages": [{"role": "user", "content": "answer"}]},
    )
    assert result == {
        "content": "",
        "parsed_output": None,
        "structured_output_metadata": {"fallback_strategy_used": "none"},
        "usage": None,
        "available_tools": 0,
    }


@pytest.mark.asyncio
async def test_model_turn_validates_payload_and_accepts_many_tool_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _context()
    invocation = _invocation(ctx)
    handler = operations.AgentOperationCommandHandler()
    for payload in (
        {"turn_index": True, "messages": [{"role": "user"}]},
        {"turn_index": 0, "messages": [{"role": "user"}]},
        {"turn_index": 1, "mode": "invalid", "messages": [{"role": "user"}]},
        {"turn_index": 1, "messages": []},
        {"turn_index": 1, "messages": [{"role": "user"}], "tools": [None]},
        {"turn_index": 1, "mode": "structured_direct", "messages": [{"role": "user"}]},
    ):
        with pytest.raises(CommandResourceStateError):
            await handler._model_turn(cast("ChatOpenAI", MagicMock()), [], ctx, invocation, payload)

    monkeypatch.setattr(operations, "annotate_tools_with_relevance", lambda _prompt, selected: selected)
    monkeypatch.setattr(operations, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(operations, "record_llm_call", _run_recorded_call)
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    llm = MagicMock(
        model_name="test",
        ainvoke=AsyncMock(return_value=AIMessage(content="  ")),
        bind_tools=MagicMock(return_value=SimpleNamespace(ainvoke=AsyncMock(return_value=AIMessage(content="  ")))),
    )
    with pytest.raises(CommandResourceStateError):
        await handler._model_turn(
            cast("ChatOpenAI", llm), [], ctx, invocation, {"turn_index": 1, "messages": [{"role": "user"}]}
        )

    many_tool_calls = AIMessage(
        content="",
        tool_calls=[{"name": "lookup", "args": {}, "id": str(i), "type": "tool_call"} for i in range(33)],
    )
    llm.bind_tools.return_value.ainvoke.return_value = many_tool_calls
    result = await handler._model_turn(
        cast("ChatOpenAI", llm),
        [_tool()],
        ctx,
        invocation,
        {
            "turn_index": 12,
            "messages": [{"role": "user", "content": "question"}] * 257,
            "tools": [{"handle": "tool-1"}],
        },
    )
    assert len(result["tool_calls"]) == 33


def test_messages_converts_supported_roles_and_rejects_malformed_messages() -> None:
    messages = operations.AgentOperationCommandHandler._messages(
        [
            {"role": "system", "content": {"task": "answer"}},
            {"role": "user", "content": ["one", {"type": "text", "text": "two"}]},
            {"role": "assistant", "content": "thinking", "tool_calls": []},
            {"role": "tool", "content": "done", "tool_call_id": "call-1", "name": "lookup", "is_error": True},
        ]
    )
    assert [type(item) for item in messages] == [SystemMessage, HumanMessage, AIMessage, ToolMessage]
    assert messages[0].content == '{"task": "answer"}'
    assert messages[-1].status == "error"

    for invalid in (
        ["not-a-message"],
        [{"content": "no role"}],
        [{"role": "user", "content": 1}],
        [{"role": "other"}],
        [{"role": "tool", "content": "x"}],
    ):
        with pytest.raises(CommandResourceStateError):
            operations.AgentOperationCommandHandler._messages(cast("Any", invalid))


@pytest.mark.asyncio
async def test_mcp_call_runs_selected_tool_and_preserves_result_text() -> None:
    handler = operations.AgentOperationCommandHandler()
    ctx = _context()
    invocation = _invocation(ctx)
    tool = _tool()
    tool_node = SimpleNamespace(
        ainvoke=AsyncMock(
            return_value={
                "messages": [ToolMessage(content="x" * 10_500, tool_call_id="call-1", name="lookup", status="error")]
            }
        )
    )
    orchestration = SimpleNamespace(_create_tool_node=MagicMock(return_value=tool_node))

    result = await handler._mcp_call(
        cast("OrchestrationService", orchestration),
        [tool],
        invocation,
        ctx,
        {"handle": "tool-1", "arguments": {"term": "AO"}, "tool_call_id": "call-1", "turn_index": 1},
    )

    assert len(result["content"]) == 10_500
    assert result["is_error"] is True
    orchestration._create_tool_node.assert_called_once_with(
        [tool],
        invocation.session_id,
        invocation.id,
        execution_id=UUID(ctx.execution_id or ""),
        request_id=UUID(ctx.metadata.request_id if ctx.metadata else ""),
        activity_id=ctx.activity_id,
        activity_name=ctx.activity_name,
    )


@pytest.mark.asyncio
async def test_mcp_call_enforces_serialized_argument_size_boundary() -> None:
    handler = operations.AgentOperationCommandHandler()
    ctx = _context()
    invocation = _invocation(ctx)

    async def call_with_arguments(arguments: dict[str, object]) -> object:
        tool_node = SimpleNamespace(
            ainvoke=AsyncMock(
                return_value={"messages": [ToolMessage(content="done", tool_call_id="call-1", name="lookup")]}
            )
        )
        orchestration = SimpleNamespace(_create_tool_node=MagicMock(return_value=tool_node))
        return await handler._mcp_call(
            cast("OrchestrationService", orchestration),
            [_tool()],
            invocation,
            ctx,
            {"handle": "tool-1", "arguments": arguments, "tool_call_id": "call-1", "turn_index": 1},
        )

    exact_boundary: dict[str, object] = {"x": "a" * (operations._MAX_TOOL_ARGUMENTS_BYTES - 8)}
    result = await call_with_arguments(exact_boundary)
    assert isinstance(result, dict)
    assert result["content"] == "done"

    oversized: dict[str, object] = {"x": "a" * (operations._MAX_TOOL_ARGUMENTS_BYTES - 7)}
    with pytest.raises(CommandResourceStateError):
        await call_with_arguments(oversized)


@pytest.mark.asyncio
async def test_mcp_call_validates_handles_and_tool_result() -> None:
    handler = operations.AgentOperationCommandHandler()
    ctx = _context()
    invocation = _invocation(ctx)
    orchestration = SimpleNamespace(
        _create_tool_node=MagicMock(
            return_value=SimpleNamespace(
                ainvoke=AsyncMock(
                    return_value={"messages": [ToolMessage(content="done", tool_call_id="call-1", name="lookup")]}
                )
            )
        )
    )
    good = {"handle": "tool-1", "arguments": {}, "tool_call_id": "call-1", "turn_index": 12}
    for invalid in (
        {},
        {**good, "turn_index": True},
        {**good, "turn_index": 0},
        {**good, "handle": "missing"},
        {**good, "tool_call_id": ""},
    ):
        with pytest.raises(CommandResourceStateError):
            await handler._mcp_call(cast("OrchestrationService", orchestration), [_tool()], invocation, ctx, invalid)
    result = await handler._mcp_call(cast("OrchestrationService", orchestration), [_tool()], invocation, ctx, good)
    assert result["content"] == "done"


async def _run_recorded_call(
    _metrics: object,
    call: Callable[[], Awaitable[object]],
    **_kwargs: object,
) -> object:
    return await call()
