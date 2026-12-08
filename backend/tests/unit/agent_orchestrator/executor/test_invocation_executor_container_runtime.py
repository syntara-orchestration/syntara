"""Tests for selecting the container runtime on workflow agent invocations."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from syntara.agent_orchestrator.executor import invocation_executor as executor_module
from syntara.agent_orchestrator.executor.invocation_executor import InvocationExecutor
from syntara.agent_orchestrator.models.context_data import InvocationContextData, InvocationMetadata
from syntara.audit.dispatcher import AuditEventDispatcher

if TYPE_CHECKING:
    from syntara.agent_orchestrator.services.orchestration_service import OrchestrationService


@pytest.mark.asyncio
async def test_execute_orchestration_uses_container_runtime_for_workflow_agent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    invocation = SimpleNamespace(id=uuid4(), session_id="session-1", prompt="do work")
    ctx = InvocationContextData(
        execution_id=str(uuid4()),
        activity_id="agent-node",
        activity_name="Agent",
        timeout_seconds=0,
        metadata=InvocationMetadata.model_validate({"response_schema": {"type": "object"}}),
    )
    result: dict[str, Any] = {"response_metadata": {"model": "test-model"}, "agent_trace": {"steps": []}}
    orchestration = SimpleNamespace(execute=AsyncMock())
    runtime_call = AsyncMock(return_value=result)
    monkeypatch.setattr(executor_module, "get_settings", lambda: SimpleNamespace(agent_runtime_enabled=True))
    monkeypatch.setattr(executor_module, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    gate = MagicMock(return_value=True)
    monkeypatch.setattr("syntara.agent_orchestrator.executor.container_runtime.container_runtime_enabled", gate)
    monkeypatch.setattr("syntara.agent_orchestrator.executor.container_runtime.execute_container_agent", runtime_call)
    executor = InvocationExecutor()
    monkeypatch.setattr(executor, "_update_invocation_status", AsyncMock(return_value=True))
    monkeypatch.setattr(executor, "_complete_invocation_if_not_cancelled", AsyncMock(return_value=True))
    monkeypatch.setattr(executor, "_update_token_usage", AsyncMock())
    monkeypatch.setattr(executor, "_record_invocation_metrics", MagicMock())

    await executor._execute_orchestration(
        cast("Any", invocation), cast("OrchestrationService", orchestration), ctx, cast("Any", None)
    )

    runtime_call.assert_awaited_once_with(invocation, orchestration, ctx, None, {"type": "object"})
    gate.assert_called_once_with(ctx)
    orchestration.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_execute_orchestration_keeps_non_workflow_invocations_in_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    invocation = SimpleNamespace(id=uuid4(), session_id="session-1", prompt="do work")
    ctx = InvocationContextData()
    result: dict[str, Any] = {"response_metadata": {"model": "test-model"}, "agent_trace": {"steps": []}}
    orchestration = SimpleNamespace(execute=AsyncMock(return_value=result))
    monkeypatch.setattr(executor_module, "get_settings", lambda: SimpleNamespace(agent_runtime_enabled=True))
    monkeypatch.setattr(executor_module, "get_metrics_recorder", MagicMock(return_value=object()))
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())
    monkeypatch.setattr(
        "syntara.agent_orchestrator.executor.container_runtime.container_runtime_enabled", lambda _ctx: False
    )
    executor = InvocationExecutor()
    monkeypatch.setattr(executor, "_update_invocation_status", AsyncMock(return_value=True))
    monkeypatch.setattr(executor, "_complete_invocation_if_not_cancelled", AsyncMock(return_value=True))
    monkeypatch.setattr(executor, "_update_token_usage", AsyncMock())
    monkeypatch.setattr(executor, "_record_invocation_metrics", MagicMock())

    await executor._execute_orchestration(
        cast("Any", invocation), cast("OrchestrationService", orchestration), ctx, cast("Any", None)
    )

    orchestration.execute.assert_awaited_once()
