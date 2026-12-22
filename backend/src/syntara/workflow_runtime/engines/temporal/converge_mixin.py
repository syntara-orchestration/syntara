"""Mixin encapsulating converge node orchestration logic.

Provides convergence gate evaluation, failure cascading,
timeout handling, and incomplete-predecessor skipping.
"""

import asyncio
import collections
from datetime import timedelta
from typing import Any

from temporalio import workflow

# Passed through for the reason given in dynamic_workflow.py: a module the
# sandbox reloads per run is never freed.
with workflow.unsafe.imports_passed_through():
    from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
    from syntara.workflow_core.models import (
        NODE_OUTPUT_MODELS,
        ConvergeStrategy,
        NodeOutput,
        NodeType,
    )
    from syntara.workflow_core.output_mapping import OutputMappingError
    from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
    from syntara.workflow_runtime.engines.temporal.constants import CONVERGE_TIMEOUT_REASON_MARKER
    from syntara.workflow_runtime.engines.temporal.node_settings_resolver import (
        resolve_continue_on_failure,
        resolve_wait_duration,
    )


class WorkflowConvergeMixin:
    """Mixin encapsulating converge node orchestration logic.

    Provides convergence gate evaluation, failure cascading,
    timeout handling, and incomplete-predecessor skipping.

    State attributes are declared as type annotations for mypy;
    initialization remains in ``OrchestratorWorkflow._initialize_state``.
    """

    failed_nodes: dict[str, str]
    skipped_nodes: set[str]
    resolver: NamespaceResolver
    node_inputs: dict[str, dict[str, Any]]
    failed_node_temporal_ids: dict[str, str]
    node_control_data: dict[str, dict[str, Any]]
    _runtime_settings: dict[str, Any]
    _cof_failed_nodes: set[str]
    _has_unhandled_failure: bool
    _timeout_tasks: dict[str, asyncio.Task[Any]]
    _converge_branch_nodes: dict[str, set[str]]
    _timed_out_converge_nodes: set[str]
    _detached_nodes: set[str]
    retry_context: dict[str, Any]
    _retry_replay_candidates: set[str]
    _retry_converge_failure_reasons: dict[str, str]
    _retry_converge_upstream_failures: dict[str, str]

    # Methods provided by OrchestratorWorkflow (resolved via MRO)
    def _are_predecessors_complete(self, node_id: str, graph: WorkflowGraph) -> bool: ...  # type: ignore[empty-body]

    def _source_temporal_activity_id(self, node: ActivityNode) -> str: ...  # type: ignore[empty-body]

    def _record_input_history(self, node: ActivityNode, resolved_parameters: dict[str, Any]) -> None: ...

    def _inputs_recorded_for_current_occurrence(self, node: ActivityNode) -> bool: ...  # type: ignore[empty-body]

    @staticmethod
    def _build_failure_output(
        output_model_class: type[NodeOutput], output_config: dict[str, str] | None
    ) -> dict[str, Any]:
        """Apply failure output mapping without allowing an invalid mapping to fail the workflow task."""
        try:
            return output_model_class().dump(output_config)
        except OutputMappingError:
            return output_model_class().model_dump()

    @staticmethod
    def _walk_downstream(start_node_id: str, graph: WorkflowGraph) -> set[str]: ...  # type: ignore[empty-body]

    async def _execute_node(self, node: ActivityNode, graph: WorkflowGraph) -> dict[str, Any]: ...  # type: ignore[empty-body]

    def _mark_downstream_as_skipped(
        self, start_node_id: str, graph: WorkflowGraph, boundary: set[str] | None = None
    ) -> None: ...

    @staticmethod
    def _collect_ancestors(node_id: str, graph: WorkflowGraph) -> set[str]:
        """BFS backward from a node to collect all of its ancestors (inclusive).

        Loop feedback edges (to_port == "iterate") create a cycle that would make
        every node in the loop appear as an ancestor of every other node in the
        same loop, collapsing the parallel-section calculation to empty. Ignore
        those edges so the fork (e.g. the loop node) is correctly identified.
        """
        ancestors: set[str] = set()
        queue = collections.deque([node_id])
        while queue:
            current = queue.popleft()
            if current in ancestors:
                continue
            ancestors.add(current)
            for pred_id in graph.get_predecessors(current):
                # Skip loop feedback edges that would create a cycle
                outgoing = graph.get_outgoing_edges(pred_id)
                is_feedback = any(
                    edge.get("to") == current and edge.get("to_port") == "iterate" for edge in outgoing
                )
                if is_feedback:
                    continue
                queue.append(pred_id)
        return ancestors

    def _build_converge_branch_nodes_index(self, graph: WorkflowGraph) -> None:
        """Build a reverse index mapping parallel-section nodes to their converge nodes.

        For each converge node the "parallel section" is the set of nodes
        between the fork point and the converge.  The fork is identified by
        intersecting the ancestor sets of each direct predecessor — the common
        ancestors are the fork and everything above it, so the parallel section
        is the union minus the intersection.

        For single-predecessor converge nodes the direct predecessor is used.
        """
        for node in graph.get_all_nodes():
            if node.type != NodeType.CONVERGE:
                continue
            direct_preds = graph.get_predecessors(node.id)
            if len(direct_preds) <= 1:
                for pred_id in direct_preds:
                    self._converge_branch_nodes.setdefault(pred_id, set()).add(node.id)
                continue
            ancestor_sets = [self._collect_ancestors(pid, graph) for pid in direct_preds]
            common = ancestor_sets[0].copy()
            for s in ancestor_sets[1:]:
                common &= s
            parallel_section: set[str] = set()
            for s in ancestor_sets:
                parallel_section |= s - common
            for pred_id in parallel_section:
                self._converge_branch_nodes.setdefault(pred_id, set()).add(node.id)

    def _handle_converge_timeout(
        self,
        scheduled_node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Start a converge timeout when a parallel-section node is first scheduled."""
        converge_ids = self._converge_branch_nodes.get(scheduled_node_id)
        if not converge_ids:
            return
        for converge_id in sorted(converge_ids):
            if converge_id in self._timeout_tasks:
                continue
            if converge_id in self.failed_nodes or converge_id in self.skipped_nodes:
                continue
            converge_node = graph.get_node(converge_id)
            timeout_seconds = float(resolve_wait_duration(converge_node, self._runtime_settings))
            workflow.logger.info(f"Starting converge timeout for {converge_id}: {timeout_seconds}s")
            self._timeout_tasks[converge_id] = asyncio.create_task(
                self._converge_timeout_handler(converge_id, graph, timeout_seconds, pending_tasks)
            )

    def _check_converge_successors(
        self,
        failed_node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]] | None = None,
    ) -> None:
        """Check if any reachable converge node should fail after a node failure.

        Uses BFS through skipped/failed intermediate nodes to find converge
        nodes that are not direct successors of the failed node.
        """
        visited: set[str] = set()
        queue = collections.deque([failed_node_id])

        while queue:
            current_id = queue.popleft()
            if current_id in visited:
                continue
            visited.add(current_id)

            for succ_id in graph.get_successors(current_id):
                if succ_id in visited:
                    continue
                succ_node = graph.get_node(succ_id)

                if succ_node.type == NodeType.CONVERGE:
                    if succ_id in self.failed_nodes or self.resolver.has_namespace(succ_id):
                        continue
                    failure_message = self._converge_failure_message(
                        succ_id,
                        succ_node,
                        graph,
                        upstream_failure_id=failed_node_id,
                    )
                    if (
                        failure_message is not None
                        and self._is_retry_converge_candidate(succ_id)
                        and pending_tasks is not None
                    ):
                        self._schedule_retry_converge_failure(
                            succ_id,
                            succ_node,
                            graph,
                            pending_tasks,
                            failure_message,
                            upstream_failure_id=failed_node_id,
                        )
                        continue
                    self._evaluate_converge_failure(
                        succ_id,
                        succ_node,
                        graph,
                        pending_tasks,
                        upstream_failure_id=failed_node_id,
                    )
                elif succ_id in self.skipped_nodes or succ_id in self.failed_nodes:
                    queue.append(succ_id)

    def _evaluate_converge_failure(
        self,
        converge_id: str,
        converge_node: ActivityNode,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]] | None = None,
        *,
        upstream_failure_id: str | None = None,
    ) -> None:
        """Evaluate whether a converge node should fail.

        Args:
            converge_id: ID of the converge node to evaluate.
            converge_node: The converge node object.
            graph: Workflow graph.
            pending_tasks: Currently executing tasks.
            upstream_failure_id: When set, this converge was reached via BFS from
                a failed node through skipped/failed intermediates.  For ALL
                strategy this means a branch is dead and the converge should fail.
                When ``None``, only direct predecessor failures are checked.

        """
        error_msg = self._converge_failure_message(
            converge_id,
            converge_node,
            graph,
            upstream_failure_id=upstream_failure_id,
        )
        defer_to_retry = self._is_retry_converge_candidate(converge_id) and pending_tasks is not None
        if error_msg is not None and not defer_to_retry:
            self._fail_converge_node(
                converge_id,
                error_msg,
                graph,
                pending_tasks,
                input_parameters=converge_node.parameters,
            )

    def _converge_failure_message(
        self,
        converge_id: str,
        converge_node: ActivityNode,
        graph: WorkflowGraph,
        *,
        upstream_failure_id: str | None = None,
    ) -> str | None:
        """Return the current gate failure, if enough state already proves one."""
        strategy = converge_node.parameters.get("strategy", ConvergeStrategy.ALL)
        predecessor_ids = graph.get_predecessors(converge_id)
        if strategy == ConvergeStrategy.ALL:
            failed_preds = [p for p in predecessor_ids if p in self.failed_nodes and p not in self._cof_failed_nodes]
            # A retry that re-runs this join (downstream of a selected point,
            # so not a replay candidate) must wait for the selected branch.
            # Restoring an unselected sibling as failed would otherwise
            # fail-fast and detach that in-flight work, which the safety net
            # then records as cancelled. Replay-candidate joins still fail-fast
            # so source comparison can run; live runs keep the original fail-fast.
            if (
                failed_preds or (upstream_failure_id and upstream_failure_id not in self._cof_failed_nodes)
            ) and self._retry_all_gate_should_wait(converge_id, predecessor_ids):
                return None
            if failed_preds:
                return (
                    f"Converge node {converge_id}: predecessor(s) "
                    f"{', '.join(failed_preds)} failed, "
                    "ALL strategy requires every branch to succeed"
                )
            if upstream_failure_id and upstream_failure_id not in self._cof_failed_nodes:
                return (
                    f"Converge node {converge_id}: upstream node "
                    f"{upstream_failure_id} failed, "
                    "ALL strategy requires every branch to succeed"
                )

        if self._all_predecessors_terminal(predecessor_ids) and not self._are_predecessors_complete(converge_id, graph):
            n_req = converge_node.parameters.get("n_required", "?")
            successes = self._count_successful_predecessors(predecessor_ids)
            return (
                f"Converge node {converge_id}: required {n_req} successful branches, "
                f"got {successes} (failures excluded)"
            )
        return None

    def _is_retry_converge_candidate(self, node_id: str) -> bool:
        """Whether this retry must compare source metadata before failing a gate."""
        return bool(self.retry_context) and node_id in self._retry_replay_candidates

    def _retry_all_gate_should_wait(self, converge_id: str, predecessor_ids: list[str]) -> bool:
        """Whether a retry ALL-join must wait for selected work before failing.

        True only for a retry whose join is being re-evaluated (not restored)
        and still has a non-terminal predecessor. That predecessor is the
        selected path; failing now would cancel it.
        """
        return (
            bool(self.retry_context)
            and not self._is_retry_converge_candidate(converge_id)
            and not self._all_predecessors_terminal(predecessor_ids)
        )

    def _is_selected_retry_path_node(self, node_id: str, graph: WorkflowGraph) -> bool:
        """Whether this node is a selected retry point or downstream of one."""
        if not self.retry_context:
            return False
        selected = list(self.retry_context.get("eligible_point_ids") or [])
        if node_id in selected:
            return True
        return any(node_id in self._walk_downstream(point, graph) for point in selected)

    def _schedule_retry_converge_failure(
        self,
        node_id: str,
        node: ActivityNode,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
        error_message: str,
        *,
        upstream_failure_id: str | None = None,
    ) -> None:
        """Defer a retry candidate's gate failure until its source state is compared."""
        self._retry_converge_failure_reasons[node_id] = error_message
        if upstream_failure_id is not None:
            self._retry_converge_upstream_failures[node_id] = upstream_failure_id
        if node_id in pending_tasks:
            return
        pending_tasks[node_id] = asyncio.create_task(self._execute_node(node, graph))

    def _retry_converge_gate_is_decided(
        self,
        node_id: str,
        resolved_parameters: dict[str, Any],
        graph: WorkflowGraph,
    ) -> bool:
        """Whether resolved gate parameters have enough current state to decide."""
        predecessor_ids = graph.get_predecessors(node_id)
        strategy = resolved_parameters.get("strategy") or ConvergeStrategy.ALL
        if strategy != ConvergeStrategy.ANY:
            upstream_failure_id = self._retry_converge_upstream_failures.get(node_id)
            if upstream_failure_id and upstream_failure_id not in self._cof_failed_nodes:
                return True
            if any(
                pred_id in self.failed_nodes and pred_id not in self._cof_failed_nodes for pred_id in predecessor_ids
            ):
                return True
            return self._all_predecessors_terminal(predecessor_ids)

        n_required = resolved_parameters.get("n_required")
        if n_required is not None and self._count_successful_predecessors(predecessor_ids) >= int(n_required):
            return True
        return self._all_predecessors_terminal(predecessor_ids)

    def _retry_converge_gate_failure(
        self,
        node_id: str,
        resolved_parameters: dict[str, Any],
        graph: WorkflowGraph,
        upstream_failure_id: str | None = None,
    ) -> str | None:
        """Re-evaluate a deferred retry gate failure using the resolved config."""
        predecessor_ids = graph.get_predecessors(node_id)
        strategy = resolved_parameters.get("strategy") or ConvergeStrategy.ALL
        is_any = strategy == ConvergeStrategy.ANY

        if not is_any:
            if upstream_failure_id and upstream_failure_id not in self._cof_failed_nodes:
                return (
                    f"Converge node {node_id}: upstream node "
                    f"{upstream_failure_id} failed, ALL strategy requires every branch to succeed"
                )
            failed_branches = [
                failed_id
                for failed_id in self.failed_nodes
                if failed_id in predecessor_ids and failed_id not in self._cof_failed_nodes
            ]
            if failed_branches:
                return (
                    f"Converge node {node_id}: predecessor path(s) "
                    f"{', '.join(failed_branches)} failed, "
                    "ALL strategy requires every branch to succeed"
                )

        if not self._all_predecessors_terminal(predecessor_ids):
            return None

        successes = self._count_successful_predecessors(predecessor_ids)
        if is_any:
            n_required = resolved_parameters.get("n_required")
            required = int(n_required) if n_required is not None else len(predecessor_ids) + 1
        else:
            required = len(predecessor_ids)

        if successes < required:
            return (
                f"Converge node {node_id}: required {required} successful branches, got {successes} (failures excluded)"
            )
        return None

    def _is_loop_still_iterating(self, node_id: str) -> bool:
        """Return True if ``node_id`` is a loop whose last routing was ``iterate``."""
        control = self.node_control_data.get(node_id, {})
        return control.get("next_port") == "iterate"

    def _all_predecessors_terminal(self, predecessor_ids: list[str]) -> bool:
        """Check if every predecessor has reached a terminal state (completed, failed, or skipped)."""
        return all(
            p in self.skipped_nodes
            or p in self.failed_nodes
            or (self.resolver.has_namespace(p) and not self._is_loop_still_iterating(p))
            for p in predecessor_ids
        )

    def _count_successful_predecessors(self, predecessor_ids: list[str]) -> int:
        """Count predecessors that completed successfully (not failed, not skipped)."""
        return sum(
            1
            for p in predecessor_ids
            if p not in self.skipped_nodes
            and self.resolver.has_namespace(p)
            and not self._is_loop_still_iterating(p)
            and (p not in self.failed_nodes or p in self._cof_failed_nodes)
        )

    def _fail_converge_node(
        self,
        node_id: str,
        error_msg: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]] | None = None,
        *,
        input_parameters: dict[str, Any] | None = None,
    ) -> None:
        """Mark a converge node as failed and clean up.

        Checks ``continue_on_failure`` on the converge node: when true the
        failure is recorded but downstream nodes are scheduled instead of
        skipped (via ``_timed_out_converge_nodes``).
        """
        node = graph.get_node(node_id)
        failed_node_temporal_ids = getattr(self, "failed_node_temporal_ids", {})
        failed_node_temporal_ids[node_id] = self._source_temporal_activity_id(node)
        self.failed_node_temporal_ids = failed_node_temporal_ids

        # Gate/timeout can fail before `_execute_single_node` records inputs.
        # If this occurrence already published resolved parameters, keep those
        # instead of overwriting them with the unresolved definition. Canvas ID
        # membership is not enough: a nested converge can fail on a later loop
        # iteration while ``node_inputs`` still holds the previous occurrence.
        if input_parameters is not None and not self._inputs_recorded_for_current_occurrence(node):
            self._record_input_history(node, input_parameters)

        cof = resolve_continue_on_failure(node, self._runtime_settings)

        self.failed_nodes[node_id] = error_msg
        self.skipped_nodes.discard(node_id)
        output_model_class = NODE_OUTPUT_MODELS.get(node.type)
        fail_output = self._build_failure_output(output_model_class, node.outputs) if output_model_class else {}
        fail_output["status"] = "failed"
        fail_output["error"] = error_msg
        self.resolver.set_namespace(node_id, fail_output)
        if pending_tasks is not None:
            try:
                self._skip_incomplete_predecessors(node_id, graph, "converge failed", pending_tasks)
            except Exception:  # noqa: BLE001
                workflow.logger.exception(f"Failed to skip incomplete predecessors for {node_id}")
            for branch_node_id, converge_ids in self._converge_branch_nodes.items():
                if (
                    node_id in converge_ids
                    and branch_node_id in pending_tasks
                    and not self.resolver.has_namespace(branch_node_id)
                    and not self._is_selected_retry_path_node(branch_node_id, graph)
                ):
                    self._detached_nodes.add(branch_node_id)
        if cof:
            self._cof_failed_nodes.add(node_id)
            for branch_node_id, converge_ids in self._converge_branch_nodes.items():
                if node_id in converge_ids and branch_node_id in self.failed_nodes:
                    self._cof_failed_nodes.add(branch_node_id)
            self._timed_out_converge_nodes.add(node_id)
        else:
            self._has_unhandled_failure = True
            self._mark_downstream_as_skipped(node_id, graph)
        timeout_task = self._timeout_tasks.pop(node_id, None)
        if timeout_task is not None:
            timeout_task.cancel()
        self._check_converge_successors(node_id, graph, pending_tasks)

    def _handle_converge_successor(
        self,
        node_id: str,
        successor: ActivityNode,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> bool:
        """Decide whether a converge successor should be skipped or scheduled.

        Returns True if the converge node should be skipped (not scheduled).
        """
        if node_id in self.failed_nodes:
            return True

        failure_message = self._converge_failure_message(node_id, successor, graph)
        if failure_message is not None and self._is_retry_converge_candidate(node_id):
            self._retry_converge_failure_reasons[node_id] = failure_message
            return False

        self._evaluate_converge_failure(node_id, successor, graph, pending_tasks)
        if node_id in self.failed_nodes:
            return True

        # Gate not satisfied yet — wait or skip
        if not self._are_predecessors_complete(node_id, graph):
            predecessor_ids = graph.get_predecessors(node_id)
            if self._all_predecessors_terminal(predecessor_ids):
                self.skipped_nodes.add(node_id)
                workflow.logger.info(
                    f"Converge node {node_id} marked as skipped (n_required not met, all branches terminal)"
                )
                self._mark_downstream_as_skipped(node_id, graph)
                return True

            workflow.logger.info(f"Converge node {node_id} waiting for predecessors to complete")
            return True

        # Gate satisfied — for ANY, skip branches that haven't started and detach in-flight ones
        strategy = successor.parameters.get("strategy", ConvergeStrategy.ALL)
        if strategy == ConvergeStrategy.ANY:
            self._skip_incomplete_predecessors(node_id, graph, "n_required met", pending_tasks)
            for branch_node_id, converge_ids in self._converge_branch_nodes.items():
                if (
                    node_id in converge_ids
                    and branch_node_id in pending_tasks
                    and not self.resolver.has_namespace(branch_node_id)
                    and not self._is_selected_retry_path_node(branch_node_id, graph)
                ):
                    self._detached_nodes.add(branch_node_id)

        return False

    async def _converge_timeout_handler(
        self,
        node_id: str,
        graph: WorkflowGraph,
        timeout_seconds: float,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Background task that waits for converge predecessors or fires a timeout.

        On timeout the converge node is failed via ``_fail_converge_node``.
        Recovery is governed by ``continue_on_failure`` on the node's settings.
        """
        try:
            timed_out = False
            try:
                await workflow.wait_condition(
                    lambda cid=node_id: self._are_predecessors_complete(cid, graph),  # type: ignore[misc]
                    timeout=timedelta(seconds=timeout_seconds),
                )
            except TimeoutError:
                timed_out = True

            if timed_out:
                error_msg = (
                    f"Converge node {node_id}{CONVERGE_TIMEOUT_REASON_MARKER}"
                    f"{timeout_seconds}s waiting for predecessors"
                )
                workflow.logger.error(error_msg)
                if self._is_retry_converge_candidate(node_id):
                    self._schedule_retry_converge_failure(
                        node_id,
                        graph.get_node(node_id),
                        graph,
                        pending_tasks,
                        error_msg,
                    )
                    return
                self._fail_converge_node(
                    node_id,
                    error_msg,
                    graph,
                    pending_tasks,
                    input_parameters=graph.get_node(node_id).parameters,
                )
        except Exception as exc:  # noqa: BLE001
            error_msg = f"Converge timeout handler error for {node_id}: {exc}"
            workflow.logger.error(error_msg)
            self._fail_converge_node(
                node_id,
                error_msg,
                graph,
                pending_tasks,
                input_parameters=graph.get_node(node_id).parameters,
            )

    def _skip_incomplete_predecessors(
        self,
        node_id: str,
        graph: WorkflowGraph,
        reason: str,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Mark incomplete predecessors of a converge node as skipped.

        Used both when a converge timeout fires and when an 'any' strategy
        converge node has met its n_required threshold.

        Only propagates the skip to nodes within the converge's parallel section
        (ancestors of the converge's direct predecessors that are not common to
        all branches). Nodes that branch off a predecessor but are outside the
        parallel section are left untouched.

        Args:
            node_id: Converge node whose predecessors to check
            graph: Workflow graph
            reason: Human-readable reason for the skip (included in log messages)
            pending_tasks: Currently executing node tasks (in-flight nodes are not skipped)

        """
        parallel_section = {k for k, v in self._converge_branch_nodes.items() if node_id in v}
        newly_skipped = []
        for pred_id in graph.get_predecessors(node_id):
            if pred_id not in self.skipped_nodes and not self.resolver.has_namespace(pred_id):
                if pred_id in pending_tasks or self._is_selected_retry_path_node(pred_id, graph):
                    workflow.logger.info(f"Converge: predecessor {pred_id} is still in flight, not skipping")
                    continue
                self.skipped_nodes.add(pred_id)
                newly_skipped.append(pred_id)
                workflow.logger.info(f"Converge: predecessor {pred_id} skipped ({reason})")
        for pred_id in newly_skipped:
            self._mark_downstream_as_skipped(pred_id, graph, parallel_section)
