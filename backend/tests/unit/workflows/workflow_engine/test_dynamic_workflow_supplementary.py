"""Supplementary workflow tests, including echoed-credential leaks into agent prompts.

Covers gaps not addressed by the DEV tests:
- _is_unreachable: transitive unreachability detection
- activity_signal: signal storage for async callbacks
- _execute_executor_node: unknown executor type fallback
- _mark_downstream_as_skipped: already-completed successor not re-skipped
- _mark_remaining_unreachable_nodes: final pass catches un-executed nodes
- _loop_body_complete: empty body and nested-loop-still-iterating edge cases
- _clear_loop_body: non-dict results, multiple-iteration accumulation
- get_skipped_nodes: includes failed-downstream nodes
- per-node timeout: settings.timeout overrides the per-type catalog default
"""

import asyncio
from collections.abc import Generator
from datetime import timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from temporalio.exceptions import ApplicationError

from syntara.core.exceptions import SafeValueError
from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.models import (
    ActivityName,
    DoWhileLoopState,
    ForEachLoopState,
    NodeSettingsNoRetry,
    NodeType,
)
from syntara.workflow_core.utils.credential_scrubber import REDACTED
from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
from syntara.workflow_runtime.engines.temporal.constants import INTERNAL_ACTIVITY_HEARTBEAT_TIMEOUT_SECONDS
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import (
    AGENT_PROMPT_CREDENTIAL_SCRUB_PATCH,
    ALLOWED_TRIGGER_TYPES,
    LOOP_WAIT_COMPLETION_ACTIVITY_ID_PATCH,
    OrchestratorWorkflow,
)
from syntara.workflow_runtime.engines.temporal.node_settings_resolver import get_default_timeout
from tests.unit.workflows.workflow_engine.conftest import init_workflow_runtime, run_schedule_successors


@pytest.fixture(autouse=True)
def _mock_temporal_workflow() -> Generator[MagicMock]:
    """Mock the Temporal workflow module to avoid 'Not in workflow event loop' errors."""
    mock_logger = MagicMock()
    with patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf:
        mock_wf.logger = mock_logger
        mock_wf.info.return_value = MagicMock(workflow_id="test-wf-id")
        mock_wf.execute_activity = AsyncMock(return_value={"output": {}})
        yield mock_wf


def _make_workflow(
    skipped_nodes: set[str] | None = None,
    failed_nodes: dict[str, str] | None = None,
    resolver: NamespaceResolver | None = None,
) -> OrchestratorWorkflow:
    """Create an OrchestratorWorkflow with initialized state, bypassing __init__."""
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.skipped_nodes = skipped_nodes if skipped_nodes is not None else set()
    wf.failed_nodes = failed_nodes if failed_nodes is not None else {}
    wf.resolver = resolver if resolver is not None else NamespaceResolver()
    wf.node_inputs = {}
    wf.node_control_data = {}
    wf.loop_state = {}
    wf.loop_body_map = {}
    wf.loop_iteration_results = {}
    wf._timeout_tasks = {}
    wf._timed_out_converge_nodes = set()
    wf._detached_nodes = set()
    wf._active_ep_nodes = set()
    wf._converge_branch_nodes = {}
    wf._cof_failed_nodes = set()
    init_workflow_runtime(wf)
    wf.execution_id = "test-execution-id"
    wf._project_id = ""
    wf._created_by_user_id = ""
    wf.request_id = None
    wf.pre_resolved_outputs = {}
    wf.stop_after_nodes = set()
    return wf


def test_initialize_state_initializes_retry_source_timestamps() -> None:
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)

    wf._initialize_state(
        execution_id="execution-1",
        workflow_metadata={"retry": {"retry_from_execution_id": "source-execution"}},
    )

    assert wf.retry_context == {"retry_from_execution_id": "source-execution"}
    assert wf._retry_source_timestamps == {}


def _build_diamond_graph() -> WorkflowGraph:
    """Build: trigger -> A + B -> C (diamond, C has two predecessors)."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
    backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
    backend.add_node("node_c", {"id": "node_c", "type": "script_python", "parameters": {}})
    backend.add_edge("trigger", "node_a", None)
    backend.add_edge("trigger", "node_b", None)
    backend.add_edge("node_a", "node_c", None)
    backend.add_edge("node_b", "node_c", None)
    return WorkflowGraph(backend)


def _build_chain_graph(node_a_outputs: dict[str, str] | None = None) -> WorkflowGraph:
    """Build: trigger -> A -> B -> C (three-node chain)."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node(
        "node_a",
        {"id": "node_a", "type": "script_python", "parameters": {}, "outputs": node_a_outputs},
    )
    backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
    backend.add_node("node_c", {"id": "node_c", "type": "script_python", "parameters": {}})
    backend.add_edge("trigger", "node_a", None)
    backend.add_edge("node_a", "node_b", None)
    backend.add_edge("node_b", "node_c", None)
    return WorkflowGraph(backend)


class TestIsUnreachable:
    """Test transitive unreachability detection."""

    def test_trigger_node_is_always_reachable(self) -> None:
        """Root nodes (no predecessors) are never unreachable."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        graph = WorkflowGraph(backend)
        wf = _make_workflow()

        assert wf._is_unreachable("trigger", graph) is False

    def test_node_with_completed_predecessor_is_reachable(self) -> None:
        """A node whose predecessor completed is reachable."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.resolver.set_namespace("trigger", {"done": True})

        assert wf._is_unreachable("node_a", graph) is False

    def test_node_with_all_predecessors_skipped_is_unreachable(self) -> None:
        """A node is unreachable when all predecessors are skipped."""
        graph = _build_diamond_graph()
        wf = _make_workflow(skipped_nodes={"node_a", "node_b"})

        assert wf._is_unreachable("node_c", graph) is True

    def test_node_with_one_predecessor_skipped_one_completed_is_reachable(self) -> None:
        """A node is reachable if any predecessor completed."""
        graph = _build_diamond_graph()
        wf = _make_workflow(skipped_nodes={"node_a"})
        wf.resolver.set_namespace("node_b", {"result": "ok"})

        assert wf._is_unreachable("node_c", graph) is False

    def test_transitive_unreachability_through_chain(self) -> None:
        """A node is unreachable if its predecessor is transitively unreachable."""
        graph = _build_chain_graph()
        wf = _make_workflow(skipped_nodes={"node_a"})

        assert wf._is_unreachable("node_b", graph) is True
        assert wf._is_unreachable("node_c", graph) is True

    def test_already_skipped_node_is_unreachable(self) -> None:
        """Nodes already in skipped_nodes return True."""
        graph = _build_chain_graph()
        wf = _make_workflow(skipped_nodes={"node_b"})

        assert wf._is_unreachable("node_b", graph) is True

    def test_failed_node_is_unreachable(self) -> None:
        """Nodes in failed_nodes return True."""
        graph = _build_chain_graph()
        wf = _make_workflow(failed_nodes={"node_a": "Error"})

        assert wf._is_unreachable("node_a", graph) is True

    def test_node_with_failed_predecessor_is_unreachable(self) -> None:
        """A node whose only predecessor failed is unreachable.

        node_a has a namespace but IS in failed_nodes, so it doesn't
        count as completed successfully.
        """
        graph = _build_chain_graph()
        wf = _make_workflow(failed_nodes={"node_a": "Error"})
        wf.resolver.set_namespace("node_a", {"status": "failed", "error": "Error"})

        assert wf._is_unreachable("node_b", graph) is True


class TestExecuteExecutorNodeUnknownType:
    """Test handling of unknown node types."""

    @pytest.mark.asyncio
    async def test_unknown_executor_type_raises_config_error(self) -> None:
        """An unknown executor type must fail instead of becoming a successful skip."""
        wf = _make_workflow()
        node = ActivityNode("bad_node", "totally_unknown", {})

        with pytest.raises(ApplicationError) as exc_info:
            await wf._execute_executor_node(
                node=node,
                node_type="totally_unknown",
                resolved_parameters={"some": "parameters"},
                outputs=None,
                timeout_seconds=30,
            )

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert "Unknown executor type" in exc_info.value.message


class TestExecuteWaitNode:
    """Loop waits must complete the right Temporal activity for each history version."""

    @pytest.mark.parametrize(
        ("loop_body_map", "node_control_data", "temporal_activity_id", "completion_mode"),
        [
            ({"wait_node": "loop_node"}, {"loop_node": {"current_index": 0}}, "wait_node_iter_0", "new"),
            ({"wait_node": "loop_node"}, {"loop_node": {"current_index": 1}}, "wait_node_iter_1", "new"),
            (
                {"wait_node": "inner_loop", "inner_loop": "outer_loop"},
                {"outer_loop": {"current_index": 2}, "inner_loop": {"current_index": 1}},
                "wait_node_iter_2_iter_1",
                "new",
            ),
            ({"wait_node": "loop_node"}, {"loop_node": {"current_index": 0}}, "wait_node_iter_0", "legacy"),
            ({"wait_node": "loop_node"}, {"loop_node": {"current_index": 1}}, "wait_node_iter_1", "legacy"),
            (
                {"wait_node": "inner_loop", "inner_loop": "outer_loop"},
                {"outer_loop": {"current_index": 2}, "inner_loop": {"current_index": 1}},
                "wait_node_iter_2_iter_1",
                "legacy",
            ),
        ],
    )
    @pytest.mark.asyncio
    async def test_completes_wait_using_iteration_activity_id(
        self,
        request: pytest.FixtureRequest,
        loop_body_map: dict[str, str],
        node_control_data: dict[str, dict[str, int]],
        temporal_activity_id: str,
        completion_mode: str,
    ) -> None:
        mock_temporal_workflow = request.getfixturevalue("_mock_temporal_workflow")
        wf = _make_workflow()
        wf.loop_body_map = loop_body_map
        wf.node_control_data = node_control_data
        workflow_result = {"output": {"status": "completed"}}
        wait_handle = asyncio.get_running_loop().create_future()
        wait_handle.set_result(workflow_result)
        mock_temporal_workflow.start_activity.return_value = wait_handle
        mock_temporal_workflow.sleep = AsyncMock()
        mock_temporal_workflow.execute_local_activity = AsyncMock()
        mock_temporal_workflow.info.return_value = MagicMock(workflow_id="test-wf-id", run_id="test-run-id")
        mock_temporal_workflow.patched.return_value = completion_mode == "new"

        result = await wf._execute_wait_node("wait_node", {"duration": 1}, None)

        mock_temporal_workflow.start_activity.assert_called_once()
        assert mock_temporal_workflow.start_activity.call_args.kwargs["activity_id"] == temporal_activity_id
        mock_temporal_workflow.patched.assert_called_once_with(LOOP_WAIT_COMPLETION_ACTIVITY_ID_PATCH)
        expected_completions = (
            [(temporal_activity_id, f"__internal__complete_wait_{temporal_activity_id}")]
            if completion_mode == "new"
            else [
                ("wait_node", "__internal__complete_wait_wait_node"),
                (temporal_activity_id, f"__internal__recover_wait_{temporal_activity_id}"),
            ]
        )
        assert [
            (call.kwargs["args"], call.kwargs["activity_id"])
            for call in mock_temporal_workflow.execute_local_activity.await_args_list
        ] == [
            (["test-wf-id", "test-run-id", completion_target], local_activity_id)
            for completion_target, local_activity_id in expected_completions
        ]
        assert result == workflow_result


class TestExecuteExecutorNodeHeartbeatTimeout:
    """Internal activities must be scheduled with a heartbeat_timeout.

    Temporal delivers activity cancellation only through heartbeats, and only when
    the schedule carries a heartbeat_timeout -- without one the beats are dropped
    and cancelling the workflow leaves the agent run executing until
    start_to_close_timeout. Ref: AAP-88614.
    """

    @staticmethod
    async def _schedule(node_type: str) -> dict[str, Any]:
        wf = _make_workflow()
        node = ActivityNode("n1", node_type, {})
        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
                new=AsyncMock(return_value={"output": {}}),
            ) as mock_exec,
            patch(
                "syntara.workflow_runtime.engines.temporal.dynamic_workflow.resolve_retry_policy",
                return_value=None,
            ),
        ):
            await wf._execute_executor_node(
                node=node,
                node_type=node_type,
                resolved_parameters={},
                outputs=None,
                timeout_seconds=3600,
            )
        assert mock_exec.await_args is not None, "the activity should have been scheduled"
        return dict(mock_exec.await_args.kwargs)

    @pytest.mark.asyncio
    async def test_internal_activity_gets_a_heartbeat_timeout(self) -> None:
        """Without this the heartbeat loop is inert and a cancel never reaches the agent."""
        kwargs = await self._schedule(NodeType.INTERNAL_ACTIVITY)
        assert kwargs["heartbeat_timeout"] == timedelta(seconds=INTERNAL_ACTIVITY_HEARTBEAT_TIMEOUT_SECONDS)

    @pytest.mark.asyncio
    async def test_non_heartbeating_executors_get_no_heartbeat_timeout(self) -> None:
        """The other executor activities never beat; a timeout would fail them spuriously."""
        for node_type in (NodeType.HTTP_REQUEST, NodeType.SCRIPT_PYTHON, NodeType.AGENTIC):
            kwargs = await self._schedule(node_type)
            assert kwargs["heartbeat_timeout"] is None, f"{node_type} must not get a heartbeat timeout"


class TestMarkDownstreamEdgeCases:
    """Additional edge cases for downstream skipping."""

    def test_already_completed_successor_not_marked_skipped(self) -> None:
        """A successor that already has output should not be re-marked as skipped."""
        graph = _build_chain_graph()
        wf = _make_workflow(skipped_nodes={"node_a"})
        wf.resolver.set_namespace("node_b", {"result": "done"})

        wf._mark_downstream_as_skipped("node_a", graph)

        assert "node_b" not in wf.skipped_nodes

    def test_already_skipped_successor_not_re_processed(self) -> None:
        """A successor already in skipped_nodes should not be processed again."""
        graph = _build_chain_graph()
        wf = _make_workflow(skipped_nodes={"node_a", "node_b"})

        wf._mark_downstream_as_skipped("node_a", graph)

        assert "node_b" in wf.skipped_nodes

    def test_diamond_skip_only_when_all_predecessors_skipped(self) -> None:
        """In a diamond, a node is only skipped if ALL predecessors are skipped/failed."""
        graph = _build_diamond_graph()
        wf = _make_workflow(skipped_nodes={"node_a"})

        wf._mark_downstream_as_skipped("node_a", graph)

        assert "node_c" not in wf.skipped_nodes

    def test_diamond_skip_when_all_predecessors_failed_or_skipped(self) -> None:
        """In a diamond, node is skipped when preds are a mix of skipped and failed."""
        graph = _build_diamond_graph()
        wf = _make_workflow(skipped_nodes={"node_a"}, failed_nodes={"node_b": "Error"})

        wf._mark_downstream_as_skipped("node_a", graph)

        assert "node_c" in wf.skipped_nodes


class TestMarkRemainingUnreachableNodes:
    """Test the final-pass cleanup of unreachable nodes."""

    def test_unexecuted_nodes_marked_skipped_in_final_pass(self) -> None:
        """Nodes that never executed should be marked as skipped."""
        graph = _build_chain_graph()
        wf = _make_workflow()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("node_a", {"result": "ok"})

        wf._mark_remaining_unreachable_nodes(graph)

        assert "node_b" in wf.skipped_nodes
        assert "node_c" in wf.skipped_nodes

    def test_already_completed_nodes_not_marked_skipped(self) -> None:
        """Already-executed nodes should not be marked skipped."""
        graph = _build_chain_graph()
        wf = _make_workflow()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("node_a", {"result": "ok"})
        wf.resolver.set_namespace("node_b", {"result": "ok"})
        wf.resolver.set_namespace("node_c", {"result": "ok"})

        wf._mark_remaining_unreachable_nodes(graph)

        assert "node_a" not in wf.skipped_nodes
        assert "node_b" not in wf.skipped_nodes
        assert "node_c" not in wf.skipped_nodes

    def test_trigger_not_marked_skipped(self) -> None:
        """Trigger nodes (manual_trigger type) are excluded from the final pass."""
        graph = _build_chain_graph()
        wf = _make_workflow()

        wf._mark_remaining_unreachable_nodes(graph)

        assert "trigger" not in wf.skipped_nodes
        assert "node_a" in wf.skipped_nodes

    @pytest.mark.parametrize(
        "trigger_type",
        ["webhook_trigger", "scheduled_trigger", "eda_trigger", "form_trigger"],
    )
    def test_non_manual_trigger_types_not_marked_skipped(self, trigger_type: str) -> None:
        """Non-manual trigger types are excluded from the final skip pass."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": trigger_type, "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        backend.add_edge("node_a", "node_b", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("node_a", {"result": "ok"})
        wf.resolver.set_namespace("node_b", {"result": "ok"})

        wf._mark_remaining_unreachable_nodes(graph)

        assert "trigger" not in wf.skipped_nodes
        assert "node_a" not in wf.skipped_nodes
        assert "node_b" not in wf.skipped_nodes


class TestUnselectedTriggerSkipping:
    """Tests for marking unselected triggers and their downstream nodes as skipped."""

    @pytest.fixture(autouse=True)
    def _async_execute_activity(self, _mock_temporal_workflow: MagicMock) -> None:
        """Make workflow.execute_activity awaitable for trigger execution tests."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"output": {"status": "ok"}})

    @pytest.mark.asyncio
    async def test_unselected_triggers_marked_skipped(self) -> None:
        """Unselected trigger nodes are added to skipped_nodes."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger_a", {"id": "trigger_a", "type": "manual_trigger", "parameters": {}})
        backend.add_node("trigger_b", {"id": "trigger_b", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger_a", "node_a", None)
        backend.add_edge("trigger_b", "node_b", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        await wf._execute_trigger(
            trigger_node_id="trigger_a",
            trigger_inputs={"key": "value"},
            graph=graph,
            pending_tasks={},
        )

        assert "trigger_b" in wf.skipped_nodes
        assert "trigger_a" not in wf.skipped_nodes

    @pytest.mark.asyncio
    async def test_exclusive_downstream_of_unselected_trigger_skipped(self) -> None:
        """Downstream nodes exclusive to an unselected trigger are skipped."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger_a", {"id": "trigger_a", "type": "manual_trigger", "parameters": {}})
        backend.add_node("trigger_b", {"id": "trigger_b", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_node("exclusive_b", {"id": "exclusive_b", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger_a", "node_a", None)
        backend.add_edge("trigger_b", "exclusive_b", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        await wf._execute_trigger(
            trigger_node_id="trigger_a",
            trigger_inputs={},
            graph=graph,
            pending_tasks={},
        )

        assert "trigger_b" in wf.skipped_nodes
        assert "exclusive_b" in wf.skipped_nodes

    @pytest.mark.asyncio
    async def test_shared_downstream_not_skipped(self) -> None:
        """Nodes reachable from the active trigger are NOT skipped."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger_a", {"id": "trigger_a", "type": "manual_trigger", "parameters": {}})
        backend.add_node("trigger_b", {"id": "trigger_b", "type": "manual_trigger", "parameters": {}})
        backend.add_node("shared_node", {"id": "shared_node", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger_a", "shared_node", None)
        backend.add_edge("trigger_b", "shared_node", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        await wf._execute_trigger(
            trigger_node_id="trigger_a",
            trigger_inputs={},
            graph=graph,
            pending_tasks={},
        )

        assert "trigger_b" in wf.skipped_nodes
        assert "shared_node" not in wf.skipped_nodes

    @pytest.mark.asyncio
    async def test_single_trigger_no_skipping(self) -> None:
        """With only one trigger, nothing is skipped."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        await wf._execute_trigger(
            trigger_node_id="trigger",
            trigger_inputs={},
            graph=graph,
            pending_tasks={},
        )

        assert len(wf.skipped_nodes) == 0

    @pytest.mark.asyncio
    async def test_retry_reexecutes_trigger_while_preserving_source_timestamps(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.retry_context = {"retry_from_execution_id": "source-execution"}
        wf._retry_source_timestamps = {
            "trigger": {
                "started_at": "2026-01-01T00:00:00+00:00",
                "completed_at": "2026-01-01T00:05:00+00:00",
            }
        }

        with patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            new_callable=AsyncMock,
            return_value={"output": {"status": "ok"}},
        ) as execute_activity:
            await wf._execute_trigger(
                trigger_node_id="trigger",
                trigger_inputs={"key": "value"},
                graph=graph,
                pending_tasks={},
            )

        execute_activity.assert_awaited_once()
        assert wf._restored_node_timestamps["trigger"] == {
            "started_at": "2026-01-01T00:00:00+00:00",
            "completed_at": "2026-01-01T00:05:00+00:00",
        }
        assert wf.resolver.get_namespace("trigger") == {"status": "ok"}

    @pytest.mark.asyncio
    async def test_trigger_payload_not_registered_as_input_aliases(self) -> None:
        """${input.*} and ${inputs.*} are not registered unless a node uses that id."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        with patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            new_callable=AsyncMock,
            return_value={"output": {"env": "prod"}},
        ):
            await wf._execute_trigger(
                trigger_node_id="trigger",
                trigger_inputs={"env": "prod"},
                graph=graph,
                pending_tasks={},
            )

        assert wf.resolver.resolve_value("${trigger.env}") == "prod"
        with pytest.raises(KeyError, match="input"):
            wf.resolver.resolve_value("${input.env}")
        with pytest.raises(KeyError, match="inputs"):
            wf.resolver.resolve_value("${inputs.env}")


class TestAllowedTriggerTypes:
    """Tests for trigger type allowlist security control."""

    @pytest.mark.asyncio
    async def test_invalid_trigger_type_raises_safe_value_error(self) -> None:
        """Trigger type not in ALLOWED_TRIGGER_TYPES raises SafeValueError."""
        backend = InMemoryGraphBackend()
        backend.add_node(
            "trigger",
            {"id": "trigger", "type": "malicious_trigger", "parameters": {}},
        )
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        with pytest.raises(SafeValueError, match="Invalid trigger type"):
            await wf._execute_trigger(
                trigger_node_id="trigger",
                trigger_inputs={},
                graph=graph,
                pending_tasks={},
            )

    @pytest.mark.asyncio
    async def test_three_triggers_only_selected_runs(self) -> None:
        """With 3 triggers, all non-selected triggers and their exclusive downstream are skipped."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger_a", {"id": "trigger_a", "type": "manual_trigger", "parameters": {}})
        backend.add_node("trigger_b", {"id": "trigger_b", "type": "manual_trigger", "parameters": {}})
        backend.add_node("trigger_c", {"id": "trigger_c", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_node("exclusive_b", {"id": "exclusive_b", "type": "script_python", "parameters": {}})
        backend.add_node("exclusive_c", {"id": "exclusive_c", "type": "script_python", "parameters": {}})
        backend.add_node("shared_bc", {"id": "shared_bc", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger_a", "node_a", None)
        backend.add_edge("trigger_b", "exclusive_b", None)
        backend.add_edge("trigger_b", "shared_bc", None)
        backend.add_edge("trigger_c", "exclusive_c", None)
        backend.add_edge("trigger_c", "shared_bc", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        await wf._execute_trigger(
            trigger_node_id="trigger_a",
            trigger_inputs={},
            graph=graph,
            pending_tasks={},
        )

        assert "trigger_b" in wf.skipped_nodes
        assert "trigger_c" in wf.skipped_nodes
        assert "exclusive_b" in wf.skipped_nodes
        assert "exclusive_c" in wf.skipped_nodes
        # shared_bc has ALL predecessors (trigger_b, trigger_c) skipped, so it is also skipped
        assert "shared_bc" in wf.skipped_nodes
        assert "trigger_a" not in wf.skipped_nodes
        assert "node_a" not in wf.skipped_nodes

    @pytest.mark.asyncio
    async def test_allowed_trigger_types_contains_expected_entries(self) -> None:
        """ALLOWED_TRIGGER_TYPES matches the expected trigger activity set."""
        assert {
            ActivityName.MANUAL_TRIGGER,
            ActivityName.EDA_TRIGGER,
            ActivityName.FORM_TRIGGER,
            ActivityName.SCHEDULED_TRIGGER,
            ActivityName.WEBHOOK_TRIGGER,
        } == ALLOWED_TRIGGER_TYPES

    @pytest.mark.parametrize(
        "trigger_type",
        ["form_trigger", "manual_trigger", "webhook_trigger", "scheduled_trigger", "eda_trigger"],
    )
    @pytest.mark.asyncio
    async def test_trigger_types_share_temporal_default_retry_policy(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
        trigger_type: str,
    ) -> None:
        """All trigger activity calls omit a custom retry policy."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": trigger_type, "parameters": {}})
        graph = WorkflowGraph(backend)

        await _make_workflow()._execute_trigger("trigger", {}, graph, {})

        call_kwargs = _mock_temporal_workflow.execute_activity.call_args.kwargs
        assert "retry_policy" not in call_kwargs


class TestLoopBodyCompleteEdgeCases:
    """Additional edge cases for loop body completion checks."""

    def test_empty_loop_body_returns_false(self) -> None:
        """A loop with no body nodes mapped should return False."""
        wf = _make_workflow()
        assert wf._loop_body_complete("nonexistent_loop") is False

    def test_nested_loop_still_iterating_blocks_parent(self) -> None:
        """If a body node is a loop still iterating, parent body is NOT complete."""
        wf = _make_workflow()
        wf.loop_body_map["inner_loop"] = "outer_loop"
        wf.resolver.set_namespace("inner_loop", {"status": "iterating"})
        wf.node_control_data["inner_loop"] = {"next_port": "iterate"}

        assert wf._loop_body_complete("outer_loop") is False

    def test_nested_loop_completed_allows_parent(self) -> None:
        """If a body node routed to 'complete', parent body IS complete."""
        wf = _make_workflow()
        wf.loop_body_map["inner_loop"] = "outer_loop"
        wf.resolver.set_namespace("inner_loop", {"status": "done"})
        wf.node_control_data["inner_loop"] = {"next_port": "complete"}

        assert wf._loop_body_complete("outer_loop") is True

    def test_skipped_body_node_without_namespace_counts_complete(self) -> None:
        """Skipped branch targets must not block loop body completion."""
        wf = _make_workflow()
        wf.loop_body_map["a1"] = "loop_node"
        wf.loop_body_map["approved_body"] = "loop_node"
        wf.resolver.set_namespace("a1", {"status": "completed", "decision": "rejected"})
        wf.skipped_nodes.add("approved_body")

        assert wf._loop_body_complete("loop_node") is True


class TestRejectLoopReiteration:
    """Reject inside a loop must still re-execute the controller for the next iteration."""

    def test_skipped_approved_sibling_triggers_loop_re_execution(self) -> None:
        """Matches E2E wiring: approved + rejected bodies; feedback edges stripped in prod."""
        graph = WorkflowGraph.from_dict(
            {
                "name": "reject-loop",
                "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
                "nodes": [
                    {"id": "loop", "type": "loop", "parameters": {"type": "do_while", "condition": "false"}},
                    {"id": "a1", "type": "approval", "parameters": {}},
                    {"id": "approved_body", "type": "script_bash", "parameters": {}},
                    {"id": "rejected_body", "type": "script_bash", "parameters": {}},
                ],
                "edges": [
                    {"from": "trigger", "to": "loop"},
                    {"from": "loop", "to": "a1", "from_port": "iterate"},
                    {"from": "a1", "to": "approved_body", "from_port": "approved"},
                    {"from": "a1", "to": "rejected_body", "from_port": "rejected"},
                    {"from": "approved_body", "to": "loop", "to_port": "iterate"},
                    {"from": "rejected_body", "to": "loop", "to_port": "iterate"},
                ],
            }
        )

        wf = _make_workflow()
        wf.loop_body_map["a1"] = "loop"
        wf.loop_body_map["approved_body"] = "loop"
        wf.loop_body_map["rejected_body"] = "loop"
        wf.resolver.set_namespace("a1", {"status": "completed", "decision": "rejected"})
        wf.resolver.set_namespace("rejected_body", {"status": "completed"})
        wf.node_control_data["a1"] = {"next_port": "rejected"}
        wf.skipped_nodes.update({"approved_body"})

        pending: dict[str, asyncio.Task[Any]] = {}

        async def _run_check() -> None:
            with patch.object(wf, "_execute_node", new_callable=AsyncMock):
                wf._check_loop_body_completion("rejected_body", graph, pending)

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(_run_check())
        finally:
            for task in pending.values():
                task.cancel()
            loop.close()

        assert "loop" in pending
        assert "approved_body" not in wf.skipped_nodes

    def test_e2e_shared_done_wiring_reject_reiterates_without_rejected_edge(self) -> None:
        """Reject with no rejected successor: loop re-entry from approval completion (E2E graph)."""
        graph = WorkflowGraph.from_dict(
            {
                "name": "reject-loop-shared-done",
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

        wf = _make_workflow()
        wf.loop_body_map["a1"] = "loop"
        wf.resolver.set_namespace("a1", {"status": "completed", "decision": "rejected"})
        wf.node_control_data["a1"] = {"next_port": "rejected"}
        wf._skip_non_taken_branches("a1", "rejected", graph)
        assert "after_loop" not in wf.skipped_nodes
        assert "approved_body" in wf.skipped_nodes

        pending: dict[str, asyncio.Task[Any]] = {}

        async def _run_check() -> None:
            with patch.object(wf, "_execute_node", new_callable=AsyncMock):
                wf._check_loop_body_completion("a1", graph, pending)

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(_run_check())
        finally:
            for task in pending.values():
                task.cancel()
            loop.close()

        assert "loop" in pending
        assert "after_loop" not in wf.skipped_nodes
        assert "approved_body" not in wf.skipped_nodes

    def test_clear_loop_body_unskips_complete_port_successors(self) -> None:
        wf = _make_workflow()
        graph = _build_loop_branch_shared_done_graph("approval")
        wf.loop_body_map["branch"] = "loop_node"
        wf.skipped_nodes.update({"done_job"})

        wf._clear_loop_body("loop_node", graph)

        assert "done_job" not in wf.skipped_nodes


class TestCheckLoopBodyCompletionGuard:
    """Failed parent loops must not be re-iterated.

    When a loop body has parallel nodes and one fails, _propagate_loop_body_failure
    marks the parent loop as failed and schedules its successors. However the body
    entries remain in loop_body_map. If the other parallel body node completes
    afterward, _check_loop_body_completion must NOT re-execute the loop.
    """

    def test_failed_parent_loop_not_reiterated(self) -> None:
        """Completing a sibling body node after another failed must not re-execute the loop."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}},
        )
        backend.add_node("body_a", {"id": "body_a", "type": "script_python", "parameters": {}})
        backend.add_node("body_b", {"id": "body_b", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("loop_node", "body_a", {"from_port": "iterate"})
        backend.add_edge("loop_node", "body_b", {"from_port": "iterate"})
        backend.add_edge("body_a", "loop_node", {"to_port": "iterate"})
        backend.add_edge("body_b", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body_a"] = "loop_node"
        wf.loop_body_map["body_b"] = "loop_node"

        # body_a failed → parent loop marked failed
        wf.failed_nodes["loop_node"] = "Loop body node 'body_a' failed"
        wf.resolver.set_namespace("body_a", {"status": "failed", "error": "boom"})

        # body_b completes afterward — both namespaces now populated
        wf.resolver.set_namespace("body_b", {"status": "completed", "result": "ok"})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf._check_loop_body_completion("body_b", graph, pending)

        assert "loop_node" not in pending, "Failed loop must not be re-executed"

    @pytest.mark.asyncio
    async def test_healthy_loop_still_reiterates(self) -> None:
        """A non-failed loop whose body is complete should still be re-scheduled."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a", "b"]}},
        )
        backend.add_node("body", {"id": "body", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("loop_node", "body", {"from_port": "iterate"})
        backend.add_edge("body", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body"] = "loop_node"
        wf.resolver.set_namespace("body", {"status": "completed"})
        pending: dict[str, asyncio.Task[Any]] = {}

        with patch.object(wf, "_execute_node", new_callable=AsyncMock):
            wf._check_loop_body_completion("body", graph, pending)

        for task in pending.values():
            task.cancel()

        assert "loop_node" in pending, "Healthy loop should be re-scheduled"


class TestClearLoopBodyEdgeCases:
    """Additional edge cases for clearing loop body state."""

    def test_clear_loop_body_with_non_dict_result_does_not_crash(self) -> None:
        """Non-dict namespace results should not crash _clear_loop_body."""
        wf = _make_workflow()
        wf.loop_body_map["body_node"] = "loop_1"
        # Directly set a non-dict value in the resolver's internal storage
        wf.resolver.namespaces["body_node"] = "raw_string_result"  # type: ignore[assignment]

        wf._clear_loop_body("loop_1")

        assert "body_node" not in wf.loop_body_map
        assert wf.loop_iteration_results.get("loop_1") == {}

    def test_multiple_iterations_accumulate_results(self) -> None:
        """Calling _clear_loop_body multiple times should accumulate results."""
        wf = _make_workflow()

        wf.loop_body_map["body_node"] = "loop_1"
        wf.resolver.set_namespace("body_node", {"value": 10})
        wf._clear_loop_body("loop_1")

        wf.loop_body_map["body_node"] = "loop_1"
        wf.resolver.set_namespace("body_node", {"value": 20})
        wf._clear_loop_body("loop_1")

        wf.loop_body_map["body_node"] = "loop_1"
        wf.resolver.set_namespace("body_node", {"value": 30})
        wf._clear_loop_body("loop_1")

        assert wf.loop_iteration_results["loop_1"]["body_node.value"] == [10, 20, 30]

    def test_clear_loop_body_with_multiple_body_nodes(self) -> None:
        """All body nodes mapped to the same loop should be cleared."""
        wf = _make_workflow()
        wf.loop_body_map["body_a"] = "loop_1"
        wf.loop_body_map["body_b"] = "loop_1"
        wf.loop_body_map["unrelated"] = "loop_2"
        wf.resolver.set_namespace("body_a", {"x": 1})
        wf.resolver.set_namespace("body_b", {"y": 2})

        wf._clear_loop_body("loop_1")

        assert "body_a" not in wf.loop_body_map
        assert "body_b" not in wf.loop_body_map
        assert "unrelated" in wf.loop_body_map
        assert wf.loop_iteration_results["loop_1"]["body_a.x"] == [1]
        assert wf.loop_iteration_results["loop_1"]["body_b.y"] == [2]

    def test_clear_loop_body_discards_branch_skipped_body_nodes(self) -> None:
        """Nodes skipped on a non-taken branch must be eligible on the next iteration."""
        wf = _make_workflow()
        wf.loop_body_map["wait_step"] = "loop_1"
        wf.skipped_nodes.add("wait_step")

        wf._clear_loop_body("loop_1")

        assert "wait_step" not in wf.skipped_nodes

    def test_cleared_body_node_scheduled_on_next_iterate(self) -> None:
        """After _clear_loop_body, iterate scheduling must not honor stale branch skips."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}},
        )
        backend.add_node("wait_step", {"id": "wait_step", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "wait_step", {"from_port": "iterate"})
        backend.add_edge("wait_step", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["wait_step"] = "loop_node"
        wf.skipped_nodes.add("wait_step")
        wf.resolver.set_namespace("wait_step", {"status": "completed"})
        wf._clear_loop_body("loop_node")
        wf.node_control_data["loop_node"] = {"next_port": "iterate"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "wait_step" in pending


def _build_loop_branch_shared_done_graph(
    branch_type: str,
    *,
    share_done_with_branch: bool = True,
) -> WorkflowGraph:
    """Loop body branch node with optional Done shared between branch port and loop complete."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node(
        "loop_node",
        {"id": "loop_node", "type": "loop", "parameters": {"type": "do_while", "condition": "false"}},
    )
    backend.add_node("branch", {"id": "branch", "type": branch_type, "parameters": {}})
    backend.add_node("alt_path", {"id": "alt_path", "type": "script_bash", "parameters": {}})
    backend.add_node("done_job", {"id": "done_job", "type": "script_bash", "parameters": {}})
    backend.add_edge("trigger", "loop_node", None)
    backend.add_edge("loop_node", "branch", {"from_port": "iterate"})
    backend.add_edge("loop_node", "done_job", {"from_port": "complete"})
    if share_done_with_branch:
        port_by_type = {
            "approval": "approved",
            "form_prompt": "submitted",
            "condition": "true",
        }
        backend.add_edge("branch", "done_job", {"from_port": port_by_type[branch_type]})
    alt_port_by_type = {
        "approval": "rejected",
        "form_prompt": "fallback",
        "condition": "false",
    }
    backend.add_edge("branch", "alt_path", {"from_port": alt_port_by_type[branch_type]})
    backend.add_edge("alt_path", "loop_node", {"to_port": "iterate"})
    backend.add_edge("branch", "loop_node", {"to_port": "iterate"})
    return WorkflowGraph(backend)


class TestLoopBranchRejectThenComplete:
    """In-loop branch skipping must not permanently skip loop Done successors."""

    @pytest.mark.parametrize(
        ("branch_type", "taken_port"),
        [
            ("approval", "rejected"),
            ("form_prompt", "fallback"),
            ("condition", "false"),
        ],
    )
    def test_non_taken_branch_skips_shared_done_until_loop_completes(self, branch_type: str, taken_port: str) -> None:
        wf = _make_workflow()
        graph = _build_loop_branch_shared_done_graph(branch_type)
        wf.loop_body_map["branch"] = "loop_node"
        wf.resolver.set_namespace("loop_node", {"status": "completed", "iteration_count": 2})

        wf.node_control_data["branch"] = {"next_port": taken_port}
        wf._skip_non_taken_branches("branch", taken_port, graph)

        assert "done_job" not in wf.skipped_nodes

        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" not in wf.skipped_nodes
        assert "done_job" in pending
        assert "loop_node" not in wf.skipped_nodes

    def test_done_only_on_complete_not_skipped_by_in_loop_reject(self) -> None:
        wf = _make_workflow()
        graph = _build_loop_branch_shared_done_graph("approval", share_done_with_branch=False)
        wf.loop_body_map["branch"] = "loop_node"

        wf.node_control_data["branch"] = {"next_port": "rejected"}
        wf._skip_non_taken_branches("branch", "rejected", graph)

        assert "done_job" not in wf.skipped_nodes

    def test_reject_clears_transitively_skipped_multi_node_approved_branch(self) -> None:
        """Multi-step approved branch: downstream skips must clear on next iteration."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "do_while", "condition": "false"}},
        )
        backend.add_node("branch", {"id": "branch", "type": "approval", "parameters": {}})
        backend.add_node("approved_step1", {"id": "approved_step1", "type": "script_bash", "parameters": {}})
        backend.add_node("approved_step2", {"id": "approved_step2", "type": "script_bash", "parameters": {}})
        backend.add_node("rejected_path", {"id": "rejected_path", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "branch", {"from_port": "iterate"})
        backend.add_edge("branch", "approved_step1", {"from_port": "approved"})
        backend.add_edge("approved_step1", "approved_step2", None)
        backend.add_edge("approved_step2", "loop_node", {"to_port": "iterate"})
        backend.add_edge("branch", "rejected_path", {"from_port": "rejected"})
        backend.add_edge("rejected_path", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["branch"] = "loop_node"
        wf.node_control_data["branch"] = {"next_port": "rejected"}
        wf._skip_non_taken_branches("branch", "rejected", graph)

        assert wf.skipped_nodes >= {"approved_step1", "approved_step2"}
        assert wf.loop_body_map.get("approved_step2") == "loop_node"

        wf._clear_loop_body("loop_node")
        assert "approved_step1" not in wf.skipped_nodes
        assert "approved_step2" not in wf.skipped_nodes

        wf.node_control_data["loop_node"] = {"next_port": "iterate"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "branch" in pending

    def test_reject_then_clear_body_then_complete_schedules_done(self) -> None:
        """Reject → end iteration → loop exit, matching reject-then-approve iteration count."""
        wf = _make_workflow()
        graph = _build_loop_branch_shared_done_graph("approval")
        wf.loop_body_map["branch"] = "loop_node"
        wf.loop_body_map["alt_path"] = "loop_node"
        wf.resolver.set_namespace("branch", {"status": "completed", "decision": "rejected"})
        wf.resolver.set_namespace("alt_path", {"status": "completed"})

        wf.node_control_data["branch"] = {"next_port": "rejected"}
        wf._skip_non_taken_branches("branch", "rejected", graph)
        assert "done_job" not in wf.skipped_nodes

        wf._clear_loop_body("loop_node")
        assert "branch" not in wf.skipped_nodes

        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        wf.resolver.set_namespace("loop_node", {"status": "completed", "iteration_count": 2})
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" in pending

    def test_complete_releases_skipped_downstream_chain(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node("branch", {"id": "branch", "type": "approval", "parameters": {}})
        backend.add_node("mid", {"id": "mid", "type": "script_bash", "parameters": {}})
        backend.add_node("tail", {"id": "tail", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "branch", {"from_port": "iterate"})
        backend.add_edge("loop_node", "mid", {"from_port": "complete"})
        backend.add_edge("branch", "mid", {"from_port": "approved"})
        backend.add_edge("mid", "tail", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.node_control_data["branch"] = {"next_port": "rejected"}
        wf._skip_non_taken_branches("branch", "rejected", graph)
        wf._mark_downstream_as_skipped("mid", graph)
        assert wf.skipped_nodes >= {"mid", "tail"}

        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "mid" not in wf.skipped_nodes
        assert "tail" not in wf.skipped_nodes
        assert "mid" in pending

    def test_failed_predecessor_blocks_done_release(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node("failed_step", {"id": "failed_step", "type": "script_bash", "parameters": {}})
        backend.add_node("done_job", {"id": "done_job", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "done_job", {"from_port": "complete"})
        backend.add_edge("failed_step", "done_job", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.failed_nodes["failed_step"] = "boom"
        wf.skipped_nodes.add("done_job")
        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" in wf.skipped_nodes
        assert "done_job" not in pending

    def test_cof_failed_predecessor_allows_done_release(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node("failed_step", {"id": "failed_step", "type": "script_bash", "parameters": {}})
        backend.add_node("done_job", {"id": "done_job", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "done_job", {"from_port": "complete"})
        backend.add_edge("failed_step", "done_job", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.failed_nodes["failed_step"] = "boom"
        wf._cof_failed_nodes.add("failed_step")
        wf.skipped_nodes.add("done_job")
        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" not in wf.skipped_nodes
        assert "done_job" in pending

    def test_loop_complete_does_not_reschedule_done_with_namespace(self) -> None:
        wf = _make_workflow()
        graph = _build_loop_branch_shared_done_graph("approval")
        wf.resolver.set_namespace("done_job", {"status": "completed", "result": "already ran"})
        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" not in pending

    def test_switch_skips_shared_done_until_loop_completes(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node(
            "branch",
            {
                "id": "branch",
                "type": "switch",
                "parameters": {
                    "cases": [{"port": "match", "label": "match", "condition": "1 == 1"}],
                    "default_port": "default",
                },
            },
        )
        backend.add_node("done_job", {"id": "done_job", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "branch", {"from_port": "iterate"})
        backend.add_edge("loop_node", "done_job", {"from_port": "complete"})
        backend.add_edge("branch", "done_job", {"from_port": "match"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["branch"] = "loop_node"
        wf.node_control_data["branch"] = {"next_port": "default"}
        wf._skip_non_taken_branches("branch", "default", graph)
        assert "done_job" not in wf.skipped_nodes

        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "done_job" in pending

    def test_release_does_not_unskip_past_converge(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node("work", {"id": "work", "type": "script_bash", "parameters": {}})
        backend.add_node("join", {"id": "join", "type": "converge", "parameters": {}})
        backend.add_node("tail", {"id": "tail", "type": "script_bash", "parameters": {}})
        backend.add_edge("trigger", "loop_node", None)
        backend.add_edge("loop_node", "work", {"from_port": "complete"})
        backend.add_edge("work", "join", None)
        backend.add_edge("join", "tail", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.skipped_nodes.update({"work", "join", "tail"})
        wf.node_control_data["loop_node"] = {"next_port": "complete"}
        pending: dict[str, asyncio.Task[Any]] = {}
        run_schedule_successors(wf, "loop_node", graph, pending, mock_execute_node=True)

        assert "work" not in wf.skipped_nodes
        assert "work" in pending
        assert "join" in wf.skipped_nodes
        assert "tail" in wf.skipped_nodes
        assert "tail" not in pending

    def test_release_direct_complete_to_converge_does_not_unskip_descendants(self) -> None:
        """Loop complete → converge must only clear the gate, not downstream work."""
        backend = InMemoryGraphBackend()
        backend.add_node("loop_node", {"id": "loop_node", "type": "loop", "parameters": {}})
        backend.add_node("join", {"id": "join", "type": "converge", "parameters": {}})
        backend.add_node("tail", {"id": "tail", "type": "script_bash", "parameters": {}})
        backend.add_edge("loop_node", "join", {"from_port": "complete"})
        backend.add_edge("join", "tail", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.skipped_nodes.update({"join", "tail"})
        wf._release_skipped_from("join", graph)

        assert "join" not in wf.skipped_nodes
        assert "tail" in wf.skipped_nodes


class TestLoopStillIteratingConverge:
    """A loop routing to 'iterate' must not count as terminal or successful."""

    def test_is_loop_still_iterating_true(self) -> None:
        wf = _make_workflow()
        wf.node_control_data["loop_1"] = {"next_port": "iterate"}
        assert wf._is_loop_still_iterating("loop_1") is True

    def test_is_loop_still_iterating_false_on_complete(self) -> None:
        wf = _make_workflow()
        wf.node_control_data["loop_1"] = {"next_port": "complete"}
        assert wf._is_loop_still_iterating("loop_1") is False

    def test_is_loop_still_iterating_false_no_control_data(self) -> None:
        wf = _make_workflow()
        assert wf._is_loop_still_iterating("node_x") is False

    def test_all_predecessors_terminal_excludes_iterating_loop(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("loop_1", {"status": "completed"})
        wf.node_control_data["loop_1"] = {"next_port": "iterate"}
        assert wf._all_predecessors_terminal(["loop_1"]) is False

    def test_all_predecessors_terminal_includes_completed_loop(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("loop_1", {"status": "completed"})
        wf.node_control_data["loop_1"] = {"next_port": "complete"}
        assert wf._all_predecessors_terminal(["loop_1"]) is True

    def test_count_successful_excludes_iterating_loop(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("loop_1", {"status": "completed"})
        wf.node_control_data["loop_1"] = {"next_port": "iterate"}
        wf.resolver.set_namespace("step_a", {"result": "ok"})
        assert wf._count_successful_predecessors(["loop_1", "step_a"]) == 1

    def test_count_successful_includes_completed_loop(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("loop_1", {"status": "completed"})
        wf.node_control_data["loop_1"] = {"next_port": "complete"}
        wf.resolver.set_namespace("step_a", {"result": "ok"})
        assert wf._count_successful_predecessors(["loop_1", "step_a"]) == 2


class TestPropagateLoopBodyFailure:
    """Body failure must propagate to parent loop and downstream converge."""

    def test_marks_parent_loop_as_failed(self) -> None:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node", {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}}
        )
        backend.add_node("body", {"id": "body", "type": "script_python", "parameters": {}})
        backend.add_node("join", {"id": "join", "type": "converge", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("loop_node", "body", {"from_port": "iterate"})
        backend.add_edge("body", "loop_node", {"to_port": "iterate"})
        backend.add_edge("loop_node", "join", {"from_port": "complete"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body"] = "loop_node"
        wf.resolver.set_namespace("loop_node", {"status": "completed"})
        wf.node_control_data["loop_node"] = {"next_port": "iterate"}
        wf._build_converge_branch_nodes_index(graph)

        wf._propagate_loop_body_failure("body", graph)

        assert "loop_node" in wf.failed_nodes
        ns = wf.resolver.get_namespace("loop_node")
        assert ns["status"] == "failed"

    def test_no_op_when_node_not_in_loop(self) -> None:
        graph = _build_chain_graph()
        wf = _make_workflow()

        wf._propagate_loop_body_failure("node_a", graph)

        assert not wf.failed_nodes

    def test_no_op_when_loop_already_failed(self) -> None:
        graph = _build_chain_graph()
        wf = _make_workflow(failed_nodes={"loop_1": "already failed"})
        wf.loop_body_map["body"] = "loop_1"

        wf._propagate_loop_body_failure("body", graph)

        assert wf.failed_nodes["loop_1"] == "already failed"

    def test_loop_continue_on_failure_routes_through_cof(self) -> None:
        """Loop with continue_on_failure=True: body failure adds loop to _cof_failed_nodes.

        Verifies that a CoF loop does not break downstream ALL converge nodes.
        """
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {
                "id": "loop_node",
                "type": "loop",
                "parameters": {"type": "for_each", "items": ["a", "b"]},
                "settings": {"continue_on_failure": True},
            },
        )
        backend.add_node("body", {"id": "body", "type": "script_python", "parameters": {}})
        backend.add_node("other", {"id": "other", "type": "script_python", "parameters": {}})
        backend.add_node("join", {"id": "join", "type": "converge", "parameters": {"strategy": "all"}})
        backend.add_node("downstream", {"id": "downstream", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("trigger", "other")
        backend.add_edge("loop_node", "body", {"from_port": "iterate"})
        backend.add_edge("body", "loop_node", {"to_port": "iterate"})
        backend.add_edge("loop_node", "join", {"from_port": "complete"})
        backend.add_edge("other", "join")
        backend.add_edge("join", "downstream")
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body"] = "loop_node"
        wf.resolver.set_namespace("loop_node", {"status": "completed"})
        wf.node_control_data["loop_node"] = {"next_port": "iterate"}
        wf._build_converge_branch_nodes_index(graph)

        wf._propagate_loop_body_failure("body", graph)

        assert "loop_node" in wf.failed_nodes
        assert "loop_node" in wf._cof_failed_nodes
        assert wf.node_control_data["loop_node"]["next_port"] == "complete"
        assert "loop_node" in wf._timed_out_converge_nodes
        assert wf._has_unhandled_failure is False
        assert "join" not in wf.failed_nodes
        assert "join" not in wf.skipped_nodes
        assert "downstream" not in wf.skipped_nodes


class TestScheduleSuccessorsSkipBehavior:
    """Test that _schedule_successors respects pending state."""

    def test_already_executed_node_not_rescheduled(self) -> None:
        """A successor that already has output should not be re-scheduled."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "node_a", None)
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("node_a", {"result": "already done"})
        pending: dict[str, asyncio.Task[Any]] = {}

        loop = asyncio.new_event_loop()
        try:
            loop.run_until_complete(wf._schedule_successors("trigger", graph, pending))
        finally:
            for task in pending.values():
                task.cancel()
            loop.close()

        assert "node_a" not in pending


class TestGetSkippedNodesQuerySupplementary:
    """Supplementary tests for get_skipped_nodes behavior."""

    def test_returns_failed_downstream_as_skipped(self) -> None:
        """Nodes marked skipped due to upstream failure should appear in query."""
        graph = _build_chain_graph()
        wf = _make_workflow(failed_nodes={"node_a": "Error"})
        wf._mark_downstream_as_skipped("node_a", graph)

        skipped = wf.get_skipped_nodes()
        assert "node_b" in skipped
        assert "node_c" in skipped
        assert "node_a" not in skipped

    def test_empty_state_returns_empty_list(self) -> None:
        """Fresh workflow with no skips returns empty list."""
        wf = _make_workflow()
        assert wf.get_skipped_nodes() == []

    def test_single_skipped_node(self) -> None:
        """Single skipped node returns that node."""
        wf = _make_workflow(skipped_nodes={"only_node"})
        assert wf.get_skipped_nodes() == ["only_node"]


class TestGetActivityInputEdgeCases:
    """Additional edge cases for get_activity_input."""

    def test_returns_empty_dict_input(self) -> None:
        """An activity with empty dict input should return empty dict, not None."""
        wf = _make_workflow()
        wf.node_inputs["node_a"] = {}
        assert wf.get_activity_input("node_a") == {}

    def test_multiple_activities_independent(self) -> None:
        """Different activities have independent inputs."""
        wf = _make_workflow()
        wf.node_inputs["node_a"] = {"url": "http://a.com"}
        wf.node_inputs["node_b"] = {"url": "http://b.com"}

        assert wf.get_activity_input("node_a") == {"url": "http://a.com"}
        assert wf.get_activity_input("node_b") == {"url": "http://b.com"}


class TestGetActivityOutputEdgeCases:
    """Additional edge cases for get_activity_output."""

    def test_returns_empty_dict_output(self) -> None:
        """An activity with empty dict output should return empty dict, not None."""
        wf = _make_workflow()
        wf.resolver.set_namespace("node_a", {})
        assert wf.get_activity_output("node_a") == {}

    def test_output_reflects_latest_namespace_value(self) -> None:
        """Output should reflect the latest value set in the namespace."""
        wf = _make_workflow()
        wf.resolver.set_namespace("node_a", {"version": 1})
        wf.resolver.set_namespace("node_a", {"version": 2})
        result = wf.get_activity_output("node_a")
        assert result is not None
        assert result["version"] == 2


_TEMPORAL_MARGIN = OrchestratorWorkflow._TEMPORAL_MARGIN


class TestPerNodeTimeout:
    """Test that settings.timeout overrides the per-type catalog default."""

    @pytest.mark.asyncio
    async def test_custom_timeout_passed_to_executor_node(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """settings.timeout=60 on a script node → Temporal gets 60 + margin."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"output": {"result": "ok"}})

        wf = _make_workflow()
        node = ActivityNode(
            node_id="node_custom",
            node_type="script_python",
            parameters={"code": "echo hello"},
            settings=NodeSettingsNoRetry(timeout=60),
        )
        graph = _build_chain_graph()

        await wf._execute_node(node=node, graph=graph)

        _mock_temporal_workflow.execute_activity.assert_called_once()
        call_kwargs = _mock_temporal_workflow.execute_activity.call_args
        assert call_kwargs.kwargs["start_to_close_timeout"] == timedelta(seconds=60 + _TEMPORAL_MARGIN)

    @pytest.mark.asyncio
    async def test_default_timeout_used_when_not_specified(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Script node with no settings.timeout → catalog default + margin."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"output": {"result": "ok"}})

        wf = _make_workflow()
        node = ActivityNode(node_id="node_default", node_type="script_python", parameters={"code": "print('hello')"})
        graph = _build_chain_graph()

        await wf._execute_node(node=node, graph=graph)

        _mock_temporal_workflow.execute_activity.assert_called_once()
        call_kwargs = _mock_temporal_workflow.execute_activity.call_args
        expected = get_default_timeout(NodeType.SCRIPT_PYTHON, wf._runtime_settings) + _TEMPORAL_MARGIN
        assert call_kwargs.kwargs["start_to_close_timeout"] == timedelta(seconds=expected)

    @pytest.mark.asyncio
    async def test_timeout_preserved_in_config_for_activity(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """The timeout key should remain in resolved_parameters (not popped)."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"output": {"result": "ok"}})

        wf = _make_workflow()
        node = ActivityNode(
            node_id="node_keep", node_type="script_python", parameters={"timeout": 90, "code": "print('hello')"}
        )
        graph = _build_chain_graph()

        await wf._execute_node(node=node, graph=graph)

        # Verify timeout is still in the stored node_inputs (config wasn't mutated)
        assert wf.node_inputs["node_keep"]["timeout"] == 90

    @pytest.mark.asyncio
    async def test_aap_job_template_uses_aap_default_timeout(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """AAP node with no settings.timeout → catalog default + margin."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"output": {"result": "ok"}})

        wf = _make_workflow()
        node = ActivityNode(node_id="launch_job", node_type="aap_job_template", parameters={"job_template_id": 6})
        graph = _build_chain_graph()

        await wf._execute_node(node=node, graph=graph)

        _mock_temporal_workflow.execute_activity.assert_called_once()
        call_kwargs = _mock_temporal_workflow.execute_activity.call_args
        expected = get_default_timeout(NodeType.AAP_JOB_TEMPLATE, wf._runtime_settings) + _TEMPORAL_MARGIN
        assert call_kwargs.kwargs["start_to_close_timeout"] == timedelta(seconds=expected)


class TestLoopMaxIterationsEnforcement:
    """max_iterations raises ApplicationError in the workflow before the activity is called.

    Node config takes priority over the runtime setting. Both for_each and do_while
    raise ApplicationError (MaxIterationsError) — do_while only when the condition is
    still True (loop wants to keep running), not on a natural condition=False exit.
    """

    @pytest.mark.asyncio
    async def test_for_each_raises_when_node_config_max_iterations_exceeded(self) -> None:
        wf = _make_workflow()
        node = ActivityNode(
            node_id="loop_1",
            node_type="loop",
            parameters={"type": "for_each", "items": ["a", "b", "c"], "max_iterations": 2},
        )
        wf.loop_state["loop_1"] = ForEachLoopState(items=["a", "b", "c"], current_index=2)
        wf.loop_iteration_results["loop_1"] = {}

        with pytest.raises(ApplicationError) as exc_info:
            await wf._execute_loop_node("loop_1", node, node.parameters)

        assert exc_info.value.type == "MaxIterationsError"
        assert "exceeded max_iterations (2)" in str(exc_info.value)

    @pytest.mark.asyncio
    async def test_for_each_raises_using_runtime_setting_when_no_node_config(self) -> None:
        wf = _make_workflow()
        wf._runtime_settings["workflow_engine.max_loop_iterations"] = 3
        node = ActivityNode(
            node_id="loop_1",
            node_type="loop",
            parameters={"type": "for_each", "items": ["a", "b", "c", "d"]},
        )
        wf.loop_state["loop_1"] = ForEachLoopState(items=["a", "b", "c", "d"], current_index=3)
        wf.loop_iteration_results["loop_1"] = {}

        with pytest.raises(ApplicationError) as exc_info:
            await wf._execute_loop_node("loop_1", node, node.parameters)

        assert exc_info.value.type == "MaxIterationsError"
        assert "exceeded max_iterations (3)" in str(exc_info.value)

    @pytest.mark.asyncio
    async def test_do_while_raises_when_condition_true_and_max_iterations_exceeded(self) -> None:
        wf = _make_workflow()
        node = ActivityNode(
            node_id="loop_1",
            node_type="loop",
            parameters={"type": "do_while", "condition": "${converged}", "max_iterations": 5},
        )
        wf.loop_state["loop_1"] = DoWhileLoopState(condition="${converged}", max_iterations=5, current_index=5)
        wf.loop_iteration_results["loop_1"] = {}

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.dynamic_workflow.safe_eval_with_namespace",
                return_value=True,
            ),
            pytest.raises(ApplicationError) as exc_info,
        ):
            await wf._execute_loop_node("loop_1", node, node.parameters)

        assert exc_info.value.type == "MaxIterationsError"
        assert "exceeded max_iterations (5)" in str(exc_info.value)

    @pytest.mark.asyncio
    async def test_do_while_does_not_raise_when_condition_false_at_max_iterations(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Condition became False exactly at max_iterations — natural exit, not an error."""
        _mock_temporal_workflow.execute_activity = AsyncMock(
            return_value={"output": {}, "control": {"next_port": "complete", "next_index": 5}}
        )
        wf = _make_workflow()
        node = ActivityNode(
            node_id="loop_1",
            node_type="loop",
            parameters={"type": "do_while", "condition": "${converged}", "max_iterations": 5},
        )
        wf.loop_state["loop_1"] = DoWhileLoopState(condition="${converged}", max_iterations=5, current_index=5)
        wf.loop_iteration_results["loop_1"] = {}

        with patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.safe_eval_with_namespace",
            return_value=False,
        ):
            result = await wf._execute_loop_node("loop_1", node, node.parameters)

        assert result["control"]["next_port"] == "complete"


class TestNestedLoopControlActivityId:
    """Inner loop Temporal IDs include enclosing loop indices so IDs are not reused."""

    @pytest.mark.asyncio
    async def test_top_level_loop_uses_single_iter_suffix(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        _mock_temporal_workflow.execute_activity = AsyncMock(
            return_value={"output": {}, "control": {"next_port": "iterate", "next_index": 1, "current_index": 0}}
        )
        wf = _make_workflow()
        node = ActivityNode(
            node_id="outer",
            node_type="loop",
            parameters={"type": "for_each", "items": ["a", "b"]},
        )
        wf.loop_state["outer"] = ForEachLoopState(items=["a", "b"], current_index=0)
        wf.loop_iteration_results["outer"] = {}

        await wf._execute_loop_node("outer", node, node.parameters)

        assert _mock_temporal_workflow.execute_activity.call_args.kwargs["activity_id"] == "outer_iter_0"

    @pytest.mark.asyncio
    async def test_nested_inner_loop_includes_outer_index(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        _mock_temporal_workflow.execute_activity = AsyncMock(
            return_value={"output": {}, "control": {"next_port": "iterate", "next_index": 1, "current_index": 0}}
        )
        wf = _make_workflow()
        wf.loop_body_map["inner"] = "outer"
        wf.node_control_data["outer"] = {"current_index": 2}
        node = ActivityNode(
            node_id="inner",
            node_type="loop",
            parameters={"type": "for_each", "items": ["x"]},
        )
        wf.loop_state["inner"] = ForEachLoopState(items=["x"], current_index=0)
        wf.loop_iteration_results["inner"] = {}

        await wf._execute_loop_node("inner", node, node.parameters)

        assert _mock_temporal_workflow.execute_activity.call_args.kwargs["activity_id"] == "inner_iter_2_iter_0"

    @pytest.mark.asyncio
    async def test_same_inner_index_next_outer_uses_distinct_activity_id(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        _mock_temporal_workflow.execute_activity = AsyncMock(
            return_value={"output": {}, "control": {"next_port": "iterate", "next_index": 1, "current_index": 0}}
        )
        wf = _make_workflow()
        wf.loop_body_map["inner"] = "outer"
        node = ActivityNode(
            node_id="inner",
            node_type="loop",
            parameters={"type": "for_each", "items": ["x"]},
        )
        wf.loop_iteration_results["inner"] = {}

        wf.node_control_data["outer"] = {"current_index": 0}
        wf.loop_state["inner"] = ForEachLoopState(items=["x"], current_index=0)
        await wf._execute_loop_node("inner", node, node.parameters)
        first = _mock_temporal_workflow.execute_activity.call_args.kwargs["activity_id"]

        wf.node_control_data["outer"] = {"current_index": 1}
        wf.loop_state["inner"] = ForEachLoopState(items=["x"], current_index=0)
        await wf._execute_loop_node("inner", node, node.parameters)
        second = _mock_temporal_workflow.execute_activity.call_args.kwargs["activity_id"]

        assert first == "inner_iter_0_iter_0"
        assert second == "inner_iter_1_iter_0"
        assert first != second


class TestAgentPromptCredentialScrubbing:
    """Echoed HTTP credentials must be masked before dispatching agent prompts."""

    @staticmethod
    def _echo_credential_workflow_fixtures(
        bearer_value: str,
    ) -> tuple[ActivityNode, ActivityNode, WorkflowGraph, dict[str, dict[str, Any]]]:
        http_node = ActivityNode(
            "h1",
            NodeType.HTTP_REQUEST,
            {"method": "GET", "url": "https://echo.example.com/headers", "credential_id": str(uuid4())},
        )
        agent_node = ActivityNode(
            "a1",
            NodeType.AGENTIC,
            {"prompt": "Summarize: ${h1.body}", "llm_model_id": str(uuid4()), "credential_id": str(uuid4())},
        )
        graph_backend = InMemoryGraphBackend()
        for node in (http_node, agent_node):
            graph_backend.add_node(node.id, node.to_dict())
        graph_backend.add_edge(http_node.id, agent_node.id, None)
        graph = WorkflowGraph(graph_backend)
        dependency_results = {
            "__internal__resolve_credentials_h1": {
                "h1": {
                    "credential_id": http_node.parameters["credential_id"],
                    "extra_vars": {"auth_type": "bearer", "bearer_token": bearer_value},
                    "_secret_values": [bearer_value],
                },
            },
            "__internal__validate_refs_a1": {},
            "__internal__resolve_credentials_a1": {"a1": {"credential_id": agent_node.parameters["credential_id"]}},
        }
        return http_node, agent_node, graph, dependency_results

    @pytest.mark.asyncio
    async def test_agent_prompt_redacts_echoed_bearer_credential(
        self,
        monkeypatch: pytest.MonkeyPatch,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """The dispatched agent prompt must match the redacted activity query data."""
        _mock_temporal_workflow.patched.return_value = True
        bearer_value = "test-only-echoed-bearer-credential"
        http_node, agent_node, graph, dependency_results = self._echo_credential_workflow_fixtures(bearer_value)
        orchestrator = _make_workflow()
        orchestrator._project_id = str(uuid4())
        orchestrator.execution_id = str(uuid4())
        orchestrator._secret_values = set()
        dispatched_prompts: list[str] = []

        def execute_activity(
            activity: object,
            *,
            args: list[Any],
            activity_id: str,
            **options: object,
        ) -> dict[str, Any]:
            if activity_id == "h1":
                echoed_value = args[0]["_resolved_credentials"]["extra_vars"]["bearer_token"]
                echoed_headers = {"Authorization": f"Bearer {echoed_value}"}
                return {"output": {"status_code": 200, "body": {"headers": echoed_headers}}}
            if activity_id == "a1":
                dispatched_prompts.append(args[0]["prompt"])
                return {"output": {"id": "test-invocation"}}
            return dependency_results[activity_id]

        monkeypatch.setattr(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=execute_activity),
        )
        http_task = asyncio.create_task(orchestrator._execute_node(http_node, graph))
        with patch.object(orchestrator, "_schedule_successors", new_callable=AsyncMock):
            await orchestrator._process_completed_task(http_task, {http_node.id: http_task}, graph)
        await orchestrator._execute_node(agent_node, graph)

        expected_body = {"headers": {"Authorization": f"Bearer {REDACTED}"}}
        expected_prompt = f"Summarize: {expected_body}"
        stored_http_output = orchestrator.get_activity_output(http_node.id)
        stored_agent_input = orchestrator.get_activity_input(agent_node.id)
        assert stored_http_output is not None
        assert stored_http_output["body"] == expected_body
        assert stored_agent_input is not None
        assert stored_agent_input["prompt"] == expected_prompt
        assert dispatched_prompts == [expected_prompt]
        _mock_temporal_workflow.patched.assert_any_call(AGENT_PROMPT_CREDENTIAL_SCRUB_PATCH)

    @pytest.mark.asyncio
    async def test_agent_prompt_keeps_legacy_dispatch_when_patch_disabled(
        self,
        monkeypatch: pytest.MonkeyPatch,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Pre-patch histories must replay without changing recorded activity inputs."""
        _mock_temporal_workflow.patched.return_value = False
        bearer_value = "test-only-echoed-bearer-credential"
        http_node, agent_node, graph, dependency_results = self._echo_credential_workflow_fixtures(bearer_value)
        orchestrator = _make_workflow()
        orchestrator._project_id = str(uuid4())
        orchestrator.execution_id = str(uuid4())
        orchestrator._secret_values = set()
        dispatched_prompts: list[str] = []

        def execute_activity(
            activity: object,
            *,
            args: list[Any],
            activity_id: str,
            **options: object,
        ) -> dict[str, Any]:
            if activity_id == "h1":
                echoed_value = args[0]["_resolved_credentials"]["extra_vars"]["bearer_token"]
                echoed_headers = {"Authorization": f"Bearer {echoed_value}"}
                return {"output": {"status_code": 200, "body": {"headers": echoed_headers}}}
            if activity_id == "a1":
                dispatched_prompts.append(args[0]["prompt"])
                return {"output": {"id": "test-invocation"}}
            return dependency_results[activity_id]

        monkeypatch.setattr(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=execute_activity),
        )
        http_task = asyncio.create_task(orchestrator._execute_node(http_node, graph))
        with patch.object(orchestrator, "_schedule_successors", new_callable=AsyncMock):
            await orchestrator._process_completed_task(http_task, {http_node.id: http_task}, graph)
        await orchestrator._execute_node(agent_node, graph)

        raw_body = {"headers": {"Authorization": f"Bearer {bearer_value}"}}
        assert dispatched_prompts == [f"Summarize: {raw_body}"]


class TestResolveAndInjectUniqueActivityIds:
    """Credential and integration resolution must use per-node activity IDs.

    When two AAP nodes fan out in parallel from the same predecessor, both call
    _resolve_and_inject_credentials / _resolve_and_inject_integration concurrently.
    Temporal requires activity IDs to be unique within a workflow execution, so
    hardcoded IDs cause a collision that silently blocks the second node.
    """

    @pytest.mark.asyncio
    async def test_credential_resolution_uses_node_specific_activity_id(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Each credential resolution call must include the node ID in its activity_id."""
        _mock_temporal_workflow.execute_activity = AsyncMock(return_value={"node_a": {"token": "t"}})

        wf = _make_workflow()
        wf._project_id = "proj-1"
        wf._secret_values = set()
        node = ActivityNode("node_a", "aap_job_template", {"credential_id": "cred-1"})

        await wf._resolve_and_inject_credentials(node, dict(node.parameters))

        call_kwargs = _mock_temporal_workflow.execute_activity.call_args
        assert call_kwargs.kwargs["activity_id"] == "__internal__resolve_credentials_node_a"

    @pytest.mark.asyncio
    async def test_integration_resolution_uses_node_specific_activity_id(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Each integration resolution call must include the node ID in its activity_id."""
        _mock_temporal_workflow.execute_activity = AsyncMock(
            return_value={"base_url": "https://aap.example.com", "verify_ssl": True}
        )

        wf = _make_workflow()
        node = ActivityNode("node_b", "aap_job_template", {"integration_id": "int-1"})

        await wf._resolve_and_inject_integration(node, dict(node.parameters))

        call_kwargs = _mock_temporal_workflow.execute_activity.call_args
        assert call_kwargs.kwargs["activity_id"] == "__internal__resolve_integration_node_b"

    @pytest.mark.asyncio
    async def test_parallel_aap_nodes_get_distinct_credential_activity_ids(
        self,
        _mock_temporal_workflow: MagicMock,  # noqa: PT019
    ) -> None:
        """Two concurrent AAP nodes must not collide on credential activity IDs."""
        _mock_temporal_workflow.execute_activity = AsyncMock(
            side_effect=[
                {"aap_1": {"token": "t1"}},
                {"aap_2": {"token": "t2"}},
            ]
        )

        wf = _make_workflow()
        wf._project_id = "proj-1"
        wf._secret_values = set()

        node_1 = ActivityNode("aap_1", "aap_job_template", {"credential_id": "cred-1"})
        node_2 = ActivityNode("aap_2", "aap_job_template", {"credential_id": "cred-2"})

        await asyncio.gather(
            wf._resolve_and_inject_credentials(node_1, dict(node_1.parameters)),
            wf._resolve_and_inject_credentials(node_2, dict(node_2.parameters)),
        )

        activity_ids = [call.kwargs["activity_id"] for call in _mock_temporal_workflow.execute_activity.call_args_list]
        assert "__internal__resolve_credentials_aap_1" in activity_ids
        assert "__internal__resolve_credentials_aap_2" in activity_ids
        assert len(set(activity_ids)) == 2


class TestExtractFailureOutput:
    """Tests for _extract_failure_output — extracts output from ApplicationError or falls back."""

    def test_extracts_output_from_app_error_details(self) -> None:
        """When app_error.details contains an 'output' dict, return it."""
        wf = _make_workflow()
        graph = _build_chain_graph()
        app_error = ApplicationError("boom", {"output": {"response_code": 500, "body": "err"}}, type="TaskError")

        result = wf._extract_failure_output("node_a", app_error, graph)

        assert result == {"response_code": 500, "body": "err"}

    def test_returns_empty_model_when_no_app_error(self) -> None:
        """When app_error is None, fall back to _build_empty_node_output."""
        wf = _make_workflow()
        graph = _build_chain_graph()

        result = wf._extract_failure_output("node_a", None, graph)

        assert isinstance(result, dict)

    def test_returns_empty_model_when_details_lack_output_key(self) -> None:
        """When app_error.details has no 'output' key, fall back to empty model."""
        wf = _make_workflow()
        graph = _build_chain_graph()
        app_error = ApplicationError("boom", {"error": "some error"}, type="TaskError")

        result = wf._extract_failure_output("node_a", app_error, graph)

        assert isinstance(result, dict)
        assert "response_code" not in result

    def test_failed_loop_body_output_is_available_by_iteration(self) -> None:
        """A failed loop-body node keeps its structured output in iteration history."""
        wf = _make_workflow()
        graph = _build_chain_graph()
        app_error = ApplicationError(
            "boom",
            {"output": {"response_code": 500, "body": "err"}},
            type="TaskError",
        )

        wf._handle_node_failure("node_a", app_error, graph, pending_tasks={}, continue_on_failure=True)

        assert wf.get_activity_output("node_a", 0) == {
            "response_code": 500,
            "body": "err",
            "status": "failed",
            "error": "boom",
        }

    def test_invalid_mapping_does_not_break_workflow_failure_handling(self) -> None:
        """Failure fallback must not evaluate an already-invalid output mapping."""
        wf = _make_workflow()
        graph = _build_chain_graph()
        graph = _build_chain_graph({"value": "${result.stdout_json.value}"})

        result = wf._extract_failure_output("node_a", None, graph)

        assert result["stdout_json"] is None

    def test_valid_mapping_is_preserved_in_workflow_failure_handling(self) -> None:
        """Failure fallback must retain aliases used by downstream recovery steps."""
        wf = _make_workflow()
        graph = _build_chain_graph()
        graph = _build_chain_graph({"value": "${result.stdout}"})

        result = wf._extract_failure_output("node_a", None, graph)

        assert result == {"value": None}


class TestEvaluatePredecessor:
    """Tests for _evaluate_predecessor — all return paths."""

    def test_skipped_predecessor_returns_none(self) -> None:
        wf = _make_workflow(skipped_nodes={"node_a"})
        graph = _build_chain_graph()

        assert wf._evaluate_predecessor("node_a", graph) is None

    def test_cof_failed_predecessor_returns_true(self) -> None:
        wf = _make_workflow(failed_nodes={"node_a": "error"})
        wf._cof_failed_nodes.add("node_a")
        graph = _build_chain_graph()

        assert wf._evaluate_predecessor("node_a", graph) is True

    def test_failed_non_cof_predecessor_returns_none(self) -> None:
        wf = _make_workflow(failed_nodes={"node_a": "error"})
        graph = _build_chain_graph()

        assert wf._evaluate_predecessor("node_a", graph) is None

    def test_completed_predecessor_returns_true(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("node_a", {"status": "completed"})
        graph = _build_chain_graph()

        assert wf._evaluate_predecessor("node_a", graph) is True

    def test_iterating_loop_predecessor_returns_false(self) -> None:
        wf = _make_workflow()
        wf.resolver.set_namespace("node_a", {"status": "iterating"})
        wf.node_control_data["node_a"] = {"next_port": "iterate"}
        graph = _build_chain_graph()

        assert wf._evaluate_predecessor("node_a", graph) is False

    def test_unreachable_predecessor_marked_skipped_returns_none(self) -> None:
        graph = _build_chain_graph()
        wf = _make_workflow(skipped_nodes={"node_a"})

        result = wf._evaluate_predecessor("node_b", graph)

        assert result is None
        assert "node_b" in wf.skipped_nodes

    def test_pending_predecessor_returns_false(self) -> None:
        wf = _make_workflow()
        graph = _build_chain_graph()
        wf.resolver.set_namespace("trigger", {"status": "completed"})

        assert wf._evaluate_predecessor("node_a", graph) is False


class TestPropagateLoopBodyFailureExtended:
    """Extended coverage: nested recursion and no-namespace edge case."""

    def test_nested_loop_failure_propagates_to_outer_loop(self) -> None:
        """Inner body fails → inner loop marked failed → recursion marks outer loop failed."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "outer_loop",
            {"id": "outer_loop", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}},
        )
        backend.add_node(
            "inner_loop",
            {"id": "inner_loop", "type": "loop", "parameters": {"type": "for_each", "items": ["x"]}},
        )
        backend.add_node("inner_body", {"id": "inner_body", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "outer_loop")
        backend.add_edge("outer_loop", "inner_loop", {"from_port": "iterate"})
        backend.add_edge("inner_loop", "inner_body", {"from_port": "iterate"})
        backend.add_edge("inner_body", "inner_loop", {"to_port": "iterate"})
        backend.add_edge("inner_loop", "outer_loop", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["inner_body"] = "inner_loop"
        wf.loop_body_map["inner_loop"] = "outer_loop"
        wf.resolver.set_namespace("outer_loop", {"status": "iterating"})
        wf.resolver.set_namespace("inner_loop", {"status": "iterating"})
        wf.node_control_data["outer_loop"] = {"next_port": "iterate"}
        wf.node_control_data["inner_loop"] = {"next_port": "iterate"}
        wf._build_converge_branch_nodes_index(graph)

        wf._propagate_loop_body_failure("inner_body", graph)

        assert "inner_loop" in wf.failed_nodes
        assert "outer_loop" in wf.failed_nodes

    def test_propagation_when_parent_loop_has_no_namespace(self) -> None:
        """Parent loop has no namespace yet — failure still marks it without crashing."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}},
        )
        backend.add_node("body", {"id": "body", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("loop_node", "body", {"from_port": "iterate"})
        backend.add_edge("body", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body"] = "loop_node"
        wf._build_converge_branch_nodes_index(graph)

        wf._propagate_loop_body_failure("body", graph)

        assert "loop_node" in wf.failed_nodes


class TestHandleNodeFailureLoopPropagation:
    """Verify _handle_node_failure respects cancellation/CoF guards for loop propagation."""

    def _build_loop_with_body(self) -> tuple[WorkflowGraph, OrchestratorWorkflow]:
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node(
            "loop_node",
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a"]}},
        )
        backend.add_node("body", {"id": "body", "type": "script_python", "parameters": {}})
        backend.add_edge("trigger", "loop_node")
        backend.add_edge("loop_node", "body", {"from_port": "iterate"})
        backend.add_edge("body", "loop_node", {"to_port": "iterate"})
        graph = WorkflowGraph(backend)

        wf = _make_workflow()
        wf.loop_body_map["body"] = "loop_node"
        wf.resolver.set_namespace("loop_node", {"status": "iterating"})
        wf.node_control_data["loop_node"] = {"next_port": "iterate"}
        wf._build_converge_branch_nodes_index(graph)
        return graph, wf

    def test_cancelled_body_node_does_not_propagate_to_parent_loop(self) -> None:
        """Cancellation should NOT mark the parent loop as failed."""
        graph, wf = self._build_loop_with_body()
        error = ApplicationError("cancelled", type="InvocationCancelledError")

        wf._handle_node_failure("body", error, graph)

        assert "loop_node" not in wf.failed_nodes

    def test_cof_body_failure_does_not_propagate_to_parent_loop(self) -> None:
        """Body node with continue_on_failure=True should NOT propagate failure to parent loop."""
        graph, wf = self._build_loop_with_body()
        error = Exception("body failed")

        wf._handle_node_failure("body", error, graph, continue_on_failure=True)

        assert "loop_node" not in wf.failed_nodes
        assert "body" in wf._cof_failed_nodes

    def test_non_cof_body_failure_propagates_to_parent_loop(self) -> None:
        """Body node failure without CoF DOES propagate failure to parent loop."""
        graph, wf = self._build_loop_with_body()
        error = Exception("body failed")

        wf._handle_node_failure("body", error, graph)

        assert "loop_node" in wf.failed_nodes


class TestArePredecessorsCompleteAnyStrategy:
    """ANY strategy with failed non-CoF predecessor still converges when n_required met."""

    def test_any_strategy_converges_despite_failed_non_cof_predecessor(self) -> None:
        """A failed non-CoF predecessor should not block ANY convergence."""
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
        backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
        backend.add_node("node_c", {"id": "node_c", "type": "script_python", "parameters": {}})
        backend.add_node(
            "converge",
            {"id": "converge", "type": "converge", "parameters": {"strategy": "any", "n_required": 1}},
        )
        backend.add_edge("trigger", "node_a")
        backend.add_edge("trigger", "node_b")
        backend.add_edge("trigger", "node_c")
        backend.add_edge("node_a", "converge")
        backend.add_edge("node_b", "converge")
        backend.add_edge("node_c", "converge")
        graph = WorkflowGraph(backend)

        wf = _make_workflow(failed_nodes={"node_b": "error"})
        wf.resolver.set_namespace("node_a", {"status": "completed"})
        wf.resolver.set_namespace("node_b", {"status": "failed"})

        assert wf._are_predecessors_complete("converge", graph) is True
