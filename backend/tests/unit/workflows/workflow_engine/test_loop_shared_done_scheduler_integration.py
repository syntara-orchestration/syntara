"""Scheduler integration: shared Done + in-loop approval reject then approve.

Exercises the public completion boundary (_process_completed_task →
_schedule_successors) on the E2E workflow graph without Temporal.
"""

from __future__ import annotations

import asyncio
from collections.abc import Generator  # noqa: TC003
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
from syntara.workflow_core.models import ActivityTerminalStatus, DoWhileLoopState
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from tests.unit.workflows.workflow_engine.test_dynamic_workflow_supplementary import _make_workflow


def _shared_done_approval_loop_graph() -> WorkflowGraph:
    """Same topology as tests/e2e/approvals/test_approval_in_loop_reject_then_approve.py."""
    return WorkflowGraph.from_dict(
        {
            "name": "shared-done-scheduler-integration",
            "schema_version": "2.1.0",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "loop",
                    "type": "loop",
                    "parameters": {
                        "type": "do_while",
                        "condition": '${a1.decision} != "approved"',
                        "max_iterations": 5,
                    },
                },
                {"id": "a1", "type": "approval", "parameters": {}},
                {"id": "approved_body", "type": "wait", "parameters": {"duration": 1}},
                {"id": "after_loop", "type": "wait", "parameters": {"duration": 1}},
            ],
            "edges": [
                {"from": "trigger", "to": "loop"},
                {"from": "loop", "to": "a1", "from_port": "iterate"},
                {"from": "loop", "to": "after_loop", "from_port": "complete"},
                {"from": "a1", "to": "after_loop", "from_port": "approved"},
                {"from": "a1", "to": "approved_body", "from_port": "approved"},
                {"from": "approved_body", "to": "loop", "to_port": "iterate"},
            ],
        }
    )


def _clear_pending(pending: dict[str, asyncio.Task[Any]]) -> None:
    for task in pending.values():
        task.cancel()
    pending.clear()


async def _complete_via_task(
    wf: OrchestratorWorkflow,
    node: ActivityNode,
    activity_result: dict[str, Any],
    graph: WorkflowGraph,
    pending: dict[str, asyncio.Task[Any]],
) -> None:
    """Complete a node through the same task boundary used by live execution."""
    _clear_pending(pending)

    async def _run() -> dict[str, Any]:
        return wf._process_supplied_result(node, activity_result)

    task = asyncio.create_task(_run())
    pending[node.id] = task
    await wf._process_completed_task(task, pending, graph)


def _loop_activity_payload(*, current_index: int, condition_result: bool | None) -> dict[str, Any]:
    """Mirror backend loop activity semantics for do_while."""
    if current_index == 0 or condition_result is True:
        next_port = "iterate"
        next_index = current_index + 1
    else:
        next_port = "complete"
        next_index = current_index
    return {
        "output": {"iteration_count": current_index, "status": ActivityTerminalStatus.COMPLETED},
        "control": {
            "next_port": next_port,
            "next_index": next_index,
            "current_index": current_index,
        },
    }


async def _complete_loop_iteration(
    wf: OrchestratorWorkflow,
    graph: WorkflowGraph,
    pending: dict[str, asyncio.Task[Any]],
    *,
    current_index: int,
    condition_result: bool | None,
) -> dict[str, Any]:
    """Publish one loop transition through the live completion boundary."""
    loop_node = graph.get_node("loop")
    if "loop" not in wf.loop_state:
        wf.loop_state["loop"] = DoWhileLoopState(
            condition=loop_node.parameters.get("condition"),
            max_iterations=loop_node.parameters.get("max_iterations"),
        )
    state = wf.loop_state["loop"]
    assert isinstance(state, DoWhileLoopState)
    state.current_index = current_index

    payload = _loop_activity_payload(current_index=current_index, condition_result=condition_result)
    await _complete_via_task(wf, loop_node, payload, graph, pending)
    state.current_index = payload["control"]["next_index"]
    return payload


@pytest.fixture(autouse=True)
def _mock_temporal_workflow() -> Generator[MagicMock]:
    """Mock the Temporal workflow module to avoid 'Not in workflow event loop' errors."""
    mock_logger = MagicMock()
    with patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf:
        mock_wf.logger = mock_logger
        mock_wf.info.return_value = MagicMock(workflow_id="test-wf-id")
        yield mock_wf


@pytest.mark.asyncio
async def test_shared_done_reject_then_approve_through_completion_boundary() -> None:
    """Reject once, approve on the next iteration, then run Done and approved body."""
    graph = _shared_done_approval_loop_graph()
    wf = _make_workflow()
    pending: dict[str, asyncio.Task[Any]] = {}

    async def _block_execute(self: OrchestratorWorkflow, node: ActivityNode, graph: WorkflowGraph) -> dict[str, Any]:
        await asyncio.Future()
        return {}

    with patch.object(OrchestratorWorkflow, "_execute_node", _block_execute):
        await _complete_via_task(
            wf,
            graph.get_node("trigger"),
            {"output": {"status": ActivityTerminalStatus.COMPLETED}},
            graph,
            pending,
        )

        await _complete_loop_iteration(wf, graph, pending, current_index=0, condition_result=None)

        await _complete_via_task(
            wf,
            graph.get_node("a1"),
            {
                "output": {
                    "status": ActivityTerminalStatus.COMPLETED,
                    "decision": "rejected",
                },
                "control": {"next_port": "rejected"},
            },
            graph,
            pending,
        )
        assert "approved_body" not in wf.skipped_nodes

        await _complete_loop_iteration(wf, graph, pending, current_index=1, condition_result=True)

        await _complete_via_task(
            wf,
            graph.get_node("a1"),
            {
                "output": {
                    "status": ActivityTerminalStatus.COMPLETED,
                    "decision": "approved",
                },
                "control": {"next_port": "approved"},
            },
            graph,
            pending,
        )
        assert "after_loop" not in wf.skipped_nodes

        await _complete_via_task(
            wf,
            graph.get_node("approved_body"),
            {"output": {"status": ActivityTerminalStatus.COMPLETED}},
            graph,
            pending,
        )

        control = await _complete_loop_iteration(wf, graph, pending, current_index=2, condition_result=False)
        assert control["control"]["next_port"] == "complete"
        assert wf.resolver.has_namespace("approved_body")

        await _complete_via_task(
            wf,
            graph.get_node("after_loop"),
            {"output": {"status": ActivityTerminalStatus.COMPLETED}},
            graph,
            pending,
        )

    assert "after_loop" not in wf.skipped_nodes
    assert wf.resolver.has_namespace("after_loop")
    assert wf.resolver.has_namespace("approved_body")
    assert "loop" not in wf.skipped_nodes
