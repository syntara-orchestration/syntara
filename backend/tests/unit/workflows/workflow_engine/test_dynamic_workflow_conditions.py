"""Unit tests for OrchestratorWorkflow condition routing and skip propagation (task 6.3).

Tests cover:
- Condition routing (true/false branches)
- Skip propagation (non-taken branch nodes marked skipped)
"""

import asyncio
from collections.abc import Generator
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from syntara.workflow_core.graph import WorkflowGraph
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from tests.unit.workflows.workflow_engine.conftest import init_workflow_runtime


@pytest.fixture(autouse=True)
def _mock_temporal_workflow() -> Generator[MagicMock]:
    """Mock the Temporal workflow module to avoid 'Not in workflow event loop' errors."""
    mock_logger = MagicMock()
    with patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf:
        mock_wf.logger = mock_logger
        mock_wf.info.return_value = MagicMock(workflow_id="test-wf-id")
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
    wf._deferred_skip_successors = set()
    init_workflow_runtime(wf)
    wf.pre_resolved_outputs = {}
    wf.stop_after_nodes = set()
    return wf


def _build_condition_graph() -> WorkflowGraph:
    """Build: trigger -> condition -> (true: true_branch, false: false_branch)."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond", {"id": "cond", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("true_branch", {"id": "true_branch", "type": "script_python", "parameters": {}})
    backend.add_node("false_branch", {"id": "false_branch", "type": "script_python", "parameters": {}})
    backend.add_edge("trigger", "cond", None)
    backend.add_edge("cond", "true_branch", {"from_port": "true"})
    backend.add_edge("cond", "false_branch", {"from_port": "false"})
    return WorkflowGraph(backend)


def _build_condition_with_downstream_graph() -> WorkflowGraph:
    """Build: trigger -> condition -> (true: A -> C, false: B -> D)."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond", {"id": "cond", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("true_node", {"id": "true_node", "type": "script_python", "parameters": {}})
    backend.add_node("false_node", {"id": "false_node", "type": "script_python", "parameters": {}})
    backend.add_node("true_downstream", {"id": "true_downstream", "type": "script_python", "parameters": {}})
    backend.add_node("false_downstream", {"id": "false_downstream", "type": "script_python", "parameters": {}})
    backend.add_edge("trigger", "cond", None)
    backend.add_edge("cond", "true_node", {"from_port": "true"})
    backend.add_edge("cond", "false_node", {"from_port": "false"})
    backend.add_edge("true_node", "true_downstream", None)
    backend.add_edge("false_node", "false_downstream", None)
    return WorkflowGraph(backend)


def _build_shared_successor_graph(node_type: str, port_a: str, port_b: str) -> WorkflowGraph:
    """Build: trigger -> branch_node -> (port_a AND port_b both -> shared) -> shared_downstream.

    Both outgoing ports of the branch node are wired to the *same* successor,
    mirroring a workflow where a user connects both the approved and rejected
    branches of an approval node to one target.
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("branch_node", {"id": "branch_node", "type": node_type, "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "script", "parameters": {}})
    backend.add_node("shared_downstream", {"id": "shared_downstream", "type": "script", "parameters": {}})
    backend.add_edge("trigger", "branch_node", None)
    backend.add_edge("branch_node", "shared", {"from_port": port_a})
    backend.add_edge("branch_node", "shared", {"from_port": port_b})
    backend.add_edge("shared", "shared_downstream", None)
    return WorkflowGraph(backend)


def _build_condition_approval_rejoin_graph() -> WorkflowGraph:
    """Build: trigger -> cond -> (true: approval -[approved]-> shared, false: shared).

    One condition branch runs an approval before reaching "shared"; the other
    branch connects directly to the same "shared" node.
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond", {"id": "cond", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("approval", {"id": "approval", "type": "approval", "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "script", "parameters": {}})
    backend.add_edge("trigger", "cond", None)
    backend.add_edge("cond", "approval", {"from_port": "true"})
    backend.add_edge("cond", "shared", {"from_port": "false"})
    backend.add_edge("approval", "shared", {"from_port": "approved"})
    return WorkflowGraph(backend)


def _build_condition_parallel_rejoin_graph() -> WorkflowGraph:
    """Build: trigger -> (cond, fast) -> shared; cond false also targets shared.

    The fast branch can schedule ``shared`` before the condition resolves.
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond", {"id": "cond", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("fast", {"id": "fast", "type": "script", "parameters": {}})
    backend.add_node("taken", {"id": "taken", "type": "script", "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "script", "parameters": {}})
    backend.add_edge("trigger", "cond", None)
    backend.add_edge("trigger", "fast", None)
    backend.add_edge("cond", "taken", {"from_port": "true"})
    backend.add_edge("cond", "shared", {"from_port": "false"})
    backend.add_edge("fast", "shared", None)
    return WorkflowGraph(backend)


def _build_deferred_skip_upstream_condition_graph() -> WorkflowGraph:
    """Build: trigger fans to cond_a and x; shared join deferred until cond_b dies.

    Ordering-sensitive graph from review feedback: cond_a can defer skipping
    ``shared`` while cond_b is still pending, then x skipping cond_b must
    re-evaluate ``shared`` so the ALL converge can still run.
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("x", {"id": "x", "type": "condition", "parameters": {"expr": "false"}})
    backend.add_node("cond_a", {"id": "cond_a", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("cond_b", {"id": "cond_b", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("x_other", {"id": "x_other", "type": "script", "parameters": {}})
    backend.add_node("a_taken", {"id": "a_taken", "type": "script", "parameters": {}})
    backend.add_node("b_taken", {"id": "b_taken", "type": "script", "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "script", "parameters": {}})
    backend.add_node("conv", {"id": "conv", "type": "converge", "parameters": {"strategy": "all"}})
    backend.add_edge("trigger", "x", None)
    backend.add_edge("trigger", "cond_a", None)
    backend.add_edge("x", "cond_b", {"from_port": "true"})
    backend.add_edge("x", "x_other", {"from_port": "false"})
    backend.add_edge("cond_a", "a_taken", {"from_port": "true"})
    backend.add_edge("cond_a", "shared", {"from_port": "false"})
    backend.add_edge("cond_b", "b_taken", {"from_port": "true"})
    backend.add_edge("cond_b", "shared", {"from_port": "false"})
    backend.add_edge("a_taken", "conv", None)
    backend.add_edge("b_taken", "conv", None)
    backend.add_edge("shared", "conv", None)
    return WorkflowGraph(backend)


def _build_shared_converge_join_graph() -> WorkflowGraph:
    """Build: two conditions join into a CONVERGE node instead of a script."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond_a", {"id": "cond_a", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("cond_b", {"id": "cond_b", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("a_taken", {"id": "a_taken", "type": "script", "parameters": {}})
    backend.add_node("b_taken", {"id": "b_taken", "type": "script", "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "converge", "parameters": {"strategy": "all"}})
    backend.add_node("downstream", {"id": "downstream", "type": "script", "parameters": {}})
    backend.add_edge("trigger", "cond_a", None)
    backend.add_edge("trigger", "cond_b", None)
    backend.add_edge("cond_a", "a_taken", {"from_port": "true"})
    backend.add_edge("cond_a", "shared", {"from_port": "false"})
    backend.add_edge("cond_b", "b_taken", {"from_port": "true"})
    backend.add_edge("cond_b", "shared", {"from_port": "false"})
    backend.add_edge("shared", "downstream", None)
    return WorkflowGraph(backend)


def _build_mutual_defer_graph() -> WorkflowGraph:
    """Build: trigger -> (cond_a, cond_b) -> shared false-port join -> converge.

    Both conditions route "true" away from the shared join node on their
    respective "false" ports, so shared is unreachable once both complete.
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("cond_a", {"id": "cond_a", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("cond_b", {"id": "cond_b", "type": "condition", "parameters": {"expr": "true"}})
    backend.add_node("a_taken", {"id": "a_taken", "type": "script", "parameters": {}})
    backend.add_node("b_taken", {"id": "b_taken", "type": "script", "parameters": {}})
    backend.add_node("shared", {"id": "shared", "type": "script", "parameters": {}})
    backend.add_node("conv", {"id": "conv", "type": "converge", "parameters": {"strategy": "all"}})
    backend.add_edge("trigger", "cond_a", None)
    backend.add_edge("trigger", "cond_b", None)
    backend.add_edge("cond_a", "a_taken", {"from_port": "true"})
    backend.add_edge("cond_a", "shared", {"from_port": "false"})
    backend.add_edge("cond_b", "b_taken", {"from_port": "true"})
    backend.add_edge("cond_b", "shared", {"from_port": "false"})
    backend.add_edge("a_taken", "conv", None)
    backend.add_edge("b_taken", "conv", None)
    backend.add_edge("shared", "conv", None)
    return WorkflowGraph(backend)


def _build_linear_graph() -> WorkflowGraph:
    """Build: trigger -> node_a -> node_b (linear chain)."""
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node("node_a", {"id": "node_a", "type": "script_python", "parameters": {}})
    backend.add_node("node_b", {"id": "node_b", "type": "script_python", "parameters": {}})
    backend.add_edge("trigger", "node_a", None)
    backend.add_edge("node_a", "node_b", None)
    return WorkflowGraph(backend)


def _run_schedule_successors(
    wf: OrchestratorWorkflow,
    completed_node_id: str,
    graph: WorkflowGraph,
    pending: dict[str, asyncio.Task[Any]],
) -> None:
    """Run _schedule_successors in a fresh event loop, cleaning up tasks after."""
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(wf._schedule_successors(completed_node_id, graph, pending))
    finally:
        for task in pending.values():
            task.cancel()
        loop.close()


# ---------------------------------------------------------------------------
# Tests: Condition routing
# ---------------------------------------------------------------------------


class TestConditionRouting:
    """Test condition node routes to true/false branches based on control data."""

    def test_true_branch_successor_scheduled(self) -> None:
        """When condition routes to 'true', only true_branch is scheduled."""
        wf = _make_workflow()
        graph = _build_condition_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        assert "true_branch" in pending
        assert "false_branch" not in pending

    def test_false_branch_successor_scheduled(self) -> None:
        """When condition routes to 'false', only false_branch is scheduled."""
        wf = _make_workflow()
        graph = _build_condition_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": False})
        wf.node_control_data["cond"] = {"next_port": "false"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        assert "false_branch" in pending
        assert "true_branch" not in pending

    def test_non_taken_branch_marked_skipped(self) -> None:
        """The non-taken branch node should be marked as skipped."""
        wf = _make_workflow()
        graph = _build_condition_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        assert "false_branch" in wf.skipped_nodes


# ---------------------------------------------------------------------------
# Tests: Skip propagation
# ---------------------------------------------------------------------------


class TestSkipPropagation:
    """Test that skipping propagates downstream through non-taken branches."""

    def test_downstream_of_skipped_branch_also_skipped(self) -> None:
        """Nodes downstream of a non-taken branch should also be skipped."""
        wf = _make_workflow()
        graph = _build_condition_with_downstream_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        assert "false_node" in wf.skipped_nodes
        assert "false_downstream" in wf.skipped_nodes

    def test_taken_branch_downstream_not_skipped(self) -> None:
        """Nodes on the taken branch should NOT be skipped."""
        wf = _make_workflow()
        graph = _build_condition_with_downstream_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        assert "true_node" not in wf.skipped_nodes
        assert "true_downstream" not in wf.skipped_nodes

    def test_mark_downstream_propagates_through_chain(self) -> None:
        """_mark_downstream_as_skipped propagates through a multi-node chain."""
        wf = _make_workflow()
        graph = _build_linear_graph()
        wf.skipped_nodes.add("node_a")

        wf._mark_downstream_as_skipped("node_a", graph)

        assert "node_b" in wf.skipped_nodes

    def test_approval_rejoin_node_runs_after_approved_decision(self) -> None:
        """A join node with an unused incoming link must still run.

        The condition takes the "true" port into the approval branch, which
        marks "shared"'s direct, non-taken-branch edge (from "false") as
        skipped. Once the approval is later approved, "shared" must still be
        scheduled through the "approved" port -- it has a live, pending path
        to it and is not actually unreachable.
        """
        wf = _make_workflow()
        graph = _build_condition_approval_rejoin_graph()
        wf.resolver.set_namespace("trigger", {})
        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        # Condition routes into the approval branch; "shared" is also the
        # direct target of the non-taken "false" port.
        _run_schedule_successors(wf, "cond", graph, pending)
        assert "approval" in pending
        assert "shared" not in pending

        # The approval is later approved.
        wf.resolver.set_namespace("approval", {"decision": "approved"})
        wf.node_control_data["approval"] = {"next_port": "approved"}
        pending.pop("approval", None)

        _run_schedule_successors(wf, "approval", graph, pending)

        assert "shared" in pending, "approved branch must still reach the shared downstream node"

    def test_parallel_branch_does_not_skip_successor_already_scheduled(self) -> None:
        """A join already queued by another branch must not be cancelled as skipped."""
        wf = _make_workflow()
        graph = _build_condition_parallel_rejoin_graph()
        wf.resolver.set_namespace("trigger", {})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf.resolver.set_namespace("fast", {})
        _run_schedule_successors(wf, "fast", graph, pending)
        assert "shared" in pending

        wf.resolver.set_namespace("cond", {"result": True})
        wf.node_control_data["cond"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond", graph, pending)

        assert "shared" not in wf.skipped_nodes
        assert "shared" in pending

    def test_unreachable_join_marked_skipped_when_both_conditions_defer(self) -> None:
        """Unreachable join must be skipped when two conditions both route away from it."""
        wf = _make_workflow()
        graph = _build_mutual_defer_graph()
        wf.resolver.set_namespace("trigger", {})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf.resolver.set_namespace("cond_a", {"result": True})
        wf.node_control_data["cond_a"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_a", graph, pending)

        wf.resolver.set_namespace("cond_b", {"result": True})
        wf.node_control_data["cond_b"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_b", graph, pending)

        assert "shared" in wf.skipped_nodes
        assert "shared" not in pending
        assert "conv" not in wf.skipped_nodes

    def test_deferred_join_reevaluated_when_co_predecessor_skipped_later(self) -> None:
        """A deferred join must be skipped once the last live predecessor dies."""
        wf = _make_workflow()
        graph = _build_deferred_skip_upstream_condition_graph()
        wf.resolver.set_namespace("trigger", {})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf.resolver.set_namespace("cond_a", {"result": True})
        wf.node_control_data["cond_a"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_a", graph, pending)

        assert "shared" not in wf.skipped_nodes
        assert "shared" in wf._deferred_skip_successors

        wf.resolver.set_namespace("x", {"result": False})
        wf.node_control_data["x"] = {"next_port": "false"}
        _run_schedule_successors(wf, "x", graph, pending)

        assert "shared" in wf.skipped_nodes
        assert "shared" not in wf._deferred_skip_successors
        assert "b_taken" in wf.skipped_nodes

        wf.resolver.set_namespace("a_taken", {})
        pending.pop("a_taken", None)
        _run_schedule_successors(wf, "a_taken", graph, pending)

        assert "conv" in pending, "ALL converge must run after the deferred join is skipped"

    def test_deferred_join_reevaluated_when_co_predecessor_fails(self) -> None:
        """Failure of a pending co-predecessor must still allow the deferred join to be skipped."""
        wf = _make_workflow()
        graph = _build_deferred_skip_upstream_condition_graph()
        wf.resolver.set_namespace("trigger", {})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf.resolver.set_namespace("cond_a", {"result": True})
        wf.node_control_data["cond_a"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_a", graph, pending)
        assert "shared" in wf._deferred_skip_successors

        wf.failed_nodes["cond_b"] = "boom"
        wf.resolver.set_namespace("cond_b", {"status": "failed", "error": "boom"})
        wf._reevaluate_deferred_skips(graph, pending)

        assert "shared" in wf.skipped_nodes

    def test_deferred_join_as_converge_node_skipped_when_unreachable(self) -> None:
        """When the shared join is a converge node, deferral must still resolve to skipped."""
        wf = _make_workflow()
        graph = _build_shared_converge_join_graph()
        wf.resolver.set_namespace("trigger", {})
        pending: dict[str, asyncio.Task[Any]] = {}

        wf.resolver.set_namespace("cond_a", {"result": True})
        wf.node_control_data["cond_a"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_a", graph, pending)

        wf.resolver.set_namespace("cond_b", {"result": True})
        wf.node_control_data["cond_b"] = {"next_port": "true"}
        _run_schedule_successors(wf, "cond_b", graph, pending)

        assert "shared" in wf.skipped_nodes
        assert "downstream" in wf.skipped_nodes


# ---------------------------------------------------------------------------
# Tests: Shared successor across both branches
# ---------------------------------------------------------------------------


class TestSharedSuccessorAcrossBranches:
    """A successor wired to both branch ports must run exactly once either way.

    The workflow designer allows connecting both outputs of a condition,
    approval, or switch node to the same target node. Whichever branch is
    taken, that shared successor (and anything downstream of it) must still
    be scheduled rather than skipped.
    """

    @pytest.mark.parametrize(
        ("node_type", "port_a", "port_b", "taken_port"),
        [
            ("condition", "true", "false", "true"),
            ("condition", "true", "false", "false"),
            ("approval", "approved", "rejected", "approved"),
            ("approval", "approved", "rejected", "rejected"),
            ("switch", "case_a", "case_b", "case_a"),
            ("switch", "case_a", "case_b", "case_b"),
        ],
    )
    def test_shared_successor_not_skipped_for_either_decision(
        self, node_type: str, port_a: str, port_b: str, taken_port: str
    ) -> None:
        """The shared successor and its downstream node must be scheduled, not skipped."""
        wf = _make_workflow()
        graph = _build_shared_successor_graph(node_type, port_a, port_b)
        wf.resolver.set_namespace("trigger", {})
        wf.node_control_data["branch_node"] = {"next_port": taken_port}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "branch_node", graph, pending)

        assert "shared" in pending
        assert "shared" not in wf.skipped_nodes
        assert "shared_downstream" not in wf.skipped_nodes


# ---------------------------------------------------------------------------
# Tests: String condition evaluation
# ---------------------------------------------------------------------------


class TestStringConditionEvaluation:
    """Test condition node with string comparison expressions."""

    def test_condition_with_string_template_resolves_correctly(self) -> None:
        """Condition node comparing string template values should evaluate correctly."""
        wf = _make_workflow()
        graph = _build_condition_graph()

        # Set up resolver with string value
        wf.resolver.set_namespace("trigger", {"status": "completed"})

        # Modify the condition node to use string comparison
        backend = graph._backend
        cond_data = backend.get_node_data("cond")
        cond_data["parameters"]["expr"] = '${trigger.status} == "completed"'

        # The condition should evaluate to true
        wf.node_control_data["cond"] = {"next_port": "true"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        # Should route through true branch
        assert "true_branch" in pending
        assert "false_branch" not in pending
        assert "false_branch" in wf.skipped_nodes

    def test_condition_with_mismatched_string_routes_false(self) -> None:
        """Condition node with non-matching string should route to false branch."""
        wf = _make_workflow()
        graph = _build_condition_graph()

        # Set up resolver with different string value
        wf.resolver.set_namespace("trigger", {"status": "failed"})

        # Modify the condition node to use string comparison
        backend = graph._backend
        cond_data = backend.get_node_data("cond")
        cond_data["parameters"]["expr"] = '${trigger.status} == "completed"'

        # The condition should evaluate to false
        wf.node_control_data["cond"] = {"next_port": "false"}
        pending: dict[str, asyncio.Task[Any]] = {}

        _run_schedule_successors(wf, "cond", graph, pending)

        # Should route through false branch
        assert "false_branch" in pending
        assert "true_branch" not in pending
        assert "true_branch" in wf.skipped_nodes
